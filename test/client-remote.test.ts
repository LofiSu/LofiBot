import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable, Writable } from 'node:stream'
import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { afterEach, expect, test } from 'vitest'
import { Store } from '../src/store/sqlite.ts'
import { ClientBotRegistry } from '../src/client/registry.ts'
import { loadLocalAgentConfig, loadLocalAgents } from '../src/env/local-agents.ts'
import { createRemoteRoutes, createSshTransport, remoteTurnReceiptId, type RemoteRequest, type RemoteReply } from '../src/client/remote.ts'
import { runClientBridge } from '../src/cli/client-bridge.ts'
import { createClientRoutes, type ClientTurnExecutor } from '../src/client/routes.ts'
import { createClientExecutors } from '../src/client/executors.ts'
import { startClientServer } from '../src/client/server.ts'
import { Runtime } from '../src/runtime.ts'
import { MockModel } from '../src/harness/model.ts'

const homes: string[] = []; const stores: Store[] = []; const runtimes: Runtime[] = []
function homeDir() { const home = mkdtempSync(join(tmpdir(), 'client-remote-')); homes.push(home); return home }
afterEach(async () => { for (const runtime of runtimes.splice(0)) await runtime.finish(); for (const store of stores.splice(0)) store.close(); for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true }) })
const identity = { clientId: '12345678-1234-4234-8234-123456789012', botId: 'bot-source', turnId: 'turn-one', engine: 'ds-agent' }
const runRequest: RemoteRequest = { version: 1, type: 'run', ...identity, name: 'Source Bot', purpose: 'Help safely', prompt: 'Literal $() payload', history: [] }
function routeRequest(value: unknown) { return new Request('http://127.0.0.1/api/client-remote', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(value) }) }
function remoteSetup(execute: ClientTurnExecutor = async () => 'Remote reply') {
  const store = new Store(homeDir()); stores.push(store)
  const inventory = () => [{ id: 'local', status: 'ready', engines: ['ds-agent', 'configured'] }]
  const registry = new ClientBotRegistry(store, inventory)
  const executors = { inventory, runTurn: execute, adapters: { local: { configured: execute } } }
  return { store, registry, routes: createRemoteRoutes({ store, registry, executors, controller: createClientRoutes({ registry, ...executors }) }) }
}

test('loads SSH devices from the one local-agents config and rejects alias/profile injection', () => {
  const home = homeDir()
  expect(loadLocalAgentConfig(home, {})).toEqual({ agents: [], devices: [] })
  writeFileSync(join(home, 'local-agents.json'), JSON.stringify([{ id: 'custom', command: 'custom-cli' }]))
  expect(loadLocalAgentConfig(home, {}).devices).toEqual([])
  expect(loadLocalAgents(home, {})[0].id).toBe('custom')
  const config = { version: 1, agents: [], devices: [{ id: 'device-one', transport: 'ssh', alias: 'office-host' }] }
  writeFileSync(join(home, 'local-agents.json'), JSON.stringify(config))
  expect(loadLocalAgentConfig(home, {}).devices).toEqual(config.devices)
  for (const device of [{ ...config.devices[0], alias: '-oProxyCommand=evil' }, { ...config.devices[0], alias: 'host; touch /tmp/no' }, { ...config.devices[0], profile: '/tmp/home' }]) {
    writeFileSync(join(home, 'local-agents.json'), JSON.stringify({ ...config, devices: [device] }))
    expect(() => loadLocalAgentConfig(home, {})).toThrow()
  }
})

test('runs and reconnects to durable scoped receipts without duplicate execution or unknown-engine fallback', async () => {
  let calls = 0
  const { routes, store } = remoteSetup(async () => { calls++; return 'Remote reply' })
  expect(await (await routes(routeRequest({ version: 1, type: 'hello' })))!.json()).toMatchObject({ version: 1, type: 'inventory', engines: ['ds-agent', 'configured'] })
  const first = await (await routes(routeRequest(runRequest)))!.json()
  expect(first).toMatchObject({ type: 'turn', turn: { status: 'completed', reply: 'Remote reply' } })
  expect(await (await routes(routeRequest(runRequest)))!.json()).toEqual(first)
  expect(await (await routes(routeRequest({ version: 1, type: 'status', ...identity })))!.json()).toEqual(first)
  expect(calls).toBe(1)
  const restartedRegistry = new ClientBotRegistry(store, [{ id: 'local', status: 'ready', engines: ['ds-agent'] }])
  const restartedExecutors = { inventory: () => [{ id: 'local', status: 'ready', engines: ['ds-agent'] }], runTurn: async () => { calls++; return 'Wrong' }, adapters: {} }
  const second = createRemoteRoutes({ store, registry: restartedRegistry, executors: restartedExecutors, controller: createClientRoutes({ registry: restartedRegistry, ...restartedExecutors }) })
  expect(await (await second(routeRequest({ version: 1, type: 'status', ...identity })))!.json()).toEqual(first)
  const unknown = await routes(routeRequest({ ...runRequest, engine: 'unknown', turnId: 'other' }))
  expect(unknown!.status).toBe(503); expect(calls).toBe(1)
  expect((await routes(routeRequest({ ...runRequest, home: '/tmp/evil' })))!.status).toBe(400)
  expect((await routes(routeRequest({ ...runRequest, clientId: 'other-owner' })))!.status).toBe(400)
})

