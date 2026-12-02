import type { ChannelRef, Ticket, Trigger } from '../shared/types.ts'
import type { Store } from '../store/sqlite.ts'

const HISTORY_LIMIT = 100
const CONVERSATION_LIMIT = 100
const TITLE_LIMIT = 80
const DESKTOP_SESSION_PREFIX = 'desktop-'

export interface DesktopConversation {
  id: string
  title: string
  lastAt: string | null
  preview?: string
}

export function validDesktopConversationId(value: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(value)
}

/** Identify the exclusive desktop destination of a ticket. Shared tickets have no desktop scope. */
export function desktopTicketConversation(ticket: Ticket | undefined): string | undefined {
  if (!Array.isArray(ticket?.channels) || !ticket.channels.length) return undefined
  const first = ticket.channels[0]
  if (typeof first?.thread !== 'string' || !first.thread.startsWith(DESKTOP_SESSION_PREFIX)) return undefined
  const conversationId = first.thread.slice(DESKTOP_SESSION_PREFIX.length)
  if (!validDesktopConversationId(conversationId)) return undefined
  return ticket.channels.every(channel =>
    channel?.source === 'cli' && channel.thread === first.thread && channel.address?.desktop === '1',
  ) ? conversationId : undefined
}

function desktopPromptSession(trigger: Trigger): string | undefined {
  const channel = trigger.channel
  if (trigger.source !== 'cli' || !trigger.human
    || channel?.source !== 'cli' || channel.address?.desktop !== '1') return undefined
  const session = channel.thread
  return trigger.threads.some(thread => thread.source === 'cli' && thread.id === session)
    ? session
    : undefined
}

function titleFromPrompt(text: string): string {
  const title = text.replace(/\s+/gu, ' ').trim()
  const characters = Array.from(title)
  return characters.length > TITLE_LIMIT
    ? characters.slice(0, TITLE_LIMIT - 1).join('') + '…'
    : title || 'New conversation'
}

/** List the newest desktop conversations without loading message bodies from spills. */
export function listAllDesktopConversations(store: Store, currentId: string): DesktopConversation[] {
  const prompts = new Map<string, { first: Trigger; latest: Trigger }>()
  for (const trigger of store.listDocs<Trigger>('trigger')) {
    const session = desktopPromptSession(trigger)
    if (!session?.startsWith(DESKTOP_SESSION_PREFIX)) continue
    const id = session.slice(DESKTOP_SESSION_PREFIX.length)
    if (!validDesktopConversationId(id)) continue

    const summary = prompts.get(id)
    if (!summary) {
      prompts.set(id, { first: trigger, latest: trigger })
      continue
    }
    if (trigger.at < summary.first.at) summary.first = trigger
    if (trigger.at > summary.latest.at) summary.latest = trigger
  }

  const conversations: DesktopConversation[] = [...prompts].map(([id, { first, latest }]) => ({
    id, title: titleFromPrompt(first.text), lastAt: latest.at,
    preview: Array.from(latest.text.replace(/\s+/g, ' ').trim()).slice(0, 100).join(''),
  })).sort((left, right) => {
    if (left.lastAt !== right.lastAt) return left.lastAt < right.lastAt ? 1 : -1
    if (left.id === right.id) return 0
    return left.id < right.id ? -1 : 1
  })

  if (!conversations.some(conversation => conversation.id === currentId)) {
    conversations.push({ id: currentId, title: 'New conversation', lastAt: null })
  }
  return conversations
}

/** UI catalog remains capped; identity bootstrap uses the complete enumeration. */
export function listDesktopConversations(store: Store, currentId: string): DesktopConversation[] {
  const conversations = listAllDesktopConversations(store, currentId)
  const recent = conversations.slice(0, CONVERSATION_LIMIT)
  if (recent.some(conversation => conversation.id === currentId)) return recent
  return [...recent.slice(0, CONVERSATION_LIMIT - 1), conversations.find(conversation => conversation.id === currentId)!]
}

export interface DesktopHistoryEntry {
  id: string
  role: 'user' | 'assistant'
  requestId?: string
  previewId?: string
  text: string
  at: string
}

interface DesktopHistoryPage {
  entries: DesktopHistoryEntry[]
  hasMore: boolean
  before: string | null
}

interface HistoryRow extends DesktopHistoryEntry {
  trigger?: Trigger
}

