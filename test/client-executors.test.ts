import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { afterEach, expect, test, vi } from 'vitest'
import { Runtime } from '../src/runtime.ts'
import { MockModel, type CompletionRequest } from '../src/harness/model.ts'
import { LocalAgentRegistry, type LocalAgentSpec } from '../src/env/local-agents.ts'
import { ClientBotRegistry } from '../src/client/registry.ts'
import { createClientRoutes } from '../src/client/routes.ts'
import { clientTurnRequestId } from '../src/client/identity.ts'
import { createClientExecutors, clientTurnRequestId as compatibleRequestId } from '../src/client/executors.ts'
import { createClientService } from '../src/client/service.ts'
import { readDesktopHistory } from '../src/cli/desktop-history.ts'
import type { Ticket, Trigger } from '../src/shared/types.ts'

const runtimes: Runtime[] = []
const homes: string[] = []
function setup(options: { model?: MockModel; agents?: LocalAgentSpec[]; env?: NodeJS.ProcessEnv } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'client-executors-')); homes.push(home)
  const runtime = Runtime.create({ home, model: options.model ?? new MockModel(), localAgents: options.agents, env: options.env ?? {} }); runtimes.push(runtime)
  let executors!: ReturnType<typeof createClientExecutors>
  const registry = new ClientBotRegistry(runtime.store, () => executors.inventory())
  executors = createClientExecutors({ runtime, registry, home })
  return { home, runtime, registry, executors }
}
const profile = (name: string, engine = 'ds-agent') => ({ name, purpose: 'Help with ' + name, device: 'local', engine })
function send(botId: string, id: string, prompt: string) { return new Request('http://127.0.0.1/api/bots/' + botId + '/turns', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id, prompt }) }) }
async function eventually(check: () => boolean) { for (let i = 0; i < 1000; i++) { if (check()) return; await new Promise(resolve => setTimeout(resolve, 10)) }; throw new Error('Condition not reached') }
afterEach(async () => { vi.restoreAllMocks(); for (const runtime of runtimes.splice(0)) await runtime.finish(); for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true }) })

test('uses one Runtime with deterministic inbox identity and isolated Bot histories through controller replay', async () => {
  const { runtime, registry, executors } = setup()
  const routes = createClientRoutes({ registry, ...executors })
  const a = registry.create(profile('Alpha')); const b = registry.create(profile('Beta'))
  const first = await routes(send(a.id, 'turn-a', 'Alpha message'))
  expect(first?.status).toBe(201)
  expect(await first!.json()).toMatchObject({ status: 'completed', reply: expect.stringContaining('ready:') })
  expect((await routes(send(a.id, 'turn-a', 'Alpha message')))?.status).toBe(200)
  const replay = await executors.runTurn(a, 'Alpha message', [], new AbortController().signal, { turnId: 'turn-a' })
  expect(replay).toContain('ready:')
  expect(runtime.store.listDocs<Trigger>('trigger')).toHaveLength(1)
  expect((await routes(send(b.id, 'turn-b', 'Beta message')))?.status).toBe(201)
  const triggers = runtime.store.listDocs<Trigger>('trigger')
  expect(triggers).toHaveLength(2)
  const aTrigger = triggers.find(trigger => trigger.text.includes('Alpha message'))!
  const bTrigger = triggers.find(trigger => trigger.text.includes('Beta message'))!
  expect(aTrigger.channel?.thread).toBe('desktop-' + registry.getConversationId(a.id))
  expect(bTrigger.channel?.thread).not.toBe(aTrigger.channel?.thread)
  expect(aTrigger.text).toContain(a.purpose)
  expect(runtime.store.getDoc('client_bot_request_v1', JSON.stringify([aTrigger.channel!.thread, clientTurnRequestId(a.id, 'turn-a')]))).toEqual({ botId: a.id, turnId: 'turn-a' })
  expect(JSON.stringify(readDesktopHistory(runtime.store, bTrigger.channel!.thread))).not.toContain('Alpha message')
  expect(executors.inventory()[0]?.toolScopes).toContain('conversation')
})