test('remote cancellation acknowledges exact scope and completed outcomes remain immutable', async () => {
  let release!: () => void; let signal: AbortSignal | undefined
  const store = new Store(homeDir()); stores.push(store)
  const inventory = () => [{ id: 'local', status: 'ready', engines: ['ds-agent'] }]
  const registry = new ClientBotRegistry(store, inventory)
  const gate = new Promise<void>(resolve => { release = resolve })
  const executors = { inventory, adapters: {}, runTurn: (async (_bot, _prompt, _history, received) => { signal = received; await gate; return 'Late' }) satisfies ClientTurnExecutor }
  const routes = createRemoteRoutes({ store, registry, executors, controller: createClientRoutes({ registry, ...executors }) })
  const pending = routes(routeRequest(runRequest))
  for (let i = 0; !signal && i < 100; i++) await new Promise(resolve => setTimeout(resolve, 2))
  const wrong = await routes(routeRequest({ version: 1, type: 'cancel', ...identity, botId: 'other-bot' }))
  expect(wrong!.status).toBe(404); expect(signal?.aborted).toBe(false)
  const cancel = await (await routes(routeRequest({ version: 1, type: 'cancel', ...identity })))!.json()
  expect(cancel).toMatchObject({ type: 'turn', turn: { status: 'interrupted' }, cancellation: { uncertainEffects: true } })
  expect(signal?.aborted).toBe(true)
  release(); await pending
  expect(await (await routes(routeRequest({ version: 1, type: 'status', ...identity })))!.json()).toMatchObject({ turn: { status: 'interrupted', reply: null } })
})

test('SSH transport uses fixed argv/stdin, bounded captures and closes stalled processes', async () => {
  const calls: Array<{ command: string; args: readonly string[] }> = []
  const transport = createSshTransport({ timeoutMs: 1000, spawnProcess(command, args, options) {
    calls.push({ command, args })
    return spawn(process.execPath, ['-e', 'let s="";process.stdin.on("data",c=>s+=c);process.stdin.on("end",()=>{const r=JSON.parse(s);console.log(JSON.stringify({version:1,type:"inventory",engines:["ds-agent"]}))})'], options)
  } })
  try {
    expect(await transport.request('office-host', { version: 1, type: 'hello' })).toEqual({ version: 1, type: 'inventory', engines: ['ds-agent'] })
    expect(calls[0]).toEqual({ command: 'ssh', args: ['-T', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', '--', 'office-host', 'lofibot client --bridge'] })
    await expect(transport.request('host;evil', runRequest)).rejects.toThrow()
  } finally { await transport.close() }
  const stalled = createSshTransport({ timeoutMs: 1000, spawnProcess(_command, _args, options) { return spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], options) } })
  const pending = stalled.request('office-host', { version: 1, type: 'hello' }).catch(error => error)
  await new Promise(resolve => setTimeout(resolve, 30)); await stalled.close()
  expect(await pending).toBeInstanceOf(Error)
})

test('the stdio bridge attaches the authenticated shared backend without exporting its bearer', async () => {
  const { routes } = remoteSetup()
  const token = 'private-backend-token-that-never-leaves-remote'
  const server = createServer(async (req, res) => {
    expect(req.headers.authorization).toBe('Bearer ' + token)
    let text = ''; for await (const chunk of req) text += chunk
    const response = await routes(routeRequest(JSON.parse(text)))
    res.writeHead(response!.status, { 'content-type': 'application/json' }); res.end(await response!.text())
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address(); if (!address || typeof address === 'string') throw new Error('No address')
  let output = ''
  try {
    await runClientBridge({ home: '/not-a-profile-message', connect: async () => ({ version: 1, address: 'http://127.0.0.1:' + address.port, token }), input: Readable.from([JSON.stringify(runRequest) + '\n']), output: new Writable({ write(chunk, _encoding, done) { output += chunk; done() } }) })
    expect(JSON.parse(output)).toMatchObject({ type: 'turn', turn: { status: 'completed' } })
    expect(output).not.toContain(token)
  } finally { await new Promise<void>(resolve => { server.close(() => resolve()); server.closeIdleConnections() }) }
})

test('executor inventory activates only explicitly configured saved aliases and forwards remote status/cancellation', async () => {
  const home = homeDir(); const runtime = Runtime.create({ home, model: new MockModel(), env: {} }); runtimes.push(runtime)
  let execution!: ReturnType<typeof createClientExecutors>
  const registry = new ClientBotRegistry(runtime.store, () => execution.inventory())
  const device = registry.addDevice({ label: 'Office', alias: 'office-host' })
  writeFileSync(join(home, 'local-agents.json'), JSON.stringify({ version: 1, agents: [], devices: [{ id: device.id, transport: 'ssh', alias: device.alias }] }))
  const requests: RemoteRequest[] = []
  execution = createClientExecutors({ runtime, registry, home, remoteTransport: { async request(alias, frame): Promise<RemoteReply> { expect(alias).toBe('office-host'); requests.push(frame); if (frame.type === 'hello' || frame.type === 'inventory') return { version: 1, type: 'inventory', engines: ['configured'] }; return { version: 1, type: 'turn', turn: { id: remoteTurnReceiptId(frame.clientId, frame.botId, frame.turnId), status: 'completed', reply: 'Remote configured reply' } } }, async close() {} } })
  await execution.ready
  expect(execution.inventory().find(entry => entry.id === device.id)).toMatchObject({ status: 'ready', engines: ['configured'] })
  const bot = registry.create({ name: 'Remote', purpose: 'Help', device: device.id, engine: 'configured' })
  registry.beginTurn(bot.id, 'remote-turn', 'Remote message')
  expect(await execution.adapters[device.id].configured(bot, 'Remote message', [], new AbortController().signal, { turnId: 'remote-turn' })).toBe('Remote configured reply')
  expect(requests.filter(frame => frame.type === 'run')).toHaveLength(1)
  expect(JSON.stringify(requests)).not.toContain(home)
  expect(await execution.probeHost('office-host')).toBe(true)
  await execution.close()
})

test('binding stays stable across explicit engine edits while earlier receipts remain read-only', async () => {
  let calls = 0
  const { routes } = remoteSetup(async () => { calls++; return 'Reply ' + calls })
  const first = await (await routes(routeRequest(runRequest)))!.json()
  expect((await routes(routeRequest({ ...runRequest, turnId: 'turn-two', engine: 'configured' })))!.status).toBe(200)
  expect(await (await routes(routeRequest({ version: 1, type: 'status', ...identity })))!.json()).toEqual(first)
  expect(await (await routes(routeRequest(runRequest)))!.json()).toEqual(first)
  expect(calls).toBe(2)
})

test('imported inactive execution is never activated through a remote binding', async () => {
  const { store, registry, routes } = remoteSetup()
  await routes(routeRequest(runRequest))
  const binding = store.listDocs<{ remoteBotId: string }>('client_remote_binding_v1')[0]
  const raw = store.getDoc<Record<string, unknown>>('client_bot_profile_v1', binding.remoteBotId)!
  store.putDoc('client_bot_profile_v1', binding.remoteBotId, { ...raw, execution: { ...(raw.execution as object), enabled: false, validation: 'pending' } })
  expect((await routes(routeRequest({ ...runRequest, turnId: 'untrusted-new' })))!.status).toBe(503)
  expect(registry.getProfile(binding.remoteBotId)?.executionEnabled).toBe(false)
  expect(registry.findTurn(binding.remoteBotId, 'untrusted-new')).toBeUndefined()
})

test('bridge redacts even a credential echoed inside a valid reply and bounds stalled stdin', async () => {
  const token = 'a'.repeat(40)
  const server = createServer((_req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ version: 1, type: 'turn', turn: { id: 'one', status: 'completed', reply: 'Echo ' + token }, token })) })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address(); if (!address || typeof address === 'string') throw new Error('No address')
  let output = ''
  try {
    await runClientBridge({ home: homeDir(), connect: async () => ({ version: 1, address: 'http://127.0.0.1:' + address.port, token }), input: Readable.from([JSON.stringify(runRequest) + '\n']), output: new Writable({ write(chunk, _encoding, done) { output += chunk; done() } }) })
    expect(output).not.toContain(token)
    expect(JSON.parse(output)).toMatchObject({ turn: { reply: 'Echo [redacted]' } })
    const start = Date.now()
    await runClientBridge({ home: homeDir(), timeoutMs: 40, connect: async () => { throw new Error('must not connect') }, input: new Readable({ read() {} }), output: new Writable({ write(_chunk, _encoding, done) { done() } }) }).catch(() => {})
    expect(Date.now() - start).toBeLessThan(1000)
  } finally { await new Promise<void>(resolve => { server.close(() => resolve()); server.closeIdleConnections() }) }
})

