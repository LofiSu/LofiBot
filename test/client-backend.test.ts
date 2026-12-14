import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import { MockModel } from '../src/harness/model.ts'
import { startClientBackend } from '../src/client/backend.ts'
import { discoverClientProfile } from '../src/client/discovery.ts'

test('backend owns one Runtime per profile and both hosts attach to its durable state', async () => {
  const home = mkdtempSync(join(tmpdir(), 'client-backend-'))
  const backend = await startClientBackend({ home, model: new MockModel(), assetsDirectory: false })
  try {
    expect(await discoverClientProfile(home)).toEqual(backend.connection)
    await expect(startClientBackend({ home, model: new MockModel(), assetsDirectory: false })).rejects.toMatchObject({ code: 'EADDRINUSE' })
    const request = async (type: string) => {
      const response = await fetch(backend.connection.address + '/v1/conversations/local/requests', {
        method: 'POST', headers: { authorization: `Bearer ${backend.connection.token}`, origin: 'dsh-app://app', 'content-type': 'application/json' },
        body: JSON.stringify({ version: 1, type, requestId: type.replace('.', '-') }),
      })
      expect(response.status).toBe(200)
      return (await response.text()).trim().split('\n').map(line => JSON.parse(line))
    }
    expect(await request('history.list')).toContainEqual(expect.objectContaining({ type: 'history', text: [] }))
    expect(await request('tasks.list')).toContainEqual(expect.objectContaining({ type: 'tasks.snapshot', tasks: [] }))
    const headers = { authorization: `Bearer ${backend.connection.token}`, 'content-type': 'application/json', origin: 'dsh-app://app' }
    const inventory = await fetch(backend.connection.address + '/api/bots', { headers })
    expect(inventory.status).toBe(200)
    expect((await inventory.json()).devices).toContainEqual(expect.objectContaining({ id: 'local', status: 'ready' }))
    const created = await fetch(backend.connection.address + '/api/bots', { method: 'POST', headers,
      body: JSON.stringify({ name: 'Shared bot', purpose: 'Help with owner tasks', device: 'local', engine: 'ds-agent' }) })
    expect(created.status).toBe(201)
    const bot = await created.json()
    const draft = await fetch(backend.connection.address + '/api/workspace/drafts/' + encodeURIComponent('bot:' + bot.id), {
      method: 'POST', headers, body: JSON.stringify({ text: 'shared draft', expectedRevision: null }) })
    expect(draft.status).toBe(200)
    expect((await draft.json()).status).toBe('saved')

  } finally { await backend.close(); rmSync(home, { recursive: true, force: true }) }
})
