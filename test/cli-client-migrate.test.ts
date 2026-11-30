import { afterEach, expect, test } from 'vitest'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Store } from '../src/store/sqlite.ts'
import { runClientMigrateCommand } from '../src/cli/client-migrate.ts'
const roots: string[] = []
function cleanup(root: string): void {
  chmodSync(root, 0o700)
  for (const entry of readdirSync(root, { withFileTypes: true })) if (entry.isDirectory()) cleanup(join(root, entry.name))
  rmSync(root, { recursive: true, force: true })
}
afterEach(() => roots.splice(0).forEach(cleanup))
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'cm-')); roots.push(root)
  const source = join(root, 'source'); mkdirSync(join(source, 'desktop-drafts'), { recursive: true })
  writeFileSync(join(source, 'desktop-drafts', Buffer.from('local').toString('hex')), 'generation\nPRIVATE DRAFT secret-token')
  const home = join(root, 'd')
  const backup = join(root, 'backups')
  return { root, source, home, backup }
}
const args = (source: string) => ['desktop', '--source', source, '--source-id', 'old-device']
test('dry-run validates full import without creating destination or persistent backups and never prints content', async () => {
  const { source, home, backup } = fixture()
  const output: unknown[] = []
  const summary = await runClientMigrateCommand(home, args(source), value => output.push(value))
  expect(summary).toMatchObject({ mode: 'dry-run', kind: 'desktop', counts: { client_draft_v1: 1 } })
  expect(existsSync(home)).toBe(false)
  expect(existsSync(backup)).toBe(false)
  expect(JSON.stringify(output)).not.toMatch(/PRIVATE DRAFT|secret-token|generation|sourceFiles|pendingSettings/)
})
test('apply backs up committed destination before import and is durable and idempotent after reopen', async () => {
  const { source, home, backup } = fixture()
  const original = new Store(home); original.putDoc('fixture', 'existing', { safe: true }); original.close()
  const dry = await runClientMigrateCommand(home, args(source), () => {})
  const command = [...args(source), '--apply', '--backup-dir', backup]
  const applied = await runClientMigrateCommand(home, command, () => {})
  expect(applied.snapshotSha256).toBe(dry.snapshotSha256)
  expect(applied.backups?.length).toBeGreaterThan(1)
  const before = new DatabaseSync(applied.backups![0]!.path, { readOnly: true })
  try { expect(before.prepare("SELECT count(*) AS n FROM documents WHERE kind='client_draft_v1'").get()?.n).toBe(0) } finally { before.close() }
  const reopened = new Store(home)
  try {
    expect(reopened.getDoc('fixture', 'existing')).toEqual({ safe: true })
    expect(reopened.listDocs('client_draft_v1')).toHaveLength(1)
  } finally { reopened.close() }
  expect((await runClientMigrateCommand(home, command, () => {})).counts).toEqual(applied.counts)
  writeFileSync(join(source, 'desktop-drafts', Buffer.from('local').toString('hex')), 'generation\nchanged')
  await expect(runClientMigrateCommand(home, command, () => {})).rejects.toThrow('Client migration failed; source validation, snapshot identity, or destination checks did not pass.')
})
test('dry-run checks conflicts against the actual destination without changing its bytes', async () => {
  const { source, home, backup } = fixture()
  await runClientMigrateCommand(home, [...args(source), '--apply', '--backup-dir', backup], () => {})
  const before = readFileSync(join(home, 'lofibot.db'))
  writeFileSync(join(source, 'desktop-drafts', Buffer.from('local').toString('hex')), 'generation\nchanged')
  await expect(runClientMigrateCommand(home, args(source), () => {})).rejects.toThrow(/Client migration failed/)
  expect(readFileSync(join(home, 'lofibot.db'))).toEqual(before)
})
test.each([
  ['desktop', '--source', '/missing', '--source-id', 'id', '--apply'],
  ['desktop', '--source', '/missing', '--source-id', 'id', '--apply', '--dry-run'],
  ['desktop', '--source', '/missing', '--source-id', 'id', '--unknown'],
  ['desktop', '--source', '/missing', '--source', '/duplicate', '--source-id', 'id'],
  ['desktop', '--source', '/missing', '--source-id', '../invalid'],
])('rejects invalid CLI arguments before touching the destination: %j', async (...command) => {
  const { home } = fixture()
  await expect(runClientMigrateCommand(home, command, () => {})).rejects.toThrow()
  expect(existsSync(home)).toBe(false)
})
test('sanitizes invalid JSON errors and leaves destination absent on failed dry-run', async () => {
  const { source, home } = fixture()
  writeFileSync(join(source, 'desktop-settings.json'), '{"secret":"PRIVATE CREDENTIAL" broken')
  await expect(runClientMigrateCommand(home, args(source), () => {})).rejects.toThrow(/^Client migration failed;/)
  expect(existsSync(home)).toBe(false)
  expect(readdirSync(source)).toContain('desktop-drafts')
})

