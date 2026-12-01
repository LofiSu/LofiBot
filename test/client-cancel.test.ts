import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, test, vi } from 'vitest'
import { Runtime } from '../src/runtime.ts'
import { MockModel } from '../src/harness/model.ts'
import { cliTrigger } from '../src/channels/cli.ts'
import { OWNER_INBOX_ID, Store } from '../src/store/sqlite.ts'
import { ClientBotRegistry } from '../src/client/registry.ts'
import { createClientExecutors } from '../src/client/executors.ts'
import { clientTurnRequestId } from '../src/client/identity.ts'
import type { Ticket, Thread } from '../src/shared/types.ts'

const runtimes: Runtime[] = []
const homes: string[] = []
afterEach(async () => { vi.restoreAllMocks(); for (const runtime of runtimes.splice(0)) await runtime.finish(); for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true }) })
function homeDir() { const home = mkdtempSync(join(tmpdir(), 'client-cancel-')); homes.push(home); return home }
function triggerFor(conversation: string, requestId: string, text: string) {
  const session = 'desktop-' + conversation
  const id = 'trg_desktop_' + createHash('sha256').update(JSON.stringify([session, requestId])).digest('hex')
  const trigger = cliTrigger({ id, text }); trigger.threads = [{ source: 'cli', id: session }]; trigger.channel = { source: 'cli', thread: session, address: { desktop: '1', desktopRequestId: requestId } }; return trigger
}
async function eventually(check: () => boolean) { for (let i = 0; i < 1000; i++) { if (check()) return; await new Promise(resolve => setTimeout(resolve, 10)) }; throw new Error('Condition not reached') }

test('queued Bot cancellation preserves the receipt and cannot execute after the busy inbox releases', async () => {
  const home = homeDir(); const model = new MockModel(); const completion = vi.spyOn(model, 'complete')
  const runtime = Runtime.create({ home, model, env: {} }); runtimes.push(runtime)
  let executors!: ReturnType<typeof createClientExecutors>
  const registry = new ClientBotRegistry(runtime.store, () => executors.inventory())
  executors = createClientExecutors({ runtime, registry, home })
  const a = registry.create({ name: 'Cancelled', purpose: 'Help', device: 'local', engine: 'ds-agent' })
  const b = registry.create({ name: 'Other', purpose: 'Help', device: 'local', engine: 'ds-agent' })
  runtime.store.appendInboxEvent({ inboxId: OWNER_INBOX_ID, source: 'fixture', sourceEventId: 'busy', payload: '{}', readyAt: Date.now() })
  const busy = runtime.store.claimInboxRun(OWNER_INBOX_ID, Date.now(), 1)!
  const requestId = clientTurnRequestId(a.id, 'queued-turn')
  const trigger = triggerFor(registry.getConversationId(a.id), requestId, 'unused')
  const key = { source: 'cli', sourceEventId: trigger.id }
  const abort = new AbortController()
  const outcomes: object[] = []
  const pending = executors.runTurn(a, 'Never execute cancelled prompt', [], abort.signal, { turnId: 'queued-turn', onCancelOutcome: outcome => outcomes.push(outcome) }).catch(error => error)
  await eventually(() => runtime.store.inboxEventState(OWNER_INBOX_ID, key) === 'queued')
  abort.abort()
  expect(await pending).toMatchObject({ name: 'AbortError' })
  expect(outcomes).toContainEqual(expect.objectContaining({ cancelledBeforeAdmission: true, uncertainEffects: false }))
  expect(runtime.store.inboxEventState(OWNER_INBOX_ID, key)).toBe('failed')
  expect(runtime.store.inboxCancellation(OWNER_INBOX_ID, key)).toMatchObject({ reason: 'usercancel' })
  runtime.store.finishInboxRun(busy.id, Date.now())
  const other = await executors.runTurn(b, 'Other Bot still executes', [], new AbortController().signal, { turnId: 'other-turn' })
  expect(other).toContain('ready:')
  runtime.start({ inbox: true, assessPending: false, memoryOnExit: true })
  await runtime.drainInbox()
  expect(runtime.store.listDocs<Ticket>('ticket').every(ticket => !ticket.title.includes('Never execute'))).toBe(true)
  expect(runtime.store.getDoc('trigger', trigger.id)).toBeUndefined()
  expect(completion.mock.calls.every(([request]) => !JSON.stringify(request.messages).includes('Never execute cancelled prompt'))).toBe(true)
  expect(runtime.store.inboxEventState(OWNER_INBOX_ID, key)).toBe('failed')
})