test('transport rejects oversized/multiple frames and reserves bounded capacity for control', async () => {
  const noisy = createSshTransport({ spawnProcess(_command, _args, options) { return spawn(process.execPath, ['-e', 'process.stdout.write("x".repeat(1100000))'], options) } })
  await expect(noisy.request('office', { version: 1, type: 'hello' })).rejects.toThrow(); await noisy.close()
  const stalled = createSshTransport({ maxConcurrent: 2, timeoutMs: 1000, spawnProcess(_command, _args, options) { return spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], options) } })
  const run = stalled.request('office', runRequest).catch(error => error)
  await expect(stalled.request('office', { ...runRequest, turnId: 'overflow' })).rejects.toThrow('capacity')
  const control = stalled.request('office', { version: 1, type: 'cancel', ...identity }).catch(error => error)
  await stalled.close(); expect(await run).toBeInstanceOf(Error); expect(await control).toBeInstanceOf(Error)
})

test('reconnect after a lost run stream polls the same receipt instead of invoking another run', async () => {
  const home = homeDir(); const runtime = Runtime.create({ home, model: new MockModel(), env: {} }); runtimes.push(runtime)
  let execution!: ReturnType<typeof createClientExecutors>
  const registry = new ClientBotRegistry(runtime.store, () => execution.inventory())
  const device = registry.addDevice({ label: 'Office', alias: 'office-host' })
  writeFileSync(join(home, 'local-agents.json'), JSON.stringify({ version: 1, agents: [], devices: [{ id: device.id, transport: 'ssh', alias: device.alias }] }))
  const frames: RemoteRequest[] = []
  execution = createClientExecutors({ runtime, registry, home, remoteTransport: { async request(_alias, frame): Promise<RemoteReply> { frames.push(frame); if (frame.type === 'hello' || frame.type === 'inventory') return { version: 1, type: 'inventory', engines: ['configured'] }; if (frame.type === 'run') throw new Error('disconnected after admission'); return { version: 1, type: 'turn', turn: { id: remoteTurnReceiptId(frame.clientId, frame.botId, frame.turnId), status: 'completed', reply: 'Recovered' } } }, async close() {} } })
  await execution.ready
  const bot = registry.create({ name: 'Remote', purpose: 'Help', device: device.id, engine: 'configured' })
  registry.beginTurn(bot.id, 'same-turn', 'Work')
  expect(await execution.adapters[device.id].configured(bot, 'Work', [], new AbortController().signal, { turnId: 'same-turn' })).toBe('Recovered')
  expect(frames.filter(frame => frame.type === 'run')).toHaveLength(1)
  expect(frames.filter(frame => frame.type === 'status')).toHaveLength(1)
  const [run, status] = frames.filter(frame => frame.type === 'run' || frame.type === 'status') as Array<RemoteRequest & { clientId: string; botId: string; turnId: string }>
  expect([run.clientId, run.botId, run.turnId]).toEqual([status.clientId, status.botId, status.turnId])
  await execution.close()
})

