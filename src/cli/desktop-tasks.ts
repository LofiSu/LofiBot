import type { Ticket } from '../shared/types.ts'
import type { Store } from '../store/sqlite.ts'
import { desktopTicketConversation } from './desktop-history.ts'

const TASK_LIMIT = 100

/** Task metadata only, from the active Agent profile. Decision authority stays with the conversation bridge. */
export function runDesktopTasksRequest(store: Store, request: Record<string, unknown>, emit: (value: object) => void): void {
  const requestId = request.requestId
  if (typeof requestId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(requestId)) {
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
        return [{ id: ticket.id, conversationId, title: ticket.title, createdAt: ticket.createdAt,
          state, pendingApprovals, outcome: ticket.ended?.outcome ?? null }]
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
