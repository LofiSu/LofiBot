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
    const path = 'drafts/' + encodeURIComponent('bot:legacy:' + 'a'.repeat(64))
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
  } finally { store.close(); rmSync(home, { recursive: true, force: true }) }
})
