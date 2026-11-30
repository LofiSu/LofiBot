import { isAbsolute } from 'node:path'
import type { Runtime } from '../runtime.ts'
import type { Ticket, Trigger } from '../shared/types.ts'
import type { Store } from '../store/sqlite.ts'
import { desktopTicketConversation } from './desktop-history.ts'

const TASK_LIMIT = 100

function validRequestId(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value)
}

/** Task metadata only, from the active Agent profile. Decision authority stays with the conversation bridge. */
export function runDesktopTasksRequest(store: Store, request: Record<string, unknown>, emit: (value: object) => void): void {
  const requestId = request.requestId
  if (!validRequestId(requestId)) {
    emit({ type: 'request.error', requestId: null, code: 'invalid_request', message: 'Invalid request ID.' })
    return
  }
  try {
    const snapshot = store.readSnapshot(() => {
      const tasks = store.listDocs<Ticket>('ticket').flatMap(ticket => {
        const conversationId = desktopTicketConversation(ticket)
        // Speculative and silent tickets have not been delivered to the owner.
        if (!conversationId || ticket.speculative || ticket.ended?.silent) return []
        const pendingApprovals = ticket.ended
          ? 0
          : (ticket.collab?.approvals ?? []).filter(approval => approval.status === 'pending').length
        const assignment = ticket.assignments.at(-1)
        const state = ticket.ended ? 'finished'
          : pendingApprovals ? 'approval'
          : ticket.collab?.paused ? 'paused'
          : assignment?.state === 'running' ? 'running' : 'queued'
        const origin = ticket.originTriggerId
          ? store.getDoc<Trigger>('trigger', ticket.originTriggerId)?.channel
          : undefined
        const clientRequestId = origin?.address?.desktopRequestId
        const botRequest = typeof clientRequestId === 'string' && origin?.source === 'cli'
          ? store.getDoc<{ botId: string; turnId: string }>('client_bot_request_v1', JSON.stringify([origin.thread, clientRequestId])) : undefined
        const botTurn = botRequest ? store.getDoc<{ botId: string; prompt: string }>('client_bot_turn_v1', botRequest.turnId) : undefined
        const title = botTurn?.botId === botRequest?.botId && typeof botTurn?.prompt === 'string'
          ? botTurn.prompt.replace(/\s+/gu, ' ').trim().slice(0, 160) : ticket.title
        const root = origin?.address?.workspaceRoot
        const workspaceProject = origin?.source === 'cli' && origin.thread === 'desktop-' + conversationId
          && origin.address?.desktop === '1' && typeof root === 'string' && isAbsolute(root)
          ? root
          : undefined
        return [{ id: ticket.id, conversationId, title, createdAt: ticket.createdAt,
          state, pendingApprovals, outcome: ticket.ended?.outcome ?? null,
          ...(workspaceProject ? { workspaceProject } : {}) }]
      })
      tasks.sort((a, b) => Number(a.state === 'finished') - Number(b.state === 'finished')
        || b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id))
      return { tasks: tasks.slice(0, TASK_LIMIT), hasMore: tasks.length > TASK_LIMIT }
    })
    emit({ type: 'tasks.snapshot', requestId, ...snapshot })
  } catch {
    emit({ type: 'request.error', requestId, code: 'request_failed', message: 'Could not load desktop tasks.' })
  }
}

/** Only the active conversation can cancel its own task. No model call is required. */
export function runDesktopCancelRequest(
  runtime: Runtime,
  session: string,
  request: Record<string, unknown>,
  emit: (value: object) => void,
): void {
  const requestId = validRequestId(request.requestId) ? request.requestId : null
  const taskId = request.taskId
  const reject = (code: string, message: string) => emit({ type: 'request.error', requestId, code, message })
  if (!requestId || !validRequestId(taskId)) {
    reject('invalid_request', 'Invalid desktop cancellation request.')
    return
  }
  try {
    const state = runtime.store.atomic(() => {
      const task = runtime.store.getDoc<Ticket>('ticket', taskId)
      const conversationId = desktopTicketConversation(task)
      if (!task || !conversationId || session !== 'desktop-' + conversationId || task.speculative || task.ended?.silent) {
        return 'not_found'
      }
      if (task.ended) return 'already_finished'
      runtime.engine.stop(taskId, 'Stopped by the desktop owner.', 'human', true)
      return 'stopped'
    }, 'immediate')
    if (state === 'not_found') {
      reject('task_not_found', 'Task is unavailable in this conversation.')
      return
    }
    emit({ type: 'task.cancelled', requestId, taskId, state })
  } catch {
    reject('request_failed', 'Could not stop the desktop task.')
  }
}
