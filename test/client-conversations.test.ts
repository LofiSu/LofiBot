import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { expect, test } from 'vitest'
import { Runtime } from '../src/runtime.ts'
import { MockModel } from '../src/harness/model.ts'
import { chatTurn } from '../src/cli/desktop-chat.ts'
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
