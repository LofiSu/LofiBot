import { afterEach, expect, test } from 'vitest'
import { mkdtempSync, rmSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createHash } from 'node:crypto'
import { Store } from '../src/store/index.ts'
import { importLegacyBots, legacyClientId } from '../src/client/migrate.ts'

const homes: string[] = []
afterEach(() => { for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true }) })
function fixture() {
  const home = mkdtempSync(join(tmpdir(), 'client-import-')); homes.push(home)
  const sourcePath = join(home, 'bots.db')
  const db = new DatabaseSync(sourcePath)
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
    INSERT INTO bot_profiles VALUES('b','Helper','Help','local','ds-agent','2020','leaf',NULL,7,'conversation');
    INSERT INTO bot_teams VALUES('t','Helpers');
    INSERT INTO bot_team_members VALUES('t','b',3);
    INSERT INTO bot_team_dispatches VALUES('t','d','hello','2020');
    INSERT INTO bot_dispatch_cancellations VALUES('t','d');
    INSERT INTO bot_triggers VALUES('b','wake','${'a'.repeat(64)}');
    INSERT INTO bot_turns VALUES('z','b','first','completed','ok','2020','2020');
    INSERT INTO bot_turns VALUES('a','b','second','running',NULL,'2021',NULL);
    INSERT INTO bot_offers VALUES('o','{"name":"untrusted"}','accepted','b','old approval');
    INSERT INTO bot_devices VALUES('remote','Remote','ssh-alias');
  `)
  const store = new Store(join(home, 'destination'))
  return { home, db, store, options: { sourceId: 'old-machine', sourcePath, backupDirectory: join(home, 'backups') } }
}
test('imports normalized records with stable relationships, order and disabled authority from WAL', () => {
  const { db, store, options } = fixture()
  try {
    const before = db.prepare('SELECT * FROM bot_turns').all()
    const report = importLegacyBots(store, options)
    expect(report.mapping).toHaveLength(10)
    const bot = store.getDoc<Record<string, unknown>>('client_bot_profile_v1', legacyClientId(options.sourceId, 'bot_profiles', ['b']))!
    expect(bot).toMatchObject({ name: 'Helper', execution: { enabled: false, validation: 'pending', engine: 'ds-agent' } })
    const turns = store.listDocs<{ status: string; order: number; botId: string }>('client_bot_turn_v1').sort((a,b) => a.order-b.order)
    expect(turns.map(t => t.status)).toEqual(['completed','interrupted'])
    expect(turns.every(t => t.botId === bot.id)).toBe(true)
    expect(store.listDocs('client_bot_trigger_v1')).toMatchObject([{ enabled: false, revoked: true, audit: { tokenHash: 'a'.repeat(64) } }])
    expect(store.listDocs('client_bot_offer_v1')).toMatchObject([{ trusted: false, approvalGranted: false, draft: { name: 'untrusted' } }])
    expect(store.listDocs('client_bot_team_member_v1')).toMatchObject([{ position: 3, botId: bot.id }])
    expect(db.prepare('SELECT * FROM bot_turns').all()).toEqual(before)
    for (const backup of [report.backups.source, report.backups.destination]) {
      expect(createHash('sha256').update(readFileSync(backup.path)).digest('hex')).toBe(backup.sha256)
    }
  } finally { db.close(); store.close() }
})
test('repeat import preserves user edits; changed source fails safely', () => {
  const { db, store, options } = fixture()
  try {
    const first = importLegacyBots(store, options)
    const id = legacyClientId(options.sourceId, 'bot_profiles', ['b'])
    store.putDoc('client_bot_profile_v1', id, { id, name: 'Edited' })
    expect(importLegacyBots(store, options).mapping).toEqual(first.mapping)
    expect(store.getDoc('client_bot_profile_v1', id)).toEqual({ id, name: 'Edited' })
    db.exec("UPDATE bot_profiles SET name='Changed'")
    expect(() => importLegacyBots(store, options)).toThrow(/changed source snapshot/)
    expect(store.getDoc('client_bot_profile_v1', id)).toEqual({ id, name: 'Edited' })
  } finally { db.close(); store.close() }
})
test.each(['UPDATE bot_turns SET botId=\'missing\'', 'UPDATE bot_team_members SET position=\'bad\'', 'UPDATE bot_offers SET draft=\'invalid\'', 'CREATE TABLE bot_unknown(id TEXT)'])('rejects invalid source without partial writes: %s', sql => {
  const { db, store, options } = fixture()
  try {
    db.exec(sql)
    expect(() => importLegacyBots(store, options)).toThrow()
    expect(store.listDocs('client_bot_profile_v1')).toEqual([])
  } finally { db.close(); store.close() }
})
test('does not overwrite destination conflicts or permit unsafe backup paths', () => {
  const { db, store, options } = fixture()
  try {
    const id = legacyClientId(options.sourceId, 'bot_turns', ['a'])
    store.putDoc('client_bot_turn_v1', id, { existing: true })
    expect(() => importLegacyBots(store, options)).toThrow(/conflict/)
    expect(store.listDocs('client_bot_profile_v1')).toEqual([])
    expect(() => importLegacyBots(store, { ...options, backupDirectory: options.sourcePath })).toThrow()
    expect(() => importLegacyBots(store, { ...options, backupDirectory: join(options.sourcePath, '..') })).toThrow()
  } finally { db.close(); store.close() }
})

test('keeps an auditable destination snapshot and rolls back insertion failure', () => {
  const { db, store, options } = fixture()
  try {
    store.putDoc('user_data', 'keep', { note: 'existing' })
    const original = store.putDoc.bind(store)
    store.putDoc = (kind, id, value) => {
      if (kind === 'client_bot_turn_v1') throw new Error('simulated write failure')
      original(kind, id, value)
    }
    expect(() => importLegacyBots(store, options)).toThrow('simulated write failure')
    expect(store.listDocs('client_bot_profile_v1')).toEqual([])
    expect(store.listDocs('client_bot_import_v1')).toEqual([])
    expect(store.getDoc('user_data', 'keep')).toEqual({ note: 'existing' })
    store.putDoc = original
    const report = importLegacyBots(store, options)
    const backup = new DatabaseSync(report.backups.destination.path, { readOnly: true })
    try {
      expect(backup.prepare("SELECT payload FROM documents WHERE kind='user_data'").get()?.payload).toBe('{"note":"existing"}')
      expect(backup.prepare("SELECT count(*) AS n FROM documents WHERE kind='client_bot_profile_v1'").get()?.n).toBe(0)
    } finally { backup.close() }
    const manifest = JSON.parse(readFileSync(report.backups.manifest, 'utf8'))
    expect(manifest.source.sha256).toBe(report.backups.source.sha256)
    expect(JSON.stringify(manifest)).not.toContain('ssh-alias')
    expect(JSON.stringify(manifest)).not.toContain('a'.repeat(64))
  } finally { db.close(); store.close() }
})
test('preserves source bytes and source identity namespaces', () => {
  const { db, store, options } = fixture()
  db.close()
  try {
    const before = readFileSync(options.sourcePath)
    const first = importLegacyBots(store, options)
    const second = importLegacyBots(store, { ...options, sourceId: 'other-machine' })
    expect(readFileSync(options.sourcePath)).toEqual(before)
    expect(first.mapping.every(a => second.mapping.every(b => a.id !== b.id))).toBe(true)
  } finally { store.close() }
})
test('maps remote device references and rejects missing devices', () => {
  const { db, store, options } = fixture()
  try {
    db.exec("UPDATE bot_profiles SET device='missing'")
    expect(() => importLegacyBots(store, options)).toThrow(/missing reference/)
    db.exec("UPDATE bot_profiles SET device='remote'")
    importLegacyBots(store, options)
    expect(store.listDocs('client_bot_profile_v1')).toMatchObject([{ execution: { deviceId: legacyClientId(options.sourceId, 'bot_devices', ['remote']), enabled: false } }])
  } finally { db.close(); store.close() }
})
test('rejects duplicate legacy identities and invalid status', () => {
  const { db, store, options } = fixture()
  try {
    db.exec("INSERT INTO bot_profiles SELECT 'other', upper(name), purpose, device, engine, createdAt, avatar, avatarBody, avatarSeed, toolScope FROM bot_profiles")
    expect(() => importLegacyBots(store, options)).toThrow(/duplicate/)
    db.exec("DELETE FROM bot_profiles WHERE id='other'; UPDATE bot_turns SET status='unknown'")
    expect(() => importLegacyBots(store, options)).toThrow(/invalid turn status/)
    expect(store.listDocs('client_bot_profile_v1')).toEqual([])
  } finally { db.close(); store.close() }
})
