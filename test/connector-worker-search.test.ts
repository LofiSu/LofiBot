import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { expect, test } from 'vitest'
import { Runtime } from '../src/runtime.ts'
import { ToolRegistry } from '../src/harness/tools.ts'
import { bindRolePorts } from '../src/core/role-ports.ts'
import { ConnectorIndex } from '../src/connectors/index-store.ts'
import { normalizeConnectorConfig } from '../src/connectors/config.ts'
import { HttpGoogleWorkspaceApi } from '../src/connectors/google.ts'
import type { Ticket, Trigger, Disposition } from '../src/shared/types.ts'
import { ScriptedModel } from './scripted-model.ts'
import { runTurn } from '../src/harness/loop.ts'
import { SessionJournal } from '../src/harness/session.ts'
import { createAgentTracing } from '../src/harness/tracing.ts'
import { LocalTraceReader } from '../src/trace-viewer/local-reader.ts'
import { InMemorySpanExporter } from '@opentelemetry/sdk-trace'

test('Worker searches owner connector records but rejects unrelated threads and forged sessions', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'lofibot-connector-worker-'))
  const runtime = Runtime.create({ home, model: new ScriptedModel(() => ({ text: 'Done' })) })
  try {
    const store = runtime.store
    const at = '2026-11-05T10:00:00.000Z'
    const trigger: Trigger = { id: 'owner-seed', source: 'cli', threads: [{ source: 'cli', id: 'local' }], actor: { source: 'cli', id: 'owner' }, human: true, at, text: 'hello', channel: { source: 'cli', thread: 'local' }, meta: {} }
    store.putDoc('trigger', trigger.id, trigger)
    store.putDoc('disposition', trigger.id, { at, fanout: [], context: [] } satisfies Disposition)
    const ticket = { id: 'owner-task', channels: [{ source: 'cli', thread: 'local' }], originTriggerId: trigger.id } as Ticket
    store.putDoc('ticket', ticket.id, ticket)
    store.putDoc('ticket', 'other-task', { ...ticket, id: 'other-task', channels: [{ source: 'cli', thread: 'other' }] })
    const index = new ConnectorIndex(store, { redact: String })
    index.upsert([{ service: 'gmail', kind: 'message', externalId: 'mail-1', title: 'Invoice', text: 'Payment due', occurredAt: at, updatedAt: at }])
    const config = normalizeConnectorConfig({ enabled: true, google: { services: ['gmail'] }, wake: { source: 'cli', thread: 'local', services: ['gmail'] } })
    const tools = new ToolRegistry({ store, ports: bindRolePorts(runtime.engine), env: {} as never, metrics: runtime.metrics, redact: String, log: () => {}, scheduleJob: () => {}, routerTurn: async () => {}, connectorSearch: { index, config, env: {} } })
    const call = { id: 'read', name: 'search_connector_records', args: { text: 'Invoice' } }
    expect((await tools.specsFor('worker', 'worker_owner-task')).some(spec => spec.name === call.name)).toBe(true)
    expect((await tools.specsFor('worker', 'worker_other-task')).some(spec => spec.name === call.name)).toBe(false)
    await expect(tools.invoke(call, { role: 'worker', sessionId: 'worker_owner-task', ticketId: 'owner-task' })).resolves.toMatchObject([{ title: 'Invoice' }])
    await expect(tools.invoke(call, { role: 'worker', sessionId: 'worker_other-task', ticketId: 'other-task' })).rejects.toThrow(/private owner thread/)
    await expect(tools.invoke(call, { role: 'worker', sessionId: 'worker_other-task', ticketId: 'owner-task' })).rejects.toThrow(/private owner thread/)
    const imOwner: Trigger = { ...trigger, id: 'im-owner', source: 'imessage', channel: { source: 'imessage', thread: 'personal', address: { handle: '+111' } } }
    store.putDoc('trigger', imOwner.id, imOwner)
    store.putDoc('disposition', imOwner.id, { at, fanout: [], context: [] } satisfies Disposition)
    store.putDoc('ticket', 'impostor', { ...ticket, id: 'impostor', channels: [{ source: 'imessage', thread: 'personal', address: { handle: '+222' } }] })
    const imConfig = normalizeConnectorConfig({ enabled: true, google: { services: ['gmail'] }, wake: { source: 'imessage', thread: 'personal', services: ['gmail'] } })
    const imTools = new ToolRegistry({ store, ports: bindRolePorts(runtime.engine), env: {} as never, metrics: runtime.metrics, redact: String, log: () => {}, scheduleJob: () => {}, routerTurn: async () => {}, connectorSearch: { index, config: imConfig, env: {} } })
    expect((await imTools.specsFor('worker', 'worker_impostor')).some(spec => spec.name === call.name)).toBe(false)
    await expect(imTools.invoke(call, { role: 'worker', sessionId: 'worker_impostor', ticketId: 'impostor' })).rejects.toThrow(/private owner thread/)
  } finally { await runtime.finish(); fs.rmSync(home, { recursive: true, force: true }) }
})

