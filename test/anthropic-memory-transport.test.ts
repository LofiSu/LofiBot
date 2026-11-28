import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { createModelFromEnv, HttpAnthropic, HttpOpenAI, requireLiveModelFromEnv, roleModelsFromEnv } from '../src/harness/model.ts'
import { runTurn } from '../src/harness/loop.ts'
import { SessionJournal } from '../src/harness/session.ts'
import { ToolRegistry } from '../src/harness/tools.ts'
import { dreamMemory } from '../src/memory/dream.ts'
import { Runtime } from '../src/runtime.ts'
import { Metrics } from '../src/metrics/metrics.ts'
import type { EnvPort, RolePorts } from '../src/shared/ports.ts'
import { Store } from '../src/store/sqlite.ts'
import { memorySpec, SessionMemory, transcriptSpec } from '../src/memory/tools.ts'

afterEach(() => vi.unstubAllGlobals())

it('opts into native Messages without changing existing Anthropic presets or gateway precedence', () => {
  const env = { LOFIBOT_PROVIDER: 'anthropic-native', ANTHROPIC_API_KEY: 'native-fixture' }
  const model = createModelFromEnv(env)
  expect(model).toBeInstanceOf(HttpAnthropic)
  expect(requireLiveModelFromEnv(env)).toBeInstanceOf(HttpAnthropic)
  expect(roleModelsFromEnv({ ...env, LOFIBOT_WORKER_MODEL: 'worker' }, model).worker).toBeInstanceOf(HttpAnthropic)
  expect(createModelFromEnv({ ...env, LOFIBOT_PROVIDER: 'anthropic' })).toBeInstanceOf(HttpOpenAI)
  expect(createModelFromEnv({ ...env, LOFIBOT_GATEWAY_URL: 'http://localhost', LOFIBOT_GATEWAY_TOKEN: 'fixture' }))
    .toBeInstanceOf(HttpOpenAI)
})

it('preserves OpenAI-compatible reported usage and leaves invalid usage unknown', async () => {
  const fetcher = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({
      usage: { prompt_tokens: 11, completion_tokens: 3, prompt_tokens_details: { cached_tokens: 4 } },
      choices: [{ message: { content: 'first' } }],
    }))
    .mockResolvedValueOnce(Response.json({
      usage: { prompt_tokens: 11, completion_tokens: -3 },
      choices: [{ message: { content: 'second' } }],
    }))
  vi.stubGlobal('fetch', fetcher)
  const model = new HttpOpenAI('https://fixture.invalid/v1', 'fixture-key', 'openai-fixture')
  const request = { role: 'worker' as const, messages: [], tools: [] }
  expect(await model.complete(request)).toMatchObject({
    text: 'first', usage: { inputTokens: 11, outputTokens: 3, cacheReadInputTokens: 4 },
  })
  expect(await model.complete(request)).toEqual({ text: 'second', toolCalls: [] })
})

