import type { ChannelRef, Ticket, Trigger } from '../shared/types.ts'
import type { Store } from '../store/sqlite.ts'

const HISTORY_LIMIT = 100
const CONVERSATION_LIMIT = 100
const TITLE_LIMIT = 80
const PREVIEW_LIMIT = 120
const DESKTOP_SESSION_PREFIX = 'desktop-'

export interface DesktopConversation {
  id: string
  title: string
  lastAt: string | null
  lastAtMs?: number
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

function promptSummary(text: string, limit: number): string {
  const compact = text.replace(/\s+/gu, ' ').trim()
  const characters = Array.from(compact)
  return characters.length > limit ? characters.slice(0, limit - 1).join('') + '…' : compact
}

/** List the newest desktop conversations without loading message bodies from spills. */
export function listDesktopConversations(store: Store, currentId: string): DesktopConversation[] {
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

  const conversations = [...prompts].map(([id, { first, latest }]) => ({
    id, title: promptSummary(first.text, TITLE_LIMIT) || 'New conversation',
    lastAt: latest.at, lastAtMs: Date.parse(latest.at), preview: promptSummary(latest.text, PREVIEW_LIMIT),
  })).sort((left, right) => {
    if (left.lastAt !== right.lastAt) return left.lastAt < right.lastAt ? 1 : -1
    if (left.id === right.id) return 0
    return left.id < right.id ? -1 : 1
  })

  const recent: DesktopConversation[] = conversations.slice(0, CONVERSATION_LIMIT)
  if (!recent.some(conversation => conversation.id === currentId)) {
    const current = conversations.find(conversation => conversation.id === currentId)
      ?? { id: currentId, title: 'New conversation', lastAt: null }
    recent.splice(CONVERSATION_LIMIT - 1)
    recent.push(current)
  }
  const replies = new Map(store.listDesktopReplyPreviews(
    recent.map(entry => DESKTOP_SESSION_PREFIX + entry.id),
  ).map(reply => [reply.thread, reply]))
  return recent.map(entry => {
    const reply = replies.get(DESKTOP_SESSION_PREFIX + entry.id)
    if (!reply || (entry.lastAt && reply.at < entry.lastAt)) return entry
    const preview = promptSummary(reply.text, PREVIEW_LIMIT)
    return preview ? { ...entry, preview } : entry
  })
}

export interface DesktopHistoryEntry {
  id: string
  role: 'user' | 'assistant'
  author?: string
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
  const spillId = trigger?.meta.spillId
  if (!trigger || typeof spillId !== 'string') return entry

  const selfRef = (ref: { kind: string; id: string; spillId?: string }): boolean =>
    ref.kind === 'trigger' && ref.id === 'trigger:' + trigger.id && ref.spillId === spillId
  if (trigger.refs?.some(selfRef) && store.getSpillRefs(spillId).some(selfRef)) {
    entry.text = store.getSpill(spillId) ?? entry.text
  }
  return entry
}

function readScopedHistory<T>(
  store: Store, session: string, select: (entries: HistoryRow[]) => T, botNames?: ReadonlyMap<string, string>,
): T {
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
    const tickets = new Map<string, string | undefined>()
    for (const ticket of store.listDocs<Ticket>('ticket')) {
      const cliChannels = ticket.channels?.filter(channel => channel.source === 'cli') ?? []
      if (cliChannels.length && cliChannels.every(matchesChannel)) {
        const profile = desktopTicketConversation(ticket)
        const member = cliChannels[0]?.address?.desktopBot
        const id = profile?.startsWith('group-')
          ? (cliChannels.every(channel => channel.address?.desktopBot === member) ? member : undefined)
          : profile
        tickets.set(ticket.id, id ? botNames?.get(id) : undefined)
      }
    }

    if (tickets.size) {
      for (const reply of store.listReplies({ desktopThread: session })) {
        if (tickets.has(reply.ticketId) && reply.channel === 'cli' && reply.status === 'sent'
          && !/^acknowledgement(?: |$)/.test(reply.purpose)) {
          const author = tickets.get(reply.ticketId)
          entries.push({ id: reply.id, role: 'assistant', text: reply.text, at: reply.createdAt, ...(author ? { author } : {}) })
        }
      }
    }

    // Stable sorting preserves insertion order within each row stream on timestamp ties.
    return select(entries.sort((left, right) => left.at.localeCompare(right.at)))
  })
}

/** Read the newest entries for the full desktop session ID used by the bridge. */
export function readDesktopHistory(store: Store, session: string, botNames?: ReadonlyMap<string, string>): DesktopHistoryEntry[] {
  return readScopedHistory(store, session, rows => rows.slice(-HISTORY_LIMIT).map(row => resolveHistoryText(store, row)), botNames)
}

/** The cursor is the first durable entry ID of a page already loaded by the client. */
export function readDesktopHistoryPage(
  store: Store,
  session: string,
  before: string,
  botNames?: ReadonlyMap<string, string>,
): DesktopHistoryPage | undefined {
  return readScopedHistory(store, session, rows => {
    const end = rows.findIndex(row => row.id === before)
    if (end < 0 || rows.some((row, index) => index !== end && row.id === before)) return undefined
    const start = Math.max(0, end - HISTORY_LIMIT)
    const entries = rows.slice(start, end).map(row => resolveHistoryText(store, row))
    const hasMore = start > 0
    return { entries, hasMore, before: hasMore ? entries[0].id : null }
  }, botNames)
}

export function runDesktopHistoryPageRequest(
  store: Store,
  session: string,
  negotiated: boolean,
  request: Record<string, unknown>,
  emit: (value: object) => void,
  botNames?: ReadonlyMap<string, string>,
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
    const page = readDesktopHistoryPage(store, session, before, botNames)
    if (!page) {
      reject('history_cursor_invalid', 'History cursor is unavailable in this conversation.')
      return
    }
    emit({ type: 'history.page', requestId, ...page })
  } catch {
    reject('request_failed', 'Could not load desktop history.')
  }
}
