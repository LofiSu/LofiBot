import { expect, test } from 'vitest'
import { startClientServer } from '../src/client/server.ts'

test('serves only shared static assets and authenticates data, extensions and shutdown', async () => {
  let shutdown = 0
  const server = await startClientServer({ service: { dispatch: async () => {} }, token: 'a'.repeat(64),
    assets: new Map([['/', { body: '<main>Shared LofiBot</main>', contentType: 'text/html' }]]),
    handleRequest: async request => new URL(request.url).pathname === '/api/workspace/projects'
      ? Response.json({ projects: [] }) : undefined,
    onShutdown: async () => { shutdown++ },
  })
  try {
    const page = await fetch(server.address)
    expect(page.status).toBe(200)
    expect(await page.text()).toContain('Shared LofiBot')
    expect((await fetch(server.address + '/api/workspace/projects')).status).toBe(401)
    const headers = { authorization: 'Bearer ' + 'a'.repeat(64), origin: 'dsh-app://app' }
    const data = await fetch(server.address + '/api/workspace/projects', { headers })
    expect(data.status).toBe(200)
    expect(await data.json()).toEqual({ projects: [] })
    expect(data.headers.get('access-control-allow-origin')).toBe('dsh-app://app')
    expect((await fetch(server.address + '/v1/control/shutdown', { method: 'POST' })).status).toBe(401)
    expect((await fetch(server.address + '/v1/control/shutdown', { method: 'POST', headers })).status).toBe(202)
    await new Promise(resolve => setImmediate(resolve))
    expect(shutdown).toBe(1)
    const missing = await fetch(server.address + '/assets/../../vault.json', { headers })
    expect(missing.status).toBe(404)
  } finally { await server.close() }
})
