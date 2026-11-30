import { createClientRoutes } from '../src/client/routes.ts'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { expect, test } from 'vitest'
import { Runtime } from '../src/runtime.ts'
import { MockModel } from '../src/harness/model.ts'
import { chatTurn } from '../src/client/turn.ts'
import { ClientBotRegistry } from '../src/client/registry.ts'
import { ensureConversationProfiles } from '../src/client/conversations.ts'
import { clientTurnRequestId } from '../src/client/identity.ts'

test('existing native conversations remain visible and keep their original history and task scope', async () => {
  const home = mkdtempSync(join(tmpdir(), 'client-conversations-'))
  const runtime = Runtime.create({ home, model: new MockModel(), env: {} })
  const registry = new ClientBotRegistry(runtime.store, [{ id: 'local', status: 'ready', engines: ['ds-agent'] }])
  try {
    await chatTurn(runtime, 'desktop-local', 'Hello from the native conversation', () => {}, undefined, undefined, randomUUID())
    ensureConversationProfiles(runtime.store)
    const profile = registry.list().find(bot => registry.getConversationId(bot.id) === 'local')
    expect(profile).toBeDefined()
    const before = registry.history(profile!.id)
    expect(before.map(turn => turn.prompt)).toContain('Hello from the native conversation')
    expect(before[0]?.reply).toBeTruthy()
    const requestId = 'continued-turn'
    const text = 'Hello from the shared workbench'
    registry.beginTurn(profile!.id, requestId, text)
    let reply = ''
    await chatTurn(runtime, 'desktop-local', text, (type, value) => { if (type === 'reply') reply = value }, undefined, undefined, clientTurnRequestId(profile!.id, requestId))
    registry.finishTurn(profile!.id, requestId, { status: 'completed', reply })
    expect(registry.history(profile!.id).filter(turn => turn.prompt === text)).toHaveLength(1)
    ensureConversationProfiles(runtime.store)
    expect(registry.list().filter(bot => registry.getConversationId(bot.id) === 'local')).toHaveLength(1)
    const unrelated = registry.create({ name: 'Other', purpose: 'Other owner tasks', device: 'local', engine: 'ds-agent' })
    expect(registry.history(unrelated.id)).toEqual([])
    await chatTurn(runtime, 'desktop-' + registry.getConversationId(unrelated.id), 'Hello from the other Bot', () => {}, undefined, undefined, randomUUID())
    const count = registry.list().length
    ensureConversationProfiles(runtime.store)
    expect(registry.list()).toHaveLength(count)
  } finally { await runtime.finish(); rmSync(home, { recursive: true, force: true }) }
})


test('bootstrapped conversations support partial profile updates', async () => {
  const home = mkdtempSync(join(tmpdir(), 'client-profile-update-'))
  const runtime = Runtime.create({ home, model: new MockModel(), env: {} })
  try {
    ensureConversationProfiles(runtime.store)
    const registry = new ClientBotRegistry(runtime.store, [{ id: 'local', status: 'ready', engines: ['ds-agent'], toolScopes: ['conversation'] }])
    const bot = registry.list()[0]!
    expect(bot.purpose).toBe('Help the owner with tasks.')
    const routes = createClientRoutes({ registry, inventory: [{ id: 'local', status: 'ready', engines: ['ds-agent'], toolScopes: ['conversation'] }] })
    const update = (patch: object) => routes(new Request('http://127.0.0.1/api/bots/' + bot.id + '/profile', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(patch) }))
    expect((await update({ name: 'Renamed' }))?.status).toBe(200)
    const saved = runtime.store.getDoc<Record<string, unknown>>('client_bot_profile_v1', bot.id)!
    runtime.store.putDoc('client_bot_profile_v1', bot.id, { ...saved, purpose: '' })
    expect((await update({ name: 'Renamed again', toolScope: 'conversation' }))?.status).toBe(200)
    expect(registry.list().find(profile => profile.id === bot.id)).toMatchObject({ name: 'Renamed again', toolScope: 'conversation' })
    expect((await update({ purpose: '' }))?.status).toBe(400)
  } finally { await runtime.finish(); rmSync(home, { recursive: true, force: true }) }
})
