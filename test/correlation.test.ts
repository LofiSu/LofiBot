import { spawnSync } from 'node:child_process'
import { rmSync } from 'node:fs'
import { afterEach, describe, expect, it } from 'vitest'
import { adapterKeys, HUB_LIMIT, normalizeUrl, relatedTickets, setLink, textKeys } from '../src/core/correlation.ts'
import { Engine } from '../src/core/engine.ts'
import type { Host } from '../src/core/host.ts'
import { Metrics } from '../src/metrics/metrics.ts'
import type { Ticket, Trigger } from '../src/shared/types.ts'
import { Store } from '../src/store/sqlite.ts'
import { tempHome } from './fixtures.ts'

describe('normalizeUrl', () => {
  it.each([
    ['https://www.Example.com/Docs/Page/?utm_source=x&b=2&a=1#section', 'url:example.com/Docs/Page?a=1&b=2'],
    ['http://example.com/a', 'url:example.com/a'], // http and https are the same subject
    ['https://example.com:443/a', 'url:example.com/a'],
    ['https://example.com:8443/a', 'url:example.com:8443/a'],
    ['https://example.com/view?id=7&fbclid=abc', 'url:example.com/view?id=7'],
    // GitHub issues, pull requests and discussions are one subject however they are reached.
    ['https://github.com/LofiSu/LofiBot/pull/285', 'gh:lofisu/lofibot#285'],
    ['https://github.com/LofiSu/LofiBot/pull/285/files#diff-1', 'gh:lofisu/lofibot#285'],
    ['https://github.com/LofiSu/LofiBot/issues/285#issuecomment-9', 'gh:lofisu/lofibot#285'],
    ['https://github.com/lofisu/lofibot/discussions/12', 'gh:lofisu/lofibot#12'],
  ])('%s -> %s', (input, expected) => { expect(normalizeUrl(input)).toBe(expected) })

  it.each([
    ['a bare site is not a subject', 'https://example.com/'],
    ['credentials in the URL', 'https://user:pass@example.com/a'],
    ['a token parameter', 'https://example.com/a?token=abc'],
    ['an access_token parameter', 'https://example.com/a?access_token=abc'],
    ['a signed URL', 'https://bucket.s3.amazonaws.com/f?X-Amz-Signature=abc&id=1'],
    ['an auth code', 'https://example.com/cb?code=abc'],
    ['not http', 'ftp://example.com/a'],
    ['a single-label host', 'http://localhost/a'],
    ['not a URL', 'not a url'],
  ])('rejects %s', (_why, input) => { expect(normalizeUrl(input)).toBeUndefined() })
})

describe('textKeys', () => {
  it('finds links next to Chinese and markdown punctuation without swallowing it', () => {
    expect(textKeys('请看 https://example.com/a/b。还有（https://example.org/x?y=1），以及 [文档](https://docs.example.com/guide/).')).toEqual([
      'url:example.com/a/b', 'url:example.org/x?y=1', 'url:docs.example.com/guide'])
  })
  it('finds owner/repo#N references but not ones that are part of a URL path', () => {
    expect(textKeys('see LofiSu/LofiBot#285 and also lofisu/lofibot#12')).toEqual(['gh:lofisu/lofibot#285', 'gh:lofisu/lofibot#12'])
    expect(textKeys('https://example.com/a/b#12')).toEqual(['url:example.com/a/b'])
  })
  it('reads mail identity headers only when labelled as such', () => {
    const text = 'Message-ID: <CA+x1@mail.example.com>\nIn-Reply-To: <orig-1@mail.example.com>\nReferences: <a@x.com> <b@x.com>\nand a loose <c@x.com> in prose'
    expect(textKeys(text)).toEqual(['mid:ca+x1@mail.example.com', 'mid:orig-1@mail.example.com', 'mid:a@x.com', 'mid:b@x.com'])
  })
  it('finds nothing in plain conversation', () => { expect(textKeys('帮我看看明天的日程，谢谢')).toEqual([]) })
})

describe('adapterKeys', () => {
  it('keeps well-formed kind:value keys, lower-cases the kind only, and drops everything else', () => {
    expect(adapterKeys(['Mail:ABC@x.com', 'workitem:ACME-42', 'wecom:conv_9', 'workitem:ACME-42'])).toEqual(['mail:ABC@x.com', 'workitem:ACME-42', 'wecom:conv_9'])
    expect(adapterKeys(['no-colon', 'has space:x', ':x', 'x:', '1bad:x', 'k:' + 'v'.repeat(201), 42, null, { a: 1 }])).toEqual([])
    expect(adapterKeys('workitem:ACME-42')).toEqual([]) // not an array
    expect(adapterKeys(Array.from({ length: 50 }, (_, index) => `kk:${index}`))).toHaveLength(24)
  })
})

