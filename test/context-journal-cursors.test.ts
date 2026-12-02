import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { SessionJournal } from '../src/harness/session.ts'
import { Store } from '../src/store/sqlite.ts'

const homes: string[] = []
const stores: Store[] = []
function fixture() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'context-journal-'))
  homes.push(home)
  const store = new Store(home)
  stores.push(store)
  const dir = path.join(home, 'sessions')
  const logs: string[] = []
  return { home, store, dir, logs, journal: new SessionJournal(dir, store, line => logs.push(line)) }
}
afterEach(() => {
  for (const store of stores.splice(0)) if (store.isOpen) store.close()
  for (const home of homes.splice(0)) fs.rmSync(home, { recursive: true, force: true })
})

describe('persistent session journal cursors', () => {
  it('persists unique entry identities and a parent chain across reopen', () => {
    const f = fixture()
    const first = f.journal.append('router', { role: 'user', content: 'Goal' })
    const second = f.journal.append('router', { role: 'assistant', content: 'Working' })
    expect(first).toMatchObject({ id: expect.any(String), parentId: null, sessionId: 'router', timestamp: expect.any(String) })
    expect(second).toMatchObject({ parentId: first.id })
    expect(second.id).not.toBe(first.id)
    f.store.close()
    const reopened = new Store(f.home)
    stores.push(reopened)
    const journal = new SessionJournal(f.dir, reopened, () => {})
    expect(journal.history('router')).toEqual([first, second])
    const third = journal.append('router', { role: 'user', content: 'Continue', id: first.id, sessionId: 'other' })
    expect(third.parentId).toBe(second.id)
    expect(third.id).not.toBe(first.id)
    expect(third.sessionId).toBe('router')
    reopened.close()
    expect(() => journal.history('router')).toThrow(/open.*store/i)
    const authoritative = new Store(f.home)
    stores.push(authoritative)
    expect(new SessionJournal(f.dir, authoritative, () => {}).history('router')).toEqual([first, second, third])
  })

  it('derives stable scoped legacy cursors without modifying original rows', () => {
    const f = fixture()
    const lines = [JSON.stringify({ role: 'user', content: 'Same' }), JSON.stringify({ role: 'assistant', content: 'Same' })]
    for (const session of ['router', 'worker_ticket']) {
      fs.writeFileSync(path.join(f.dir, `${session}.jsonl`), lines.join('\n') + '\n')
      for (const line of lines) f.store.appendMessage(session, 'legacy', line)
    }
    const sqlite = f.journal.history('router')
    const worker = f.journal.history('worker_ticket')
    expect(sqlite.every(entry => typeof entry.id === 'string')).toBe(true)
    expect(sqlite[1]!.parentId).toBe(sqlite[0]!.id)
    expect(sqlite[0]!.id).not.toBe(worker[0]!.id)
    expect(f.store.listMessages('router').map(row => row.body)).toEqual(lines)
    f.store.close()
    expect(() => f.journal.history('router')).toThrow(/open.*store/i)
    const reopened = new Store(f.home)
    stores.push(reopened)
    const journal = new SessionJournal(f.dir, reopened, () => {})
    expect(journal.history('router')).toEqual(sqlite)
    expect(journal.history('worker_ticket')).toEqual(worker)
    expect(reopened.listMessages('router').map(row => row.body)).toEqual(lines)
  })

  it('skips corrupt, duplicate and foreign entries and reports only safe diagnostics', () => {
    const f = fixture()
    const good = JSON.stringify({ id: 'kept', sessionId: 'router', role: 'user', content: 'private-secret' })
    const rows = [good, good, '{private-secret', JSON.stringify({ sessionId: 'worker_other', role: 'user', content: 'private-secret' }), 'null', '[]']
    for (const row of rows) f.store.appendMessage('router', 'user', row)
    const entries = f.journal.history('router')
    expect(entries).toHaveLength(1)
    expect(entries[0]!.id).toBe('kept')
    expect(f.logs.filter(line => line.includes('invalid'))).toHaveLength(5)
    expect(f.logs.join('\n')).not.toContain('private-secret')
    const next = f.journal.append('router', { role: 'user', content: 'next' })
    expect(next.parentId).toBe('kept')
  })

  it('keeps legacy IDs stable after later appends and preserves event payloads', () => {
    const f = fixture()
    const raw = JSON.stringify({ t: '2026-12-01T00:00:00.000Z', role: 'user', content: 'old' })
    f.store.appendMessage('router', 'user', raw)
    fs.writeFileSync(path.join(f.dir, 'router.jsonl'), raw + '\n')
    const before = f.journal.history('router')[0]!
    const entry = f.journal.append('router', { kind: 'compaction', compaction: { firstKeptEntryId: before.id } })
    expect(entry.parentId).toBe(before.id)
    expect(f.journal.history('router')[0]).toEqual(before)
    expect(f.journal.history('router')[1]!.compaction).toEqual({ firstKeptEntryId: before.id })
    expect(fs.readFileSync(path.join(f.dir, 'router.jsonl'), 'utf8').startsWith(raw + '\n')).toBe(true)
  })
})

it('ignores foreign or malformed tails when choosing the append parent', () => {
  const f = fixture()
  const good = f.journal.append('s', { role: 'user', content: 'goal' })
  f.store.appendMessage('s', 'user', JSON.stringify({ id: 'foreign', sessionId: 'other' }))
  f.store.appendMessage('s', 'user', JSON.stringify({ id: 'malformed', parentId: 42 }))
  expect(f.journal.append('s', { role: 'assistant', content: 'reply' }).parentId).toBe(good.id)
})
it('exposes raw originals without synthetic interrupted evidence', () => {
  const f = fixture()
  const original = f.journal.append('s', { role: 'assistant', content: '', toolCalls: [{ id: 'call', name: 'read', args: {} }] })
  expect(f.journal.history('s').some(e => e.kind === 'context.interrupted')).toBe(true)
  expect(f.journal.history('s', { raw: true })).toEqual([original])
})
