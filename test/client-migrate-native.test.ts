import { afterEach, expect, test } from 'vitest'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, symlinkSync, statSync, readdirSync, lstatSync, chmodSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { Store } from '../src/store/index.ts'
import { ClientState } from '../src/client/state.ts'
import { importLegacyDesktop } from '../src/client/migrate-native.ts'

const roots: string[] = []
function writableDirectories(root: string): void {
  if (!lstatSync(root).isDirectory()) return
  chmodSync(root, 0o700)
  for (const name of readdirSync(root)) writableDirectories(join(root, name))
}
afterEach(() => roots.splice(0).forEach(root => { writableDirectories(root); rmSync(root, { recursive: true, force: true }) }))
const hex = (id: string) => Buffer.from(id).toString('hex')
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'native-import-')); roots.push(root)
  const sourceHome = join(root, 'source'); mkdirSync(join(sourceHome, 'desktop'), { recursive: true })
  mkdirSync(join(sourceHome, 'desktop-drafts', 'recovery', hex('Case')), { recursive: true })
  writeFileSync(join(sourceHome, 'desktop', 'projects.json'), JSON.stringify({ version: 1, projects: [{ id: 7, root: '/historic/missing-checkout' }], conversations: { Case: 7, case: 7 } }))
  writeFileSync(join(sourceHome, 'desktop-drafts', hex('Case')), 'generation-1\n  你好\n ')
  writeFileSync(join(sourceHome, 'desktop-drafts', hex('case')), 'generation-2\nother')
  writeFileSync(join(sourceHome, 'desktop-drafts', 'recovery', hex('Case'), 'instance-1'), 'older-1\nrecover this')
  writeFileSync(join(sourceHome, 'desktop-drafts', 'recovery', hex('Case'), 'instance-2'), 'older-2\n')
  writeFileSync(join(sourceHome, 'desktop-settings.json'), JSON.stringify({ audio: true, inspector: false, panes: { '7': { sidebar: 288, inspector: 320 } }, theme: 'dark', sidebarCollapsed: true }))
  const store = new Store(join(root, 'destination')); const state = new ClientState(store)
  return { root, store, state, options: { sourceHome, sourceId: 'native-old', backupDirectory: join(root, 'backups') } }
}
test('imports exact case-sensitive drafts, all recoveries, pending projects and explicit preferences', () => {
  const { store, state, options } = fixture()
  try {
    const report = importLegacyDesktop(store, options)
    expect(state.readDraft('Case')?.text).toBe('  你好\n ')
    expect(state.readDraft('case')?.text).toBe('other')
    expect(state.listRecovery('Case').map(item => item.text).sort()).toEqual(['', 'recover this'])
    expect(state.listProjects()).toMatchObject([{ root: '/historic/missing-checkout', enabled: false, validation: 'pending' }])
    expect(state.projectForConversation('Case')?.id).toBe(state.projectForConversation('case')?.id)
    expect(state.readPreferences()).toEqual({ version: 1, theme: 'dark', sidebarCollapsed: true, audio: true, inspector: false })
    expect(report.pendingSettings.map(item => item.key)).toEqual(['panes.7'])
    expect(readFileSync(join(options.sourceHome, 'desktop-drafts', hex('Case')), 'utf8')).toBe('generation-1\n  你好\n ')
    for (const file of report.sourceFiles) {
      expect(createHash('sha256').update(readFileSync(file.snapshotPath)).digest('hex')).toBe(file.sha256)
      expect(statSync(file.snapshotPath).mode & 0o222).toBe(0)
    }
    expect(createHash('sha256').update(readFileSync(report.destinationBackup.path)).digest('hex')).toBe(report.destinationBackup.sha256)
  } finally { store.close() }
})
test('preserves current and cleared drafts as authority, imports stale drafts into recovery once', () => {
  const { store, state, options } = fixture()
  try {
    const existing = state.saveDraft('Case', 'current', null)
    if (existing.status !== 'saved') throw Error('fixture save failed')
    expect(state.clearDraft('Case', existing.draft.revision)).toBe(true)
    const tombstone = state.readDraftState('Case')
    state.saveDraft('case', 'edited', null)
    const first = importLegacyDesktop(store, options)
    expect(state.readDraftState('Case')).toEqual(tombstone)
    expect(state.readDraft('case')?.text).toBe('edited')
    expect(state.listRecovery('Case')).toHaveLength(3)
    expect(state.listRecovery('case')).toHaveLength(1)
    const candidate = state.listRecovery('case')[0]!
    state.discardRecovery('case', candidate.id)
    expect(importLegacyDesktop(store, options)).toEqual(first)
    expect(state.listRecovery('case')).toHaveLength(0)
    expect(state.listRecovery('Case')).toHaveLength(3)
  } finally { store.close() }
})
test.each(['catalog', 'draft', 'id', 'version', 'root', 'prefs'])('rejects invalid %s with no partial import', invalid => {
  const { store, state, options } = fixture()
  try {
    if (invalid === 'catalog') writeFileSync(join(options.sourceHome, 'desktop', 'projects.json'), '{broken')
    if (invalid === 'draft') writeFileSync(join(options.sourceHome, 'desktop-drafts', hex('case')), 'no-generation-separator')
    if (invalid === 'id') writeFileSync(join(options.sourceHome, 'desktop-drafts', '2e2e2f626164'), 'g\ntext')
    if (invalid === 'version') writeFileSync(join(options.sourceHome, 'desktop', 'projects.json'), '{"version":2,"projects":[],"conversations":{}}')
    if (invalid === 'root') writeFileSync(join(options.sourceHome, 'desktop', 'projects.json'), '{"version":1,"projects":[{"id":1,"root":"relative"}],"conversations":{}}')
    if (invalid === 'prefs') writeFileSync(join(options.sourceHome, 'desktop-settings.json'), '{"theme":"garbage"}')
    expect(() => importLegacyDesktop(store, options)).toThrow()
    expect(state.listProjects()).toEqual([])
    expect(state.readDraft('Case')).toBeNull()
    expect(state.listRecovery('Case')).toEqual([])
  } finally { store.close() }
})
test('rejects symlinked source files or directories and unsafe backup directories', () => {
  const { store, options } = fixture()
  try {
    const file = join(options.sourceHome, 'desktop-drafts', hex('Case'))
    rmSync(file); symlinkSync(join(options.sourceHome, 'desktop-settings.json'), file)
    expect(() => importLegacyDesktop(store, options)).toThrow(/regular|symlink/)
    rmSync(file); writeFileSync(file, 'g\ntext')
    const directory = join(options.sourceHome, 'desktop')
    rmSync(directory, { recursive: true }); symlinkSync(options.sourceHome, directory)
    expect(() => importLegacyDesktop(store, options)).toThrow(/directory|symlink/)
    expect(() => importLegacyDesktop(store, { ...options, backupDirectory: options.sourceHome })).toThrow()
  } finally { store.close() }
})
test('changed snapshots fail safe; existing preferences and assignments are never overwritten', () => {
  const { store, state, options } = fixture()
  try {
    state.savePreferences({ version: 1, theme: 'light', sidebarCollapsed: false })
    importLegacyDesktop(store, options)
    expect(state.readPreferences().theme).toBe('light')
    writeFileSync(join(options.sourceHome, 'desktop-drafts', hex('Case')), 'new-generation\nchanged')
    expect(() => importLegacyDesktop(store, options)).toThrow(/changed source snapshot/)
    expect(state.readDraft('Case')?.text).toBe('  你好\n ')
  } finally { store.close() }
})
test('rolls back on destination conflict or insertion failure', () => {
  const { store, state, options } = fixture()
  try {
    const original = store.putDoc.bind(store)
    store.putDoc = (kind, id, value) => {
      if (kind === 'client_draft_recovery_v1') throw Error('injected failure')
      original(kind, id, value)
    }
    expect(() => importLegacyDesktop(store, options)).toThrow('injected failure')
    expect(state.listProjects()).toEqual([])
    expect(state.readDraft('Case')).toBeNull()
    store.putDoc = original
    const existing = state.registerValidatedProjectRoot('/existing')
    state.assignConversation('Case', existing.id)
    expect(() => importLegacyDesktop(store, options)).toThrow(/conflict/)
    expect(state.listProjects()).toHaveLength(1)
    expect(state.projectForConversation('Case')?.root).toBe('/existing')
  } finally { store.close() }
})
test('rejects backup paths inside source before creating anything there', () => {
  const { store, options } = fixture()
  try {
    const before = readdirSync(options.sourceHome).sort()
    expect(() => importLegacyDesktop(store, { ...options, backupDirectory: join(options.sourceHome, 'new-backup') })).toThrow(/backup directory/)
    expect(readdirSync(options.sourceHome).sort()).toEqual(before)
  } finally { store.close() }
})
test('rejects oversized files and symlinked recovery records without partial writes', () => {
  const { store, state, options } = fixture()
  try {
    const file = join(options.sourceHome, 'desktop-drafts', hex('Case'))
    writeFileSync(file, `g\n${'x'.repeat(1_048_577)}`)
    expect(() => importLegacyDesktop(store, options)).toThrow(/size/)
    writeFileSync(file, 'g\ntext')
    const recovery = join(options.sourceHome, 'desktop-drafts', 'recovery', hex('Case'), 'instance-1')
    rmSync(recovery); symlinkSync(file, recovery)
    expect(() => importLegacyDesktop(store, options)).toThrow(/regular|symlink/)
    expect(state.listProjects()).toEqual([])
    expect(state.listRecovery('Case')).toEqual([])
  } finally { store.close() }
})

