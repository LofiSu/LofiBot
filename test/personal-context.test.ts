import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { runPersonalContextCommand } from '../src/cli/personal-context.ts'
import { ConnectorIndex } from '../src/connectors/index-store.ts'
import { PersonalContext } from '../src/memory/personal-context.ts'
import { Store } from '../src/store/sqlite.ts'

const homes: string[] = []
const redact = (text: string) => text.replaceAll('private-secret', '[redacted]')
const scope = (ownerId: string) => ({ ownerId, principalId: ownerId })

function configureConnectors(home: string, services: string[]): void {
  fs.writeFileSync(path.join(home, 'connector-test-credentials.json'), JSON.stringify({
    clientId: 'fixture-client', clientSecret: 'fixture-secret', refreshToken: 'fixture-refresh',
  }))
  fs.writeFileSync(path.join(home, 'connectors.json'), JSON.stringify({
    enabled: true, google: { services, credentialsFile: 'connector-test-credentials.json' },
  }))
}

function tempHome(): string {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'lofibot-personal-context-'))
  homes.push(home)
  return home
}

afterEach(() => {
  for (const home of homes.splice(0)) fs.rmSync(home, { force: true, recursive: true })
})

it('uses the existing connector index for two source imports and preserves revisions and provenance across store opens', () => {
  const home = tempHome()
  configureConnectors(home, ['gmail', 'calendar'])
  const store = new Store(home)
  const connectors = new ConnectorIndex(store, { redact })
  const initial = {
    service: 'gmail',
    kind: 'message',
    externalId: 'same-id',
    title: 'Contest',
    text: 'Deadline private-secret',
    occurredAt: '2026-11-21T00:00:00Z',
    updatedAt: '2026-11-21T00:00:00Z',
    url: 'https://example.com/deadline',
  } as const
  const { records: [mail, calendar] } = connectors.upsert([
    initial,
    { ...initial, service: 'calendar', kind: 'event', title: 'Contest final' },
  ])
  store.close()
  const cli = (...args: string[]) => runPersonalContextCommand(home, 'owner', redact, args)
  const mailRef = cli('import', mail!.id, 'contest')
  const calendarRef = cli('import', calendar!.id, 'contest')
  expect(mailRef).not.toEqual(calendarRef)
  expect(cli('import', mail!.id, 'contest')).toEqual(mailRef)
  expect(cli('search', 'contest')).toHaveLength(2)
  expect(cli('search', 'private-secret')).toEqual([])
  const updateStore = new Store(home)
  new ConnectorIndex(updateStore, { redact }).upsert([
    { ...initial, text: 'Deadline moved', updatedAt: '2026-11-22T00:00:00Z' },
  ])
  updateStore.close()
  const updated = cli('import', mail!.id, 'contest')
  const { itemId } = mailRef as { itemId: string }
  expect(updated).toEqual({ itemId, revision: 2 })
  expect(cli('show', itemId, '1')).toMatchObject({
    sourceId: 'google:gmail',
    originUri: 'https://example.com/deadline',
    text: 'Contest\nDeadline [redacted]',
    isCurrent: false,
  })
  expect(cli('show', itemId)).toMatchObject({ text: 'Contest\nDeadline moved', isCurrent: true })
  configureConnectors(home, ['calendar'])
  expect(() => cli('import', mail!.id, 'contest')).toThrow(/not authorized/)
  expect(() => cli('show', itemId)).toThrow(/unavailable/)
  expect(cli('search', 'contest')).toHaveLength(1)
  configureConnectors(home, ['gmail', 'calendar'])
  cli('revoke-source', 'google:gmail')
  expect(cli('search', 'contest')).toHaveLength(1)
  expect(() => cli('show', itemId, '1')).toThrow(/unavailable/)
  expect(() => cli('import', mail!.id, 'contest')).toThrow(/revoked/)
})

it('checks owner, attempt, audience, project, exact revisions and revocation before search or read', () => {
  const store = new Store(tempHome())
  let now = '2026-11-20T00:00:00Z'
  try {
    let ownerAuthorized = true
    const context = new PersonalContext(store, redact,
      (ownerId, sourceId) => sourceId === 'notes' && (ownerId !== 'owner' || ownerAuthorized), () => now)
    const draft = {
      sourceId: 'notes', externalKey: 'same-id', sourceVersion: '1',
      observedAt: now, kind: 'note', projectRefs: ['contest'], text: 'Contest rules',
    }
    const first = context.index('owner', draft)!
    const other = context.index('other', draft)!
    const outsideProject = context.index('owner', { ...draft, externalKey: 'other', projectRefs: ['travel'] })!
    expect(other).not.toEqual(first)
    expect(context.search(scope('owner'), 'contest', 10, 'contest')).toEqual([first])
    expect(() => context.read(scope('owner'), other)).toThrow(/unavailable/)
    expect(context.search({ ...scope('owner'), ticketId: 'ticket' }, 'contest')).toEqual([])
    const grantId = context.grant('owner', {
      principalId: 'executor', ticketId: 'ticket', attemptId: 'attempt',
      expiresAt: '2026-11-21T00:00:00Z', allowedRefs: [first],
    })
    const reader = { ownerId: 'owner', principalId: 'executor', ticketId: 'ticket', attemptId: 'attempt', grantId }
    expect(context.search(reader, 'contest')).toEqual([first])
    ownerAuthorized = false
    expect(context.search(reader, 'contest')).toEqual([])
    expect(() => context.read(reader, first)).toThrow(/unavailable/)
    expect(context.index('owner', draft)).toBeUndefined()
    expect(context.search(scope('other'), 'contest')).toEqual([other])
    ownerAuthorized = true
    expect(() => context.read(reader, outsideProject)).toThrow(/unavailable/)
    expect(() => context.read({ ...reader, attemptId: 'wrong' }, first)).toThrow(/unavailable/)
    const newer = context.index('owner', { ...draft, sourceVersion: '2', observedAt: '2026-11-21T00:00:00Z' })!
    context.index('owner', { ...draft, sourceVersion: 'late', observedAt: '2026-11-18T00:00:00Z' })
    expect(context.readCurrent(scope('owner'), first.itemId).revision).toBe(newer.revision)
    expect(context.search(reader, 'contest')).toEqual([])
    expect(context.read(reader, first).text).toBe('Contest rules')
    expect(() => context.read(reader, newer)).toThrow(/unavailable/)
    const revokedGrant = context.grant('owner', {
      principalId: 'executor', ticketId: 'ticket', attemptId: 'attempt',
      expiresAt: '2026-11-21T00:00:00Z', allowedRefs: [newer],
    })
    context.revokeGrant('other', revokedGrant)
    expect(context.search({ ...reader, grantId: revokedGrant }, 'contest')).toEqual([newer])
    context.revokeGrant('owner', revokedGrant)
    expect(context.search({ ...reader, grantId: revokedGrant }, 'contest')).toEqual([])
    now = '2026-11-21T00:00:00Z'
    expect(() => context.read(reader, first)).toThrow(/unavailable/)
    context.revokeSource('owner', 'notes')
    expect(context.search(scope('owner'), 'contest')).toEqual([])
    expect(context.search(scope('other'), 'contest')).toEqual([other])
    expect(context.index('owner', draft)).toBeUndefined()
  } finally {
    store.close()
  }
})
