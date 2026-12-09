import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { expect, test, vi } from 'vitest'
import { Runtime } from '../src/runtime.ts'
import { HttpOpenAI } from '../src/harness/model.ts'
import { runTurn } from '../src/harness/loop.ts'
import { SessionJournal } from '../src/harness/session.ts'
import { createAgentTracing } from '../src/harness/tracing.ts'
import { LocalTraceReader } from '../src/trace-viewer/local-reader.ts'
import { InMemorySpanExporter } from '@opentelemetry/sdk-trace'
import type { Ticket, Trigger } from '../src/shared/types.ts'
import { ScriptedModel } from './scripted-model.ts'

test('private iMessage Worker reads its screenshot, sends pixels to OpenAI, and records the step', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'lofibot-imessage-image-'))
  const runtime = Runtime.create({ home, model: new ScriptedModel(() => ({ text: 'Done' })) })
  const at = '2026-12-06T00:00:00.000Z'
  const trigger: Trigger = { id: 'imessage_GUID-1', source: 'imessage', threads: [{ source: 'imessage', id: 'private' }],
    actor: { source: 'imessage', id: '+111' }, human: true, at, text: '[图片]',
    channel: { source: 'imessage', thread: 'private', address: { handle: '+111' } }, meta: { attachmentCount: 1 } }
  runtime.store.putDoc('trigger', trigger.id, trigger)
  runtime.store.putDoc('ticket', 'image-task', { id: 'image-task', channels: [trigger.channel], originTriggerId: trigger.id } as Ticket)
  let reads = 0
  runtime.setImessageAttachmentApi({ readAttachment: async (guid, handle, index) => {
    expect([guid, handle, index]).toEqual(['GUID-1', '+111', 0])
    reads++
    return { name: 'portfolio.png', mimeType: 'image/png', bytes: Buffer.from([1, 2, 3]) }
  }, maxRowId: async () => 0, pull: async () => [], send: async () => ({ externalId: 'unused' }) })
  const bodies: Array<Record<string, unknown>> = []
  vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as Record<string, unknown>
    bodies.push(body)
    return Response.json({ choices: [{ message: bodies.length === 1
      ? { content: null, tool_calls: [{ id: 'read-1', function: { name: 'read_imessage_attachment', arguments: JSON.stringify({ triggerId: trigger.id, index: 0 }) } }] }
      : { content: 'I can see the portfolio screenshot.' } }] })
  })
  const tracing = createAgentTracing({ LOFIBOT_TRACE_ENABLED: '1' }, String, new InMemorySpanExporter(), { rawDir: path.join(home, 'trace') })!
  try {
    const tools = runtime['tools']
    expect((await tools.specsFor('worker', 'worker_image-task')).some(spec => spec.name === 'read_imessage_attachment')).toBe(true)
    const model = new HttpOpenAI('https://fixture.invalid/v1', 'test-key', 'vision-fixture')
    await runTurn({ model, tools, tracing, metrics: runtime.metrics, redact: String,
      journal: new SessionJournal(path.join(home, 'sessions'), runtime.store, () => {}), log: () => {},
      session: { id: 'worker_image-task', role: 'worker', ticketId: 'image-task' }, prompt: 'Read my screenshot.' })
    expect(reads).toBe(1)
    expect(bodies).toHaveLength(2)
    expect(JSON.stringify(bodies[1])).toContain('data:image/png;base64,AQID')
    await expect(tools.invoke({ id: 'bad', name: 'read_imessage_attachment', args: { triggerId: trigger.id, index: 1 } },
      { sessionId: 'worker_image-task', role: 'worker', ticketId: 'image-task' })).rejects.toThrow(/no attachment/)
    await tracing.flush()
    const reader = new LocalTraceReader(path.join(home, 'trace'))
    const detail = reader.detail(reader.list().traces[0]!.id)!
    expect(detail.spans.some(span => span.name === 'tool.invoke' && JSON.stringify(span.output).includes('portfolio.png'))).toBe(true)
  } finally {
    vi.unstubAllGlobals()
    await tracing.shutdown()
    await runtime.finish()
    if (process.env.LOFIBOT_KEEP_IMESSAGE_IMAGE_TRACE === '1') {
      process.stdout.write(`IMESSAGE_IMAGE_TRACE_DIR=${path.join(home, 'trace')}\n`)
    } else fs.rmSync(home, { recursive: true, force: true })
  }
})
