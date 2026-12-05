import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { ToolRegistry } from '../src/harness/tools.ts'
import { SessionJournal } from '../src/harness/session.ts'
import { Metrics } from '../src/metrics/metrics.ts'
import { readContextJournalEntry } from '../src/runtime.ts'
import type { EnvPort, RolePorts } from '../src/shared/ports.ts'
import { Store } from '../src/store/sqlite.ts'

const opened: { home: string; store: Store }[] = []
afterEach(() => {
  for (const { home, store } of opened.splice(0)) {
    if (store.isOpen) store.close()
    fs.rmSync(home, { recursive: true, force: true })
  }
})
function setup(restricted = false) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'context-journal-'))
  const store = new Store(home)
  opened.push({ home, store })
  const journal = new SessionJournal(path.join(home, 'sessions'), store, () => {})
  const redact = (text: string) => text.replaceAll('clear-secret', '[redacted]')
  const tools = new ToolRegistry({ store, metrics: new Metrics(home), redact, restrictedToolPermissions: restricted,
    readContextEntry: (session, entryId, offset) => readContextJournalEntry(journal, session, entryId, offset, redact),
    log: () => {}, ports: {} as RolePorts, env: {} as EnvPort, scheduleJob: () => {}, routerTurn: async () => {} })
  const session = { sessionId: 'worker_a', role: 'worker' as const, ticketId: 'a' }
  return { home, store, journal, tools, session, redact }
}

it('resolves original same-session UUID citations with redaction and labels assistant claims unverified', async () => {
  const { tools, journal, session } = setup()
  const original = journal.append(session.sessionId, { role: 'user', kind: 'message', content: 'Original goal clear-secret' })
  const page = await tools.invoke({ id: 'read', name: 'read_context_entry', args: { entryId: original.id } }, session)
  expect(page).toMatchObject({ entryId: original.id, role: 'user', kind: 'message', derived: false, offset: 0 })
  expect(JSON.stringify(page)).toContain('Original goal [redacted]')
  const assistant = journal.append(session.sessionId, { role: 'assistant', kind: 'message', content: 'Claimed success' })
  expect(await tools.invoke({ id: 'read', name: 'read_context_entry', args: { entryId: assistant.id } }, session))
    .toMatchObject({ verification: 'unverified' })
  expect((await tools.specsFor('worker', session.sessionId)).map(spec => spec.name)).toContain('read_context_entry')
  expect((await tools.specsFor('router', 'router')).map(spec => spec.name)).toContain('read_context_entry')
})

it('denies guessed other-session UUIDs, explicit session arguments and derived compaction entries', async () => {
  const { tools, journal, session } = setup()
  const other = journal.append('worker_b', { role: 'user', kind: 'message', content: 'Private other task' })
  await expect(tools.invoke({ id: 'read', name: 'read_context_entry', args: { entryId: other.id } }, session)).rejects.toThrow(/not available/)
  await expect(tools.invoke({ id: 'read', name: 'read_context_entry', args: { entryId: other.id, sessionId: 'worker_b' } }, session)).rejects.toMatchObject({ code: 'INVALID_ARGUMENTS' })
  const summary = journal.append(session.sessionId, { kind: 'compaction', content: 'Derived model summary' })
  await expect(tools.invoke({ id: 'read', name: 'read_context_entry', args: { entryId: summary.id } }, session)).rejects.toThrow(/not available/)
})

it('paginates a 100K original body with bounded pages and rejects invalid offsets', async () => {
  const { tools, journal, session } = setup()
  const entry = journal.append(session.sessionId, { role: 'tool', kind: 'tool', content: 'x'.repeat(100_000) })
  const first = await tools.invoke({ id: 'read', name: 'read_context_entry', args: { entryId: entry.id } }, session)
  expect(first).toMatchObject({ offset: 0, nextOffset: 2000, total: 100_000 })
  expect(JSON.stringify(first).length).toBeLessThan(2500)
  const next = await tools.invoke({ id: 'read', name: 'read_context_entry', args: { entryId: entry.id, offset: 98_000 } }, session)
  expect(next).toMatchObject({ offset: 98_000, truncated: false })
  expect(next).not.toHaveProperty('nextOffset')
  await expect(tools.invoke({ id: 'read', name: 'read_context_entry', args: { entryId: entry.id, offset: -1 } }, session)).rejects.toMatchObject({ code: 'INVALID_ARGUMENTS' })
})