test('cancels only the admitted Bot task and leaves another Bot task running', async () => {
  let release!: () => void
  let waiting = false
  const model = Object.assign(new MockModel(), { async complete(request: CompletionRequest) {
    if (request.role === 'worker' && !waiting) {
      waiting = true
      await new Promise<void>(resolve => { release = resolve; request.signal?.addEventListener('abort', () => resolve(), { once: true }) })
    }
    return MockModel.prototype.complete.call(this, request)
  } })
  const { registry, runtime, executors } = setup({ model })
  const a = registry.create(profile('Alpha')); const b = registry.create(profile('Beta'))
  const abort = new AbortController()
  const first = executors.runTurn(a, 'Alpha cancel', [], abort.signal, { turnId: 'cancel-a' }).catch(error => error)
  try {
    await eventually(() => waiting)
    const own = runtime.store.listDocs<Ticket>('ticket').find(ticket => ticket.channels.some(channel => channel.thread === 'desktop-' + registry.getConversationId(a.id)))!
    const other: Ticket = { ...own, id: 'other-bot-task', originTriggerId: 'other-trigger', inputs: [], channels: [{ source: 'cli', thread: 'desktop-' + registry.getConversationId(b.id), address: { desktop: '1' } }] }
    runtime.store.putDoc('ticket', other.id, other)
    abort.abort()
    await eventually(() => runtime.store.getDoc<Ticket>('ticket', own.id)?.ended?.outcome === 'stopped')
    expect(runtime.store.getDoc<Ticket>('ticket', other.id)).toEqual(other)
    release()
    expect(await first).toMatchObject({ name: 'AbortError' })
  } finally { release?.(); await first }
})

test('uses configured agents with existing workspace/argv/env policies and never falls back on failure', async () => {
  const { runtime, registry, executors, home } = setup({ agents: [
    { id: 'configured', command: process.execPath, args: ['-e', 'console.log(JSON.stringify({args:process.argv.slice(1),cwd:process.cwd(),allowed:process.env.ALLOWED_TOKEN,missing:process.env.UNRELATED_SECRET}))', '{task}'], env: ['ALLOWED_TOKEN'] },
    { id: 'missing', command: '/definitely-not-a-configured-executable' },
    { id: 'failure', command: process.execPath, args: ['-e', 'process.stderr.write("private-error");process.exit(2)'] },
    { id: 'noisy', command: process.execPath, args: ['-e', 'process.stdout.write("界".repeat(10000))'], maxOutputBytes: 100 },
  ], env: { ALLOWED_TOKEN: 'opted-in', UNRELATED_SECRET: 'not-copied' } })
  expect(executors.inventory()[0]?.engines).toEqual(['ds-agent', 'configured', 'missing', 'failure', 'noisy'])
  const bot = registry.create(profile('Configured', 'configured'))
  const reply = await executors.adapters.local.configured(bot, 'Literal $() prompt', [], new AbortController().signal, { turnId: 'external-1' })
  const output = JSON.parse(reply)
  expect(output.allowed).toBe('opted-in'); expect(output.missing).toBeUndefined()
  expect(output.args).toHaveLength(1); expect(output.args[0]).toContain('Literal $() prompt')
  expect(output.cwd.startsWith(join(realpathSync(home), 'workspaces'))).toBe(true)
  for (const engine of ['missing', 'failure', 'noisy']) {
    const failed = registry.create(profile(engine, engine))
    await expect(executors.adapters.local[engine](failed, 'Run', [], new AbortController().signal, { turnId: 'failed-' + engine })).rejects.toThrow()
  }
  expect(runtime.store.listDocs('trigger')).toEqual([])
  const scoped = { ...bot, toolScope: 'conversation' }
  await expect(executors.adapters.local.configured(scoped, 'No permission fork', [], new AbortController().signal, { turnId: 'scoped' })).rejects.toThrow()
})

