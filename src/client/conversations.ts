import { createHash } from 'node:crypto'
import type { Store } from '../store/sqlite.ts'
import { listAllDesktopConversations, readAllDesktopHistory } from '../cli/desktop-history.ts'
import type { BotTurn } from './registry.ts'
import { clientTurnRequestId } from './identity.ts'

const hash = (text: string) => createHash('sha256').update(text).digest('hex')

/** Existing native sessions keep their exact identity. This adds UI metadata,
 * never copies messages or rewrites receipts/approvals into another store. */
export function ensureConversationProfiles(store: Store): void {
  store.atomic(() => {
    const current = store.listDocs<{ id: string; name: string; conversationId?: string }>('client_bot_profile_v1')
    const names = new Set(current.map(bot => bot.name.toLowerCase()))
    let order = current.length
    for (const conversation of listAllDesktopConversations(store, 'local')) {
      if (current.some(bot => (bot.conversationId ?? `bot-${hash(bot.id).slice(0, 60)}`) === conversation.id)) continue
      const id = 'native-' + hash(conversation.id).slice(0, 48)
      if (store.getDoc('client_bot_profile_v1', id)) throw new Error('Native conversation profile identity conflict.')
      let name = conversation.id === 'local' && conversation.lastAt === null ? 'LofiBot' : ('LofiBot · ' + conversation.title).slice(0, 60)
      if (names.has(name.toLowerCase())) name += ' · ' + hash(conversation.id).slice(0, 8)
      if (names.has(name.toLowerCase())) throw new Error('Native conversation profile name conflict.')
      names.add(name.toLowerCase())
      store.putDoc('client_bot_profile_v1', id, {
        id, version: 1, order: order++, name, purpose: 'Help the owner with tasks.', createdAt: conversation.lastAt ?? new Date().toISOString(),
        avatar: 'initial', avatarBody: null, avatarSeed: 0, conversationId: conversation.id,
        execution: { enabled: true, validation: 'validated', device: 'local', deviceId: null, engine: 'ds-agent', toolScope: 'default' }, approvalGranted: false,
      })
    }
  }, 'immediate')
}

/** Project pre-existing Agent messages without duplicating newly recorded Bot
 * turns. Request receipts tie both projections to one durable submission. */
export function projectConversationTurns(store: Store, botId: string, conversationId: string, recorded: BotTurn[]): BotTurn[] {
  const ownedRequests = new Set(recorded.map(turn => clientTurnRequestId(botId, turn.id)))
  const projected: BotTurn[] = []
  let current: BotTurn | undefined
  let skip = false
  for (const entry of readAllDesktopHistory(store, 'desktop-' + conversationId)) {
    if (entry.role === 'user') {
      skip = Boolean(entry.requestId && ownedRequests.has(entry.requestId))
      current = undefined
      if (skip) continue
      current = { id: 'history-' + hash(entry.id).slice(0, 60), version: 1, order: projected.length, botId,
        prompt: entry.text, status: 'interrupted', reply: null, createdAt: entry.at, finishedAt: null }
      projected.push(current)
    } else if (!skip && current) {
      current.reply = current.reply ? current.reply + '\n\n' + entry.text : entry.text
      current.status = 'completed'
      current.finishedAt = entry.at
    }
  }
  return [...projected, ...recorded].sort((a, b) => (a.createdAt ?? '').localeCompare(b.createdAt ?? '') || a.order - b.order)
}
