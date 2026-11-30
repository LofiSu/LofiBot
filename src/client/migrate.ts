import { createHash, randomUUID } from 'node:crypto'
import { chmodSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Store } from '../store/index.ts'
import { backupStore } from '../store/backup.ts'

/** Explicit source identity avoids collisions between devices and repeat imports. */
export function legacyClientId(sourceId: string, table: string, keys: string[]): string {
  return `legacy:${createHash('sha256').update(JSON.stringify([sourceId, table, keys])).digest('hex')}`
}
export interface LegacyBotImportOptions {
  sourceId: string
  sourcePath: string
  /** Dedicated private directory, separate from either database directory. */
  backupDirectory: string
}
export interface ClientImportMapping { table: string; legacyKeys: string[]; kind: string; id: string }
export interface ClientImportBackup { path: string; sha256: string }
export interface LegacyBotImportReport {
  version: 1
  sourceId: string
  snapshotSha256: string
  mapping: ClientImportMapping[]
  backups: { source: ClientImportBackup; destination: ClientImportBackup; manifest: string }
}
type Row = Record<string, unknown>
type Spec = { kind: string; keys: string[]; fields: Record<string, 'text' | 'nullable' | 'integer' | 'nullableInteger'> }
const specs: Record<string, Spec> = {
  bot_profiles: { kind: 'client_bot_profile_v1', keys: ['id'], fields: { id: 'text', name: 'text', purpose: 'text', device: 'text', engine: 'text', createdAt: 'text', avatar: 'text', avatarBody: 'nullable', avatarSeed: 'nullableInteger', toolScope: 'text' } },
  bot_devices: { kind: 'client_bot_device_v1', keys: ['id'], fields: { id: 'text', label: 'text', alias: 'text' } },
  bot_teams: { kind: 'client_bot_team_v1', keys: ['id'], fields: { id: 'text', name: 'text' } },
  bot_team_members: { kind: 'client_bot_team_member_v1', keys: ['teamId', 'botId'], fields: { teamId: 'text', botId: 'text', position: 'integer' } },
  bot_team_dispatches: { kind: 'client_bot_dispatch_v1', keys: ['teamId', 'id'], fields: { teamId: 'text', id: 'text', prompt: 'text', createdAt: 'nullable' } },
  bot_dispatch_cancellations: { kind: 'client_bot_dispatch_cancellation_v1', keys: ['teamId', 'id'], fields: { teamId: 'text', id: 'text' } },
  bot_triggers: { kind: 'client_bot_trigger_v1', keys: ['botId'], fields: { botId: 'text', prompt: 'text', tokenHash: 'text' } },
  bot_turns: { kind: 'client_bot_turn_v1', keys: ['id'], fields: { id: 'text', botId: 'text', prompt: 'text', status: 'text', reply: 'nullable', createdAt: 'nullable', finishedAt: 'nullable' } },
  bot_offers: { kind: 'client_bot_offer_v1', keys: ['id'], fields: { id: 'text', draft: 'text', status: 'text', botId: 'nullable', decisionNote: 'nullable' } },
}
const hash = (value: string | Buffer) => createHash('sha256').update(value).digest('hex')
const fail = (message: string): never => { throw new Error(`Legacy Bot import: ${message}`) }
function verify(file: string): ClientImportBackup {
  const db = new DatabaseSync(file, { readOnly: true })
  try {
    const rows = db.prepare('PRAGMA integrity_check').all()
    if (rows.length !== 1 || Object.values(rows[0]!)[0] !== 'ok') fail('snapshot integrity check failed')
  } finally { db.close() }
  chmodSync(file, 0o600)
  return { path: file, sha256: hash(readFileSync(file)) }
}
function readRows(db: DatabaseSync): Record<string, Row[]> {
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'bot_%' ORDER BY name").all().map(row => String(row.name))
  if (tables.length !== Object.keys(specs).length || tables.some(name => !specs[name])) fail('unsupported legacy Bot schema')
  const result: Record<string, Row[]> = {}
  for (const [table, spec] of Object.entries(specs)) {
    const columns = db.prepare(`PRAGMA table_info(${table})`).all().map(row => String(row.name))
    if (Object.keys(spec.fields).some(field => !columns.includes(field)) || columns.some(field => !spec.fields[field])) fail(`unsupported schema in ${table}`)
    result[table] = db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()
    const keys = new Set<string>()
    for (const row of result[table]) {
      for (const [field, type] of Object.entries(spec.fields)) {
        const value = row[field]
        if ((type === 'nullable' || type === 'nullableInteger') && value === null) continue
        if (type === 'integer' || type === 'nullableInteger') {
          if (typeof value !== 'number' || !Number.isSafeInteger(value)) fail(`invalid ${table}.${field}`)
        } else if (typeof value !== 'string') fail(`invalid ${table}.${field}`)
      }
      const key = JSON.stringify(spec.keys.map(field => row[field]))
      if (spec.keys.some(field => row[field] === '') || keys.has(key)) fail(`duplicate or empty key in ${table}`)
      keys.add(key)
    }
  }
  // Mirror legacy NOCASE uniqueness even for sources created without constraints.
  for (const [table, field] of [['bot_profiles', 'name'], ['bot_teams', 'name'], ['bot_devices', 'alias']]) {
    const values = result[table!]!.map(row => String(row[field!]).replace(/[A-Z]/g, letter => letter.toLowerCase()))
    if (new Set(values).size !== values.length) fail(`duplicate identity in ${table}`)
  }
  const running = result.bot_turns!.filter(row => row.status === 'running').map(row => row.botId)
  if (new Set(running).size !== running.length) fail('duplicate running turns')
  return result
}
function normalize(sourceId: string, tables: Record<string, Row[]>): { mapping: ClientImportMapping; value: Row }[] {
  const id = (table: string, ...keys: string[]) => legacyClientId(sourceId, table, keys)
  const has = (table: string, ...keys: unknown[]) => tables[table]!.some(row => specs[table]!.keys.every((key, index) => row[key] === keys[index]))
  const reference = (table: string, ...keys: unknown[]) => {
    if (!has(table, ...keys)) fail(`missing reference to ${table}`)
    return id(table, ...keys as string[])
  }
  const records: { mapping: ClientImportMapping; value: Row }[] = []
  for (const [table, spec] of Object.entries(specs)) {
    tables[table]!.forEach((row, order) => {
      const text = (key: string) => row[key] as string
      const legacyKeys = spec.keys.map(text)
      const mapping = { table, legacyKeys, kind: spec.kind, id: id(table, ...legacyKeys) }
      const common = { id: mapping.id, version: 1, sourceId, legacyKeys, order }
      let fields: Row
      switch (table) {
        case 'bot_profiles':
          if (!['default', 'conversation'].includes(text('toolScope'))) fail('invalid tool scope')
          fields = { name: row.name, purpose: row.purpose, createdAt: row.createdAt, avatar: row.avatar, avatarBody: row.avatarBody, avatarSeed: row.avatarSeed,
            execution: { enabled: false, validation: 'pending', device: row.device, deviceId: row.device === 'local' ? null : reference('bot_devices', row.device), engine: row.engine, toolScope: 'default' }, audit: { legacyToolScope: row.toolScope }, approvalGranted: false }
          break
        case 'bot_devices': fields = { label: row.label, alias: row.alias, enabled: false }; break
        case 'bot_teams': fields = { name: row.name }; break
        case 'bot_team_members':
          if (Number(row.position) < 0) fail('invalid member position')
          fields = { teamId: reference('bot_teams', row.teamId), botId: reference('bot_profiles', row.botId), position: row.position }; break
        case 'bot_team_dispatches': fields = { teamId: reference('bot_teams', row.teamId), prompt: row.prompt, createdAt: row.createdAt, executable: false }; break
        case 'bot_dispatch_cancellations': fields = { teamId: reference('bot_teams', row.teamId), dispatchId: reference('bot_team_dispatches', row.teamId, row.id) }; break
        case 'bot_triggers':
          if (!/^[a-f0-9]{64}$/i.test(text('tokenHash'))) fail('invalid token hash')
          fields = { botId: reference('bot_profiles', row.botId), prompt: row.prompt, enabled: false, revoked: true, audit: { tokenHash: row.tokenHash } }; break
        case 'bot_turns':
          if (!['running', 'completed', 'failed', 'interrupted'].includes(text('status'))) fail('invalid turn status')
          fields = { botId: reference('bot_profiles', row.botId), prompt: row.prompt, status: row.status === 'running' ? 'interrupted' : row.status, reply: row.reply, createdAt: row.createdAt, finishedAt: row.finishedAt, audit: { legacyStatus: row.status } }; break
        case 'bot_offers': {
          if (!['pending', 'accepted', 'declined'].includes(text('status'))) fail('invalid offer status')
          let draft: unknown
          try { draft = JSON.parse(text('draft')) } catch { fail('invalid offer draft JSON') }
          if (!draft || typeof draft !== 'object' || Array.isArray(draft)) fail('invalid offer draft')
          fields = { draft, status: row.status, botId: row.botId === null ? null : reference('bot_profiles', row.botId), decisionNote: row.decisionNote, trusted: false, approvalGranted: false }; break
        }
        default: return fail('unsupported table')
      }
      records.push({ mapping, value: { ...common, ...fields } })
    })
  }
  return records
}

