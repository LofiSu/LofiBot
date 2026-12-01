import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import { Store } from '../src/store/sqlite.ts'
import { ClientState } from '../src/client/state.ts'
import { createClientStateRoutes } from '../src/client/state-routes.ts'

test('both hosts share logical composer keys, exact revisions and conflict recoveries', async () => {
  const home = mkdtempSync(join(tmpdir(), 'state-routes-')), store = new Store(home)
  const routes = createClientStateRoutes(new ClientState(store))
  const request = async (path: string, body?: unknown) => {
    const response = await routes(new Request('http://127.0.0.1/api/workspace/' + path, body === undefined ? {} : {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    }))
    if (!response) throw new Error('Route missing')
    return { response, data: await response.json() }
  }
  try {
    const path = 'drafts/' + encodeURIComponent('team:saved-' + 'a'.repeat(64))
    expect((await request(path)).data).toEqual({ draft: null, revision: null, recovery: [] })
    const saved = (await request(path, { text: '  draft\n', expectedRevision: null })).data
    expect(saved.status).toBe('saved')
    const conflict = (await request(path, { text: 'second host', expectedRevision: null })).data
    expect(conflict.status).toBe('conflict')
    expect((await request(path)).data.recovery).toHaveLength(1)
    expect((await request(path + '/clear', { revision: saved.draft.revision })).data.cleared).toBe(true)
    const cleared = (await request(path)).data
    expect(cleared.draft).toBeNull()
    expect(cleared.revision).not.toBeNull()
    expect((await request(path, { text: 'stale', expectedRevision: null })).data.status).toBe('conflict')
    expect((await request('drafts/other')).data.recovery).toEqual([])
    expect((await request('preferences', { version: 1, theme: 'dark', sidebarCollapsed: true })).data.theme).toBe('dark')
    expect((await request('preferences', { version: 1, apiKey: 'never' })).response.status).toBe(400)
    expect((await request('preferences', { version: 1, audio: true })).response.status).toBe(200)
    expect((await request('preferences', { version: 1, theme: 'light' })).response.status).toBe(200)
    expect((await request('preferences')).data).toMatchObject({ theme: 'light', audio: true, sidebarCollapsed: true })
    expect((await request('drafts/' + encodeURIComponent('../invalid'))).response.status).toBe(400)
    expect((await request('drafts/' + encodeURIComponent('bot:unknown'))).response.status).toBe(400)
  } finally { store.close(); rmSync(home, { recursive: true, force: true }) }
})

test('native conversation and Bot composer share one CAS revision, recovery and tombstone', async () => {
  const { ClientBotRegistry } = await import('../src/client/registry.ts')
  const { ensureConversationProfiles } = await import('../src/client/conversations.ts')
  const home = mkdtempSync(join(tmpdir(), 'shared-native-draft-')), store = new Store(home)
  const routes = createClientStateRoutes(new ClientState(store))
  const request = async (key: string, operation = '', body?: unknown) => {
    const response = await routes(new Request('http://127.0.0.1/api/workspace/drafts/' + encodeURIComponent(key) + operation,
      body === undefined ? {} : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }))
    if (!response) throw new Error('Route missing')
    expect(response.status).toBe(200)
    return response.json()
  }
  try {
    // Covers a pre-existing native conversation identity and newly-created Bot identity.
    ensureConversationProfiles(store)
    const registry = new ClientBotRegistry(store, [{ id: 'local', status: 'ready', engines: ['ds-agent'] }])
    const created = registry.create({ name: 'Shared draft bot', purpose: 'Help', device: 'local', engine: 'ds-agent' })
    const native = registry.list().find(bot => bot.conversationId === 'local')!
    expect(native).toBeDefined()
    for (const bot of [native, created]) {
      const web = 'bot:' + bot.id
      const initial = await request(web, '', { text: '  中文草稿\n', expectedRevision: null })
      expect((await request(bot.conversationId)).draft).toEqual(initial.draft)
      expect(new ClientState(store).readDraft(bot.conversationId)).toEqual(initial.draft)
      const edited = await request(bot.conversationId, '', { text: 'native edit', expectedRevision: initial.draft.revision })
      expect((await request(web)).draft).toEqual(edited.draft)
      const conflict = await request(web, '', { text: 'other window', expectedRevision: initial.draft.revision })
      expect(conflict.status).toBe('conflict')
      expect((await request(bot.conversationId)).recovery).toContainEqual(conflict.candidate)
      expect((await request(bot.conversationId, '/clear', { revision: initial.draft.revision })).cleared).toBe(false)
      expect((await request(web, '/clear', { revision: edited.draft.revision })).cleared).toBe(true)
      const tombstone = await request(bot.conversationId)
      expect(tombstone.draft).toBeNull()
      expect(tombstone.revision).not.toBeNull()
      expect((await request(web, '', { text: 'stale empty state', expectedRevision: null })).status).toBe('conflict')
      expect((await request(bot.conversationId, '/recovery/' + conflict.candidate.id + '/discard', {})).discarded).toBe(true)
      expect((await request(web)).recovery.some((candidate: { id: string }) => candidate.id === conflict.candidate.id)).toBe(false)
    }
    const future = 'unregistered-native-conversation'
    const direct = await request(future, '', { text: 'native draft before Bot registration', expectedRevision: null })
    const profile = store.getDoc<Record<string, unknown>>('client_bot_profile_v1', created.id)!
    store.putDoc('client_bot_profile_v1', created.id, { ...profile, conversationId: future })
    expect((await request('bot:' + created.id)).draft).toEqual(direct.draft)
  } finally { store.close(); rmSync(home, { recursive: true, force: true }) }
})
