import { createHash } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { dirname } from 'node:path'
import { cliTrigger } from '../channels/cli.ts'
import type { Runtime } from '../runtime.ts'
import type { Disposition, Thread, Trigger } from '../shared/types.ts'
import type { InboxEvent, InboxRun } from '../store/inbox.ts'
import type { Store } from '../store/sqlite.ts'
import { assertInboxRuntimeOwnership, inboxExecutionHome, type InboxOwnership } from './inbox-ownership.ts'

export const LOCAL_INBOX_NAMESPACE = 'owner-cli'
export const LOCAL_INBOX_ROUTE = 'cli:local'
export const LOCAL_INBOX_PAYLOAD_LIMIT = 16 * 1024
const HANDOFF = 'inbox_handoff'
const ownersConsuming = new WeakSet<InboxOwnership>()

export function localInboxTextDigest(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

export function localInboxId(instanceId: string): string {
  return `cli:${localInboxTextDigest(instanceId)}`
}

export interface LocalInboxHandoff {
  triggerId: string
  state: 'filtered' | 'waiting'
  ticketIds: string[]
}

export function localInboxHandoff(store: Store, eventId: string): LocalInboxHandoff | undefined {
  return store.getDoc<LocalInboxHandoff>(HANDOFF, eventId)
}

export function localInboxTriggerId(event: InboxEvent): string {
  const identity = JSON.stringify([event.inboxId, event.sourceNamespace, event.sourceEventId])
  return `trg_inbox_${localInboxTextDigest(identity)}`
}

export function readLocalInboxTrigger(store: Store, event: InboxEvent): Trigger {
  const raw = store.getSpill(event.payloadRef)
  if (event.payloadVersion !== 1 || !raw || Buffer.byteLength(raw) > LOCAL_INBOX_PAYLOAD_LIMIT * 6 + 1024) {
    throw new Error('invalid Inbox payload')
  }
  const payload = JSON.parse(raw) as Record<string, unknown> | null
  const text = payload?.text
  const at = payload?.acceptedAt
  if (typeof text !== 'string' || !text.trim() || text.includes('\0')
    || Buffer.byteLength(text) > LOCAL_INBOX_PAYLOAD_LIMIT || localInboxTextDigest(text) !== event.payloadDigest
    || typeof at !== 'string' || !Number.isFinite(Date.parse(at)) || new Date(at).toISOString() !== at) {
    throw new Error('invalid Inbox payload')
  }
  const trigger = cliTrigger({ id: localInboxTriggerId(event), text, at })
  const thread = `inbox/${event.id}`
  return { ...trigger, threads: [{ source: 'cli', id: thread }], channel: { source: 'cli', thread } }
}

export function localInboxTicketIds(runtimeStore: Store, eventId: string, triggerId: string): string[] {
  const disposition = runtimeStore.getDoc<Disposition>('disposition', triggerId)
  const thread = runtimeStore.getDoc<Thread>('thread', `cli:inbox/${eventId}`)
  return [...new Set([...(disposition?.fanout ?? []), ...(thread?.subscriptions ?? [])])]
}

function reconcile(
  store: Store, runtimeStore: Store, run: InboxRun, event: InboxEvent, now: number,
): boolean {
  const triggerId = localInboxTriggerId(event)
  const disposition = runtimeStore.getDoc<Disposition>('disposition', triggerId)
  if (!disposition) return false
  const handoff: LocalInboxHandoff = {
    triggerId,
    state: disposition.filtered !== undefined ? 'filtered' : 'waiting',
    ticketIds: localInboxTicketIds(runtimeStore, event.id, triggerId),
  }
  return store.atomic(() => {
    if (!store.inbox.finish(run, now, handoff.state === 'filtered' ? 'completed' : 'waiting')) {
      return false
    }
    store.putDoc(HANDOFF, event.id, handoff)
    return true
  })
}

function localEvent(run: InboxRun, store: Store, inboxId: string): InboxEvent {
  const events = store.inbox.eventsForRun(run.id)
  const event = events[0]
  if (events.length !== 1 || !event || event.inboxId !== inboxId
    || event.sourceNamespace !== LOCAL_INBOX_NAMESPACE || event.routeKey !== LOCAL_INBOX_ROUTE) {
    throw new Error('Inbox claim does not contain exactly one supported owner CLI event')
  }
  return event
}

/** One claim per pass. An admitted Trigger records a handoff and remains waiting. */
export async function consumeLocalInboxOnce(
  store: Store, runtime: Runtime, owner: InboxOwnership, inboxId: string, now: number,
): Promise<boolean> {
  assertInboxRuntimeOwnership(runtime.home, owner)
  if (inboxExecutionHome(realpathSync(dirname(store.path))) !== owner.home) {
    throw new Error('Inbox Store does not belong to the active owner')
  }
  if (localInboxId(runtime.instanceId) !== inboxId) throw new Error('Inbox owner identity does not match Runtime')
  if (ownersConsuming.has(owner)) return false
  ownersConsuming.add(owner)
  try {
    return await consume(store, runtime, owner, inboxId, now)
  } finally {
    ownersConsuming.delete(owner)
  }
}

async function consume(
  store: Store, runtime: Runtime, owner: InboxOwnership, inboxId: string, now: number,
): Promise<boolean> {
  const interrupted = store.inbox.activeRun(inboxId)
  if (interrupted) {
    const event = localEvent(interrupted, store, inboxId)
    if (reconcile(store, runtime.store, interrupted, event, now)) return true
    if (!store.inbox.recoverAbandoned(interrupted, now)) return false
  }
  const run = store.inbox.claim(inboxId, now)
  if (!run) return false
  const event = localEvent(run, store, inboxId)
  let trigger: Trigger
  try {
    trigger = readLocalInboxTrigger(store, event)
  } catch {
    if (!store.inbox.finish(run, now, 'failed')) throw new Error('could not settle invalid Inbox payload')
    return true
  }

  try {
    await runtime.ingestAsync(trigger)
  } catch {
    // Intake can fail after its transaction committed or when a local hook
    // throws. Always reconcile durable evidence before considering replay.
    assertInboxRuntimeOwnership(runtime.home, owner)
    if (reconcile(store, runtime.store, run, event, now)) return true
    if (!store.inbox.reschedule(run, now, now + 1000, 'ingress-error')) {
      throw new Error('could not reschedule failed Inbox intake')
    }
    return true
  }
  assertInboxRuntimeOwnership(runtime.home, owner)
  if (!reconcile(store, runtime.store, run, event, now)
    && !store.inbox.reschedule(run, now, now + 1000, 'incomplete-ingress')) {
    throw new Error('could not reschedule incomplete Inbox intake')
  }
  return true
}
