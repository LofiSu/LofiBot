import type { Runtime } from '../runtime.ts'
import { chatTurn } from '../cli/desktop-chat.ts'
import { listDesktopConversations, readDesktopHistory, runDesktopHistoryPageRequest } from '../cli/desktop-history.ts'
import { runDesktopCancelRequest, runDesktopTasksRequest } from '../cli/desktop-tasks.ts'
import { runDesktopApprovalRequest } from '../cli/desktop-approvals.ts'
import { validateClientRequest, type ClientService } from './protocol.ts'

/** The caller owns the profile Runtime and its lifecycle; hosts never create one. */
export function createClientService({ runtime, home }: { runtime: Runtime; home: string }): ClientService {
  if (!home) throw new Error('A profile home is required.')
  const turns = new Map<string, Promise<void>>()
  return {
    async dispatch(conversationId, value, emit) {
      const request = validateClientRequest(conversationId, value)
      const session = 'desktop-' + conversationId
      const frame = (value: object) => emit({ ...value, version: 1, conversationId, requestId: request.requestId } as Parameters<typeof emit>[0])
      switch (request.type) {
        case 'history.list': frame({ type: 'history', text: readDesktopHistory(runtime.store, session) }); return
        case 'catalog.list': frame({ type: 'catalog', text: listDesktopConversations(runtime.store, conversationId) }); return
        case 'history.page': runDesktopHistoryPageRequest(runtime.store, session, true, request, frame); return
        case 'tasks.list': runDesktopTasksRequest(runtime.store, request, frame); return
        case 'task.cancel': runDesktopCancelRequest(runtime, session, request, frame); return
        case 'approvals.list': case 'approval.decide': await runDesktopApprovalRequest(runtime, session, request, frame); return
        case 'chat.send': {
          const turn = (turns.get(conversationId) ?? Promise.resolve()).catch(() => {}).then(() => chatTurn(runtime, session, request.text.trim(), (type, text, previewId, replyId) => {
            frame({ type, text: type === 'receipt' ? { state: text, history: readDesktopHistory(runtime.store, session) } : text, ...(previewId ? { previewId } : {}), ...(replyId ? { replyId } : {}) })
          }, undefined, undefined, request.requestId))
          turns.set(conversationId, turn)
          try { await turn } finally { if (turns.get(conversationId) === turn) turns.delete(conversationId) }
        }
      }
    },
  }
}
