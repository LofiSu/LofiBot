import { createHash } from 'node:crypto'
import { constants, closeSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, realpathSync, writeFileSync, chmodSync, type Stats } from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Store } from '../store/index.ts'
import { backupStore } from '../store/backup.ts'
import { ClientState, type ClientPreferences } from './state.ts'
import { validDesktopConversationId } from '../cli/desktop-history.ts'

export interface LegacyDesktopImportOptions { sourceHome: string; sourceId: string; backupDirectory: string }
export interface DesktopSourceFile { relativePath: string; snapshotPath: string; sha256: string }
export interface DesktopImportMapping { source: string; kind: string; id: string; action: 'imported' | 'recovery' | 'preserved' }
export interface LegacyDesktopImportReport {
  version: 1
  sourceId: string
  snapshotSha256: string
  sourceFiles: DesktopSourceFile[]
  destinationBackup: { path: string; sha256: string }
  manifest: string
  mapping: DesktopImportMapping[]
  pendingSettings: { key: string; value: unknown; reason: string }[]
  ignoredSourceEntries: string[]
}
type Snapshot = { relativePath: string; bytes: Buffer; identity: string }
type NativeDraft = { source: string; conversationId: string; generation: string; text: string; recovery: boolean }
type NativeProject = { id: number; root: string }
const digest = (value: string | Buffer) => createHash('sha256').update(value).digest('hex')
const identity = (info: Stats) => [info.dev, info.ino, info.size, info.mtimeMs, info.ctimeMs].join(':')
const fail = (message: string): never => { throw new Error(`Legacy desktop import: ${message}`) }
const stableId = (sourceId: string, kind: string, key: string) => `native_${digest(JSON.stringify([sourceId, kind, key]))}`
const utf8 = (bytes: Buffer) => new TextDecoder('utf-8', { fatal: true }).decode(bytes)
function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return fail('expected JSON object')
  return value as Record<string, unknown>
}
function conversation(value: string): void {
  if (!validDesktopConversationId(value)) fail('invalid conversation ID')
}
function decodeConversation(file: string): string {
  if (!/^(?:[0-9a-f]{2}){1,64}$/.test(file)) return fail('invalid hex conversation filename')
  const decoded = utf8(Buffer.from(file, 'hex'))
  conversation(decoded)
  return decoded
}
function inspect(file: string): Stats | undefined {
  try { return lstatSync(file) } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}
/** Reject symlinks in every source component, and detect replacement of the
 * opened regular file or its contents while reading. O_NOFOLLOW covers the
 * final open race; the complete inventory is checked again after all reads.
 */
