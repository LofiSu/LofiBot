import fs from 'node:fs'
import { expect, test, vi } from 'vitest'
import { cliTrigger } from '../src/channels/cli.ts'
import { Runtime } from '../src/runtime.ts'
import { tempHome } from './fixtures.ts'
import { ScriptedModel } from './scripted-model.ts'

test('scheduled market Workers receive fixed public sources while ordinary Workers do not', async () => {
  const home = tempHome()
  const runtime = Runtime.create({ home, model: new ScriptedModel(() => ({ text: 'done' })) })
  try {
    const normal = cliTrigger({ id: 'ordinary-source-task', text: 'Summarize a note' })
    runtime.engine.receive(normal)
    const normalTicket = runtime.engine.decide(normal.id, { kind: 'accept', title: 'Note', scope: normal.text, strength: 'explicit', reason: 'test' }).ticketId!
    expect((await runtime['tools'].specsFor('worker', `worker_${normalTicket}`)).map(tool => tool.name)).not.toContain('fetch_market_sources')

    const owner = { source: 'cli', thread: 'local', actor: 'you' }
    const routine = runtime.managedRoutines.createMarketClose(owner, 'CN', 'US', Date.parse('2026-11-26T00:00:00Z')).routines[1]!
    const occurrence = runtime.managedRoutines.occurrence(routine.spec, '2026-11-27T18:20:00.000Z')
    runtime.engine.receive(occurrence)
    const ticketId = runtime.engine.decide(occurrence.id, { kind: 'accept', title: 'US close', scope: occurrence.text, strength: 'explicit', reason: 'test' }).ticketId!
    expect((await runtime['tools'].specsFor('worker', `worker_${ticketId}`)).map(tool => tool.name)).toContain('fetch_market_sources')
    await expect(runtime['tools'].invoke({ id: 'outside-registry', name: 'fetch_market_sources', args: { ids: ['github'] } },
      { role: 'worker', sessionId: `worker_${ticketId}`, ticketId })).rejects.toThrow(/market source/i)
  } finally { await runtime.finish(); fs.rmSync(home, { recursive: true, force: true }) }
})

test('market sources bound Yahoo daily bars to the persisted scheduled occurrence', async () => {
  const home = tempHome()
  const runtime = Runtime.create({ home, model: new ScriptedModel(() => ({ text: 'done' })) })
  const due = '2026-11-27T18:20:00.000Z'
  const previous = '2026-11-25T14:30:00.000Z'
  const latest = '2026-11-27T14:30:00.000Z'
  const transport = vi.fn<typeof fetch>().mockImplementation(async () => new Response(JSON.stringify({
    chart: { result: [{
      timestamp: [previous, latest].map(at => Date.parse(at) / 1000),
      indicators: { quote: [{ close: [100, 110] }] },
    }] },
  })))
  vi.stubGlobal('fetch', transport)
  try {
    const owner = { source: 'cli', thread: 'local', actor: 'you' }
    const early = runtime.managedRoutines.createMarketClose(owner, 'CN', 'US', Date.parse('2026-11-27T18:19:00Z')).routines[1]!
    const occurrence = runtime.managedRoutines.occurrence(early.spec, due)
    runtime.engine.receive(occurrence)
    const ticketId = runtime.engine.decide(occurrence.id, { kind: 'accept', title: 'US close', scope: occurrence.text, strength: 'explicit', reason: 'test' }).ticketId!
    const result = await runtime['tools'].invoke({ id: 'history', name: 'fetch_market_sources', args: { ids: ['sp500'] } },
      { role: 'worker', sessionId: 'worker_' + ticketId, ticketId })

    expect(transport).toHaveBeenCalledTimes(1)
    const url = new URL(String(transport.mock.calls[0]![0]))
    expect(url.searchParams.get('period2')).toBe(String(Date.parse(due) / 1000))
    expect(url.searchParams.has('range')).toBe(false)
    expect(Number(url.searchParams.get('period1'))).toBeLessThan(Date.parse(previous) / 1000)
    expect(result).toMatchObject([{ url: url.href, available: true, data: { latest: { at: latest, close: 110 } } }])
  } finally {
    vi.unstubAllGlobals()
    await runtime.finish()
    fs.rmSync(home, { recursive: true, force: true })
  }
})