test('maps native notification/audio inspector and selected project layout without launching shells', () => {
  const { store, state, options } = fixture()
  const file = join(options.sourceHome, 'desktop-settings.json')
  const source = JSON.stringify({ audio: true, notifications: true, inspector: true, inspector_tab: 'changes', conversation: 'Case', project: 7,
    panes: { '7': { sidebar: 280, inspector: 330 } }, terminals: { '7': { open: true, height: 340, shells: 2 } } })
  writeFileSync(file, source)
  try {
    const report = importLegacyDesktop(store, options)
    expect(state.readPreferences()).toMatchObject({ audio: true, notifications: true, inspector: true, inspectorTab: 'changes', lastConversationId: 'Case',
      lastProjectId: state.listProjects()[0]!.id, sidebarWidth: 280, inspectorWidth: 330, terminalOpen: true, terminalHeight: 340 })
    expect(report.pendingSettings).toMatchObject([{ key: 'terminals.7.shells', value: 2 }])
    expect(state.listProjects()[0]!.enabled).toBe(false)
    expect(readFileSync(file, 'utf8')).toBe(source)
  } finally { store.close() }
})

test('native settings preserve existing owner preferences and report unselected project layouts', () => {
  const { store, state, options } = fixture()
  state.savePreferences({ version: 1, theme: 'light', sidebarCollapsed: false, audio: false, sidebarWidth: 300 })
  try {
    const report = importLegacyDesktop(store, options)
    expect(state.readPreferences()).toMatchObject({ theme: 'light', audio: false, sidebarWidth: 300 })
    expect(report.mapping.find(item => item.kind === 'client_preferences_v1')?.action).toBe('preserved')
    expect(report.pendingSettings.some(item => item.key.startsWith('panes'))).toBe(true)
  } finally { store.close() }
})

test.each([
  { audio: 'yes' }, { notifications: 1 }, { inspector_tab: 'unknown' }, { conversation: '../bad' }, { project: 99 },
  { project: 7, panes: { '7': { sidebar: 'wide' } } }, { project: 7, terminals: { '7': { open: 'yes' } } },
  { project: 7, terminals: { '7': { height: 1001 } } },
])('rejects malformed native settings without partial import: %j', settings => {
  const { store, state, options } = fixture()
  writeFileSync(join(options.sourceHome, 'desktop-settings.json'), JSON.stringify(settings))
  try {
    expect(() => importLegacyDesktop(store, options)).toThrow()
    expect(state.listProjects()).toEqual([])
    expect(state.readDraft('Case')).toBeNull()
  } finally { store.close() }
})