test('durable cancellation before append survives restart and remains source-scoped', async () => {
  const home = homeDir()
  const trigger = triggerFor('restart', '0ab9061f-40c3-4be7-b52c-ea4c18eaf166', 'Never after restart')
  const key = { source: 'cli', sourceEventId: trigger.id }
  const first = new Store(home)
  first.cancelInboxEvent(OWNER_INBOX_ID, key, Date.now())
  first.cancelInboxEvent(OWNER_INBOX_ID, { ...key, source: 'different' }, Date.now())
  first.close()
  const runtime = Runtime.create({ home, model: new MockModel(), env: {} }); runtimes.push(runtime)
  expect(await runtime.submitInboxTrigger(trigger)).toBe('failed')
  expect(runtime.store.inboxCancellation(OWNER_INBOX_ID, key)).toMatchObject({ reason: 'usercancel' })
  expect(runtime.store.claimInboxRun(OWNER_INBOX_ID, Date.now(), 1)).toBeUndefined()
  expect(runtime.store.listDocs('ticket')).toEqual([])
  expect(runtime.store.inboxEventState(OWNER_INBOX_ID, key)).toBe('failed')
  const independent = { ...key, source: 'independent' }
  runtime.store.appendInboxEvent({ inboxId: OWNER_INBOX_ID, ...independent, payload: '{}', readyAt: Date.now() })
  expect(runtime.store.inboxEventState(OWNER_INBOX_ID, independent)).toBe('queued')
})

test('a claimed trigger cancelled while ingress awaits cannot create a Ticket or model turn', async () => {
  const home = homeDir(); const model = new MockModel(); const runtime = Runtime.create({ home, model, env: {} }); runtimes.push(runtime)
  const completion = vi.spyOn(model, 'complete')
  const trigger = triggerFor('claimed', '1ab9061f-40c3-4be7-b52c-ea4c18eaf166', 'Do not run after claim')
  const key = { source: 'cli', sourceEventId: trigger.id }
  let claimed = false; let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const ingest = runtime.ingestAsync.bind(runtime)
  vi.spyOn(runtime, 'ingestAsync').mockImplementation(async (trigger, eventId) => { claimed = true; await gate; return ingest(trigger, eventId) })
  runtime.acceptInboxTrigger(trigger)
  runtime.start({ inbox: true, assessPending: false, memoryOnExit: true })
  const drain = runtime.drainInbox()
  await eventually(() => claimed)
  expect(runtime.cancelInboxTrigger(key)).toMatchObject({ cancelledBeforeAdmission: true, uncertainEffects: false })
  release(); await drain
  expect(completion).not.toHaveBeenCalled()
  expect(runtime.store.listDocs('ticket')).toEqual([])
  expect(runtime.store.getDoc('trigger', trigger.id)).toBeUndefined()
  expect(runtime.store.inboxEventState(OWNER_INBOX_ID, key)).toBe('failed')
})

test('cancellation after ingress clears only its pending trigger before deferred Ticket creation', async () => {
  const home = homeDir(); const model = new MockModel(); const runtime = Runtime.create({ home, model, env: {} }); runtimes.push(runtime)
  const completion = vi.spyOn(model, 'complete')
  const trigger = triggerFor('between', '2ab9061f-40c3-4be7-b52c-ea4c18eaf166', 'Cancel before evaluation')
  const key = { source: 'cli', sourceEventId: trigger.id }
  const ingest = runtime.ingest.bind(runtime)
  vi.spyOn(runtime, 'ingest').mockImplementation((incoming, eventId) => { const result = ingest(incoming, eventId); runtime.cancelInboxTrigger(key); return result })
  expect(await runtime.submitInboxTrigger(trigger)).toBe('failed')
  runtime.flushEvals(); await runtime.assessmentsSettled()
  expect(runtime.store.listDocs('ticket')).toEqual([])
  expect(runtime.store.getDoc<Thread>('thread', 'cli:desktop-between')?.pending ?? []).toEqual([])
  expect(completion).not.toHaveBeenCalled()
})