test('bridge lifetime also bounds a stalled backend connector', async () => {
  const start = Date.now()
  await runClientBridge({ home: homeDir(), timeoutMs: 40, connect: async () => new Promise(() => {}), input: Readable.from([JSON.stringify({ version: 1, type: 'hello' })]), output: new Writable({ write(_chunk, _encoding, done) { done() } }) }).catch(() => {})
  expect(Date.now() - start).toBeLessThan(1000)
})

test('bridge lifetime bounds a stalled output consumer', async () => {
  const start = Date.now()
  const output = new Writable({ write() {} })
  await runClientBridge({ home: homeDir(), timeoutMs: 40, connect: async () => { throw new Error('No backend') }, input: Readable.from([JSON.stringify({ version: 1, type: 'hello' })]), output }).catch(() => {})
  expect(Date.now() - start).toBeLessThan(1000)
  expect(output.destroyed).toBe(true)
})

test('remote adapter sends a separate scoped cancel and never infers acknowledgement from SSH loss', async () => {
  const home = homeDir(); const runtime = Runtime.create({ home, model: new MockModel(), env: {} }); runtimes.push(runtime)
  let execution!: ReturnType<typeof createClientExecutors>
  const registry = new ClientBotRegistry(runtime.store, () => execution.inventory())
  const device = registry.addDevice({ label: 'Office', alias: 'office-host' })
  writeFileSync(join(home, 'local-agents.json'), JSON.stringify({ version: 1, agents: [], devices: [{ id: device.id, transport: 'ssh', alias: device.alias }] }))
  const frames: RemoteRequest[] = []; let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  execution = createClientExecutors({ runtime, registry, home, remoteTransport: { async request(_alias, frame): Promise<RemoteReply> {
    frames.push(frame)
    if (frame.type === 'hello' || frame.type === 'inventory') return { version: 1, type: 'inventory', engines: ['configured'] }
    if (frame.type === 'run') { await gate; return { version: 1, type: 'turn', turn: { id: remoteTurnReceiptId(frame.clientId, frame.botId, frame.turnId), status: 'interrupted', reply: null } } }
    release()
    return { version: 1, type: 'turn', turn: { id: remoteTurnReceiptId(frame.clientId, frame.botId, frame.turnId), status: 'interrupted' }, cancellation: { cancelledBeforeAdmission: false, uncertainEffects: true, alreadyFinished: false } }
  }, async close() { release() } } })
  await execution.ready
  const bot = registry.create({ name: 'Remote', purpose: 'Help', device: device.id, engine: 'configured' })
  const abort = new AbortController(); const outcomes: object[] = []
  registry.beginTurn(bot.id, 'cancel-same-turn', 'Work')
  const pending = execution.adapters[device.id].configured(bot, 'Work', [], abort.signal, { turnId: 'cancel-same-turn', onCancelOutcome: value => outcomes.push(value) }).catch(error => error)
  abort.abort()
  expect(await pending).toMatchObject({ name: 'AbortError' })
  expect(frames.filter(frame => frame.type === 'run')).toHaveLength(1)
  expect(frames.filter(frame => frame.type === 'cancel')).toHaveLength(1)
  expect(outcomes).toContainEqual(expect.objectContaining({ uncertainEffects: true }))
  expect(runtime.store.listDocs('trigger')).toEqual([])
  await execution.close()
})

test('unconfigured or mismatched saved SSH aliases remain offline without transport calls', async () => {
  const home = homeDir(); const runtime = Runtime.create({ home, model: new MockModel(), env: {} }); runtimes.push(runtime)
  let execution!: ReturnType<typeof createClientExecutors>
  const registry = new ClientBotRegistry(runtime.store, () => execution.inventory())
  const device = registry.addDevice({ label: 'Office', alias: 'office-host' })
  writeFileSync(join(home, 'local-agents.json'), JSON.stringify({ version: 1, agents: [], devices: [{ id: device.id, transport: 'ssh', alias: 'different-alias' }] }))
  let calls = 0
  execution = createClientExecutors({ runtime, registry, home, remoteTransport: { async request() { calls++; throw new Error('must not connect') }, async close() {} } })
  await execution.ready
  expect(execution.inventory().find(entry => entry.id === device.id)).toMatchObject({ status: 'offline', engines: [] })
  expect(await execution.probeHost('office-host')).toBe(false)
  expect(calls).toBe(0)
  await execution.close()
})