it('resolves stable legacy cursors and refuses restricted permissions', async () => {
  const { store, journal, session, tools } = setup()
  store.appendMessage(session.sessionId, 'user', JSON.stringify({ role: 'user', kind: 'message', content: 'Legacy original' }))
  const legacy = journal.history(session.sessionId)[0]!
  expect(legacy.id).toMatch(/^legacy:/)
  expect(await tools.invoke({ id: 'read', name: 'read_context_entry', args: { entryId: legacy.id } }, session))
    .toMatchObject({ entryId: legacy.id })
  const restricted = setup(true)
  expect((await restricted.tools.specsFor('worker', session.sessionId)).map(spec => spec.name)).not.toContain('read_context_entry')
  await expect(restricted.tools.invoke({ id: 'read', name: 'read_context_entry', args: { entryId: legacy.id } }, session)).rejects.toThrow(/blocked/)
})

it('keeps structured original verification and assistant tool-call records readable', async () => {
  const { tools, journal, session } = setup()
  const verification = journal.append(session.sessionId, { kind: 'verification', verification: { command: 'pnpm test', exitCode: 0 } })
  const record = await tools.invoke({ id: 'read', name: 'read_context_entry', args: { entryId: verification.id } }, session)
  expect(JSON.stringify(record)).toContain('pnpm test')
  const assistant = journal.append(session.sessionId, { role: 'assistant', kind: 'message', content: 'Inspect file',
    toolCalls: [{ id: 'call', name: 'read_file', args: { path: 'exact-path.ts' } }] })
  const call = await tools.invoke({ id: 'read', name: 'read_context_entry', args: { entryId: assistant.id } }, session)
  expect(JSON.stringify(call)).toContain('exact-path.ts')
})

it('does not expose a transient interrupted outcome as an original evidence record', async()=>{
 const {tools,journal,session}=setup()
 journal.append(session.sessionId,{role:'user',kind:'message',content:'do work'})
 const call=journal.append(session.sessionId,{role:'assistant',kind:'message',content:'',toolCalls:[{id:'missing',name:'bash',args:{command:'echo check'}}]})
 const projected=journal.history(session.sessionId).find(entry=>entry.kind==='context.interrupted')!
 expect(projected).toBeTruthy()
 await expect(tools.invoke({id:'read',name:'read_context_entry',args:{entryId:projected.id}},session)).rejects.toThrow(/not available/)
 expect(await tools.invoke({id:'read',name:'read_context_entry',args:{entryId:call.id}},session)).toMatchObject({derived:false,verification:'unverified'})
})

it('serves stored original text instead of deferred outcome projections', async () => {
  const { store, journal, session, tools } = setup()
  const content = JSON.stringify({ approvalId: 'approval-original', status: 'pending' })
  const original = journal.append(session.sessionId, { role: 'tool', name: 'request_approval', toolCallId: 'call-original', content })
  store.putDoc('deferred_tool_session', session.sessionId, {
    'call-original': { approvalId: 'approval-original', outcome: 'answered', answer: 'derived answer' },
  })
  expect(journal.history(session.sessionId).find(entry => entry.id === original.id)?.content).toContain('derived answer')
  const page = await tools.invoke({ id: 'read', name: 'read_context_entry', args: { entryId: original.id } }, session)
  expect(page).toMatchObject({ text: content, derived: false, verification: 'source-record' })
  expect(JSON.stringify(page)).not.toContain('derived answer')
  await expect(tools.invoke({ id: 'read', name: 'read_context_entry', args: { entryId: 'recovered:synthetic' } }, session)).rejects.toThrow(/not available/)
})