test('cancellation after completion does not mutate its receipt or completed Ticket', async () => {
  const home = homeDir(); const runtime = Runtime.create({ home, model: new MockModel(), env: {} }); runtimes.push(runtime)
  const trigger = triggerFor('finished', '3ab9061f-40c3-4be7-b52c-ea4c18eaf166', 'Complete this task')
  const key = { source: 'cli', sourceEventId: trigger.id }
  expect(await runtime.submitInboxTrigger(trigger)).toBe('stored')
  const before = runtime.store.listDocs<Ticket>('ticket')
  expect(runtime.cancelInboxTrigger(key)).toMatchObject({ alreadyFinished: true, uncertainEffects: false })
  expect(runtime.store.listDocs<Ticket>('ticket')).toEqual(before)
  expect(runtime.store.inboxEventState(OWNER_INBOX_ID, key)).toBe('finished')
  expect(runtime.store.inboxCancellation(OWNER_INBOX_ID, key)).toBeUndefined()
})

test('a cancellation in the claim/recovery gap cannot restore its prior run jobs', () => {
  const store = new Store(homeDir())
  try {
    const key = { source: 'cli', sourceEventId: 'recover-cancel' }
    store.appendInboxEvent({ inboxId: OWNER_INBOX_ID, ...key, payload: '{}', readyAt: 1 })
    const old = store.claimInboxRun(OWNER_INBOX_ID, 1, 1)!
    store.withInboxRun(old.id, () => store.createJob({ sessionId: 'prior-worker', ticketId: 'prior-task', name: 'Must not restore' }))
    store.retryInboxRun(old.id, 2, 2)
    const next = store.claimInboxRun(OWNER_INBOX_ID, 2, 1)!
    store.cancelInboxEvent(OWNER_INBOX_ID, key, 3)
    expect(store.recoverableInboxJobs(next.id)).toEqual([])
    store.finishInboxRun(next.id, 4)
    expect(store.claimInboxRun(OWNER_INBOX_ID, 5, 1)).toBeUndefined()
  } finally { store.close() }
})

test('a finished inbox receipt may still own a pending approval Task that needs exact cancellation', () => {
  const home = homeDir(); const runtime = Runtime.create({ home, model: new MockModel(), env: {} }); runtimes.push(runtime)
  const trigger = triggerFor('approval-pending', '4ab9061f-40c3-4be7-b52c-ea4c18eaf166', 'Await permission')
  const key = { source: 'cli', sourceEventId: trigger.id }
  runtime.acceptInboxTrigger(trigger)
  const run = runtime.store.claimInboxRun(OWNER_INBOX_ID, Date.now(), 1)!
  runtime.store.putDoc('inbox_trigger_identity', JSON.stringify(['cli', trigger.id]), { id: trigger.id })
  runtime.store.putDoc('trigger', trigger.id, trigger)
  runtime.store.putDoc('ticket', 'approval-owned-task', { id: 'approval-owned-task', originTriggerId: trigger.id, inputs: [], channels: [trigger.channel], assignments: [], speculative: false, title: 'Await permission', collab: { approvals: [{ id: 'pending', status: 'pending' }] } })
  runtime.store.finishInboxRun(run.id, Date.now())
  expect(runtime.cancelInboxTrigger(key)).toMatchObject({ alreadyFinished: false, uncertainEffects: true, taskIds: ['approval-owned-task'] })
  expect(runtime.store.getDoc<Ticket>('ticket', 'approval-owned-task')?.ended?.outcome).toBe('stopped')
  expect(runtime.store.inboxEventState(OWNER_INBOX_ID, key)).toBe('finished')
})