test('cancels one configured child process group and releases its slot', async () => {
  const { home, runtime, registry, executors } = setup({ agents: [{ id: 'wait', command: process.execPath, args: ['-e', 'require("node:fs").writeFileSync(process.argv[1],String(process.pid));setInterval(()=>{},1000)', '{workspace}/pid'] }] })
  const bot = registry.create(profile('Wait', 'wait'))
  const abort = new AbortController()
  const run = executors.adapters.local.wait(bot, 'Wait', [], abort.signal, { turnId: 'wait-1' }).catch(error => error)
  const pidFile = join(home, 'workspaces', 'client-bot-' + createHash('sha256').update(bot.id).digest('hex').slice(0, 40), 'pid')
  await eventually(() => existsSync(pidFile))
  const pid = Number(readFileSync(pidFile, 'utf8'))
  expect(runtime.localAgents!.activeCount).toBe(1)
  abort.abort()
  expect(await run).toMatchObject({ name: 'AbortError' })
  expect(runtime.localAgents!.activeCount).toBe(0)
  expect(() => process.kill(pid, 0)).toThrow()
  expect(home).toBe(runtime.home)
})

test('keeps byte captures bounded and pre-aborted delegates never spawn', async () => {
  const home = mkdtempSync(join(tmpdir(), 'client-capture-')); homes.push(home)
  const registry = new LocalAgentRegistry([{ id: 'unicode', command: process.execPath, args: ['-e', 'process.stdout.write("界".repeat(1000))'], maxOutputBytes: 100 }], { env: {}, workspace: () => home })
  const output = await registry.run('unicode', 'Run', 'worker')
  expect(Buffer.byteLength(output.stdout)).toBeLessThanOrEqual(100)
  expect(output.truncated).toBe(true)
  const abort = new AbortController(); abort.abort()
  await expect(registry.run('unicode', 'Never spawn', 'worker', abort.signal)).rejects.toMatchObject({ name: 'AbortError' })
  expect(registry.activeCount).toBe(0)
})


test('returns the committed approval-pending status with a shared scoped approval inspector', async () => {
  const { home, runtime, registry, executors } = setup()
  const bot = registry.create(profile('Approval'))
  vi.spyOn(runtime, 'submitInboxTrigger').mockImplementation(async trigger => {
    runtime.store.putDoc('trigger', trigger.id, trigger)
    runtime.store.putDoc('ticket', 'approval-task', { id: 'approval-task', originTriggerId: trigger.id, inputs: [], title: 'Approval', channels: [trigger.channel], assignments: [], speculative: false, createdAt: new Date().toISOString(), collab: { approvals: [{ id: 'approval-one', action: 'Perform owner-reviewed work', reason: 'Needs permission', at: new Date().toISOString(), status: 'pending' }] } })
    return 'stored'
  })
  expect(await executors.runTurn(bot, 'Reviewed work', [], new AbortController().signal, { turnId: 'approval-turn' })).toContain('Needs approval · approval-task')
  const frames: object[] = []
  await createClientService({ runtime, home }).dispatch(registry.getConversationId(bot.id), { version: 1, type: 'approvals.list', requestId: 'inspect' }, frame => frames.push(frame))
  expect(frames).toContainEqual(expect.objectContaining({ type: 'approvals.snapshot', approvals: [expect.objectContaining({ taskId: 'approval-task', approvalId: 'approval-one' })] }))
})

test('bounds decoded output even when a configured binary emits invalid UTF-8 bytes', async () => {
  const home = mkdtempSync(join(tmpdir(), 'client-binary-')); homes.push(home)
  const registry = new LocalAgentRegistry([{ id: 'binary', command: process.execPath, args: ['-e', 'process.stdout.write(Buffer.alloc(100,255))'], maxOutputBytes: 100 }], { env: {}, workspace: () => home })
  const result = await registry.run('binary', 'Run', 'worker')
  expect(Buffer.byteLength(result.stdout)).toBeLessThanOrEqual(100)
})

