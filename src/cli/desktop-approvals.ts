import { approvalActionId, MAX_APPROVAL_NOTE_CHARS, sanitizeApprovalText } from '../core/collab.ts'
import type { Runtime } from '../runtime.ts'
import type { Ticket } from '../shared/types.ts'
import { approvalInboxEventKey, OWNER_INBOX_ID, type Store } from '../store/sqlite.ts'

type ApprovalErrorCode =
  | 'invalid_request' | 'approval_not_found' | 'approval_stale'
  | 'approval_paused' | 'approval_already_decided' | 'request_failed'

class ApprovalRequestError extends Error {
  constructor(readonly code: ApprovalErrorCode, message: string) {
    super(message)
  }
}

function belongsToSession(ticket: Ticket | undefined, session: string): ticket is Ticket {
  return Boolean(ticket?.channels?.length && ticket.channels.every(channel =>
    channel.source === 'cli' && channel.thread === session && channel.address?.desktop === '1',
  ))
}

function snapshot(store: Store, session: string) {
  return store.readSnapshot(() => {
    const tickets = store.listDocs<Ticket>('ticket').filter(ticket => belongsToSession(ticket, session))
    const approvals = tickets.flatMap(ticket => {
      if (ticket.ended) return []
      return (ticket.collab?.approvals ?? []).filter(approval => approval.status === 'pending').map(approval => ({
        taskId: ticket.id,
        taskTitle: ticket.title,
        approvalId: approval.id,
        question: approval.reason || approval.action,
        action: approval.action,
        actionId: approvalActionId(approval.action),
        requestedAt: approval.at,
        paused: Boolean(ticket.collab?.paused),
        requiresNote: Boolean(approval.deferredClarification),
      }))
    })
    const continuations = tickets.flatMap(ticket =>
      (ticket.collab?.approvals ?? []).flatMap(approval => {
        if (approval.status === 'pending') return []
        const progress = store.inboxEventProgress(OWNER_INBOX_ID, approvalInboxEventKey(ticket.id, approval.id))
        if (!progress) return []
        return [{
          taskId: ticket.id,
          approvalId: approval.id,
          decision: approval.status,
          state: progress === 'finished' ? 'completed' : progress,
          replies: store.listApprovalContinuationReplies(ticket.id, approval.id, session),
        }]
      }),
    )
    return { approvals, continuations }
  })
}

function validId(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value)
}

/** Handle one request with a single terminal frame, independently of chat turns. */
export async function runDesktopApprovalRequest(
  runtime: Runtime,
  session: string,
  request: Record<string, unknown>,
  emit: (response: object) => void,
): Promise<void> {
  const requestId = validId(request.requestId) ? request.requestId : null
  try {
    if (requestId === null) throw new ApprovalRequestError('invalid_request', 'Invalid request ID.')
    if (request.type === 'approvals.list') {
      const current = snapshot(runtime.store, session)
      const now = Date.now()
      const ready = current.continuations.find(({ taskId, approvalId, state }) =>
        (state === 'queued' || state === 'retrying')
        && runtime.store.inboxEventReady(OWNER_INBOX_ID, approvalInboxEventKey(taskId, approvalId), now))
      // A running record may belong to a process that exited before sealing its Inbox run.
      const continuation = ready ?? current.continuations.find(({ state }) => state === 'running')
      if (continuation) {
        await runtime.continueApproval(continuation.taskId, continuation.approvalId)
      }
      emit({ type: 'approvals.snapshot', requestId, ...(continuation ? snapshot(runtime.store, session) : current) })
      return
    }

    const { taskId, approvalId, actionId, decision, note } = request
    if (!validId(taskId) || !validId(approvalId) || typeof actionId !== 'string'
      || !/^act_[0-9a-f]{16}$/.test(actionId) || (decision !== 'approved' && decision !== 'denied')
      || (note !== undefined && (typeof note !== 'string' || note.length > MAX_APPROVAL_NOTE_CHARS))) {
      throw new ApprovalRequestError('invalid_request', 'Invalid approval decision.')
    }

    const inspect = (ticket: Ticket | undefined) => {
      if (!belongsToSession(ticket, session)) {
        throw new ApprovalRequestError('approval_not_found', 'Approval is unavailable in this conversation.')
      }
      const approval = ticket.collab?.approvals?.find(item => item.id === approvalId)
      if (!approval) throw new ApprovalRequestError('approval_not_found', 'Approval is unavailable in this conversation.')
      if (approvalActionId(approval.action) !== actionId || (approval.actionId && approval.actionId !== actionId)) {
        throw new ApprovalRequestError('approval_stale', 'The approval changed. Refresh the list before deciding.')
      }
      return approval
    }

    let alreadyApplied = false
    let checkedPending = false
    let resumeFailed = false
    try {
      await runtime.decideApproval(taskId, approvalId, decision, note, actionId, ticket => {
        const approval = inspect(ticket)
        if (approval.status === decision && (approval.note ?? '') === sanitizeApprovalText(note ?? '')) {
          alreadyApplied = true
          throw new ApprovalRequestError('approval_already_decided', 'This decision was already applied.')
        }
        if (approval.status !== 'pending') {
          throw new ApprovalRequestError('approval_already_decided', 'An existing decision has different details.')
        }
        if (ticket?.ended) {
          throw new ApprovalRequestError('approval_not_found', 'Approval is unavailable in this conversation.')
        }
        if (ticket?.collab?.paused) {
          throw new ApprovalRequestError('approval_paused', 'Resume the task before deciding its approval.')
        }
        if (approval.deferredClarification && decision === 'approved' && !note?.trim()) {
          throw new ApprovalRequestError('invalid_request', 'An answer is required for this approval.')
        }
        checkedPending = true
      })
    } catch (error) {
      if (!alreadyApplied) {
        if (!checkedPending || error instanceof ApprovalRequestError) throw error
        // Runtime can fail after committing the decision and before finishing its continuation.
        const latest = inspect(runtime.store.getDoc<Ticket>('ticket', taskId))
        if (latest.status !== decision) throw error
        resumeFailed = true
      }
    }

    emit({
      type: 'approval.decided', requestId, taskId, approvalId, decision,
      ...snapshot(runtime.store, session), resumeFailed,
    })
  } catch (error) {
    const failure = error instanceof ApprovalRequestError ? error : undefined
    emit({
      type: 'request.error', requestId,
      code: failure?.code ?? 'request_failed',
      message: failure?.message ?? 'The approval request could not be completed. Refresh the list and try again.',
    })
  }
}
