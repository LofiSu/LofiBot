import { MAX_APPROVAL_NOTE_CHARS } from '../core/collab.ts'
import { validDesktopConversationId } from '../cli/desktop-history.ts'

/** v1: POST /v1/conversations/:id/requests with a JSON request and bearer token.
 * Responses are NDJSON frames, scoped by conversationId and requestId; EOF ends
 * the request. Chat UUIDs are durable retry identities, shared across hosts.
 * No filesystem paths, workspace roots or native capabilities are accepted.
 */
export const CLIENT_PROTOCOL_VERSION = 1
export const MAX_CLIENT_BODY_BYTES = 262_144
/** Admission failure before a chat turn starts; retry with the SAME UUID.
 * HTTP keeps the NDJSON response and emits request.error/client_overloaded.
 */
export class ClientOverloadError extends Error {
  readonly code = 'client_overloaded'
  readonly retryable = true
  constructor() { super('Client turn capacity reached. Retry the same request later.'); this.name = 'ClientOverloadError' }
}
export type ClientRequest = { version: 1; requestId: string } & (
  | { type: 'chat.send'; text: string }
  | { type: 'history.list' | 'catalog.list' | 'tasks.list' | 'approvals.list' }
  | { type: 'history.page'; before: string }
  | { type: 'task.cancel'; taskId: string }
  | { type: 'approval.decide'; taskId: string; approvalId: string; actionId: string; decision: 'approved' | 'denied'; note?: string }
)
export interface ClientFrame { version: 1; conversationId: string; requestId: string; type: string; [key: string]: unknown }
export type ClientEmit = (frame: ClientFrame) => void
export interface ClientService { close?(): Promise<void>; dispatch(conversationId: string, request: unknown, emit: ClientEmit): Promise<void> }
const id = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value)
export function validateClientRequest(conversationId: string, value: unknown): ClientRequest {
  if (!validDesktopConversationId(conversationId) || !value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid client request.')
  const r = value as Record<string, unknown>
  if (r.version !== 1 || !id(r.requestId)) throw new Error('Invalid protocol version or request ID.')
  let fields: string[] = []
  switch (r.type) {
    case 'chat.send':
      if (typeof r.text !== 'string' || !r.text.trim() || r.text.length > 65536 || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(r.requestId)) throw new Error('Invalid chat message or UUID.')
      fields = ['text']; break
    case 'history.list': case 'catalog.list': case 'tasks.list': case 'approvals.list': break
    case 'history.page':
      if (typeof r.before !== 'string' || !r.before.trim() || r.before.length > 512) throw new Error('Invalid history cursor.')
      fields = ['before']; break
    case 'task.cancel':
      if (!id(r.taskId)) throw new Error('Invalid task ID.')
      fields = ['taskId']; break
    case 'approval.decide':
      if (!id(r.taskId) || !id(r.approvalId) || typeof r.actionId !== 'string' || !/^act_[0-9a-f]{16}$/.test(r.actionId) || !['approved', 'denied'].includes(String(r.decision)) || (r.note !== undefined && (typeof r.note !== 'string' || r.note.length > MAX_APPROVAL_NOTE_CHARS))) throw new Error('Invalid approval decision.')
      fields = ['taskId', 'approvalId', 'actionId', 'decision', 'note']; break
    default: throw new Error('Unknown client command.')
  }
  if (Object.keys(r).some(key => !['version', 'type', 'requestId', ...fields].includes(key))) throw new Error('Unknown request field.')
  return r as ClientRequest
}
