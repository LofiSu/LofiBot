import { spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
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

it('advertises native memory, round-trips native IDs and sends results in assistant-call order', async () => {
  const fetcher = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ content: [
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

it('marks structured tool failures as native errors without misclassifying ordinary result objects', async () => {
  const fetcher = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ content: [{ type: 'text', text: 'done' }] }))
  vi.stubGlobal('fetch', fetcher)
  const structured = { error: 'Permission denied', code: 'PERMISSION_DENIED', retryable: false }
  const results = [{ error: 'Legacy failure' }, structured, { error: 'An observed application field', value: 42 }]
  await new HttpAnthropic('https://fixture.invalid/v1', 'fixture', 'model').complete({
    role: 'worker', tools: [], messages: [
      { role: 'assistant', content: '', toolCalls: results.map((_, index) => ({ id: `call_${index}`, name: 'read_file', args: { path: 'a' } })) },
      ...results.map((result, index) => ({ role: 'tool' as const, toolCallId: `call_${index}`, content: JSON.stringify(result) })),
    ],
  })
  const body = JSON.parse(String(fetcher.mock.calls[0]![1]?.body))
  expect(body.messages.at(-1).content).toEqual([
    { type: 'tool_result', tool_use_id: 'call_0', content: 'Legacy failure', is_error: true },
    { type: 'tool_result', tool_use_id: 'call_1', content: JSON.stringify(structured), is_error: true },
    { type: 'tool_result', tool_use_id: 'call_2', content: JSON.stringify(results[2]) },
  ])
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

it('views owner-imported PNG bytes only on the authorized native loopback request', async () => {
  const data = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4//8/AAX+Av4N70a4AAAAAElFTkSuQmCC'
  const png = Buffer.from(data, 'base64')
  const dest = '/memories/policy.png'
  const bodies: string[] = []
  const server = createServer(async (request, response) => {
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    const body = Buffer.concat(chunks).toString('utf8')
    bodies.push(body)
    const last = JSON.parse(body).messages.at(-1)
    const initial = last?.role !== 'tool' && (!Array.isArray(last?.content)
      || !last.content.some((block: { type: string }) => block.type === 'tool_result'))
    const tool = { command: 'view', path: dest }
    const shouldRead = initial && !body.includes('Reopened without an image request.')
    const native = request.url?.endsWith('/messages')
    response.setHeader('content-type', 'application/json')
    response.end(JSON.stringify(native
      ? { content: [shouldRead
        ? { type: 'tool_use', id: 'toolu_image', name: 'memory', input: tool }
        : body.includes(data)
          ? { type: 'tool_use', id: 'toolu_after_image', name: 'memory_transcript', input: {} }
          : { type: 'text', text: 'Done' }] }
      : { choices: [{ message: shouldRead
        ? { tool_calls: [{ id: 'toolu_image', type: 'function',
          function: { name: 'memory', arguments: JSON.stringify(tool) } }] }
        : { content: 'Done' } }] }))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const home = mkdtempSync(join(tmpdir(), 'anthropic-image-view-'))
  const store = new Store(home)
  try {
    const addr = server.address()
    if (typeof addr !== 'object' || !addr) throw new Error('Loopback did not bind')
    const base = 'http://127.0.0.1:' + addr.port + '/v1'
    const live = new HttpAnthropic(base, 'fixture', 'model')
    const fallback = new HttpOpenAI(base, 'fixture', 'model')
    const redact = (value: string) => value
    const owner = { id: 'router:thread:image-owner', role: 'router' as const }
    const stranger = { id: 'router:thread:stranger', role: 'router' as const }
    const memory = new SessionMemory(store, redact)
    expect(() => memory.importImage({ sessionId: owner.id, role: owner.role }, '/memories/../../escape.png', png)).toThrow()
    expect(() => memory.importImage({ sessionId: owner.id, role: owner.role }, '/memories/wrong.jpg', png)).toThrow(/JPEG/)
    expect(memory.importImage({ sessionId: owner.id, role: owner.role }, dest, png)).toBe('Imported ' + dest)
    const context = { sessionId: owner.id, role: owner.role }
    expect(() => memory.execute(context, { command: 'insert', path: dest, insert_line: 0, insert_text: 'No' })).toThrow(/Text edits/)
    const draft = memory.beginDraft(context)
    draft.execute({ command: 'delete', path: dest })
    const draftId = draft.save(true)
    expect(() => memory.execute(context, { command: 'view', path: dest })).toThrow(/does not exist/)
    memory.reviewDraft(context, draftId, 'restore')
    const metrics = new Metrics(home)
    const log = () => {}
    const tools = new ToolRegistry({
      store, memory, metrics, redact, log,
      ports: {} as RolePorts, env: {} as EnvPort,
      scheduleJob: () => {}, routerTurn: async () => {},
    })
    const worker = { sessionId: 'worker_affected', role: 'worker' as const, ticketId: 'affected' }
    const threadKeys = ['cli:image-a', 'cli:image-b']
    store.putDoc('ticket', worker.ticketId, { id: worker.ticketId, threadKeys, memoryThreadKeys: threadKeys })
    memory.importImage(worker, dest, png)
    let reread: (() => unknown) | undefined
    await tools.invoke({ id: 'toolu_revoked', name: 'memory', args: { command: 'view', path: dest } }, worker, read => { reread = read })
    expect(reread?.()).toMatchObject({ mediaType: 'image/png' })
    store.putDoc('ticket', worker.ticketId, { id: worker.ticketId, threadKeys: [threadKeys[0]], memoryThreadKeys: threadKeys })
    expect(reread?.()).toBeUndefined()

    const journal = new SessionJournal(join(home, 'sessions'), store, log)
    const common = { metrics, tools, journal, redact, log, prompt: 'Read the image.' }
    await runTurn({ ...common, model: live, session: owner })
    await runTurn({ ...common, model: live, session: stranger })
    // Avoid replaying old calls when the same conversation later switches provider.
    const fallbackJournal = new SessionJournal(join(home, 'fallback-sessions'), store, log)
    await runTurn({ ...common, journal: fallbackJournal, model: fallback, session: owner })
    const nativeResult = JSON.parse(bodies[1]!).messages.at(-1).content[0]
    expect(nativeResult).toEqual({ type: 'tool_result', tool_use_id: 'toolu_image', content: [
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data } },
    ] })
    expect(bodies[2]).toContain('Stored image')
    expect(bodies[2]).not.toContain(data)
    const deniedResult = JSON.parse(bodies[4]!).messages.at(-1).content[0]
    expect(deniedResult).toMatchObject({ type: 'tool_result', is_error: true, content: expect.stringMatching(/does not exist/) })
    expect(bodies[6]).toContain('Stored image')
    expect(bodies.filter(body => body.includes(data))).toHaveLength(1)
    expect(JSON.stringify(store.listMessages())).not.toContain(data)
    store.close()
    const reopened = new Store(home)
    try {
      const replayJournal = new SessionJournal(join(home, 'sessions'), reopened, log)
      await runTurn({ ...common, journal: replayJournal, model: live, session: owner,
        prompt: 'Reopened without an image request.' })
      expect(bodies).toHaveLength(8)
      expect(bodies[7]).toContain('Stored image')
      expect(bodies[7]).not.toContain(data)
    } finally {
      reopened.close()
    }
  } finally {
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
    if (store.isOpen) store.close()
    rmSync(home, { recursive: true, force: true })
  }
})

it('imports a bounded owner JPEG and rejects directories and oversized files in the CLI', () => {
  const home = mkdtempSync(join(tmpdir(), 'anthropic-image-import-'))
  const sessionId = 'router:thread:image-cli'
  const at = new Date(0).toISOString()
  const initial = new Store(home)
  initial.upsertSession({ id: sessionId, role: 'router', status: 'idle', heartbeat: at, createdAt: at })
  initial.close()
  const jpeg = Buffer.from('/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAABAAEDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAf/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFAEBAAAAAAAAAAAAAAAAAAAAAP/EABQRAQAAAAAAAAAAAAAAAAAAAAD/2gAMAwEAAhEDEQA/AL+AD//Z', 'base64')
  const file = join(home, 'fixture.jpeg')
  const oversized = join(home, 'oversized.jpeg')
  const path = '/memories/fixture.jpeg'
  const runImport = (filename: string) => spawnSync(process.execPath, [
    '--import', 'tsx', 'src/cli/main.ts', 'memory', 'import-image', '--session', sessionId, '--file', filename, '--path', path,
  ], { env: { ...process.env, LOFIBOT_HOME: home }, encoding: 'utf8' })
  try {
    writeFileSync(file, jpeg)
    writeFileSync(oversized, Buffer.concat([jpeg, Buffer.alloc(128 * 1024)]))
    const symlink = join(home, 'linked.jpeg')
    symlinkSync(file, symlink)
    expect(runImport(symlink).status).toBe(1)
    expect(runImport(home).stderr).toContain('regular file up to 128 KiB')
    expect(runImport(oversized).stderr).toContain('regular file up to 128 KiB')
    const imported = runImport(file)
    expect(imported.status, imported.stderr).toBe(0)
    expect(imported.stdout).toContain('Imported ' + path)
    const store = new Store(home)
    try {
      const image = vi.fn()
      new SessionMemory(store, value => value).execute({ sessionId, role: 'router' }, { command: 'view', path }, image)
      expect(image).toHaveBeenCalledWith({ bytes: jpeg.length, mediaType: 'image/jpeg', data: jpeg.toString('base64') })
    } finally {
      store.close()
    }
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})
