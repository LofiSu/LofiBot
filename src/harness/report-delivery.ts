import { createHash } from 'node:crypto'

/** Host-only dispatch metadata, never parsed from model or message text. */
export interface ReportDispatch { deliveryId: string | null }

export interface ReportDelivery {
  id: string
  ticketId: string
  assignmentId: string
  reportKind?: string
  modelResponseId?: string
  text: string
  createdAt: string
  state: 'pending' | 'enqueued' | 'suppressed'
  replyIds?: string[]
  reason?: string
  marketClaimKey?: string
}

export function reportDeliveryId(ticketId: string, assignmentId: string, sessionId: string, modelResponseId: string | undefined, callId: string): string {
  return createHash('sha256').update(JSON.stringify([ticketId, assignmentId, sessionId, modelResponseId ?? null, callId])).digest('hex')
}