function resolveHistoryText(store: Store, row: HistoryRow): DesktopHistoryEntry {
  const { trigger, ...entry } = row
  const requestId = trigger?.channel?.address?.desktopRequestId
  if (typeof requestId === 'string') entry.requestId = requestId
  const spillId = trigger?.meta.spillId
  if (!trigger || typeof spillId !== 'string') return entry

  const selfRef = (ref: { kind: string; id: string; spillId?: string }): boolean =>
    ref.kind === 'trigger' && ref.id === 'trigger:' + trigger.id && ref.spillId === spillId
  if (trigger.refs?.some(selfRef) && store.getSpillRefs(spillId).some(selfRef)) {
    entry.text = store.getSpill(spillId) ?? entry.text
  }
  return entry
}

function readScopedHistory<T>(store: Store, session: string, select: (entries: HistoryRow[]) => T): T {
  const matchesChannel = (channel: ChannelRef | undefined): boolean =>
    channel?.source === 'cli' && channel.thread === session && channel.address?.desktop === '1'

  return store.readSnapshot(() => {
    const entries: HistoryRow[] = []
    for (const trigger of store.listDocs<Trigger>('trigger')) {
      if (desktopPromptSession(trigger) === session) {
        entries.push({ id: trigger.id, role: 'user', text: trigger.text, at: trigger.at, trigger })
      }
    }

    // Legacy reply rows omit the destination. Require unambiguous ownership
    // for history and also honor any resolved destination saved with a reply.
    const ticketIds = new Set<string>()
    for (const ticket of store.listDocs<Ticket>('ticket')) {
      const cliChannels = ticket.channels?.filter(channel => channel.source === 'cli') ?? []
      if (cliChannels.length && cliChannels.every(matchesChannel)) ticketIds.add(ticket.id)
    }

    if (ticketIds.size) {
      for (const reply of store.listReplies({ desktopThread: session })) {
        if (ticketIds.has(reply.ticketId) && reply.channel === 'cli' && reply.status === 'sent'
          && !/^acknowledgement(?: |$)/.test(reply.purpose)) {
          entries.push({ id: reply.id, role: 'assistant', text: reply.text, at: reply.createdAt, ...(reply.previewId ? { previewId: reply.previewId } : {}) })
        }
      }
    }

    // Stable sorting preserves insertion order within each row stream on timestamp ties.
    return select(entries.sort((left, right) => left.at.localeCompare(right.at)))
  })
}

/** Read the newest entries for the full desktop session ID used by the bridge. */
export function readDesktopHistory(store: Store, session: string): DesktopHistoryEntry[] {
  return readScopedHistory(store, session, rows =>
    rows.slice(-HISTORY_LIMIT).map(row => resolveHistoryText(store, row)),
  )
}

/** Trusted native projection: load complete turns before grouping messages. */
export function readAllDesktopHistory(store: Store, session: string): DesktopHistoryEntry[] {
  return readScopedHistory(store, session, rows => rows.map(row => resolveHistoryText(store, row)))
}

/** The cursor is the first durable entry ID of a page already loaded by the client. */
export function readDesktopHistoryPage(
  store: Store,
  session: string,
  before: string,
): DesktopHistoryPage | undefined {
  return readScopedHistory(store, session, rows => {
    const end = rows.findIndex(row => row.id === before)
    if (end < 0 || rows.some((row, index) => index !== end && row.id === before)) return undefined
    const start = Math.max(0, end - HISTORY_LIMIT)
    const entries = rows.slice(start, end).map(row => resolveHistoryText(store, row))
    const hasMore = start > 0
    return { entries, hasMore, before: hasMore ? entries[0].id : null }
  })
}

export function runDesktopHistoryPageRequest(
  store: Store,
  session: string,
  negotiated: boolean,
  request: Record<string, unknown>,
  emit: (value: object) => void,
): void {
  const id = request.requestId
  const requestId = typeof id === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(id) ? id : null
  const reject = (code: string, message: string) => emit({ type: 'request.error', requestId, code, message })
  const before = request.before
  if (!negotiated || !requestId || typeof before !== 'string' || !before.trim() || before.length > 512) {
    reject('invalid_request', 'Invalid desktop history request.')
    return
  }
  try {
    const page = readDesktopHistoryPage(store, session, before)
    if (!page) {
      reject('history_cursor_invalid', 'History cursor is unavailable in this conversation.')
      return
    }
    emit({ type: 'history.page', requestId, ...page })
  } catch {
    reject('request_failed', 'Could not load desktop history.')
  }
}
