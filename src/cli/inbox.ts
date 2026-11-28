import { readSync } from 'node:fs'
import { setTimeout as wait } from 'node:timers/promises'
import { formatApprovalCard } from '../core/approval-card.ts'
import type { ApprovalDecision } from '../core/collab.ts'
import { ticketStage } from '../core/stage.ts'
import { parseApprovalActionId } from './approval-args.ts'
import {
  consumeLocalInboxOnce,
  enqueueLocalInboxDecision,
  isLocalInboxDecision,
  isLocalInboxTask,
  localInboxApprovalTargets,
  localInboxHandoff,
  localInboxId,
  localInboxTextDigest,
  localInboxTicketIds,
  LOCAL_INBOX_EVENT_ID,
  LOCAL_INBOX_NAMESPACE,
  LOCAL_INBOX_PAYLOAD_LIMIT,
  LOCAL_INBOX_ROUTE,
} from '../harness/inbox-ingress.ts'
import { acquireInboxOwnership, inboxExecutionHome } from '../harness/inbox-ownership.ts'
import { requireLiveModelFromEnv } from '../harness/model.ts'
import { configuredIngressRedactor, Runtime } from '../runtime.ts'
import type { Ticket } from '../shared/types.ts'
import { Store } from '../store/sqlite.ts'

const REQUEST_KEY = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/

function readTask(): string {
  if (process.stdin.isTTY) throw new Error('pipe the task text to inbox submit on stdin')
  const buffer = Buffer.alloc(LOCAL_INBOX_PAYLOAD_LIMIT + 1)
  let length = 0
  while (length < buffer.length) {
    const count = readSync(0, buffer, length, buffer.length - length, null)
    if (count === 0) break
    length += count
  }
  if (length > LOCAL_INBOX_PAYLOAD_LIMIT) throw new Error('inbox task exceeds 16 KiB')
  let text: string
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, length)).trim()
  } catch {
    throw new Error('inbox task must be valid UTF-8')
  }
  if (!text || text.includes('\0')) throw new Error('inbox task must contain nonempty text without NULs')
  return text
}

async function serveInbox(home: string): Promise<void> {
  const model = requireLiveModelFromEnv()
  const owner = acquireInboxOwnership(home)
  const stop = new AbortController()
  const shutdown = (): void => {
    if (stop.signal.aborted) process.exit(1)
    stop.abort()
  }
  process.on('SIGINT', shutdown)
  process.on('SIGTERM', shutdown)
  let store: Store | undefined
  let runtime: Runtime | undefined
  try {
    store = new Store(home)
    runtime = Runtime.create({ home: owner.home, inboxOwnership: owner, model })
    runtime.startInboxConsumer()
    const inboxId = localInboxId(runtime.instanceId)
    console.log('[inbox] consumer ready')
    while (!stop.signal.aborted) {
      const worked = await consumeLocalInboxOnce(store, runtime, owner, inboxId, Date.now())
      await wait(worked ? 0 : 250, undefined, { signal: stop.signal }).catch((error: unknown) => {
        if (!stop.signal.aborted) throw error
      })
    }
  } finally {
    let drained = false
    try {
      await runtime?.finish()
      drained = true
    } catch {
      // Keep the lock until process exit if the Runtime cannot prove that its
      // asynchronous work drained. A successor can recover after OS release.
      console.error('[inbox] shutdown failed while draining private Runtime')
      process.exit(1)
    } finally {
      process.off('SIGINT', shutdown)
      process.off('SIGTERM', shutdown)
      try { store?.close() } finally { if (drained) owner.close() }
    }
  }
}

function inboxDecisionOptions(args: string[]): { actionId: string; ticketId?: string } {
  let ticketId: string | undefined
  const flags = new Set<string>()
  for (let index = 0; index < args.length; index += 2) {
    const flag = args[index]
    const value = args[index + 1]
    if ((flag !== '--ticket' && flag !== '--action-id') || !value || value.startsWith('--') || flags.has(flag)) {
      throw new Error('expected --action-id <id> and optionally --ticket <id>')
    }
    flags.add(flag)
    if (flag === '--ticket') ticketId = value
  }
  const actionId = parseApprovalActionId(args)
  if (!actionId) throw new Error('Inbox approval requires --action-id <id>')
  return { actionId, ...(ticketId ? { ticketId } : {}) }
}

