import { createHash } from 'node:crypto'
import { ticketRef } from '../memory/graph.ts'
import type { ObjectRef, Ticket, Trigger } from '../shared/types.ts'
import type { Store } from '../store/sqlite.ts'

/**
 * Task aggregation, v1: deterministic correlation keys and "create and link".
 *
 * A new Ticket is never merged into another by these keys (merging stays thread-based:
 * a live subscription on the same thread takes the message). Instead the new Ticket is
 * created as usual and LINKED to earlier Tickets that share a stable identifier with it, so
 * the Router and the Worker see "this is related to ticket_3" and a person can correct it.
 * A wrong link is cheap to undo; a wrong merge loses information.
 *
 * Keys are exact and conservative; no similarity, no model. Sources:
 *  - `Trigger.keys`: set by a channel adapter that knows the real identifier (a mail
 *    Message-ID, a work-item id, a WeCom conversation id). Validated here.
 *  - stable identifiers found in the message text: normalized URLs, `owner/repo#N`, and mail
 *    `Message-ID` / `In-Reply-To` / `References` headers.
 */
export interface TicketLink {
  a: string
  b: string
  /** The shared keys, for audit. Never contains a URL with credentials. */
  via: string[]
  origin: 'auto' | 'manual'
  at: string
  /** Set by `unlink`; kept so an owner correction is auditable and not recreated. */
  removed?: { at: string; by: 'owner' }
}

const MAX_KEYS_PER_TRIGGER = 24
const MAX_LINKS_PER_TICKET = 5
/** A key already shared by this many Tickets is a hub (e.g. the repo's home page), not a signal. */
export const HUB_LIMIT = 8
const INDEX_CAP = 40
const SENSITIVE_PARAM = /token|secret|passw|passcode|credential|signature|auth|session|jwt|apikey|api_key|access_key|^key$|^sig$|^code$/i
const TRACKING_PARAM = /^(utm_[a-z0-9_]+|fbclid|gclid|dclid|msclkid|mc_cid|mc_eid|igshid|ref|ref_src|spm|_hsenc|_hsmi|source)$/i
const KEY_SHAPE = /^[a-z][a-z0-9_-]{1,24}:[^\s]{1,200}$/i // the kind is case-insensitive and lower-cased on the way in

/** Canonical form of a link, or undefined when it is too generic or could carry a credential. */
export function normalizeUrl(raw: string): string | undefined {
  let url: URL
  try { url = new URL(raw) } catch { return undefined }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined
  if (url.username || url.password) return undefined
  for (const name of url.searchParams.keys()) if (SENSITIVE_PARAM.test(name)) return undefined
  const host = url.hostname.toLowerCase().replace(/^www\./, '')
  if (!host.includes('.')) return undefined
  // GitHub issues, pull requests and discussions are one subject however they are reached.
  const gh = /^\/([^/]+)\/([^/]+)\/(?:issues|pull|pulls|discussions)\/(\d{1,9})(?:\/|$)/i.exec(url.pathname)
  if (host === 'github.com' && gh) return `gh:${gh[1]!.toLowerCase()}/${gh[2]!.toLowerCase()}#${gh[3]}`
  const pathname = url.pathname.replace(/\/+$/, '')
  const params = [...url.searchParams.entries()].filter(([name]) => !TRACKING_PARAM.test(name)).sort(([a], [b]) => a.localeCompare(b))
  if (!pathname && !params.length) return undefined // a bare site is not a subject
  const query = params.length ? `?${params.map(([name, value]) => `${name}=${value}`).join('&')}` : ''
  const port = url.port && !((url.protocol === 'https:' && url.port === '443') || (url.protocol === 'http:' && url.port === '80')) ? `:${url.port}` : ''
  return `url:${host}${port}${pathname}${query}`.slice(0, 300)
}

const URL_PATTERN = /https?:\/\/[^\s<>"'`，。；：！？、）】》」”’）]+/gi
const GH_REF = /(?<![\w/.-])([A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9._-]{1,100})#(\d{1,9})\b/g
const MAIL_HEADER = /(?:message-id|in-reply-to|references)\s*:\s*((?:<[^<>\s]+@[^<>\s]+>[\s,]*)+)/gi

/** Stable identifiers in free text. Trailing punctuation is not part of a link. */
export function textKeys(text: string): string[] {
  const keys = new Set<string>()
  for (const match of text.matchAll(URL_PATTERN)) {
    const key = normalizeUrl(match[0].replace(/[.,;:!?)\]}]+$/, ''))
    if (key) keys.add(key)
  }
  for (const match of text.matchAll(GH_REF)) keys.add(`gh:${match[1]!.toLowerCase()}#${match[2]}`)
  for (const match of text.matchAll(MAIL_HEADER)) {
    for (const id of match[1]!.matchAll(/<([^<>\s]+@[^<>\s]+)>/g)) keys.add(`mid:${id[1]!.toLowerCase()}`)
  }
  return [...keys]
}