function readRegular(root: string, relativePath: string): Snapshot {
  const file = path.join(root, relativePath)
  const before = lstatSync(file)
  if (!before.isFile() || before.isSymbolicLink()) return fail('source must be a regular file, not a symlink')
  const limit = relativePath.startsWith('desktop-drafts/') ? 1_052_672 : 4_194_304
  if (before.size > limit) return fail('source file exceeds size limit')
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    if (identity(fstatSync(fd)) !== identity(before)) fail('source identity changed before read')
    const bytes = readFileSync(fd)
    if (bytes.length !== before.size || identity(fstatSync(fd)) !== identity(before) || identity(lstatSync(file)) !== identity(before)) fail('source changed during read')
    return { relativePath, bytes, identity: identity(before) }
  } finally { closeSync(fd) }
}
function inventory(root: string): { files: string[]; directories: [string, string][]; ignored: string[] } {
  const files: string[] = []; const directories: [string, string][] = []; const ignored: string[] = []
  const directory = (relative: string): boolean => {
    const info = inspect(path.join(root, relative))
    if (!info) return false
    if (!info.isDirectory() || info.isSymbolicLink()) return fail('source directory must not be a symlink')
    directories.push([relative, identity(info)])
    return true
  }
  if (!directory('')) fail('missing source home')
  if (directory('desktop') && inspect(path.join(root, 'desktop/projects.json'))) files.push('desktop/projects.json')
  if (inspect(path.join(root, 'desktop-settings.json'))) files.push('desktop-settings.json')
  if (directory('desktop-drafts')) {
    for (const entry of readdirSync(path.join(root, 'desktop-drafts')).sort()) {
      if (entry === 'recovery') continue
      const relative = `desktop-drafts/${entry}`
      if (entry.startsWith('.draft-') || entry.endsWith('.lock')) { ignored.push(relative); continue }
      decodeConversation(entry)
      files.push(relative)
    }
    if (directory('desktop-drafts/recovery')) {
      for (const encoded of readdirSync(path.join(root, 'desktop-drafts/recovery')).sort()) {
        decodeConversation(encoded)
        const relative = `desktop-drafts/recovery/${encoded}`
        if (!directory(relative)) fail('missing recovery directory')
        for (const entry of readdirSync(path.join(root, relative)).sort()) {
          if (entry.startsWith('.')) { ignored.push(`${relative}/${entry}`); continue }
          if (entry.length > 256 || entry.includes('\0')) fail('invalid recovery filename')
          files.push(`${relative}/${entry}`)
        }
      }
    }
  }
  files.sort()
  if (files.length > 10_000) fail('too many source files')
  return { files, directories, ignored }
}
function capture(root: string): { snapshots: Snapshot[]; ignored: string[] } {
  const before = inventory(root)
  let total = 0
  const snapshots = before.files.map(relative => {
    const snapshot = readRegular(root, relative)
    total += snapshot.bytes.length
    if (total > 67_108_864) fail('source snapshot exceeds size limit')
    return snapshot
  })
  const after = inventory(root)
  if (JSON.stringify(before) !== JSON.stringify(after) || snapshots.some(file => identity(lstatSync(path.join(root, file.relativePath))) !== file.identity)) fail('source inventory changed during snapshot')
  if (!snapshots.length) fail('no legacy desktop metadata found')
  return { snapshots, ignored: before.ignored }
}
function validate(snapshots: Snapshot[]): { projects: NativeProject[]; assignments: [string, number][]; drafts: NativeDraft[]; settings: Record<string, unknown> } {
  let projects: NativeProject[] = []; let assignments: [string, number][] = []; let settings: Record<string, unknown> = {}
  const drafts: NativeDraft[] = []
  for (const file of snapshots) {
    const raw = utf8(file.bytes)
    if (file.relativePath === 'desktop/projects.json') {
      const catalog = object(JSON.parse(raw))
      if (catalog.version !== 1 || Object.keys(catalog).sort().join(',') !== 'conversations,projects,version' || !Array.isArray(catalog.projects)) fail('invalid catalog version or fields')
      const projectValues = Array.isArray(catalog.projects) ? catalog.projects : fail('invalid project catalog')
      projects = projectValues.map(value => {
        const item = object(value)
        if (Object.keys(item).sort().join(',') !== 'id,root' || typeof item.id !== 'number' || !Number.isSafeInteger(item.id) || item.id < 1 || typeof item.root !== 'string' || item.root.length > 4096 || item.root.includes('\0') || !path.isAbsolute(item.root) || path.normalize(item.root) !== item.root) return fail('invalid project ID or root')
        return { id: item.id, root: item.root }
      })
      if (new Set(projects.map(item => item.id)).size !== projects.length || new Set(projects.map(item => item.root)).size !== projects.length) fail('duplicate project identity')
      assignments = Object.entries(object(catalog.conversations)).map(([id, project]) => {
        conversation(id)
        if (typeof project !== 'number' || !projects.some(item => item.id === project)) return fail('unknown project assignment')
        return [id, project]
      })
    } else if (file.relativePath === 'desktop-settings.json') {
      settings = object(JSON.parse(raw))
      if (settings.version !== undefined && settings.version !== 1) fail('invalid preferences version')
      if (settings.theme !== undefined && !['system', 'light', 'dark'].includes(String(settings.theme))) fail('invalid preferences theme')
      if (settings.sidebarCollapsed !== undefined && typeof settings.sidebarCollapsed !== 'boolean') fail('invalid sidebar preference')
    } else {
      const parts = file.relativePath.split('/')
      const recovery = parts[1] === 'recovery'
      const conversationId = decodeConversation(parts[recovery ? 2 : 1]!)
      const newline = raw.indexOf('\n')
      if (newline < 1 || newline > 4096 || Buffer.byteLength(raw.slice(newline + 1)) > 1_048_576) fail('invalid draft record or size')
      drafts.push({ source: file.relativePath, conversationId, generation: raw.slice(0, newline), text: raw.slice(newline + 1), recovery })
    }
  }
  return { projects, assignments, drafts, settings }
}

/** Import metadata only. Historical project roots remain disabled until an
 * explicit adapter validates them; this function never probes them or runs Git.
 * Invoke outside an existing Store transaction so the destination snapshot
 * represents the complete pre-import committed state.
 */
