import { afterEach, describe, expect, it } from 'vitest'
import { startGatewayServer, type GatewayHandle } from '../src/gateway/server.ts'

const cleanup: Array<() => Promise<void>> = []
afterEach(async () => {
  while (cleanup.length > 0) await cleanup.pop()!()
})

async function startGateway(token = 'tok'): Promise<GatewayHandle> {
  const handle = await startGatewayServer({
    host: '127.0.0.1',
    port: 0,
    token,
    providers: [{ id: 'p', baseUrl: 'http://127.0.0.1:1', apiKey: 'k', models: ['m'] }],
  })
  cleanup.push(() => handle.close())
  return handle
}

describe('gateway API has no independent UI', () => {
  it('does not serve the removed dashboard, while health and models remain available', async () => {
    const gw = await startGateway()
    for (const path of ['/', '/ui']) {
      const res = await fetch(`${gw.url}${path}`, { headers: { authorization: `Bearer ${gw.token}` } })
      expect(res.status).toBe(404)
      expect(res.headers.get('content-type') ?? '').not.toContain('text/html')
    }
    const health = await fetch(`${gw.url}/health`)
    expect(health.status).toBe(200)
    expect(await health.json()).toMatchObject({ ok: true })
    expect((await fetch(`${gw.url}/v1/models`)).status).toBe(401)
    const models = await fetch(`${gw.url}/v1/models`, { headers: { authorization: `Bearer ${gw.token}` } })
    expect(models.status).toBe(200)
    expect(await models.json()).toMatchObject({ object: 'list' })
  })
})
