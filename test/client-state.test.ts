import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, expect, test } from 'vitest'
import { Store } from '../src/store/sqlite.ts'
import { ClientState } from '../src/client/state.ts'

const homes: string[] = []
afterEach(() => { for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true }) })
function fixture() {
  const home = mkdtempSync(path.join(tmpdir(), 'client-state-'))
  homes.push(home)
  return home
}

test('two connections retain every conflicting candidate and protect newer drafts from stale sends', () => {
  const home = fixture()
  const a = new Store(home), b = new Store(home)
  try {
    const first = new ClientState(a), second = new ClientState(b)
    const saved = first.saveDraft('chat', 'original', null)
    expect(saved.status).toBe('saved')
    const revision = saved.status === 'saved' ? saved.draft.revision : ''
    const updated = second.saveDraft('chat', 'newer', revision)
    expect(updated.status).toBe('saved')
    const conflict = first.saveDraft('chat', '  unsaved\n', revision)
    expect(conflict.status).toBe('conflict')
    first.saveDraft('chat', 'another candidate', revision)
    expect(first.clearDraft('chat', revision)).toBe(false)
    expect(first.readDraft('chat')?.text).toBe('newer')
    expect(second.listRecovery('chat').map(item => item.text)).toEqual(['  unsaved\n', 'another candidate'])
    expect(second.listRecovery('other')).toEqual([])
  } finally { a.close(); b.close() }
  const reopened = new Store(home)
  try {
    const state = new ClientState(reopened)
    expect(state.readDraft('chat')?.text).toBe('newer')
    const recovery = state.listRecovery('chat')
    expect(recovery).toHaveLength(2)
    expect(state.discardRecovery('other', recovery[0]!.id)).toBe(false)
    expect(state.discardRecovery('chat', recovery[0]!.id)).toBe(true)
    expect(state.listRecovery('chat')).toHaveLength(1)
    const revision = state.readDraft('chat')!.revision
    expect(state.clearDraft('chat', revision)).toBe(true)
    expect(state.saveDraft('chat', 'stale resurrection', revision).status).toBe('conflict')
  } finally { reopened.close() }
})

test('project registrations reuse trusted roots and assignments cannot silently move', () => {
  const home = fixture(), store = new Store(home)
  try {
    const state = new ClientState(store)
    const project = state.registerValidatedProjectRoot('/trusted/root')
    expect(state.registerValidatedProjectRoot('/trusted/root')).toEqual(project)
    const other = state.registerValidatedProjectRoot('/trusted/other')
    state.assignConversation('chat', project.id)
    expect(() => state.assignConversation('chat', other.id)).toThrow()
    expect(() => state.assignConversation('other', 'missing')).toThrow()
    expect(state.projectForConversation('chat')).toEqual(project)
    expect(() => state.registerValidatedProjectRoot('../relative')).toThrow()
  } finally { store.close() }
  const reopened = new Store(home)
  try { expect(new ClientState(reopened).listProjects()).toHaveLength(2) } finally { reopened.close() }
})

test('preferences persist only versioned allowlisted UI values; invalid input never writes', () => {
  const home = fixture(), store = new Store(home)
  try {
    const state = new ClientState(store)
    expect(state.readPreferences()).toEqual({ version: 1, theme: 'system', sidebarCollapsed: false })
    state.savePreferences({ version: 1, theme: 'dark', sidebarCollapsed: true })
    for (const value of [JSON.parse('{"version":1,"theme":"dark","sidebarCollapsed":false,"__proto__":{}}'),
      { version: 1, apiKey: 'secret' }, { version: 2 }, { version: 1, theme: 'wat', sidebarCollapsed: false }]) {
      expect(() => state.savePreferences(value)).toThrow()
    }
    expect(() => state.saveDraft('../bad', 'x', null)).toThrow()
    expect(() => state.saveDraft('chat', 'x'.repeat(1_048_577), null)).toThrow()
    expect(() => state.saveDraft('chat', 'x', '')).toThrow()
  } finally { store.close() }
  const reopened = new Store(home)
  try { expect(new ClientState(reopened).readPreferences().theme).toBe('dark') } finally { reopened.close() }
})

