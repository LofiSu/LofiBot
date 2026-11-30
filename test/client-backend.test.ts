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
  } finally { await backend.close(); rmSync(home, { recursive: true, force: true }) }
})