test('Runtime poll makes Gmail full body searchable by the owner Worker', async () => {
  const keepTrace = process.env.LOFIBOT_KEEP_CONNECTOR_FIXTURE_TRACE === '1'
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'lofibot-gmail-runtime-'))
  const seedRepo = path.join(home, 'empty-source')
  execFileSync('git', ['init', '-q', seedRepo])
  const env = { LOFIBOT_WORKSPACE_SOURCE_REPO: seedRepo }
  const at = '2026-11-05T10:00:00.000Z'
  const attachmentText = 'Verification instructions from the attachment.'
  const pdfBytes = Buffer.from('%PDF-1.4 fixture bytes')
  const token = { accessToken: async () => 'test-token', invalidate: () => undefined }
  const api = new HttpGoogleWorkspaceApi(token, {
    apiBase: 'https://example.test',
    now: () => Date.parse(at),
    fetch: async input => new Response(JSON.stringify(String(input).includes('/attachments/a2')
      ? { data: pdfBytes.toString('base64url'), size: pdfBytes.length }
      : String(input).includes('/attachments/a1')
      ? { data: Buffer.from(attachmentText).toString('base64url'), size: Buffer.byteLength(attachmentText) }
      : String(input).includes('/messages/m1')
      ? { id: 'm1', internalDate: String(Date.parse(at)), payload: {
        headers: [{ name: 'Subject', value: 'Registration' }],
        parts: [
          { mimeType: 'text/plain', body: { data: Buffer.from('Your verification code is 123456').toString('base64url') } },
          { mimeType: 'text/plain', filename: 'instructions.txt', body: { attachmentId: 'a1', size: Buffer.byteLength(attachmentText) } },
          { mimeType: 'application/pdf', filename: 'form.pdf', body: { attachmentId: 'a2', size: pdfBytes.length } },
        ],
      } }
      : { messages: [{ id: 'm1' }] }), { status: 200 }),
  })
  const config = normalizeConnectorConfig({ enabled: true, google: { services: ['gmail'] }, wake: { enabled: false, source: 'cli', thread: 'local', services: ['gmail'] } })
  const runtime = Runtime.create({ home, model: new ScriptedModel(() => ({ text: 'Done' })), connectors: config, connectorApi: api, now: () => at, env })
  let reopened: Runtime | undefined
  try {
    const trigger: Trigger = { id: 'owner-seed', source: 'cli', threads: [{ source: 'cli', id: 'local' }], actor: { source: 'cli', id: 'owner' }, human: true, at, text: 'Find my registration mail', channel: { source: 'cli', thread: 'local' }, meta: {} }
    runtime.store.putDoc('trigger', trigger.id, trigger)
    runtime.store.putDoc('disposition', trigger.id, { at, fanout: [], context: [] } satisfies Disposition)
    runtime.store.putDoc('ticket', 'mail-task', { id: 'mail-task', channels: [trigger.channel], originTriggerId: trigger.id } as Ticket)
    expect(await runtime.connectorWake.poll(Date.parse(at))).toMatchObject({ action: 'backfill', indexed: 1 })
    const tools = runtime['tools']
    expect((await tools.specsFor('worker', 'worker_mail-task')).some(spec => spec.name === 'search_connector_records')).toBe(true)
    const rows = await tools.invoke({ id: 'search', name: 'search_connector_records', args: { text: 'verification code' } }, { role: 'worker', sessionId: 'worker_mail-task', ticketId: 'mail-task' })
    expect(rows).toMatchObject([{ title: 'Registration', text: expect.stringContaining('Your verification code is 123456') }])
    await runtime.finish()
    reopened = Runtime.create({ home, model: new ScriptedModel(() => ({ text: 'Done' })), connectors: config, connectorApi: api, now: () => at, env })
    const persisted = await reopened['tools'].invoke({ id: 'search-after-restart', name: 'search_connector_records', args: { text: 'verification code' } }, { role: 'worker', sessionId: 'worker_mail-task', ticketId: 'mail-task' })
    expect(persisted).toMatchObject([{ text: expect.stringContaining('Your verification code is 123456') }])
    const indexed = reopened.connectorIndex.query({ service: 'gmail' })[0]!
    expect(indexed.attachments).toMatchObject([{ id: 'a1', filename: 'instructions.txt' }, { id: 'a2', filename: 'form.pdf' }])
    const attachment = await reopened['tools'].invoke({ id: 'attachment', name: 'read_gmail_attachment', args: { recordId: indexed.id, attachmentId: 'a1' } }, { role: 'worker', sessionId: 'worker_mail-task', ticketId: 'mail-task' })
    expect(attachment).toMatchObject({ text: attachmentText, filename: 'instructions.txt', path: expect.stringContaining('/artifacts/gmail/') })
    const saved = attachment as { path: string }
    expect(fs.readFileSync(saved.path, 'utf8')).toBe(attachmentText)
    const pdf = await reopened['tools'].invoke({ id: 'pdf', name: 'read_gmail_attachment', args: { recordId: indexed.id, attachmentId: 'a2' } }, { role: 'worker', sessionId: 'worker_mail-task', ticketId: 'mail-task' }) as { path: string; data?: string; contentStatus?: string; reason?: string }
    expect(fs.readFileSync(pdf.path)).toEqual(pdfBytes)
    expect(pdf.data).toBeUndefined()
    expect(pdf).toMatchObject({ contentStatus: 'saved_unparsed', reason: 'application/pdf content extraction is not configured' })
    await expect(reopened['tools'].invoke({ id: 'wrong-attachment', name: 'read_gmail_attachment', args: { recordId: indexed.id, attachmentId: 'other' } }, { role: 'worker', sessionId: 'worker_mail-task', ticketId: 'mail-task' })).rejects.toThrow(/not in the indexed Gmail message/)
    const rawDir = path.join(home, 'trace-fixture')
    const tracing = createAgentTracing({ LOFIBOT_TRACE_ENABLED: '1' }, String, new InMemorySpanExporter(), { rawDir })!
    let rounds = 0
    const workerModel = new ScriptedModel(() => {
      rounds++
      if (rounds === 1) return { toolCalls: [{ id: 'gmail-search', name: 'search_connector_records', args: { text: 'verification code' } }] }
      if (rounds === 2) return { toolCalls: [{ id: 'gmail-attachment', name: 'read_gmail_attachment', args: { recordId: indexed.id, attachmentId: 'a2' } }] }
      return { text: 'Found the registration message and its PDF attachment.' }
    })
    try {
      await runTurn({ model: workerModel, tools: reopened['tools'], tracing, metrics: reopened.metrics,
        redact: String, journal: new SessionJournal(path.join(home, 'sessions'), reopened.store, () => {}),
        log: () => {}, session: { id: 'worker_mail-task', role: 'worker', ticketId: 'mail-task' },
        prompt: 'Find the registration email and its verification code.' })
      await tracing.flush()
      const reader = new LocalTraceReader(rawDir)
      const trace = reader.detail(reader.list().traces[0]!.id)!
      expect(trace.truncated).toBe(false)
      expect(trace.spans.filter(span => span.name === 'model.complete')).toHaveLength(3)
      const calls = trace.spans.filter(span => span.name === 'tool.invoke')
      expect(calls).toHaveLength(2)
      const search = calls[0]!
      expect(JSON.stringify(search.output)).toContain('Your verification code is 123456')
      expect(search.parentId).toBe(trace.spans.find(span => span.name === 'agent.turn')!.id)
      expect(JSON.stringify(calls[1]!.output)).toContain('/artifacts/gmail/')
      expect(calls[1]!.parentId).toBe(search.parentId)
    } finally { await tracing.shutdown() }
  } finally {
    await reopened?.finish()
    await runtime.finish()
    if (keepTrace) process.stdout.write(`GMAIL_FIXTURE_TRACE_DIR=${path.join(home, 'trace-fixture')}\n`)
    else fs.rmSync(home, { recursive: true, force: true })
  }
})

