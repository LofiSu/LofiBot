import { createHash } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { dirname } from 'node:path'
import { cliTrigger } from '../channels/cli.ts'
import { approvalActionId, type ApprovalDecision } from '../core/collab.ts'
import { executionState, ticketStage } from '../core/stage.ts'
import type { Runtime } from '../runtime.ts'
import { UserError } from '../shared/errors.ts'
import type { Disposition, Thread, Ticket, Trigger } from '../shared/types.ts'
import type { InboxEvent, InboxRun } from '../store/inbox.ts'
import type { Store } from '../store/sqlite.ts'
import { inboxExecutionHome, type InboxOwnership } from './inbox-ownership.ts'

export const LOCAL_INBOX_NAMESPACE = 'owner-cli'
export const LOCAL_INBOX_ROUTE = 'cli:local'
const APPROVAL_NAMESPACE = 'owner-cli-approval'
const APPROVAL_ROUTE = 'cli:approval'
const APPROVAL_ID = /^appr_[a-z0-9]+$/
const ACTION_ID = /^act_[a-f0-9]{16}$/
export const LOCAL_INBOX_EVENT_ID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/
const DECISION_PAYLOAD_LIMIT = 1024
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

export function localInboxTaskDigest(text: string, scheduledAt?: string): string {
  return localInboxTextDigest(scheduledAt === undefined ? text : JSON.stringify([text, scheduledAt]))
}

function isCanonicalInstant(value: unknown): value is string {
  return typeof value === 'string' && Number.isFinite(Date.parse(value))
    && new Date(value).toISOString() === value
}

function readLocalInboxTask(store: Store, event: InboxEvent): {
  text: string
  acceptedAt: string
  scheduledAt?: string
} {
  const raw = store.getSpill(event.payloadRef)
  if ((event.payloadVersion !== 1 && event.payloadVersion !== 2)
    || !raw || Buffer.byteLength(raw) > LOCAL_INBOX_PAYLOAD_LIMIT * 6 + 1024) {
    throw new Error('invalid Inbox payload')
  }
  const payload = JSON.parse(raw) as Record<string, unknown> | null
  const text = payload?.text
  const acceptedAt = payload?.acceptedAt
  const scheduledAt = payload?.scheduledAt
  if (typeof text !== 'string' || !text.trim() || text.includes('\0')
    || Buffer.byteLength(text) > LOCAL_INBOX_PAYLOAD_LIMIT || !isCanonicalInstant(acceptedAt)) {
    throw new Error('invalid Inbox payload')
  }
  if (event.payloadVersion === 1) {
    if (scheduledAt !== undefined || localInboxTaskDigest(text) !== event.payloadDigest) {
      throw new Error('invalid Inbox payload')
    }
    return { text, acceptedAt }
  }
  if (!isCanonicalInstant(scheduledAt) || Date.parse(scheduledAt) > event.availableAt
    || localInboxTaskDigest(text, scheduledAt) !== event.payloadDigest) {
    throw new Error('invalid scheduled Inbox payload')
  }
  return { text, acceptedAt, scheduledAt }
}

/** Schedule status preserves the original instant even if retry availability moves. */
export function localInboxScheduleTime(store: Store, event: InboxEvent): string | undefined {
  return event.payloadVersion === 2 ? readLocalInboxTask(store, event).scheduledAt : undefined
}

export function readLocalInboxTrigger(store: Store, event: InboxEvent): Trigger {
  const { text, acceptedAt, scheduledAt } = readLocalInboxTask(store, event)
  const trigger = cliTrigger({ id: localInboxTriggerId(event), text, at: scheduledAt ?? acceptedAt })
  const thread = `inbox/${event.id}`
  return { ...trigger, threads: [{ source: 'cli', id: thread }], channel: { source: 'cli', thread } }
}

type LocalInboxDecision = {
  eventId: string
  approvalId: string
  actionId: string
  decision: ApprovalDecision
  ticketId?: string
}
type BoundDecision = LocalInboxDecision & { ticketId: string }

export function isLocalInboxTask(event: InboxEvent, inboxId: string): boolean {
  return event.inboxId === inboxId && event.sourceNamespace === LOCAL_INBOX_NAMESPACE
    && event.routeKey === LOCAL_INBOX_ROUTE
}