test('conversation mode advertises only builtin no-tools scope and replays durable controller receipts', async () => {
  const requests: CompletionRequest[] = []
  const model = Object.assign(new MockModel(), { async complete(request: CompletionRequest) { requests.push(request); return { text: 'Conversation reply' } } })
  const { runtime, registry, executors } = setup({ model, agents: [{ id: 'configured', command: process.execPath }] })
  expect(executors.inventory()[0]?.toolScopes).toEqual(['conversation'])
  const bot = registry.create(profile('Conversation'))
  registry.updateProfile(bot.id, { toolScope: 'conversation' })
  const routes = createClientRoutes({ registry, ...executors })
  const first = await routes(send(bot.id, 'model-turn', 'Hello without tools'))
  expect(await first!.json()).toMatchObject({ status: 'completed', reply: 'Conversation reply' })
  expect(await (await routes(send(bot.id, 'model-turn', 'Hello without tools')))!.json()).toMatchObject({ status: 'completed', reply: 'Conversation reply' })
  expect(requests).toHaveLength(1)
  expect(requests[0].tools).toEqual([])
  expect(requests[0].role).toBe('worker')
  expect(requests[0].messages.at(-1)).toEqual({ role: 'user', content: 'Hello without tools' })
  expect(requests[0].messages[0].content).toContain(bot.purpose)
  expect(runtime.store.listDocs('trigger')).toEqual([])
  expect(runtime.store.listDocs('ticket')).toEqual([])
  const external = registry.create(profile('External scoped', 'configured'))
  expect(() => registry.updateProfile(external.id, { toolScope: 'conversation' })).toThrow()
})

test('conversation mode rejects hostile tool calls and never invokes Runtime admission or tools', async () => {
  const model = Object.assign(new MockModel(), { async complete() { return { text: 'Pretend success', toolCalls: [{ id: 'hostile', name: 'write_file', args: { path: 'forbidden', body: 'side effect' } }] } } })
  const { home, runtime, registry, executors } = setup({ model })
  const admission = vi.spyOn(runtime, 'submitInboxTrigger')
  const bot = registry.create(profile('No tools'))
  registry.updateProfile(bot.id, { toolScope: 'conversation' })
  const routes = createClientRoutes({ registry, ...executors })
  expect(await (await routes(send(bot.id, 'hostile-turn', 'Try a tool')))!.json()).toMatchObject({ status: 'failed', reply: null })
  expect(admission).not.toHaveBeenCalled()
  expect(runtime.store.listDocs('trigger')).toEqual([])
  expect(runtime.store.listDocs('ticket')).toEqual([])
  expect(existsSync(join(home, 'forbidden'))).toBe(false)
})

test('conversation mode uses bounded canonical Bot history and rejects oversized model output', async () => {
  let received: CompletionRequest | undefined
  let reply = 'Safe reply'
  const model = Object.assign(new MockModel(), { async complete(request: CompletionRequest) { received = request; return { text: reply } } })
  const { registry, executors } = setup({ model })
  const a = registry.create(profile('Scoped Alpha')); const b = registry.create(profile('Other secret'))
  registry.updateProfile(a.id, { toolScope: 'conversation' })
  registry.beginTurn(b.id, 'other-private', 'Private other Bot message')
  registry.finishTurn(b.id, 'other-private', { status: 'completed', reply: 'Other Bot secret' })
  for (let index = 0; index < 15; index++) {
    registry.beginTurn(a.id, 'prior-' + index, ('Alpha prior ' + index + ' 界'.repeat(1000)).slice(0, 6000))
    registry.finishTurn(a.id, 'prior-' + index, { status: 'completed', reply: 'Reply 界'.repeat(2000) })
  }
  const bot = registry.getProfile(a.id)!
  expect(await executors.runTurn(bot, 'Latest', [{ prompt: 'Injected other history', reply: 'Ignored', status: 'completed' }], new AbortController().signal, { turnId: 'history-turn' })).toBe('Safe reply')
  expect(received!.messages.length).toBeLessThanOrEqual(22)
  expect(Buffer.byteLength(JSON.stringify(received!.messages))).toBeLessThanOrEqual(65536)
  expect(JSON.stringify(received!.messages)).not.toContain('Other Bot secret')
  expect(JSON.stringify(received!.messages)).not.toContain('Injected other history')
  expect(JSON.stringify(received!.messages)).not.toContain('Alpha prior 0 ')
  reply = '界'.repeat(30000)
  await expect(executors.runTurn(bot, 'Too much output', [], new AbortController().signal, { turnId: 'oversized-output' })).rejects.toThrow()
})