// ---- create-and-link through the real engine ---------------------------------------------------
const homes: string[] = []
afterEach(() => { for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true }) })

function fixture() {
  const home = tempHome(); homes.push(home)
  const store = new Store(home)
  const host: Host = { repo: store, now: () => new Date().toISOString(), metrics: new Metrics(home), log: () => undefined, scope: { admit: () => ({ listened: true, reason: 'test' }) } }
  const engine = new Engine(host)
  let counter = 0
  /** A new explicit request on its own thread, so no live subscription absorbs it. */
  const request = (text: string, extra: Partial<Trigger> = {}): Ticket => {
    counter += 1
    const thread = `topic/${counter}`
    engine.receive({
      id: `trg_${counter}`, source: 'im', threads: [{ source: 'im', id: thread }], actor: { source: 'im', id: 'alex' }, human: true, addressed: 'mention',
      at: new Date().toISOString(), text: `@lofibot ${text}`, channel: { source: 'im', thread }, meta: {}, ...extra,
    })
    engine.evaluateDue()
    const ticket = store.listDocs<Ticket>('ticket').find(item => item.originTriggerId === `trg_${counter}`)
    if (!ticket) throw new Error('no ticket was created')
    return ticket
  }
  const fresh = (id: string) => store.getDoc<Ticket>('ticket', id)!
  return { home, store, request, fresh }
}

describe('create and link', () => {
  it('links a new ticket to an earlier one that shares an issue, whichever way it was written, and never merges them', () => {
    const { store, request, fresh } = fixture()
    const first = request('review https://github.com/LofiSu/LofiBot/pull/285')
    const second = request('follow up on LofiSu/LofiBot#285 please')
    expect(second.id).not.toBe(first.id) // a different ticket: linked, not merged
    expect(relatedTickets(store, second.id)).toEqual([{ id: first.id, title: first.title, state: 'open', via: ['gh:lofisu/lofibot#285'], origin: 'auto' }])
    expect(relatedTickets(store, first.id).map(item => item.id)).toEqual([second.id]) // both directions
    // The new ticket's refs point at the earlier one (ids only reach a Worker; reading it is ACL-checked).
    expect(fresh(second.id).refs?.map(ref => ref.id)).toContain(`ticket:${first.id}`)
    expect(fresh(first.id).refs?.map(ref => ref.id)).not.toContain(`ticket:${second.id}`)
  })

  it('does not link unrelated tickets or tickets whose only overlap is a different issue', () => {
    const { store, request } = fixture()
    const a = request('review https://github.com/LofiSu/LofiBot/pull/285')
    const b = request('review https://github.com/LofiSu/LofiBot/pull/286')
    const c = request('帮我看看明天的日程')
    expect(relatedTickets(store, a.id)).toEqual([])
    expect(relatedTickets(store, b.id)).toEqual([])
    expect(relatedTickets(store, c.id)).toEqual([])
  })

  it('links through adapter keys, ignores malformed ones, and shows the key it matched on', () => {
    const { store, request } = fixture()
    const mail = request('邮件：预算审批', { keys: ['mid:budget-1@mail.example.com', 'not a key'] })
    const reply = request('回复：预算审批', { keys: ['mid:budget-1@mail.example.com', 'wecom:conv_9'] })
    const unrelated = request('另一件事', { keys: ['not a key', 'x:'] })
    expect(relatedTickets(store, reply.id)).toMatchObject([{ id: mail.id, via: ['mid:budget-1@mail.example.com'] }])
    expect(relatedTickets(store, unrelated.id)).toEqual([])
  })

  it('treats a link that many tickets share as a hub and stops linking, and caps links per ticket', () => {
    const { store, request } = fixture()
    const url = 'https://example.com/shared/dashboard'
    const tickets = Array.from({ length: HUB_LIMIT + 3 }, (_, index) => request(`look at ${url} (${index})`))
    expect(relatedTickets(store, tickets[0]!.id).length).toBeGreaterThan(0)
    expect(relatedTickets(store, tickets[HUB_LIMIT]!.id).length).toBeLessThanOrEqual(5) // the cap
    // Once HUB_LIMIT tickets already share the key, a later one is not linked to all of them.
    const last = tickets.at(-1)!
    expect(store.getDoc<Ticket>('ticket', last.id)!.refs?.filter(ref => ref.kind === 'ticket' && ref.id !== `ticket:${last.id}`)).toEqual([])
    expect(relatedTickets(store, last.id).filter(item => tickets.slice(0, 3).some(early => early.id === item.id))).toEqual([])
  })

  it('never stores a URL as a database key and never uses a URL that carries a credential', () => {
    const { store, request } = fixture()
    request('open https://example.com/report/2026')
    const a = request('open https://example.com/private?token=secret-value-1')
    const b = request('open https://example.com/private?token=secret-value-1')
    expect(store.listDocIdsByPrefix('correlation_key', 'url:')).toEqual([])
    expect(store.listDocIdsByPrefix('correlation_key', 'https')).toEqual([])
    expect(JSON.stringify(store.listDocs('correlation_key'))).not.toContain('secret-value')
    expect(store.listDocs('correlation_key').length).toBeGreaterThan(0) // the safe URL was indexed, by hash
    expect(relatedTickets(store, a.id)).toEqual([])
    expect(relatedTickets(store, b.id)).toEqual([])
  })

  it('lets the owner correct links by hand: link, unlink and relink are idempotent and unlinked pairs disappear', () => {
    const { store, request } = fixture()
    const a = request('task one'); const b = request('task two')
    const at = '2026-12-10T00:00:00Z'
    expect(setLink(store, a.id, b.id, true, at)).toBe('linked')
    expect(setLink(store, b.id, a.id, true, at)).toBe('unchanged') // order does not matter
    expect(relatedTickets(store, a.id)).toMatchObject([{ id: b.id, via: ['manual'], origin: 'manual' }])
    expect(setLink(store, a.id, b.id, false, at)).toBe('unlinked')
    expect(setLink(store, a.id, b.id, false, at)).toBe('unchanged')
    expect(relatedTickets(store, a.id)).toEqual([])
    expect(setLink(store, a.id, b.id, true, at)).toBe('linked') // the owner may restore it
    expect(() => setLink(store, a.id, a.id, true, at)).toThrow('itself')
  })

  it('does not let a correlation failure stop a ticket from being created', () => {
    const { store, request } = fixture()
    const original = store.putDoc.bind(store)
    store.putDoc = (kind: string, id: string, value: unknown) => { if (kind === 'correlation_key') throw new Error('index unavailable'); return original(kind, id, value) }
    const ticket = request('review https://example.com/a/b')
    expect(store.getDoc<Ticket>('ticket', ticket.id)).toBeDefined()
    expect(ticket.refs?.some(ref => ref.kind === 'ticket' && ref.id !== `ticket:${ticket.id}`)).toBe(false)
  })
})