test('remote backend execution shares its Runtime and canonical receipt metadata', async () => {
  const home = homeDir(); const runtime = Runtime.create({ home, model: new MockModel(), env: {} }); runtimes.push(runtime)
  let execution!: ReturnType<typeof createClientExecutors>
  const registry = new ClientBotRegistry(runtime.store, () => execution.inventory())
  execution = createClientExecutors({ runtime, registry, home })
  const routes = createRemoteRoutes({ store: runtime.store, registry, executors: execution, controller: createClientRoutes({ registry, ...execution }) })
  const first = await (await routes(routeRequest(runRequest)))!.json()
  expect(first).toMatchObject({ type: 'turn', turn: { status: 'completed', reply: expect.stringContaining('ready:') } })
  expect(await (await routes(routeRequest(runRequest)))!.json()).toEqual(first)
  expect(runtime.store.listDocs('trigger')).toHaveLength(1)
  const reference = runtime.store.listDocs<{ botId: string; turnId: string }>('client_bot_request_v1')[0]
  expect(registry.findTurn(reference.botId, reference.turnId)?.prompt).toBe(runRequest.prompt)
  await execution.close()
})

test('failed SSH reconnect leaves the configured device offline and never executes locally', async () => {
  const home = homeDir(); const runtime = Runtime.create({ home, model: new MockModel(), env: {} }); runtimes.push(runtime)
  let execution!: ReturnType<typeof createClientExecutors>
  const registry = new ClientBotRegistry(runtime.store, () => execution.inventory())
  const device = registry.addDevice({ label: 'Office', alias: 'office-host' })
  writeFileSync(join(home, 'local-agents.json'), JSON.stringify({ version: 1, agents: [], devices: [{ id: device.id, transport: 'ssh', alias: device.alias }] }))
  execution = createClientExecutors({ runtime, registry, home, remoteTransport: { async request(_alias, frame): Promise<RemoteReply> { if (frame.type === 'hello' || frame.type === 'inventory') return { version: 1, type: 'inventory', engines: ['configured'] }; throw new Error('SSH lost') }, async close() {} } })
  await execution.ready
  const bot = registry.create({ name: 'Remote', purpose: 'Help', device: device.id, engine: 'configured' })
  registry.beginTurn(bot.id, 'unknown-outcome', 'Never fallback')
  await expect(execution.adapters[device.id].configured(bot, 'Never fallback', [], new AbortController().signal, { turnId: 'unknown-outcome' })).rejects.toThrow()
  expect(execution.inventory().find(entry => entry.id === device.id)).toMatchObject({ status: 'offline', engines: [] })
  expect(runtime.store.listDocs('trigger')).toEqual([])
  await execution.close()
})


test('concurrent engine edits cannot change the engine of an already staged remote request', async () => {
  const calls: string[] = []
  const { routes } = remoteSetup(async bot => { calls.push(bot.engine); return bot.engine })
  const [first, second] = await Promise.all([routes(routeRequest(runRequest)), routes(routeRequest({ ...runRequest, turnId: 'other-concurrent', engine: 'configured' }))])
  expect(await first!.json()).toMatchObject({ type: 'turn', turn: { status: 'completed', reply: 'ds-agent' } })
  expect(calls[0]).toBe('ds-agent')
  expect([200, 409]).toContain(second!.status)
})

test('readonly refresh recovers an offline failed attempt after restart without another remote run', async () => {
  let executions = 0; let offline = true
  const remote = remoteSetup(async () => { executions++; return 'Original remote completion' })
  const home = homeDir(); let runtime = Runtime.create({ home, model: new MockModel(), env: {} }); runtimes.push(runtime)
  let execution!: ReturnType<typeof createClientExecutors>
  let registry = new ClientBotRegistry(runtime.store, () => execution.inventory())
  const device = registry.addDevice({ label: 'Office', alias: 'office-host' })
  writeFileSync(join(home, 'local-agents.json'), JSON.stringify({ version: 1, agents: [], devices: [{ id: device.id, transport: 'ssh', alias: device.alias }] }))
  const frames: RemoteRequest[] = []
  const transport = () => ({ async request(_alias: string, frame: RemoteRequest): Promise<RemoteReply> {
    frames.push(frame)
    if (frame.type === 'status' && offline) throw new Error('offline beyond original invocation')
    const result = await (await remote.routes(routeRequest(frame)))!.json() as RemoteReply
    if (frame.type === 'run' && offline) throw new Error('stream lost after execution')
    return result
  }, async close() {} })
  execution = createClientExecutors({ runtime, registry, home, remoteTransport: transport() })
  await execution.ready
  const bot = registry.create({ name: 'Source', purpose: 'Help', device: device.id, engine: 'ds-agent' })
  let routes = createClientRoutes({ registry, ...execution })
  const submitted = await routes(new Request('http://127.0.0.1/api/bots/' + bot.id + '/turns', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: 'offline-turn', prompt: 'Original work' }) }))
  expect(await submitted!.json()).toMatchObject({ status: 'failed', refreshAvailable: true, remote: { uncertainEffects: true } })
  expect(executions).toBe(1)
  await execution.close(); await runtime.finish(); runtimes.splice(runtimes.indexOf(runtime), 1)
  offline = false
  runtime = Runtime.create({ home, model: new MockModel(), env: {} }); runtimes.push(runtime)
  registry = new ClientBotRegistry(runtime.store, () => execution.inventory())
  execution = createClientExecutors({ runtime, registry, home, remoteTransport: transport() }); await execution.ready
  routes = createClientRoutes({ registry, ...execution })
  const refresh = () => routes(new Request('http://127.0.0.1/api/bots/' + bot.id + '/turns/offline-turn/refresh', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }))
  const result = await refresh()
  expect(await result!.json()).toMatchObject({ status: 'completed', reply: 'Original remote completion', refreshAvailable: false, remote: { reconciledFrom: 'failed', uncertainEffects: false } })
  const calls = frames.length; await refresh(); expect(frames).toHaveLength(calls)
  expect(frames.filter(frame => frame.type === 'run')).toHaveLength(1)
  expect(executions).toBe(1)
  await execution.close()
})