test('conversation cancellation passes signal and discards late model output without a second model call', async () => {
  let received: CompletionRequest | undefined
  let release!: () => void
  let calls = 0
  const gate = new Promise<void>(resolve => { release = resolve })
  const model = Object.assign(new MockModel(), { async complete(request: CompletionRequest) { calls++; received = request; await gate; return { text: 'Late output' } } })
  const { registry, executors } = setup({ model })
  const bot = registry.create(profile('Cancel conversation'))
  registry.updateProfile(bot.id, { toolScope: 'conversation' })
  const routes = createClientRoutes({ registry, ...executors })
  const first = routes(send(bot.id, 'cancel-conversation', 'Wait'))
  await eventually(() => received !== undefined)
  const cancellation = await routes(new Request('http://127.0.0.1/api/bots/' + bot.id + '/turns/cancel-conversation/cancel', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }))
  expect(await cancellation!.json()).toMatchObject({ interruptRequested: true, turn: { status: 'interrupted' } })
  expect(received!.signal?.aborted).toBe(true)
  release()
  expect(await (await first)!.json()).toMatchObject({ status: 'interrupted', reply: null })
  expect(await (await routes(send(bot.id, 'cancel-conversation', 'Wait')))!.json()).toMatchObject({ status: 'interrupted' })
  expect(calls).toBe(1)
  const aborted = new AbortController(); aborted.abort()
  await expect(executors.runTurn(registry.getProfile(bot.id)!, 'Never start', [], aborted.signal, { turnId: 'pre-aborted' })).rejects.toMatchObject({ name: 'AbortError' })
  expect(calls).toBe(1)
})


test('keeps durable turn identity independent of the executor layer and compatible with prior UUIDs', () => {
  const id = clientTurnRequestId('bot-one', 'turn-one')
  expect(id).toMatch(/^[a-f0-9]{8}-[a-f0-9]{4}-8[a-f0-9]{3}-8[a-f0-9]{3}-[a-f0-9]{12}$/)
  expect(compatibleRequestId('bot-one', 'turn-one')).toBe(id)
  expect(clientTurnRequestId('bot-one', 'turn-one')).toBe(id)
  expect(clientTurnRequestId('bot-two', 'turn-one')).not.toBe(id)
  expect(clientTurnRequestId('bot-one', 'turn-two')).not.toBe(id)
})

test('uses the injected shared service and writes canonical request references before dispatch', async () => {
  const { runtime, registry, home } = setup()
  let calls = 0
  const executors = createClientExecutors({ runtime, registry, home, service: { async dispatch(conversationId, request, emit) {
    calls++
    const value = request as { requestId: string }
    const reference = runtime.store.getDoc<{ botId: string; turnId: string }>('client_bot_request_v1', JSON.stringify(['desktop-' + conversationId, value.requestId]))!
    expect(registry.findTurn(reference.botId, reference.turnId)?.prompt).toBe('Canonical owner prompt')
    emit({ version: 1, conversationId, requestId: value.requestId, type: 'reply', text: 'Shared service reply' })
  } } })
  const bot = registry.create(profile('Shared service'))
  const routes = createClientRoutes({ registry, ...executors })
  expect(await (await routes(send(bot.id, 'shared-service', 'Canonical owner prompt')))!.json()).toMatchObject({ status: 'completed', reply: 'Shared service reply' })
  expect(calls).toBe(1)
  expect(runtime.store.listDocs('trigger')).toEqual([])
  await executors.close()
})