export function isLocalInboxDecision(event: InboxEvent, inboxId: string): boolean {
  return event.inboxId === inboxId && event.sourceNamespace === APPROVAL_NAMESPACE
    && event.routeKey === APPROVAL_ROUTE
}

type InboxExecutionState =
  | 'pending' | 'active' | 'approval' | 'ready' | 'failed' | 'stopped' | 'filtered' | 'unknown'

type InboxObservation = {
  execution: { state: InboxExecutionState; reason?: string }
  handoff?: LocalInboxHandoff
  ticketStages?: { ticketId: string; stage: string }[]
}

function linkedInboxTickets(execution: Store, event: InboxEvent, handoff: LocalInboxHandoff) {
  const expectedTriggerId = localInboxTriggerId(event)
  if (handoff.triggerId !== expectedTriggerId || !Array.isArray(handoff.ticketIds)) return undefined
  const trigger = execution.getDoc<Trigger>('trigger', expectedTriggerId)
  const disposition = execution.getDoc<Disposition>('disposition', expectedTriggerId)
  const threadId = `inbox/${event.id}`
  if (trigger?.id !== expectedTriggerId || trigger.source !== 'cli' || trigger.human !== true
    || !Array.isArray(trigger.threads) || !trigger.threads.some(ref => ref.source === 'cli' && ref.id === threadId)
    || !disposition || !Array.isArray(disposition.fanout)) return undefined
  const filtered = typeof disposition.filtered === 'string' && disposition.filtered.length > 0
  if (handoff.state === 'filtered' && filtered) return { tickets: [], unresolved: false }
  if (handoff.state !== 'waiting' || filtered) return undefined
  const thread = execution.getDoc<Thread>('thread', `cli:${threadId}`)
  if (!thread || !Array.isArray(thread.subscriptions)) return undefined

  // The original handoff and disposition are promises of a link. A thread
  // subscriber is merely a candidate until this exact Trigger appears on it.
  const expected = new Set([...handoff.ticketIds, ...disposition.fanout])
  const candidates = new Set([...expected, ...thread.subscriptions])
  const tickets: Ticket[] = []
  let unresolved = false
  for (const id of candidates) {
    const ticket = execution.getDoc<Ticket>('ticket', id)
    const exact = ticket?.id === id && (ticket.originTriggerId === expectedTriggerId
      || (Array.isArray(ticket.inputs) && ticket.inputs.some(input => input?.triggerId === expectedTriggerId)))
    if (ticket && exact) tickets.push(ticket)
    else if (expected.has(id)) unresolved = true
  }
  return { tickets, unresolved }
}

/** Project execution from the durable handoff and verified Ticket evidence. */
export function observeLocalInboxExecution(
  event: InboxEvent, handoff: LocalInboxHandoff | undefined, execution: Store | undefined,
): InboxObservation {
  if (!handoff) {
    return event.state === 'queued' || event.state === 'running'
      ? { execution: { state: 'pending', reason: 'awaiting-handoff' } }
      : { execution: { state: 'unknown', reason: 'missing-handoff' } }
  }
  const links = execution && linkedInboxTickets(execution, event, handoff)
  if (!links) return { execution: { state: 'unknown', reason: 'unverified-handoff' } }
  const { tickets, unresolved } = links
  const verified = {
    handoff: { triggerId: handoff.triggerId, state: handoff.state, ticketIds: tickets.map(ticket => ticket.id) },
    ticketStages: tickets.map(ticket => ({ ticketId: ticket.id, stage: ticketStage(ticket) })),
  }
  if (handoff.state === 'filtered') return { ...verified, execution: { state: 'filtered' } }
  if (unresolved) return { ...verified, execution: { state: 'unknown', reason: 'unresolved-ticket-link' } }
  if (tickets.length > 1) return { ...verified, execution: { state: 'unknown', reason: 'multiple-linked-tickets' } }
  const ticket = tickets[0]
  if (!ticket) return { ...verified, execution: { state: 'pending', reason: 'awaiting-ticket' } }
  if (ticket.ended) {
    const { outcome } = ticket.ended
    if (outcome === 'ready' || outcome === 'failed' || outcome === 'stopped') {
      return { ...verified, execution: { state: outcome } }
    }
    return { ...verified, execution: { state: 'unknown', reason: 'unrecognized-ticket-outcome' } }
  }
  return {
    ...verified,
    execution: { state: executionState(ticket) === 'awaiting-approval' ? 'approval' : 'active' },
  }
}