test('owner Worker reads an indexed Drive video into its workspace and rejects other records', async () => {
  const keepTrace = process.env.LOFIBOT_KEEP_CONNECTOR_FIXTURE_TRACE === '1'
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'lofibot-drive-read-'))
  const seedRepo = path.join(home, 'empty-source')
  execFileSync('git', ['init', '-q', seedRepo])
  const at = '2026-11-05T10:00:00.000Z'
  const bytes = Buffer.from('video fixture')
  const api = new HttpGoogleWorkspaceApi({ accessToken: async () => 'test-token', invalidate: () => undefined }, {
    apiBase: 'https://example.test',
    fetch: async input => String(input).includes('alt=media')
      ? new Response(bytes, { headers: { 'content-type': 'video/mp4', 'content-length': String(bytes.length) } })
      : new URL(String(input)).searchParams.get('q')?.includes('name contains')
        ? new Response(JSON.stringify({ files: [{ id: 'old-video', name: 'Old Video.mp4', mimeType: 'video/mp4', modifiedTime: '2020-01-01T00:00:00.000Z' }] }))
      : new Response(JSON.stringify({ files: [{ id: 'video-1', name: 'Video.mp4', mimeType: 'video/mp4', modifiedTime: at }] })),
  })
  const config = normalizeConnectorConfig({ enabled: true, google: { services: ['drive'] }, wake: { enabled: false, source: 'cli', thread: 'local', services: ['drive'] } })
  const runtime = Runtime.create({ home, model: new ScriptedModel(() => ({ text: 'Done' })), connectors: config,
    connectorApi: api, now: () => at, env: { LOFIBOT_WORKSPACE_SOURCE_REPO: seedRepo } })
  try {
    const trigger: Trigger = { id: 'drive-owner', source: 'cli', threads: [{ source: 'cli', id: 'local' }], actor: { source: 'cli', id: 'owner' }, human: true, at, text: 'Inspect video', channel: { source: 'cli', thread: 'local' }, meta: {} }
    runtime.store.putDoc('trigger', trigger.id, trigger)
    runtime.store.putDoc('disposition', trigger.id, { at, fanout: [], context: [] } satisfies Disposition)
    runtime.store.putDoc('ticket', 'drive-task', { id: 'drive-task', channels: [trigger.channel], originTriggerId: trigger.id } as Ticket)
    expect(await runtime.connectorWake.poll(Date.parse(at))).toMatchObject({ indexed: 1 })
    const indexed = runtime.connectorIndex.query({ service: 'drive' })[0]!
    const call = { id: 'download', name: 'read_drive_file', args: { recordId: indexed.id } }
    expect((await runtime['tools'].specsFor('worker', 'worker_drive-task')).some(spec => spec.name === call.name)).toBe(true)
    const result = await runtime['tools'].invoke(call, { role: 'worker', sessionId: 'worker_drive-task', ticketId: 'drive-task' }) as { path: string; size: number }
    expect(result.size).toBe(bytes.length)
    expect(result.path).toMatch(/^artifacts\/drive\/[^/]+\.mp4$/)
    expect(fs.readFileSync(path.join(home, 'workspaces', 'worker_drive-task', result.path))).toEqual(bytes)
    const found = await runtime['tools'].invoke({ id: 'find', name: 'find_drive_files', args: { name: 'Old Video' } },
      { role: 'worker', sessionId: 'worker_drive-task', ticketId: 'drive-task' }) as { id: string; externalId: string }[]
    expect(found).toMatchObject([{ externalId: 'old-video' }])
    const oldFile = await runtime['tools'].invoke({ ...call, args: { recordId: found[0]!.id } },
      { role: 'worker', sessionId: 'worker_drive-task', ticketId: 'drive-task' }) as { path: string }
    expect(fs.readFileSync(path.join(home, 'workspaces', 'worker_drive-task', oldFile.path))).toEqual(bytes)
    const rawDir = path.join(home, 'drive-trace')
    const tracing = createAgentTracing({ LOFIBOT_TRACE_ENABLED: '1' }, String, new InMemorySpanExporter(), { rawDir })!
    let rounds = 0
    const model = new ScriptedModel(() => {
      rounds++
      if (rounds === 1) return { toolCalls: [{ id: 'find-old', name: 'find_drive_files', args: { name: 'Old Video' } }] }
      if (rounds === 2) return { toolCalls: [{ id: 'read-old', name: 'read_drive_file', args: { recordId: found[0]!.id } }] }
      return { text: 'Found and downloaded the old video.' }
    })
    try {
      await runTurn({ model, tools: runtime['tools'], tracing, metrics: runtime.metrics,
        redact: String, journal: new SessionJournal(path.join(home, 'sessions'), runtime.store, () => {}),
        log: () => {}, session: { id: 'worker_drive-task', role: 'worker', ticketId: 'drive-task' },
        prompt: 'Find the old video and download it.' })
      await tracing.flush()
      const trace = new LocalTraceReader(rawDir).detail(new LocalTraceReader(rawDir).list().traces[0]!.id)!
      expect(trace.truncated).toBe(false)
      const calls = trace.spans.filter(span => span.name === 'tool.invoke')
      expect(calls).toHaveLength(2)
      expect(calls.map(span => span.attributes['tool.name'])).toEqual(['find_drive_files', 'read_drive_file'])
      expect(JSON.stringify(calls[1]!.output)).toContain('artifacts/drive/')
      expect(trace.spans.every(span => span.status !== 'ERROR')).toBe(true)
    } finally { await tracing.shutdown() }
    await expect(runtime['tools'].invoke({ ...call, args: { recordId: 'missing' } }, { role: 'worker', sessionId: 'worker_drive-task', ticketId: 'drive-task' })).rejects.toThrow(/indexed Drive/)
    await expect(runtime['tools'].invoke(call, { role: 'worker', sessionId: 'worker_other', ticketId: 'drive-task' })).rejects.toThrow(/private owner thread/)
    await expect(runtime['tools'].invoke({ id: 'find-other', name: 'find_drive_files', args: { name: 'Old Video' } },
      { role: 'worker', sessionId: 'worker_other', ticketId: 'drive-task' })).rejects.toThrow(/private owner thread/)
  } finally {
    await runtime.finish()
    if (keepTrace) process.stdout.write(`DRIVE_FIXTURE_TRACE_DIR=${path.join(home, 'drive-trace')}\n`)
    else fs.rmSync(home, { recursive: true, force: true })
  }
})
