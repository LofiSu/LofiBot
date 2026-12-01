import { afterEach, describe, expect, it } from 'vitest'
import { PluginHost } from '../src/gateway/plugins.ts'
import { UsageLedger } from '../src/gateway/usage.ts'
import { gatewayFixtures } from './helpers/gateway-fixtures.ts'

const cleanup: Array<() => Promise<void>> = []
const { startFakeUpstream, startGateway } = gatewayFixtures(cleanup)
afterEach(async () => {
  while (cleanup.length > 0) await cleanup.pop()!()
})

describe('gateway usage ledger', () => {
  it('records a request and reports it at /v1/gateway/usage', async () => {
    const upstream = await startFakeUpstream()
    const gw = await startGateway([{ id: 'p', baseUrl: `http://127.0.0.1:${upstream}`, apiKey: 'k', models: ['m1'] }])
    const chat = await fetch(`${gw.url}/v1/chat/completions`, {
      method: 'POST',
      headers: { authorization: 'Bearer tok', 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'm1', messages: [{ role: 'user', content: 'hi' }] }),
    })
    expect(chat.status).toBe(200)

    const res = await fetch(`${gw.url}/v1/gateway/usage`, { headers: { authorization: 'Bearer tok' } })
    expect(res.status).toBe(200)
    const body = await res.json() as {
      object: string
      summary: { requests: number; tokens: number; byProviderModel: { provider: string; model: string; requests: number; tokens: number }[] }
      recent: { provider: string; model: string; status: number; ok: boolean; tokens: number }[]
    }
    expect(body.object).toBe('gateway.usage')
    expect(body.summary.requests).toBe(1)
    expect(body.summary.tokens).toBe(7)
    expect(body.summary.byProviderModel[0]).toMatchObject({ provider: 'p', model: 'm1', requests: 1, tokens: 7 })
    expect(body.recent[0]).toMatchObject({ provider: 'p', model: 'm1', status: 200, ok: true, tokens: 7 })
  })

  it('fires the onUsage plugin hook', () => {
    const host = new PluginHost()
    const captured: Record<string, unknown>[] = []
    host.register({ id: 'u', onUsage(row) { captured.push(row) } })
    host.runUsage({ provider: 'p', tokens: 3 })
    expect(captured).toEqual([{ provider: 'p', tokens: 3 }])
  })

  it('aggregates buckets and stays bounded', () => {
    const ledger = new UsageLedger(2)
    ledger.record({ at: 't', protocol: 'chat', provider: 'a', model: 'm', status: 200, latencyMs: 10, tokens: 5, ok: true })
    ledger.record({ at: 't', protocol: 'chat', provider: 'a', model: 'm', status: 500, latencyMs: 20, tokens: 0, ok: false })
    ledger.record({ at: 't', protocol: 'chat', provider: 'b', model: 'n', status: 200, latencyMs: 30, tokens: 9, ok: true })
    expect(ledger.size()).toBe(2)
    const summary = ledger.summary()
    expect(summary.requests).toBe(2)
    expect(summary.errors).toBe(1)
    expect(summary.byProviderModel.map(bucket => bucket.provider).sort()).toEqual(['a', 'b'])
  })
})
