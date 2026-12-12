import { afterEach, describe, expect, it } from 'vitest'
import { GatewayLimits } from '../src/gateway/limits.ts'
import { gatewayFixtures } from './helpers/gateway-fixtures.ts'

const cleanup: Array<() => Promise<void>> = []
const { startFakeUpstream, startGateway } = gatewayFixtures(cleanup)
afterEach(async () => {
  while (cleanup.length > 0) await cleanup.pop()!()
})

function chat(url: string): Promise<Response> {
  return fetch(`${url}/v1/chat/completions`, {
    method: 'POST',
    headers: { authorization: 'Bearer tok', 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'm1', messages: [{ role: 'user', content: 'hi' }] }),
  })
}

describe('gateway limits', () => {
  it('enforces RPM and answers 429 with Retry-After when saturated', async () => {
    const upstream = await startFakeUpstream()
    const gw = await startGateway([
      { id: 'p', baseUrl: `http://127.0.0.1:${upstream}`, apiKey: 'k', models: ['m1'], maxRpm: 1 },
    ])
    expect((await chat(gw.url)).status).toBe(200)
    const second = await chat(gw.url)
    expect(second.status).toBe(429)
    expect(second.headers.get('retry-after')).toBeTruthy()
  })

  it('rests a provider after its daily token budget is spent', async () => {
    const upstream = await startFakeUpstream()
    const gw = await startGateway([
      { id: 'p', baseUrl: `http://127.0.0.1:${upstream}`, apiKey: 'k', models: ['m1'], dailyTokens: 5 },
    ])
    expect((await chat(gw.url)).status).toBe(200)
    const second = await chat(gw.url)
    expect(second.status).toBe(429)
    const quotas = await fetch(`${gw.url}/v1/gateway/quotas`, { headers: { authorization: 'Bearer tok' } })
    const body = await quotas.json() as { limits: { id: string; exhausted: boolean; tokensToday: number }[] }
    expect(body.limits.find(item => item.id === 'p')).toMatchObject({ exhausted: true, tokensToday: 7 })
  })

  it('counts concurrency in the limiter unit', () => {
    const limits = new GatewayLimits(() => ({ maxConcurrency: 1 }))
    expect(limits.acquire('a')).toBe(true)
    expect(limits.acquire('a')).toBe(false)
    limits.release('a')
    expect(limits.acquire('a')).toBe(true)
  })

  it('lets a rested provider recover after the cooldown instead of disabling it forever', () => {
    let now = Date.UTC(2026, 10, 3, 10, 0, 0)
    const limits = new GatewayLimits(() => ({}), () => now)
    limits.rest('a', 60_000)
    expect(limits.available('a')).toBe(false)
    expect(limits.snapshot('a').exhausted).toBe(true)
    expect(limits.retryAfterMs('a')).toBe(60_000)
    now += 60_001
    expect(limits.available('a')).toBe(true)
    expect(limits.snapshot('a').exhausted).toBe(false)
  })

  it('resets tokensToday when the UTC day rolls over', () => {
    let now = Date.UTC(2026, 10, 3, 23, 59, 0)
    const limits = new GatewayLimits(() => ({ dailyTokens: 5 }), () => now)
    limits.recordTokens('a', 7)
    expect(limits.snapshot('a').tokensToday).toBe(7)
    expect(limits.available('a')).toBe(false)
    now = Date.UTC(2026, 10, 4, 0, 0, 1)
    expect(limits.snapshot('a').tokensToday).toBe(0)
    expect(limits.available('a')).toBe(true)
  })
})