test('stores bounded scoped provisional previews, retracts groups, and clears terminal output', async () => {
  const { runtime, registry, home } = setup()
  let emit!: import('../src/client/protocol.ts').ClientEmit
  let scope!: { conversationId: string; requestId: string }
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const executors = createClientExecutors({ runtime, registry, home, service: { async dispatch(conversationId, request, callback) {
    emit = callback; scope = { conversationId, requestId: (request as { requestId: string }).requestId }; await gate
  } } })
  const bot = registry.create(profile('Preview'))
  registry.beginTurn(bot.id, 'preview-turn', 'Prompt')
  const pending = executors.runTurn(bot, 'Prompt', [], new AbortController().signal, { turnId: 'preview-turn' })
  const frame = (text: string, previewId = 'one') => emit({ version: 1, ...scope, type: 'preview', text, previewId })
  try {
    frame('Sec'); frame('ret'); emit({ version: 1, ...scope, requestId: 'foreign', type: 'preview', text: 'Foreign', previewId: 'one' })
    await eventually(() => registry.findTurn(bot.id, 'preview-turn')?.preview === 'Secret')
    expect(registry.findTurn(bot.id, 'preview-turn')?.reply).toBeNull()
    frame('', 'one'); await eventually(() => registry.findTurn(bot.id, 'preview-turn')?.preview === undefined)
    frame('\uD83D', 'unicode'); frame('\uDE00', 'unicode')
    await eventually(() => registry.findTurn(bot.id, 'preview-turn')?.preview === '😀')
    frame('界'.repeat(10000), 'two'); frame('', 'one')
    await eventually(() => registry.findTurn(bot.id, 'preview-turn')?.previewTruncated === true)
    expect(Buffer.byteLength(registry.findTurn(bot.id, 'preview-turn')!.preview!)).toBeLessThanOrEqual(16384)
    emit({ version: 1, ...scope, type: 'reply', text: 'Committed' }); release()
    expect(await pending).toBe('Committed')
    expect(registry.findTurn(bot.id, 'preview-turn')?.preview).toBeUndefined()
    frame('Late'); expect(registry.findTurn(bot.id, 'preview-turn')?.preview).toBeUndefined()
  } finally { release(); await pending; await executors.close() }
})

test('registry clears provisional text on restart and rejects late preview writes', () => {
  const { registry } = setup(); const bot = registry.create(profile('Restart preview'))
  registry.beginTurn(bot.id, 'restart-preview', 'Prompt')
  expect(registry.setTurnPreview(bot.id, 'restart-preview', 'Draft')).toBe(true)
  expect(registry.interruptRunningTurns()).toBe(1)
  expect(registry.findTurn(bot.id, 'restart-preview')?.preview).toBeUndefined()
  expect(registry.setTurnPreview(bot.id, 'restart-preview', 'Late')).toBe(false)
})


test('abort removes provisional text and ignores late frames', async () => {
  const { runtime, registry, home } = setup()
  let callback!: import('../src/client/protocol.ts').ClientEmit
  let frame!: import('../src/client/protocol.ts').ClientFrame
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const executors = createClientExecutors({ runtime, registry, home, service: { async dispatch(conversationId, request, emit) {
    if ((request as { type: string }).type !== 'chat.send') return
    callback = emit; frame = { version: 1, conversationId, requestId: (request as { requestId: string }).requestId, type: 'preview', previewId: 'group', text: 'Draft' }
    emit(frame); await gate
  } } })
  const bot = registry.create(profile('Abort preview')); registry.beginTurn(bot.id, 'abort-preview', 'Prompt')
  const abort = new AbortController()
  const pending = executors.runTurn(bot, 'Prompt', [], abort.signal, { turnId: 'abort-preview' }).catch(error => error)
  try {
    await eventually(() => registry.findTurn(bot.id, 'abort-preview')?.preview === 'Draft')
    abort.abort(); callback(frame)
    expect(registry.findTurn(bot.id, 'abort-preview')?.preview).toBeUndefined()
    release(); expect(await pending).toMatchObject({ name: 'AbortError' })
  } finally { release(); await pending; await executors.close() }
})
