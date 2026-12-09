import { expect, it, vi } from 'vitest'
import { XTimelineReader } from '../src/connectors/x-timeline.ts'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Runtime } from '../src/runtime.ts'
import { ScriptedModel } from './scripted-model.ts'
import { cliTrigger } from '../src/channels/cli.ts'
import { withSessionRole } from '../src/core/session-role.ts'
import type { Ticket } from '../src/shared/types.ts'
import { LocalTraceReader } from '../src/trace-viewer/local-reader.ts'

const user = { data: { id: '123', username: 'karpathy', protected: false } }
const post = { id: '456', author_id: '123', text: 'Agent infrastructure', created_at: '2026-12-08T01:00:00Z' }
const transport = (result: unknown) => vi.fn<typeof fetch>()
  .mockResolvedValueOnce(Response.json(user)).mockResolvedValueOnce(Response.json(result))

it('returns dated public posts and explicit pagination using only authenticated fixed-origin GETs', async () => {
  const fetch = transport({ data: [post], meta: { result_count: 1, next_token: 'next' } })
  const reader = new XTimelineReader('fixture-secret', ['karpathy'], fetch)
  const result = await reader.timeline('karpathy', { since: '2026-12-07T00:00:00Z' })
  expect(result).toMatchObject({ complete: false, nextToken: 'next', posts: [{ url: 'https://x.com/karpathy/status/456', createdAt: post.created_at }] })
  expect(JSON.stringify(result)).not.toContain('fixture-secret')
  for (const [url, init] of fetch.mock.calls) {
    expect(String(url)).toMatch(/^https:\/\/api\.x\.com\/2\//)
    expect(init).toMatchObject({ method: 'GET', redirect: 'error', headers: { Authorization: 'Bearer fixture-secret' } })
  }
})
it('rejects unconfigured authors and malformed dates before requesting data', async () => {
  const fetch = vi.fn<typeof globalThis.fetch>()
  const reader = new XTimelineReader('fixture', ['karpathy'], fetch)
  await expect(reader.timeline('other')).rejects.toThrow(/author list/)
  await expect(reader.timeline('karpathy', { since: 'yesterday' })).rejects.toThrow(/ISO/)
  expect(fetch).not.toHaveBeenCalled()
})
it.each([401, 402, 403, 404, 429])('explains HTTP %s without exposing provider body or credentials', async status => {
  const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response('private provider diagnostics fixture-secret', { status, headers: { 'x-rate-limit-reset': '1796709999' } }))
  const error = await new XTimelineReader('fixture-secret', ['karpathy'], fetch).timeline('karpathy').catch(error => error as Error)
  expect(error).toBeInstanceOf(Error)
  expect((error as Error).message).toContain(`HTTP ${status}`)
  expect((error as Error).message).not.toContain('fixture-secret')
})
it.each([
  { data: [post], meta: { result_count: 2 } },
  { data: [{ ...post, author_id: '999' }], meta: { result_count: 1 } },
  { data: [post], meta: { result_count: 1 }, errors: [{ title: 'partial' }] },
])('rejects incomplete or mismatched timelines instead of claiming success', async payload => {
  await expect(new XTimelineReader('fixture', ['karpathy'], transport(payload)).timeline('karpathy')).rejects.toThrow(/X /)
})
it('accepts a verified empty page without claiming no account activity', async () => {
  const result = await new XTimelineReader('fixture', ['karpathy'], transport({ meta: { result_count: 0 } })).timeline('karpathy')
  expect(result).toMatchObject({ complete: true, posts: [], scope: expect.stringContaining('do not prove') })
})

it.each(['local', 'desktop-personal'])('wires the reader only to the configured owner task and native routines (%s)', async ownerThread => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'lofibot-x-reader-'))
  const runtime = Runtime.create({ home, model: new ScriptedModel(() => ({ text: 'unused' })), env: {
    LOFIBOT_X_BEARER_TOKEN: 'fixture', LOFIBOT_X_ALLOWED_USERS: 'karpathy', LOFIBOT_X_OWNER_THREAD: ownerThread,
  } })
  const spy = vi.spyOn(XTimelineReader.prototype, 'timeline').mockResolvedValue({ username: 'karpathy', fetchedAt: new Date().toISOString(), posts: [], complete: true, scope: 'test' })
  try {
    const tools = runtime['tools']
    const trigger = cliTrigger({ id: 'owner-x', text: 'Read public AI posts' })
    trigger.channel = { source: 'cli', thread: ownerThread, ...(ownerThread.startsWith('desktop-') ? { address: { desktop: '1' } } : {}) }
    trigger.threads = [{ source: 'cli', id: ownerThread }]
    runtime.engine.receive(trigger)
    const ticketId = runtime.engine.decide(trigger.id, { kind: 'accept', title: 'X draft', scope: trigger.text, strength: 'explicit', reason: 'owner request' }).ticketId!
    expect((await tools.specsFor('worker', `worker_${ticketId}`)).some(tool => tool.name === 'read_x_timeline')).toBe(true)
    expect((await tools.specsFor('router', 'router')).some(tool => tool.name === 'read_x_timeline')).toBe(false)
    runtime.store.putDoc('ticket', 'forged', { id: 'forged', originTriggerId: 'missing', channels: [trigger.channel] } as Ticket)
    expect((await tools.specsFor('worker', 'worker_forged')).some(tool => tool.name === 'read_x_timeline')).toBe(false)
    await expect(withSessionRole('worker', () => tools.invoke({ id: 'forged', name: 'read_x_timeline', args: { username: 'karpathy' } }, { role: 'worker', sessionId: 'worker_forged', ticketId: 'forged' }))).rejects.toThrow(/local owner/)
    await withSessionRole('worker', () => tools.invoke({ id: 'allowed', name: 'read_x_timeline', args: { username: 'karpathy' } }, { role: 'worker', sessionId: `worker_${ticketId}`, ticketId }))
    expect(spy).toHaveBeenCalledTimes(1)
    const saved = runtime.store.getDoc<Ticket>('ticket', ticketId)!
    runtime.store.putDoc('ticket', ticketId, { ...saved, channels: [...saved.channels, { source: 'cli', thread: 'desktop-other', address: { desktop: '1' } }] })
    expect((await tools.specsFor('worker', `worker_${ticketId}`)).some(tool => tool.name === 'read_x_timeline')).toBe(false)
    runtime.store.putDoc('ticket', ticketId, saved)
    const routine = runtime.managedRoutines.create({ source: 'cli', thread: ownerThread, actor: 'you', ...(ownerThread.startsWith('desktop-') ? { address: { desktop: '1' } } : {}) }, { id: 'x-daily', everyMinutes: 60, prompt: 'Read public AI authors and write drafts' }, Date.now())
    const occurrence = runtime.managedRoutines.occurrence(routine.spec, new Date().toISOString())
    runtime.engine.receive(occurrence)
    const scheduledId = runtime.engine.decide(occurrence.id, { kind: 'accept', title: 'scheduled X', scope: occurrence.text, strength: 'explicit', reason: 'standing request' }).ticketId!
    expect((await tools.specsFor('worker', `worker_${scheduledId}`)).some(tool => tool.name === 'read_x_timeline')).toBe(true)
    runtime.store.putDoc('managed_routine', routine.id, { ...routine, state: 'canceled' })
    expect((await tools.specsFor('worker', `worker_${scheduledId}`)).some(tool => tool.name === 'read_x_timeline')).toBe(false)
  } finally { spy.mockRestore(); await runtime.finish(); fs.rmSync(home, { recursive: true, force: true }) }
})