test('a cleared draft retains its revision so stale initial saves become recovery', () => {
  const home = fixture(), first = new Store(home), second = new Store(home)
  try {
    const a = new ClientState(first), b = new ClientState(second)
    expect(a.readDraft('chat')).toBeNull()
    const saved = b.saveDraft('chat', 'sent by other host', null)
    if (saved.status !== 'saved') throw new Error('fixture did not save')
    expect(b.clearDraft('chat', saved.draft.revision)).toBe(true)
    expect(a.readDraft('chat')).toBeNull()
    expect(a.saveDraft('chat', 'stale initial draft', null).status).toBe('conflict')
    expect(b.listRecovery('chat').map(entry => entry.text)).toContain('stale initial draft')
    const emptyState = a.readDraftState('chat')
    expect(emptyState.revision).not.toBeNull()
    expect(emptyState.revision).not.toBe(saved.draft.revision)
    expect(a.saveDraft('chat', 'new draft after clear', emptyState.revision).status).toBe('saved')
    expect(b.clearDraft('chat', saved.draft.revision)).toBe(false)
    expect(a.readDraft('chat')?.text).toBe('new draft after clear')
  } finally { first.close(); second.close() }
})

test('explicit validated registration promotes an imported pending project without changing its ID', () => {
  const home = fixture(), store = new Store(home)
  try {
    store.putDoc('client_project_v1', 'imported', { id: 'imported', root: '/trusted/root', enabled: false, validation: 'pending' })
    const state = new ClientState(store)
    expect(state.listProjects()[0]).toMatchObject({ enabled: false })
    expect(state.registerValidatedProjectRoot('/trusted/root')).toMatchObject({ id: 'imported', enabled: true, validation: 'validated' })
    expect(state.listProjects()).toHaveLength(1)
  } finally { store.close() }
})

test('extended UI preferences validate ranges and retain omitted optional owner settings', () => {
  const home = fixture(), store = new Store(home)
  try {
    const state = new ClientState(store)
    const extended = { version: 1, theme: 'dark', sidebarCollapsed: false, audio: true, notifications: true, inspector: true, inspectorTab: 'changes', sidebarWidth: 288, inspectorWidth: 320, lastProjectId: 'native_project', lastConversationId: 'Chat', terminalHeight: 340, terminalOpen: true }
    expect(state.savePreferences(extended)).toEqual(extended)
    expect(state.savePreferences({ version: 1, theme: 'light', sidebarCollapsed: true })).toMatchObject({ audio: true, inspectorTab: 'changes', theme: 'light' })
    for (const patch of [{audio:'yes'}, {notifications:1}, {inspectorTab:'unknown'}, {sidebarWidth:79}, {sidebarWidth:329}, {inspectorWidth:223}, {inspectorWidth:601}, {terminalHeight:Infinity}, {terminalHeight:119}, {terminalHeight:1001}, {lastConversationId:'../bad'}, {lastConversationId:'a'.repeat(65)}, {lastProjectId:'../bad'}, {terminalOpen:1}, {apiKey:'secret'}]) {
      expect(() => state.savePreferences({ ...extended, ...patch })).toThrow()
    }
  } finally { store.close() }
})

test('native project assignment projection shares identities and hides unvalidated bindings', () => {
  const store = new Store(fixture())
  try {
    const state = new ClientState(store)
    const project = state.registerValidatedProjectRoot('/tmp/native-assignment-project')
    state.assignConversation('native-chat', project.id)
    expect(state.listProjectAssignments()).toEqual({ 'native-chat': project.id })
    store.putDoc('client_project_v1', project.id, { ...project, enabled: false, validation: 'pending' })
    expect(state.listProjectAssignments()).toEqual({})
  } finally { store.close() }
})