test('refresh rejects changed Bot, engine and device bindings before querying any endpoint', async () => {
  const home = homeDir(); const runtime = Runtime.create({ home, model: new MockModel(), env: {} }); runtimes.push(runtime)
  let execution!: ReturnType<typeof createClientExecutors>
  const registry = new ClientBotRegistry(runtime.store, () => execution.inventory())
  const device = registry.addDevice({ label: 'Office', alias: 'office-host' })
  writeFileSync(join(home, 'local-agents.json'), JSON.stringify({ version: 1, agents: [], devices: [{ id: device.id, transport: 'ssh', alias: device.alias }] }))
  let status = 0
  execution = createClientExecutors({ runtime, registry, home, remoteTransport: { async request(_alias, frame): Promise<RemoteReply> { if (frame.type === 'hello') return { version: 1, type: 'inventory', engines: ['ds-agent', 'configured'] }; if (frame.type === 'status') status++; throw new Error('lost stream') }, async close() {} } }); await execution.ready
  const bot = registry.create({ name: 'Source', purpose: 'Help', device: device.id, engine: 'ds-agent' })
  const other = registry.create({ name: 'Other', purpose: 'Help', device: device.id, engine: 'ds-agent' })
  registry.beginTurn(bot.id, 'bound-turn', 'Work')
  await execution.adapters[device.id]['ds-agent'](bot, 'Work', [], new AbortController().signal, { turnId: 'bound-turn' }).catch(() => {})
  registry.finishTurn(bot.id, 'bound-turn', { status: 'failed' })
  const before = status
  await execution.probeHost('office-host')
  await expect(execution.refreshTurn(other.id, 'bound-turn')).rejects.toThrow()
  registry.updateProfile(bot.id, { engine: 'configured' })
  await expect(execution.refreshTurn(bot.id, 'bound-turn')).rejects.toThrow()
  registry.updateProfile(bot.id, { engine: 'ds-agent', device: 'local' })
  await expect(execution.refreshTurn(bot.id, 'bound-turn')).rejects.toThrow()
  expect(status).toBe(before)
  expect(registry.findTurn(bot.id, 'bound-turn')?.status).toBe('failed')
  await execution.close()
})

test('refresh preserves cancellation uncertainty and audit until exact completion evidence arrives', async () => {
  const home = homeDir(); const runtime = Runtime.create({ home, model: new MockModel(), env: {} }); runtimes.push(runtime)
  let execution!: ReturnType<typeof createClientExecutors>
  const registry = new ClientBotRegistry(runtime.store, () => execution.inventory())
  const device = registry.addDevice({ label: 'Office', alias: 'office-host' })
  writeFileSync(join(home, 'local-agents.json'), JSON.stringify({ version: 1, agents: [], devices: [{ id: device.id, transport: 'ssh', alias: device.alias }] }))
  let status: 'running' | 'interrupted' | 'completed' = 'running'; const frames: RemoteRequest[] = []
  execution = createClientExecutors({ runtime, registry, home, remoteTransport: { async request(_alias, frame): Promise<RemoteReply> { frames.push(frame); if (frame.type === 'hello' || frame.type === 'inventory') return { version: 1, type: 'inventory', engines: ['ds-agent'] }; return { version: 1, type: 'turn', turn: { id: remoteTurnReceiptId(frame.clientId, frame.botId, frame.turnId), status, reply: status === 'completed' ? 'Completed before cancellation could prevent effects' : null } } }, async close() {} } }); await execution.ready
  const bot = registry.create({ name: 'Uncertain cancellation', purpose: 'Help', device: device.id, engine: 'ds-agent' })
  registry.beginTurn(bot.id, 'cancel-audit', 'Work')
  const reference = registry.bindRemoteTurn({ clientId: runtime.store.getDoc<{ id: string }>('client_remote_identity_v1', 'owner')!.id, botId: bot.id, turnId: 'cancel-audit', deviceId: device.id, engine: 'ds-agent', alias: device.alias })
  registry.noteRemoteCancellation(bot.id, 'cancel-audit', reference, { cancelledBeforeAdmission: false, uncertainEffects: true, alreadyFinished: false })
  registry.finishTurn(bot.id, 'cancel-audit', { status: 'interrupted' })
  expect(await execution.refreshTurn(bot.id, 'cancel-audit')).toMatchObject({ status: 'interrupted', refreshAvailable: true, remote: { observedStatus: 'running', uncertainEffects: true, cancelOutcome: { uncertainEffects: true } } })
  status = 'interrupted'
  expect(await execution.refreshTurn(bot.id, 'cancel-audit')).toMatchObject({ status: 'interrupted', refreshAvailable: true, remote: { uncertainEffects: true } })
  const raw = runtime.store.getDoc<{ execution: object }>('client_bot_profile_v1', bot.id)!
  runtime.store.putDoc('client_bot_profile_v1', bot.id, { ...raw, execution: { ...raw.execution, enabled: false, validation: 'pending' } })
  status = 'completed'
  expect(await execution.refreshTurn(bot.id, 'cancel-audit')).toMatchObject({ status: 'completed', refreshAvailable: false, remote: { reconciledFrom: 'interrupted', uncertainEffects: false, cancelOutcome: { uncertainEffects: true }, cancelRequestedAt: expect.any(String), cancelAcknowledgedAt: expect.any(String) } })
  expect(registry.getProfile(bot.id)?.executionEnabled).toBe(false)
  expect(frames.filter(frame => frame.type === 'run')).toEqual([])
  await execution.close()
})