describe('lofibot related / link / unlink', () => {
  it('shows relations, corrects them by hand and rejects bad input', () => {
    const { home, store, request } = fixture()
    const a = request('review https://github.com/LofiSu/LofiBot/pull/285')
    const b = request('follow up LofiSu/LofiBot#285')
    const c = request('unrelated chore')
    store.close()
    const run = (...args: string[]) => spawnSync(process.execPath, ['--import', 'tsx', 'src/cli/main.ts', ...args], {
      encoding: 'utf8', env: { PATH: process.env.PATH, HOME: home, LOFIBOT_HOME: home, NODE_NO_WARNINGS: '1' } })
    const shown = run('related', b.id)
    expect(shown.status, shown.stderr).toBe(0)
    expect(shown.stdout).toContain(`${a.id}\topen\tauto\t${a.title}\tvia gh:lofisu/lofibot#285`)
    expect(run('related', c.id).stdout).toContain('no related tickets')
    expect(run('link', a.id, c.id).stdout).toContain(`linked ${a.id} <-> ${c.id}`)
    expect(run('related', c.id).stdout).toContain(`${a.id}\topen\tmanual`)
    expect(run('unlink', a.id, c.id).stdout).toContain('unlinked')
    expect(run('unlink', a.id, c.id).stdout).toContain('unchanged')
    expect(run('related', c.id).stdout).toContain('no related tickets')
    const bad = run('link', a.id)
    expect(bad.status).toBe(1)
    expect(bad.stderr).toContain('usage: lofibot link')
    expect(run('related', 'ticket_nope').stderr).toContain('unknown ticket')
    expect(run('link', a.id, a.id).stderr).toContain('itself')
  }, 60_000)
})