export function importLegacyDesktop(store: Store, options: LegacyDesktopImportOptions): LegacyDesktopImportReport {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(options.sourceId)) fail('explicit sourceId is required')
  if (!lstatSync(options.sourceHome).isDirectory() || lstatSync(options.sourceHome).isSymbolicLink()) fail('source home must be a directory, not a symlink')
  const root = realpathSync(options.sourceHome)
  const destination = realpathSync(store.path)
  // Resolve nonexistent suffixes against the nearest real parent before mkdir:
  // rejecting an unsafe output must not create directories in the source.
  let ancestor = path.resolve(options.backupDirectory)
  const suffix: string[] = []
  while (!inspect(ancestor)) { suffix.unshift(path.basename(ancestor)); ancestor = path.dirname(ancestor) }
  const plannedBackups = path.join(realpathSync(ancestor), ...suffix)
  const safeBackup = (directory: string) => {
    if (directory === root || directory.startsWith(`${root}${path.sep}`) || directory === path.dirname(destination) || directory === destination || directory.startsWith(`${destination}${path.sep}`)) fail('backup directory must be separate from source and destination')
  }
  safeBackup(plannedBackups)
  mkdirSync(plannedBackups, { recursive: true, mode: 0o700 })
  const backups = realpathSync(plannedBackups)
  safeBackup(backups)
  const { snapshots, ignored } = capture(root)
  const data = validate(snapshots)
  const snapshotSha256 = digest(JSON.stringify(snapshots.map(file => [file.relativePath, digest(file.bytes)])))
  const marker = stableId(options.sourceId, 'import', '')
  return store.atomic(() => {
    const prior = store.getDoc<LegacyDesktopImportReport>('client_desktop_import_v1', marker)
    if (prior) {
      if (prior.snapshotSha256 !== snapshotSha256) fail('changed source snapshot requires explicit reconciliation')
      return prior
    }
    const run = mkdtempSync(path.join(backups, 'native-import-'))
    chmodSync(run, 0o700)
    const sourceFiles = snapshots.map((file, index) => {
      const snapshotPath = path.join(run, `source-${index}`)
      writeFileSync(snapshotPath, file.bytes, { mode: 0o400, flag: 'wx', flush: true })
      const sha256 = digest(file.bytes)
      if (digest(readFileSync(snapshotPath)) !== sha256) fail('source snapshot checksum mismatch')
      return { relativePath: file.relativePath, snapshotPath, sha256 }
    })
    const destinationPath = path.join(run, 'destination.db')
    backupStore(path.dirname(destination), destinationPath)
    const check = new DatabaseSync(destinationPath, { readOnly: true })
    try {
      const rows = check.prepare('PRAGMA integrity_check').all()
      if (rows.length !== 1 || Object.values(rows[0]!)[0] !== 'ok') fail('destination backup integrity check failed')
    } finally { check.close() }
    const report: LegacyDesktopImportReport = { version: 1, sourceId: options.sourceId, snapshotSha256, sourceFiles,
      destinationBackup: { path: destinationPath, sha256: digest(readFileSync(destinationPath)) }, manifest: path.join(run, 'manifest.json'), mapping: [], pendingSettings: [], ignoredSourceEntries: ignored }
    const state = new ClientState(store)
    const insert = (kind: string, id: string, value: unknown, source: string, action: DesktopImportMapping['action'] = 'imported') => {
      if (store.getDoc(kind, id) !== undefined) fail(`destination conflict in ${kind}`)
      store.putDoc(kind, id, value)
      report.mapping.push({ source, kind, id, action })
    }
    for (const [order, project] of data.projects.entries()) {
      const id = stableId(options.sourceId, 'project', String(project.id))
      if (state.listProjects().some(existing => existing.root === project.root)) fail('destination project root conflict')
      insert('client_project_v1', id, { id, root: project.root, enabled: false, validation: 'pending', sourceId: options.sourceId, legacyId: project.id, order }, `project:${project.id}`)
    }
    for (const [conversationId, legacyId] of data.assignments) {
      insert('client_project_assignment_v1', conversationId, { projectId: stableId(options.sourceId, 'project', String(legacyId)) }, `conversation:${conversationId}`)
    }
    for (const draft of data.drafts) {
      const revision = stableId(options.sourceId, 'draft', draft.source)
      const current = state.readDraftState(draft.conversationId)
      if (draft.recovery || current.revision !== null) {
        insert('client_draft_recovery_v1', revision, { id: revision, revision, conversationId: draft.conversationId, text: draft.text, expectedRevision: null, sourceId: options.sourceId, legacyGeneration: draft.generation }, draft.source, 'recovery')
      } else {
        insert('client_draft_v1', draft.conversationId, { revision, text: draft.text, sourceId: options.sourceId, legacyGeneration: draft.generation }, draft.source)
      }
    }
    const supported = new Set(['version', 'theme', 'sidebarCollapsed'])
    for (const key of Object.keys(data.settings).sort()) {
      if (!supported.has(key)) report.pendingSettings.push({ key, value: data.settings[key], reason: 'No equivalent in shared UI preferences; source snapshot retained for deliberate mapping' })
    }
    if ('theme' in data.settings || 'sidebarCollapsed' in data.settings) {
      const existing = store.getDoc('client_preferences_v1', 'shared')
      if (!existing) {
        const preferences: ClientPreferences = { version: 1, theme: data.settings.theme as ClientPreferences['theme'] ?? 'system', sidebarCollapsed: data.settings.sidebarCollapsed as boolean ?? false }
        state.savePreferences(preferences)
      }
      report.mapping.push({ source: 'desktop-settings.json', kind: 'client_preferences_v1', id: 'shared', action: existing ? 'preserved' : 'imported' })
    }
    // Manifest contains only identities/checksums, never draft text or settings.
    writeFileSync(report.manifest, JSON.stringify({ version: 1, sourceId: options.sourceId, snapshotSha256, sourceFiles, destinationBackup: report.destinationBackup }, null, 2), { mode: 0o400, flag: 'wx', flush: true })
    chmodSync(run, 0o500)
    store.putDoc('client_desktop_import_v1', marker, report)
    return report
  }, 'immediate')
}
