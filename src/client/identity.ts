import { createHash } from 'node:crypto'

/** A custom version-8 UUID: stable across controller replay and backend restarts. */
export function clientTurnRequestId(botId: string, turnId: string): string {
  const digest = createHash('sha256').update(JSON.stringify(['client-bot-turn-v1', botId, turnId])).digest('hex')
  return `${digest.slice(0, 8)}-${digest.slice(8, 12)}-8${digest.slice(13, 16)}-8${digest.slice(17, 20)}-${digest.slice(20, 32)}`
}