export function localInboxApprovalTargets(store: Store, execution: Store, inboxId: string, eventId: string): Ticket[] {
  const event = store.inbox.event(eventId)
  const handoff = event && localInboxHandoff(store, event.id)
  if (!event || !isLocalInboxTask(event, inboxId) || handoff?.state !== 'waiting') {
    throw new UserError('Inbox task handoff is unavailable')
  }
  const links = linkedInboxTickets(execution, event, handoff)
  if (!links) throw new UserError('Inbox task handoff is unavailable')
  return links.tickets
}

function approvalTarget(store: Store, execution: Store, inboxId: string, input: LocalInboxDecision) {
  const targets = localInboxApprovalTargets(store, execution, inboxId, input.eventId)
  if (targets.length > 1 && !input.ticketId) throw new UserError('multiple linked Inbox Tickets; supply --ticket')
  const ticket = input.ticketId ? targets.find(item => item.id === input.ticketId) : targets[0]
  const approval = ticket?.collab?.approvals?.find(item => item.id === input.approvalId)
  if (!ticket || !approval) throw new UserError('Inbox approval not found on a linked Ticket')
  const action = approvalActionId(approval.action)
  if (action !== input.actionId || (approval.actionId && approval.actionId !== action)) {
    throw new UserError('Inbox approval action ID does not match the card')
  }
  return { ticket, approval }
}

function validateDecision(value: unknown): value is LocalInboxDecision {
  if (!value || typeof value !== 'object') return false
  const data = value as Record<string, unknown>
  return typeof data.eventId === 'string' && LOCAL_INBOX_EVENT_ID.test(data.eventId)
    && typeof data.approvalId === 'string' && APPROVAL_ID.test(data.approvalId)
    && typeof data.actionId === 'string' && ACTION_ID.test(data.actionId)
    && (data.decision === 'approved' || data.decision === 'denied' || data.decision === 'dismissed')
    && (data.ticketId === undefined || (typeof data.ticketId === 'string' && /^ticket_[a-z0-9]+$/.test(data.ticketId)))
}

function decisionKey(input: BoundDecision): string {
  return localInboxTextDigest(JSON.stringify([input.eventId, input.ticketId, input.approvalId, input.actionId]))
}

export function enqueueLocalInboxDecision(
  store: Store, execution: Store, inboxId: string, input: LocalInboxDecision, now: number,
) {
  if (!validateDecision(input)) throw new UserError('invalid Inbox approval decision')
  const { ticket, approval } = approvalTarget(store, execution, inboxId, input)
  if (approval.status !== 'pending' && (approval.status !== input.decision || approval.decidedBy !== 'human')) {
    throw new UserError('Inbox approval was already decided')
  }
  const bound: BoundDecision = {
    eventId: input.eventId, ticketId: ticket.id, approvalId: input.approvalId,
    actionId: input.actionId, decision: input.decision,
  }
  const payload = JSON.stringify(bound)
  return store.atomic(() => {
    const payloadRef = store.putSpill(payload)
    const accepted = store.inbox.append({
      inboxId, sourceNamespace: APPROVAL_NAMESPACE, sourceEventId: decisionKey(bound),
      routeKey: APPROVAL_ROUTE, payloadVersion: 1, payloadDigest: localInboxTextDigest(payload),
      payloadRef, availableAt: now, maxAttempts: 3,
    })
    if (accepted.status !== 'accepted') store.deleteSpill(payloadRef)
    return accepted
  })
}

function readDecision(store: Store, event: InboxEvent): BoundDecision {
  const raw = store.getSpill(event.payloadRef)
  if (event.payloadVersion !== 1 || !raw || Buffer.byteLength(raw) > DECISION_PAYLOAD_LIMIT
    || localInboxTextDigest(raw) !== event.payloadDigest) throw new UserError('invalid Inbox decision packet')
  let input: unknown
  try { input = JSON.parse(raw) } catch { throw new UserError('invalid Inbox decision packet') }
  if (!validateDecision(input) || !input.ticketId) throw new UserError('invalid Inbox decision target')
  const bound = { ...input, ticketId: input.ticketId }
  if (decisionKey(bound) !== event.sourceEventId) throw new UserError('invalid Inbox decision identity')
  return bound
}