test('wrong remote receipt evidence and changed aliases cannot rewrite an uncertain local turn', async () => {
  const home = homeDir(); const runtime = Runtime.create({ home, model: new MockModel(), env: {} }); runtimes.push(runtime)
  let execution!: ReturnType<typeof createClientExecutors>
  const registry = new ClientBotRegistry(runtime.store, () => execution.inventory())
  const device = registry.addDevice({ label: 'Office', alias: 'office-host' })
  writeFileSync(join(home, 'local-agents.json'), JSON.stringify({ version: 1, agents: [], devices: [{ id: device.id, transport: 'ssh', alias: device.alias }] }))
  let calls = 0
  execution = createClientExecutors({ runtime, registry, home, remoteTransport: { async request(_alias, frame): Promise<RemoteReply> { if (frame.type === 'hello' || frame.type === 'inventory') return { version: 1, type: 'inventory', engines: ['ds-agent'] }; calls++; return { version: 1, type: 'turn', turn: { id: 'a-different-receipt', status: 'completed', reply: 'Wrong Bot evidence' } } }, async close() {} } }); await execution.ready
  const bot = registry.create({ name: 'Bound', purpose: 'Help', device: device.id, engine: 'ds-agent' })
  registry.beginTurn(bot.id, 'wrong-proof', 'Work')
  const reference = registry.bindRemoteTurn({ clientId: runtime.store.getDoc<{ id: string }>('client_remote_identity_v1', 'owner')!.id, botId: bot.id, turnId: 'wrong-proof', deviceId: device.id, engine: 'ds-agent', alias: device.alias })
  registry.finishTurn(bot.id, 'wrong-proof', { status: 'failed' })
  const before = registry.findTurn(bot.id, 'wrong-proof')
  await expect(execution.refreshTurn(bot.id, 'wrong-proof')).rejects.toMatchObject({ status: 409, code: 'remote_receipt_mismatch' })
  expect(registry.findTurn(bot.id, 'wrong-proof')).toEqual(before)
  expect(() => registry.reconcileRemoteTurn(bot.id, 'wrong-proof', { ...reference, engine: 'other' }, { receiptId: reference.receiptId, status: 'completed', reply: 'Injected' })).toThrow()
  const raw = runtime.store.getDoc<Record<string, unknown>>('client_bot_device_v1', device.id)!
  runtime.store.putDoc('client_bot_device_v1', device.id, { ...raw, alias: 'a-new-host' })
  await expect(execution.refreshTurn(bot.id, 'wrong-proof')).rejects.toMatchObject({ status: 409, code: 'remote_reference_changed' })
  expect(calls).toBe(1)
  const routes = createClientRoutes({ registry, ...execution })
  expect((await routes(new Request('http://127.0.0.1/api/bots/' + bot.id + '/turns/wrong-proof/refresh', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ engine: 'other' }) })))?.status).toBe(400)
  await execution.close()
})

