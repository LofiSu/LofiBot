import type { ChannelRef, Ticket, Trigger } from '../shared/types.ts'
import type { Store } from '../store/sqlite.ts'

const HISTORY_LIMIT = 100

export interface DesktopHistoryEntry {
  id: string
  role: 'user' | 'assistant'
  text: string
  at: string
}

/** Read a flat transcript for the full desktop session ID used by the bridge. */
export function readDesktopHistory(store: Store, session: string): DesktopHistoryEntry[] {
  const matchesChannel = (channel: ChannelRef | undefined): boolean =>
    channel?.source === 'cli' && channel.thread === session && channel.address?.desktop === '1'

  return store.readSnapshot(() => {
    const entries: DesktopHistoryEntry[] = []
    for (const trigger of store.listDocs<Trigger>('trigger')) {
      if (trigger.source === 'cli' && trigger.human && matchesChannel(trigger.channel)
        && trigger.threads.some(thread => thread.source === 'cli' && thread.id === session)) {
        const spillId = trigger.meta.spillId
        const selfRef = (ref: { kind: string; id: string; spillId?: string }): boolean =>
          ref.kind === 'trigger' && ref.id === 'trigger:' + trigger.id && ref.spillId === spillId
        const fullText = typeof spillId === 'string' && trigger.refs?.some(selfRef)
          && store.getSpillRefs(spillId).some(selfRef) ? store.getSpill(spillId) : undefined
        entries.push({ id: trigger.id, role: 'user', text: fullText ?? trigger.text, at: trigger.at })
      }
    }

    // CLI reply rows omit the destination. A ticket with multiple CLI
    // destinations cannot establish which conversation received any given reply.
    const ticketIds = new Set<string>()
    for (const ticket of store.listDocs<Ticket>('ticket')) {
      const cliChannels = ticket.channels?.filter(channel => channel.source === 'cli') ?? []
      if (cliChannels.length && cliChannels.every(matchesChannel)) ticketIds.add(ticket.id)
    }

    if (ticketIds.size) {
      for (const reply of store.listReplies()) {
        if (ticketIds.has(reply.ticketId) && reply.channel === 'cli' && reply.status === 'sent'
          && !/^acknowledgement(?: |$)/.test(reply.purpose)) {
          entries.push({ id: reply.id, role: 'assistant', text: reply.text, at: reply.createdAt })
        }
      }
    }

    // Stable sorting preserves insertion order within each row stream on timestamp ties.
    return entries.sort((left, right) => left.at.localeCompare(right.at)).slice(-HISTORY_LIMIT)
  })
}