/** No execution, approval, trigger authentication or runtime adapter is activated here.
 * A source identity is permanently tied to its first logical snapshot. Reconcile a
 * changed snapshot explicitly outside this importer; reruns never repair user edits.
 */
export function importLegacyBots(store: Store, options: LegacyBotImportOptions): LegacyBotImportReport {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(options.sourceId)) fail('explicit sourceId is required')
  const sourcePath = realpathSync(options.sourcePath)
  const destinationPath = realpathSync(store.path)
  if (sourcePath === destinationPath || (statSync(sourcePath).dev === statSync(destinationPath).dev && statSync(sourcePath).ino === statSync(destinationPath).ino) || !statSync(sourcePath).isFile()) fail('source must be a separate database')
  const backupDirectory = resolve(options.backupDirectory)
  mkdirSync(backupDirectory, { recursive: true, mode: 0o700 })
  const backupRoot = realpathSync(backupDirectory)
  if ([dirname(sourcePath), dirname(destinationPath)].includes(backupRoot) || [sourcePath, destinationPath].some(file => backupRoot.startsWith(`${file}/`))) fail('backup directory must be separate from live databases')
  chmodSync(backupRoot, 0o700)
  const prefix = randomUUID()
  const sourceBackup = join(backupRoot, `${prefix}-source.db`)
  // VACUUM INTO uses SQLite's consistent read snapshot and includes committed WAL.
  // The source connection cannot write to the original database.
  const source = new DatabaseSync(sourcePath, { readOnly: true })
  try { source.prepare('VACUUM INTO ?').run(sourceBackup) } finally { source.close() }
  const verifiedSource = verify(sourceBackup)
  const snapshot = new DatabaseSync(sourceBackup, { readOnly: true })
  let tables: Record<string, Row[]>
  try { tables = readRows(snapshot) } finally { snapshot.close() }
  const snapshotSha256 = hash(JSON.stringify(tables))
  const records = normalize(options.sourceId, tables)
  const markerId = legacyClientId(options.sourceId, 'import', [])
  return store.atomic(() => {
    const previous = store.getDoc<LegacyBotImportReport>('client_bot_import_v1', markerId)
    if (previous) {
      if (previous.snapshotSha256 !== snapshotSha256) fail('changed source snapshot requires explicit reconciliation')
      return previous
    }
    for (const { mapping } of records) {
      if (store.getDoc(mapping.kind, mapping.id) !== undefined) fail(`destination conflict in ${mapping.kind}`)
    }
    // Hold the destination writer lock through backup and insertion. The separate
    // backup reader sees precisely the committed pre-import state.
    const destinationBackup = join(backupRoot, `${prefix}-destination.db`)
    backupStore(dirname(destinationPath), destinationBackup)
    const verifiedDestination = verify(destinationBackup)
    const manifest = join(backupRoot, `${prefix}-manifest.json`)
    const report: LegacyBotImportReport = { version: 1, sourceId: options.sourceId, snapshotSha256, mapping: records.map(record => record.mapping), backups: { source: verifiedSource, destination: verifiedDestination, manifest } }
    writeFileSync(manifest, JSON.stringify({ version: 1, sourceId: options.sourceId, snapshotSha256, source: verifiedSource, destination: verifiedDestination }, null, 2), { mode: 0o600, flag: 'wx' })
    for (const { mapping, value } of records) store.putDoc(mapping.kind, mapping.id, value)
    store.putDoc('client_bot_import_v1', markerId, report)
    return report
  }, 'immediate')
}
