import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import { Store } from '../src/store/sqlite.ts'
import { SessionJournal } from '../src/harness/session.ts'

test('diagnostic JSONL can never replace authoritative SQLite session history', () => {
  const home = mkdtempSync(join(tmpdir(), 'session-authority-'))
  const store = new Store(home), journal = new SessionJournal(join(home, 'sessions'), store, () => {})
  try {
    journal.append('owner', { role: 'user', content: 'database history' })
    writeFileSync(join(home, 'sessions', 'owner.jsonl'), '{"role":"user","content":"different export"}\n')
    expect(journal.history('owner').map(entry => entry.content)).toEqual(['database history'])
    store.close()
    expect(() => journal.history('owner')).toThrow(/open.*store/i)
    const reopened = new Store(home)
    try { expect(new SessionJournal(join(home, 'sessions'), reopened, () => {}).history('owner').map(entry => entry.content)).toEqual(['database history']) }
    finally { reopened.close() }
  } finally { if (store.isOpen) store.close(); rmSync(home, { recursive: true, force: true }) }
})