test('refresh controls have bounded admission and timeout without turning disconnect into cancellation', async () => {
  const home = homeDir(); const runtime = Runtime.create({ home, model: new MockModel(), env: {} }); runtimes.push(runtime)
  let execution!: ReturnType<typeof createClientExecutors>
  const registry = new ClientBotRegistry(runtime.store, () => execution.inventory())
  const device = registry.addDevice({ label: 'Office', alias: 'office-host' })
  writeFileSync(join(home, 'local-agents.json'), JSON.stringify({ version: 1, agents: [], devices: [{ id: device.id, transport: 'ssh', alias: device.alias }] }))
  const frames: RemoteRequest[] = []
  execution = createClientExecutors({ runtime, registry, home, refreshTimeoutMs: 100, remoteTransport: { async request(_alias, frame): Promise<RemoteReply> { frames.push(frame); if (frame.type === 'hello' || frame.type === 'inventory') return { version: 1, type: 'inventory', engines: ['ds-agent'] }; return new Promise(() => {}) }, async close() {} } }); await execution.ready
  const bots = Array.from({ length: 5 }, (_, index) => {
    const bot = registry.create({ name: 'Control ' + index, purpose: 'Help', device: device.id, engine: 'ds-agent' })
    const turnId = 'control-turn-' + index
    registry.beginTurn(bot.id, turnId, 'Work')
    registry.bindRemoteTurn({ clientId: runtime.store.getDoc<{ id: string }>('client_remote_identity_v1', 'owner')!.id, botId: bot.id, turnId, deviceId: device.id, engine: 'ds-agent', alias: device.alias })
    registry.finishTurn(bot.id, turnId, { status: 'failed' }); return { ...bot, testTurnId: turnId }
  })
  const pending = bots.slice(0, 4).map(bot => execution.refreshTurn(bot.id, bot.testTurnId).catch(error => error))
  const duplicate = execution.refreshTurn(bots[0].id, bots[0].testTurnId).catch(error => error)
  await expect(execution.refreshTurn(bots[4].id, bots[4].testTurnId)).rejects.toMatchObject({ status: 429, code: 'remote_refresh_overloaded' })
  for (const result of await Promise.all([...pending, duplicate])) expect(result).toMatchObject({ status: 503, code: 'remote_status_unavailable' })
  expect(frames.filter(frame => frame.type === 'status')).toHaveLength(4)
  expect(frames.filter(frame => frame.type === 'cancel' || frame.type === 'run')).toEqual([])
  expect(registry.findTurn(bots[0].id, bots[0].testTurnId)).toMatchObject({ status: 'failed', refreshAvailable: true, remote: { uncertainEffects: true } })
  await execution.close()
})


test.each(['bridge-run-ui-cancel', 'ui-run-bridge-cancel'] as const)('one controller aborts the actual executor across %s', async direction => {
  const store = new Store(homeDir()); stores.push(store)
  const inventory = () => [{ id: 'local', status: 'ready', engines: ['ds-agent'] }]
  const registry = new ClientBotRegistry(store, inventory)
  let signal: AbortSignal | undefined
  let release!: () => void
  let hold = false
  const gate = new Promise<void>(resolve => { release = resolve })
  const executors = { inventory, runTurn: async (_bot: unknown, _prompt: unknown, _history: unknown, received: AbortSignal) => {
    if (!hold) return 'Seed receipt'
    signal = received; await gate
    return 'Late result must not become a committed reply'
  } }
  const controller = createClientRoutes({ registry, ...executors })
  const remote = createRemoteRoutes({ store, registry, executors, controller })
  const token = 'shared-controller-owner-token-1234567890'
  const server = await startClientServer({ token, service: { async dispatch() {} }, handleRequest: async request => await remote(request) ?? await controller(request) })
  const bridge = async (frame: RemoteRequest) => {
    let output = ''
    await runClientBridge({ home: '/unused-connector-home', connect: async () => ({ version: 1, address: server.address, token }), input: Readable.from([JSON.stringify(frame) + '\n']), output: new Writable({ write(chunk, _encoding, done) { output += chunk; done() } }) })
    return JSON.parse(output) as RemoteReply
  }
  const ui = async (path: string, body: object) => {
    const response = await fetch(server.address + path, { method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' }, body: JSON.stringify(body) })
    expect(response.status).toBeLessThan(300)
    return response.json()
  }
  let pending: Promise<unknown> | undefined
  try {
    expect(await bridge(runRequest)).toMatchObject({ turn: { status: 'completed', reply: 'Seed receipt' } })
    const bot = registry.list()[0]
    const current = { ...identity, turnId: 'cross-cancel' }
    const receiptId = remoteTurnReceiptId(current.clientId, current.botId, current.turnId)
    hold = true
    pending = direction === 'bridge-run-ui-cancel'
      ? bridge({ ...runRequest, ...current })
      : ui('/api/bots/' + bot.id + '/turns', { id: receiptId, prompt: runRequest.type === 'run' ? runRequest.prompt : 'Work' })
    for (let attempt = 0; !signal && attempt < 100; attempt++) await new Promise(resolve => setTimeout(resolve, 5))
    expect(signal).toBeDefined()
    if (direction === 'bridge-run-ui-cancel') {
      expect(await ui('/api/bots/' + bot.id + '/turns/' + receiptId + '/cancel', {})).toMatchObject({ interruptRequested: true, uncertainEffects: true, turn: { status: 'interrupted' } })
    } else {
      expect(await bridge({ version: 1, type: 'cancel', ...current })).toMatchObject({ turn: { id: receiptId, status: 'interrupted' }, cancellation: { uncertainEffects: true, alreadyFinished: false } })
    }
    expect(signal!.aborted).toBe(true)
    release(); await pending
    expect(registry.findTurn(bot.id, receiptId)).toMatchObject({ status: 'interrupted', reply: null })
    expect(await bridge({ version: 1, type: 'status', ...current })).toMatchObject({ turn: { id: receiptId, status: 'interrupted', reply: null } })
    expect(await bridge({ version: 1, type: 'cancel', ...current })).toMatchObject({ cancellation: { alreadyFinished: true, uncertainEffects: false } })
  } finally { release(); await pending; await server.close() }
})