function verifyDecision(store: Store, execution: Store, event: InboxEvent, decision: BoundDecision) {
  const { ticket, approval } = approvalTarget(store, execution, event.inboxId, decision)
  if (approval.status === decision.decision && approval.decidedBy === 'human') return 'recorded'
  if (approval.status === 'pending' && !ticket.ended && !ticket.collab?.paused) return 'pending'
  return 'rejected'
}

/** The private Runtime owns the approval. Parent Inbox state only records delivery. */
async function consumeDecision(
  store: Store, runtime: Runtime, owner: InboxOwnership,
  run: InboxRun, event: InboxEvent, now: number, interrupted: boolean,
): Promise<boolean> {
  let decision: BoundDecision
  let state: ReturnType<typeof verifyDecision>
  try {
    decision = readDecision(store, event)
    state = verifyDecision(store, runtime.store, event, decision)
  } catch (error) {
    if (!(error instanceof UserError)) throw error
    return store.inbox.finish(run, now, 'failed')
  }
  if (state !== 'pending') return store.inbox.finish(run, now, state === 'recorded' ? 'completed' : 'failed')
  if (interrupted) return store.inbox.recoverAbandoned(run, now)
  try {
    await runtime.decideApproval(
      decision.ticketId, decision.approvalId, decision.decision, undefined, decision.actionId, owner,
    )
  } catch {
    // Commit happens before RESUME. Inspect the authoritative card even if a
    // later turn fails, and never call RESUME again for an already decided card.
  }
  runtime.assertInboxIngressOpen(owner)
  try {
    state = verifyDecision(store, runtime.store, event, decision)
  } catch (error) {
    if (!(error instanceof UserError)) throw error
    return store.inbox.finish(run, now, 'failed')
  }
  if (state === 'pending') return store.inbox.reschedule(run, now, now + 1000, 'approval-not-recorded')
  return store.inbox.finish(run, now, state === 'recorded' ? 'completed' : 'failed')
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
    ticketIds: [],
  }
  handoff.ticketIds = linkedInboxTickets(runtimeStore, event, handoff)?.tickets.map(ticket => ticket.id) ?? []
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
  if (events.length !== 1 || !event
    || (!isLocalInboxTask(event, inboxId) && !isLocalInboxDecision(event, inboxId))) {
    throw new Error('Inbox claim does not contain exactly one supported owner CLI event')
  }
  return event
}

/** One claim per pass. An admitted Trigger records a handoff and remains waiting. */
export async function consumeLocalInboxOnce(
  store: Store, runtime: Runtime, owner: InboxOwnership, inboxId: string, now: number,
): Promise<boolean> {
  runtime.assertInboxIngressOpen(owner)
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
    if (isLocalInboxDecision(event, inboxId)) return consumeDecision(store, runtime, owner, interrupted, event, now, true)
    if (reconcile(store, runtime.store, interrupted, event, now)) return true
    if (!store.inbox.recoverAbandoned(interrupted, now)) return false
  }
  const run = store.inbox.claim(inboxId, now)
  if (!run) return false
  const event = localEvent(run, store, inboxId)
  if (isLocalInboxDecision(event, inboxId)) return consumeDecision(store, runtime, owner, run, event, now, false)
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
    runtime.assertInboxIngressOpen(owner)
    if (reconcile(store, runtime.store, run, event, now)) return true
    if (!store.inbox.reschedule(run, now, now + 1000, 'ingress-error')) {
      throw new Error('could not reschedule failed Inbox intake')
    }
    return true
  }
  runtime.assertInboxIngressOpen(owner)
  if (!reconcile(store, runtime.store, run, event, now)
    && !store.inbox.reschedule(run, now, now + 1000, 'incomplete-ingress')) {
    throw new Error('could not reschedule incomplete Inbox intake')
  }
  return true
}
