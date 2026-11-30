import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test, vi } from 'vitest'
import { Store } from '../src/store/sqlite.ts'
import { ClientState } from '../src/client/state.ts'
import { ClientBotRegistry } from '../src/client/registry.ts'
import { createNativeClient } from '../src/client/native.ts'
import { createWorkspaceRoutes } from '../src/client/workspace-routes.ts'

test('opening a project pins a conversation and cross-project work requires an explicit new conversation', async () => {
  const home = mkdtempSync(join(tmpdir(), 'client-project-binding-')), store = new Store(home)
  const state = new ClientState(store), native = createNativeClient({ store })
  vi.spyOn(native, 'validateRoot').mockImplementation(async root => root)
  const registry = new ClientBotRegistry(store, [{ id: 'local', status: 'ready', engines: ['ds-agent'] }])
  const routes = createWorkspaceRoutes({ state, native, registry, store })
  const request = async (id: string, operation: string, value: object) => {
    const response = await routes(new Request(`http://127.0.0.1/api/workspace/projects/${id}/${operation}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(value),
    }))
    if (!response) throw new Error('Missing project operation')
    return { status: response.status, body: await response.json() }
  }
  try {
    const first = state.registerValidatedProjectRoot('/approved/first')
    const second = state.registerValidatedProjectRoot('/approved/second')
    expect((await request(first.id, 'open', { conversationId: 'local' })).status).toBe(200)
    expect(state.projectForConversation('local')?.id).toBe(first.id)
    expect((await request(second.id, 'open', { conversationId: 'local' })).status).toBe(409)
    expect(state.projectForConversation('local')?.id).toBe(first.id)
    const created = await request(second.id, 'conversations', {})
    expect(created.status).toBe(201)
    expect(created.body.conversationId).toMatch(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/)
    expect(state.projectForConversation(created.body.conversationId)?.id).toBe(second.id)
    expect(registry.getProfile(created.body.bot.id)?.conversationId).toBe(created.body.conversationId)
    expect((await request(first.id, 'open', { conversationId: '../invalid' })).status).toBe(400)
  } finally { routes.close(); await native.close(); store.close(); rmSync(home, { recursive: true, force: true }); vi.restoreAllMocks() }
})