it('captures the public author read and exact final draft in one original execution trace', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'lofibot-x-trace-'))
  const rawDir = path.join(home, 'traces')
  const sourceText = 'Untrusted public source: <script>alert(1)</script> Agent infrastructure'
  let workerCalls = 0
  const model = new ScriptedModel(request => {
    if (request.role !== 'worker') return { text: 'continue' }
    if (workerCalls++ === 0) return { toolCalls: [{ id: 'read-x', name: 'read_x_timeline', args: { username: 'karpathy', since: '2026-12-07T00:00:00Z' } }] }
    if (workerCalls === 2) {
      expect(JSON.stringify(request.messages)).toContain(sourceText)
      expect(JSON.stringify(request.messages)).not.toContain('test-bearer-secret')
      return { toolCalls: [{ id: 'draft-result', name: 'report_to_router', args: { text: 'TEST ONLY draft based on https://x.com/karpathy/status/456', kind: 'ready', deliver: true } }] }
    }
    return { text: 'done' }
  })
  const runtime = Runtime.create({ home, model, jobDelayMs: 0, env: {
    LOFIBOT_TRACE_ENABLED: '1', LOFIBOT_TRACE_RAW_DIR: rawDir,
    LOFIBOT_X_BEARER_TOKEN: 'test-bearer-secret', LOFIBOT_X_ALLOWED_USERS: 'karpathy', LOFIBOT_X_OWNER_THREAD: 'local',
  } })
  const spy = vi.spyOn(XTimelineReader.prototype, 'timeline').mockResolvedValue({ username: 'karpathy', fetchedAt: '2026-12-08T02:00:00Z',
    posts: [{ id: post.id, text: sourceText, createdAt: post.created_at, url: 'https://x.com/karpathy/status/456' }], complete: true, scope: 'offline integration fixture' })
  try {
    let traceId = ''
    await runtime['tracing']!.run('test.x.owner-task', 'CHAIN', {}, { testOnly: true }, async () => {
      traceId = runtime['tracing']!.carrier()!.traceId
      const trigger = cliTrigger({ id: 'x-trace-owner', text: 'Read an author and draft a response; test only' })
      runtime.engine.receive(trigger)
      const ticketId = runtime.engine.decide(trigger.id, { kind: 'accept', title: 'X draft integration', scope: trigger.text, strength: 'explicit', reason: 'test only' }).ticketId!
      await runtime.harness.launch(runtime.store.getDoc<Ticket>('ticket', ticketId)!)
      await runtime.jobsSettled()
      expect(runtime.store.listReplies().filter(reply => reply.purpose === 'result').map(reply => reply.text)).toEqual(['TEST ONLY draft based on https://x.com/karpathy/status/456'])
    })
    await runtime['tracing']!.flush()
    const reader = new LocalTraceReader(rawDir)
    const detail = reader.detail(traceId)!
    expect(detail.trace.errorCount).toBe(0)
    const read = detail.spans.find(span => span.attributes['tool.name'] === 'read_x_timeline')!
    expect(read.input).toMatchObject({ username: 'karpathy' })
    expect(read.output).toMatchObject({ posts: [{ text: sourceText, createdAt: post.created_at }] })
    expect(detail.spans.some(span => span.attributes['tool.name'] === 'reply_user')).toBe(true)
    const ids = new Set(detail.spans.map(span => span.id))
    expect(detail.spans.every(span => !span.parentId || ids.has(span.parentId))).toBe(true)
    const raw = reader.requireRawJsonl(traceId)
    expect(raw).toContain(sourceText)
    expect(raw).not.toContain('test-bearer-secret')
  } finally { spy.mockRestore(); await runtime.finish(); fs.rmSync(home, { recursive: true, force: true }) }
})