/** Adapter-supplied keys that are well formed; anything else is dropped, never trusted. */
export function adapterKeys(keys: unknown): string[] {
  if (!Array.isArray(keys)) return []
  return [...new Set(keys.filter((key): key is string => typeof key === 'string' && KEY_SHAPE.test(key)).map(key => {
    const index = key.indexOf(':')
    return key.slice(0, index).toLowerCase() + key.slice(index)
  }))].slice(0, MAX_KEYS_PER_TRIGGER)
}

export function triggerKeys(trigger: Pick<Trigger, 'text' | 'keys'>): string[] {
  return [...new Set([...adapterKeys(trigger.keys), ...textKeys(trigger.text)])].slice(0, MAX_KEYS_PER_TRIGGER)
}

const indexId = (key: string): string => createHash('sha256').update(key).digest('hex').slice(0, 32)
const pairId = (a: string, b: string): string => (a < b ? `${a}|${b}` : `${b}|${a}`)

/**
 * Called once from Ticket creation, inside its transaction. Records the new Ticket's keys,
 * links it to earlier Tickets that share a non-hub key, and returns refs for the new Ticket.
 * The index stores a hash of each key, so a URL is never used as a database key.
 */
export function linkNewTicket(repo: Store, ticket: Ticket, triggers: readonly Pick<Trigger, 'text' | 'keys'>[], at: string): { keys: string[]; refs: ObjectRef[] } {
  const keys = [...new Set(triggers.flatMap(trigger => triggerKeys(trigger)))].slice(0, MAX_KEYS_PER_TRIGGER)
  const related = new Map<string, string[]>()
  for (const key of keys) {
    const id = indexId(key)
    const known = repo.getDoc<string[]>('correlation_key', id) ?? []
    if (known.length <= HUB_LIMIT) {
      for (const other of known) if (other !== ticket.id) related.set(other, [...(related.get(other) ?? []), key])
    }
    repo.putDoc('correlation_key', id, [...known.filter(other => other !== ticket.id), ticket.id].slice(-INDEX_CAP))
  }
  const refs: ObjectRef[] = []
  // Newest candidates first, then a hard cap: a ticket is related to a few things, not everything.
  for (const [other, via] of [...related].reverse().slice(0, MAX_LINKS_PER_TICKET)) {
    const earlier = repo.getDoc<Ticket>('ticket', other)
    if (!earlier) continue
    const id = pairId(ticket.id, other)
    // An owner's `unlink` stands: never silently recreate a removed link.
    if (repo.getDoc<TicketLink>('ticket_link', id)?.removed) continue
    repo.putDoc('ticket_link', id, { a: ticket.id, b: other, via, origin: 'auto', at } satisfies TicketLink)
    refs.push(ticketRef(other, earlier.title))
  }
  return { keys, refs }
}

export interface RelatedTicket { id: string; title: string; state: string; via: string[]; origin: 'auto' | 'manual' }

/** Live links of a ticket, either direction, most recent first. */
export function relatedTickets(repo: Store, ticketId: string): RelatedTicket[] {
  return repo.listDocs<TicketLink>('ticket_link')
    .filter(link => !link.removed && (link.a === ticketId || link.b === ticketId))
    .flatMap(link => {
      const id = link.a === ticketId ? link.b : link.a
      const other = repo.getDoc<Ticket>('ticket', id)
      if (!other) return []
      const state = other.ended ? `ended:${other.ended.outcome}` : 'open'
      return [{ id, title: other.title, state, via: link.via, origin: link.origin, at: link.at }]
    })
    .sort((x, y) => y.at.localeCompare(x.at))
    .map(({ at: _at, ...rest }) => rest)
}

/** Owner correction. Both tickets must exist; idempotent. */
export function setLink(repo: Store, a: string, b: string, on: boolean, at: string): 'linked' | 'unlinked' | 'unchanged' {
  if (a === b) throw new Error('a ticket cannot be linked to itself')
  const id = pairId(a, b)
  const current = repo.getDoc<TicketLink>('ticket_link', id)
  if (on) {
    if (current && !current.removed) return 'unchanged'
    repo.putDoc('ticket_link', id, { a, b, via: ['manual'], origin: 'manual', at } satisfies TicketLink)
    return 'linked'
  }
  if (!current || current.removed) return 'unchanged'
  repo.putDoc('ticket_link', id, { ...current, removed: { at, by: 'owner' } } satisfies TicketLink)
  return 'unlinked'
}