function runInboxApproval(
  home: string, inboxId: string, action: 'approvals' | ApprovalDecision, args: string[],
): void {
  const [eventId, approvalId, ...flags] = args
  if (!eventId || !LOCAL_INBOX_EVENT_ID.test(eventId)) throw new Error('invalid Inbox task event ID')
  if (action === 'approvals' && args.length !== 1) throw new Error('usage: lofibot inbox approvals <event-id>')
  let options: ReturnType<typeof inboxDecisionOptions> | undefined
  if (action !== 'approvals') {
    if (!process.stdin.isTTY || !process.stdout.isTTY) {
      throw new Error('Inbox decisions require an interactive local terminal')
    }
    if (!approvalId) throw new Error('Inbox decision requires an approval ID')
    options = inboxDecisionOptions(flags)
  }
  const store = action === 'approvals' ? Store.openReadOnly(home) : new Store(home)
  try {
    const execution = Store.openReadOnly(inboxExecutionHome(home))
    try {
      if (action === 'approvals') {
        const tickets = localInboxApprovalTargets(store, execution, inboxId, eventId)
        for (const ticket of tickets) {
          for (const approval of ticket.collab?.approvals ?? []) {
            console.log(`Ticket ${ticket.id}
${formatApprovalCard(approval, '  ')}`)
          }
        }
      } else if (approvalId && options) {
        const result = enqueueLocalInboxDecision(store, execution, inboxId, {
          eventId, approvalId, ...options, decision: action,
        }, Date.now())
        console.log(JSON.stringify(result))
        if (result.status === 'conflict') process.exitCode = 1
      }
    } finally {
      execution.close()
    }
  } finally {
    store.close()
  }
}

export async function runInboxCommand(home: string, args: string[]): Promise<void> {
  const [action, value] = args
  if (args.length === 1 && action === 'serve') return serveInbox(home)
  // The local process runs as the state directory's owner. Callers supply no
  // channel, actor, route, or identity fields that could modify later ingress.
  const instanceId = process.env.LOFIBOT_INSTANCE_ID?.trim() || 'local'
  const inboxId = localInboxId(instanceId)
  if (action === 'approvals' || action === 'approve' || action === 'deny' || action === 'dismiss') {
    const decision = action === 'approve' ? 'approved' : action === 'deny' ? 'denied'
      : action === 'dismiss' ? 'dismissed' : 'approvals'
    runInboxApproval(home, inboxId, decision, args.slice(1))
    return
  }
  if (args.length !== 2 || !value || (action !== 'submit' && action !== 'show')) {
    throw new Error('usage: lofibot inbox submit <request-key> < task.txt | lofibot inbox show <event-id> | lofibot inbox serve')
  }

  if (action === 'show') {
    if (!LOCAL_INBOX_EVENT_ID.test(value)) throw new Error('invalid inbox event ID')
    const store = Store.openReadOnly(home)
    try {
      const event = store.inbox.event(value)
      if (!event || (!isLocalInboxTask(event, inboxId) && !isLocalInboxDecision(event, inboxId))) {
        throw new Error('inbox event is unavailable')
      }
      const handoff = localInboxHandoff(store, event.id)
      const ticketStages: { ticketId: string; stage: string }[] = []
      if (handoff?.state === 'waiting') {
        const execution = Store.openReadOnly(inboxExecutionHome(home))
        try {
          const ticketIds = localInboxTicketIds(execution, event.id, handoff.triggerId)
          handoff.ticketIds = [...new Set([...handoff.ticketIds, ...ticketIds])]
          for (const ticketId of handoff.ticketIds) {
            const ticket = execution.getDoc<Ticket>('ticket', ticketId)
            if (ticket) ticketStages.push({ ticketId, stage: ticketStage(ticket) })
          }
        } finally {
          execution.close()
        }
      }
      console.log(JSON.stringify({
        eventId: event.id, state: handoff?.state === 'waiting' ? 'waiting' : event.state,
        attempts: event.attempts, conflictCount: event.conflictCount, runId: event.runId,
        ...(handoff ? { handoff, ticketStages } : {}),
        ...(isLocalInboxDecision(event, inboxId) ? { kind: 'approval-decision' } : {}),
      }))
    } finally {
      store.close()
    }
    return
  }

  if (!REQUEST_KEY.test(value)) throw new Error('invalid inbox request key')
  const input = readTask()
  const redact = configuredIngressRedactor(home, process.env)
  if (redact(value) !== value) throw new Error('inbox request key must be an opaque identifier')
  const text = redact(input)
  if (Buffer.byteLength(text) > LOCAL_INBOX_PAYLOAD_LIMIT) throw new Error('redacted inbox task exceeds 16 KiB')
  const availableAt = Date.now()
  const store = new Store(home)
  try {
    const result = store.atomic(() => {
      const payloadRef = store.putSpill(JSON.stringify({ text, acceptedAt: new Date(availableAt).toISOString() }))
      const accepted = store.inbox.append({
        inboxId, sourceNamespace: LOCAL_INBOX_NAMESPACE, sourceEventId: localInboxTextDigest(value),
        routeKey: LOCAL_INBOX_ROUTE, payloadVersion: 1, payloadDigest: localInboxTextDigest(text), payloadRef,
        availableAt, maxAttempts: 3,
      })
      if (accepted.status !== 'accepted') store.deleteSpill(payloadRef)
      return accepted
    })
    console.log(JSON.stringify(result))
    if (result.status === 'conflict') process.exitCode = 1
  } finally {
    store.close()
  }
}