it('advertises native memory, round-trips native IDs and sends results in assistant-call order', async () => {
  const fetcher = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ usage: { input_tokens: 12, output_tokens: 8, cache_read_input_tokens: 4, cache_creation_input_tokens: 2 }, content: [
      { type: 'text', text: 'I will inspect memory.' },
      { type: 'tool_use', id: 'toolu_write', name: 'memory', input: { command: 'create', path: '/memories/p.md', file_text: 'Preference' } },
      { type: 'tool_use', id: 'toolu_bad', name: 'memory', input: { command: 'view', path: '/outside' } },
    ] }))
    .mockResolvedValueOnce(Response.json({ content: [{ type: 'text', text: 'Done' }] }))
  vi.stubGlobal('fetch', fetcher)
  const model = new HttpAnthropic('https://fixture.invalid/v1', 'fixture-key', 'claude-fixture')
  const home = mkdtempSync(join(tmpdir(), 'anthropic-memory-transport-'))
  const store = new Store(home)
  try {
    const redact = (value: string) => value
    const memory = new SessionMemory(store, redact)
    const metrics = new Metrics(home)
    const log = () => {}
    const tools = new ToolRegistry({
      store, memory, metrics, redact, log,
      ports: {} as RolePorts, env: {} as EnvPort,
      scheduleJob: () => {}, routerTurn: async () => {},
    })
    const session = { id: 'router:thread:fixture', role: 'router' as const }
    const journal = new SessionJournal(join(home, 'sessions'), store, log)
    await runTurn({ metrics, model, tools, journal, redact, log, session, prompt: 'Remember this preference.' })
    expect(store.listMessages(session.id).map(row => JSON.parse(row.body)).filter(entry => entry.usage))
      .toMatchObject([{ role: 'assistant', usage: { inputTokens: 18, outputTokens: 8, cacheReadInputTokens: 4 } }])
    expect(memory.execute({ sessionId: session.id, role: session.role }, { command: 'view', path: '/memories/p.md' }))
      .toContain('Preference')

    fetcher.mockResolvedValueOnce(Response.json({ content: [{ type: 'text', text: 'No edits needed.' }] }))
    await dreamMemory(model, memory, session, redact)
    const manual = JSON.parse(String(fetcher.mock.calls[2]![1]?.body)).tools
      .find((tool: { name: string }) => tool.name === 'memory')
    expect(manual.type).toBeUndefined()
    expect(manual.input_schema.properties).toHaveProperty('evidence_ids')
  } finally {
    store.close()
    rmSync(home, { recursive: true, force: true })
  }
  const [url, request] = fetcher.mock.calls[0]!
  expect(url).toBe('https://fixture.invalid/v1/messages')
  expect(request?.headers).toMatchObject({ 'x-api-key': 'fixture-key', 'anthropic-version': '2023-06-01' })
  expect(request?.redirect).toBe('error')
  const initial = JSON.parse(String(request?.body))
  expect(initial).toMatchObject({
    model: 'claude-fixture',
    system: expect.any(String),
    messages: [{ role: 'user', content: [{ type: 'text', text: 'Remember this preference.' }] }],
  })
  const registered = initial.tools as Array<{ name: string }>
  expect(registered.find(tool => tool.name === 'memory')).toEqual({ type: 'memory_20250818', name: 'memory' })
  expect(registered.find(tool => tool.name === 'memory_transcript')).toMatchObject({ input_schema: transcriptSpec.parameters })
  const followup = JSON.parse(String(fetcher.mock.calls[1]![1]?.body))
  expect(followup.messages.at(-2)).toMatchObject({ role: 'assistant', content: [
    { type: 'text' },
    { type: 'tool_use', id: 'toolu_write', input: { command: 'create' } },
    { type: 'tool_use', id: 'toolu_bad', input: { command: 'view' } },
  ] })
  expect(followup.messages.at(-1)).toEqual({ role: 'user', content: [
    { type: 'tool_result', tool_use_id: 'toolu_write', content: 'Created /memories/p.md' },
    { type: 'tool_result', tool_use_id: 'toolu_bad', content: expect.stringMatching(/under \/memories/), is_error: true },
  ] })
})

it('preserves the OpenAI-compatible tool format and hides native error response content', async () => {
  const fetcher = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ choices: [{ message: { content: 'done' } }] }))
    .mockResolvedValueOnce(new Response('Private prompt was copied into this error', { status: 400 }))
  vi.stubGlobal('fetch', fetcher)
  const request = { role: 'worker' as const, messages: [{ role: 'user' as const, content: 'Test' }], tools: [memorySpec] }
  const base = 'https://fixture.invalid/v1'
  await new HttpOpenAI(base, 'fixture', 'model').complete(request)
  const [url, init] = fetcher.mock.calls[0]!
  expect(url).toBe(base + '/chat/completions')
  expect(JSON.parse(String(init?.body)).tools).toEqual([{
    type: 'function',
    function: { name: 'memory', description: memorySpec.description, parameters: memorySpec.parameters },
  }])
  await expect(new HttpAnthropic(base, 'fixture', 'model').complete(request)).rejects.toThrow(/^HttpAnthropic HTTP 400$/)
})

it('runs automatic Dreaming through the selected native provider without tools', async () => {
  const fetcher = vi.fn<typeof fetch>()
    .mockResolvedValue(Response.json({ content: [{
      type: 'text', text: JSON.stringify({ page: 'Use pnpm.', evidence_ids: [1] }),
    }] }))
  vi.stubGlobal('fetch', fetcher)
  const home = mkdtempSync(join(tmpdir(), 'anthropic-auto-dream-'))
  const seed = new Store(home)
  const id = 'router:thread:fixture'
  const heartbeat = new Date(0).toISOString()
  seed.upsertSession({ id, role: 'router', status: 'idle', heartbeat, createdAt: heartbeat })
  seed.appendMessage(id, 'user', JSON.stringify({ role: 'user', kind: 'message', evidenceText: 'Use pnpm.' }))
  seed.close()
  const model = new HttpAnthropic('https://fixture.invalid', 'fixture', 'model')
  const runtime = Runtime.create({ home, model, env: {} })
  try {
    runtime.start({ assessPending: false })
    const memory = new SessionMemory(runtime.store, value => value)
    await vi.waitFor(() => expect(memory.index({ sessionId: id, role: 'router' })).toContain('/memories/wiki/runtime.md'))
    const [url, init] = fetcher.mock.calls[0]!
    expect(url).toBe('https://fixture.invalid/v1/messages')
    expect(JSON.parse(String(init?.body))).not.toHaveProperty('tools')
  } finally {
    await runtime.finish()
    rmSync(home, { recursive: true, force: true })
  }
})
