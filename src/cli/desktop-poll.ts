import type { Runtime } from '../runtime.ts'
import type { Ticket } from '../shared/types.ts'
import type { Store } from '../store/sqlite.ts'
import { desktopTicketConversation, scopedDesktopReplies } from './desktop-history.ts'

/**
 * Replies already shown to this desktop connection. Deliberately process-local: one bridge
 * process serves exactly one window, and a reconnect starts from the saved history, which
 * already contains every reply stored before it started.
 */
export class DesktopReplyLedger {
  private readonly delivered = new Set<string>()
  mark(id: string): void { this.delivered.add(id) }
  has(id: string): boolean { return this.delivered.has(id) }
  seed(ids: Iterable<string>): void { for (const id of ids) this.delivered.add(id) }
}

/**
 * Start of a desktop connection: everything saved so far is in the history the window loads, so only
 * later replies are the poll's to deliver; and a CLI Worker that finished while the window was closed
 * is reported now, so its result arrives through the poll.
 */
export function openDesktopReplies(runtime: Runtime, session: string): DesktopReplyLedger {
  const ledger = new DesktopReplyLedger()
  ledger.seed(runtime.store.listReplies({ desktopThread: session }).map(reply => reply.id))
  runtime.harness.recoverCliWorkers()
  return ledger
}

function validRequestId(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value)
}

/**
 * `replies.poll`: results that arrived after a turn ended (a background Worker finishing),
 * plus how many of this conversation's tasks are still running so the window knows whether to
 * keep asking. Read-only apart from the ledger; no model call.
 */
export function runDesktopRepliesPoll(
  store: Store,
  session: string,
  conversation: string,
  ledger: DesktopReplyLedger,
  request: Record<string, unknown>,
  emit: (value: object) => void,
): void {
  const requestId = request.requestId
  if (!validRequestId(requestId)) {
    emit({ type: 'request.error', requestId: null, code: 'invalid_request', message: 'Invalid request ID.' })
    return
  }
  try {
    const snapshot = store.readSnapshot(() => {
      const replies = scopedDesktopReplies(store, session).filter(reply => !ledger.has(reply.id))
        .map(reply => ({ id: reply.id, taskId: reply.ticketId, text: reply.text, createdAt: reply.createdAt, purpose: reply.purpose,
          ...(reply.previewId ? { previewId: reply.previewId } : {}) }))
      // Running work of this conversation only. The conversation envelope and silent guesses are not tasks.
      const open = store.listDocs<Ticket>('ticket').filter(ticket => !ticket.ended && !ticket.speculative && !ticket.conversation
        && desktopTicketConversation(ticket) === conversation).length
      return { replies, open }
    })
    emit({ type: 'replies.snapshot', requestId, ...snapshot })
    // Marked only after the frame is written: a failed write must not lose a reply.
    for (const reply of snapshot.replies) ledger.mark(reply.id)
  } catch {
    emit({ type: 'request.error', requestId, code: 'request_failed', message: 'Could not load new replies.' })
  }
}