test('apply refuses an existing resident lease without removing it or making backups', async () => {
  const { source, home, backup } = fixture()
  mkdirSync(home)
  writeFileSync(join(home, '.client.sock'), 'occupied')
  await expect(runClientMigrateCommand(home, [...args(source), '--apply', '--backup-dir', backup], () => {})).rejects.toThrow(/Stop the resident backend/)
  expect(readFileSync(join(home, '.client.sock'), 'utf8')).toBe('occupied')
  expect(existsSync(backup)).toBe(false)
  expect(existsSync(join(home, 'lofibot.db'))).toBe(false)
})

test('Bot migration uses the existing importer and disables imported running work and triggers', async () => {
  const { root, home, backup } = fixture()
  const source = join(root, 'bots.db')
  const db = new DatabaseSync(source)
  db.exec(`
    PRAGMA journal_mode=WAL;
    CREATE TABLE bot_profiles(id TEXT, name TEXT, purpose TEXT, device TEXT, engine TEXT, createdAt TEXT, avatar TEXT, avatarBody TEXT, avatarSeed INTEGER, toolScope TEXT);
    CREATE TABLE bot_offers(id TEXT, draft TEXT, status TEXT, botId TEXT, decisionNote TEXT);
    CREATE TABLE bot_devices(id TEXT, label TEXT, alias TEXT);
    CREATE TABLE bot_teams(id TEXT, name TEXT);
    CREATE TABLE bot_team_members(teamId TEXT, botId TEXT, position INTEGER);
    CREATE TABLE bot_team_dispatches(teamId TEXT, id TEXT, prompt TEXT, createdAt TEXT);
    CREATE TABLE bot_dispatch_cancellations(teamId TEXT, id TEXT);
    CREATE TABLE bot_triggers(botId TEXT, prompt TEXT, tokenHash TEXT);
    CREATE TABLE bot_turns(id TEXT, botId TEXT, prompt TEXT, status TEXT, reply TEXT, createdAt TEXT, finishedAt TEXT);
    INSERT INTO bot_profiles VALUES('b','Helper','PRIVATE PURPOSE','local','ds-agent','2020','leaf',NULL,7,'conversation');
    INSERT INTO bot_triggers VALUES('b','PRIVATE TRIGGER','${'a'.repeat(64)}');
    INSERT INTO bot_turns VALUES('t','b','PRIVATE PROMPT','running',NULL,'2021',NULL);
  `)
  try {
    const command = ['bots', '--source', source, '--source-id', 'bot-device']
    const dry = await runClientMigrateCommand(home, command, () => {})
    expect(dry.counts).toMatchObject({ client_bot_profile_v1: 1, client_bot_turn_v1: 1 })
    const applied = await runClientMigrateCommand(home, [...command, '--apply', '--backup-dir', backup], () => {})
    expect(JSON.stringify(applied)).not.toMatch(/PRIVATE|tokenHash|legacyKeys/)
    const store = new Store(home)
    try {
      expect(store.listDocs('client_bot_turn_v1')).toMatchObject([{ status: 'interrupted' }])
      expect(store.listDocs('client_bot_trigger_v1')).toMatchObject([{ enabled: false, revoked: true }])
      expect(store.listDocs('client_bot_profile_v1')).toMatchObject([{ execution: { enabled: false } }])
    } finally { store.close() }
  } finally { db.close() }
})

test('apply owns the resident discovery lease until import output is emitted and releases it afterward', async () => {
  const { source, home, backup } = fixture()
  let held = false
  await runClientMigrateCommand(home, [...args(source), '--apply', '--backup-dir', backup], () => {
    held = existsSync(join(home, '.client.sock'))
  })
  expect(held).toBe(true)
  expect(existsSync(join(home, '.client.sock'))).toBe(false)
})
