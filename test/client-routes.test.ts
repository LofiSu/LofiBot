import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, test } from 'vitest'
import { Store } from '../src/store/index.ts'
import { ClientBotRegistry, memberTurnId } from '../src/client/registry.ts'
import { createClientHistoryRoutes } from '../src/client/history.ts'
import { createClientRoutes, type ClientTurnExecutor } from '../src/client/routes.ts'

const stores: Store[] = []
const homes: string[] = []
const inventory = [{ id: 'local', label: 'This device', status: 'ready', engines: ['ds-agent'], toolScopes: ['conversation'] }]
const profile = (name = 'Bot') => ({ name, purpose: 'Help', device: 'local', engine: 'ds-agent' })
function setup(runTurn: ClientTurnExecutor = async () => 'Done') {
  const home = mkdtempSync(join(tmpdir(), 'client-routes-')); homes.push(home)
  const store = new Store(home); stores.push(store)
  const registry = new ClientBotRegistry(store, inventory)
  return { home, store, registry, routes: createClientRoutes({ registry, runTurn, inventory }) }
}
function request(path = '', input?: unknown, method = input === undefined ? 'GET' : 'POST') {
  return new Request('http://127.0.0.1/api/bots' + path, { method, ...(input === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(input) }) })
}
async function body(response: Response | undefined) { expect(response).toBeDefined(); return response!.json() }
async function eventually(predicate: () => boolean) { for (let i = 0; i < 100; i++) { if (predicate()) return; await new Promise(resolve => setTimeout(resolve, 2)) }; throw new Error('condition not reached') }
afterEach(() => { for (const store of stores.splice(0)) store.close(); for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true }) })

test('serves the workbench inventory and profile/avatar/device/offer mutations through one Store', async () => {
  const { home, registry, routes } = setup()
  expect(await body(await routes(request()))).toMatchObject({ bots: [], devices: [expect.objectContaining({ id: 'local', status: 'ready', engines: ['ds-agent'] })] })
  const bot = await body(await routes(request('', profile())))
  expect(await body(await routes(request('/' + bot.id + '/profile', { name: 'Renamed', purpose: 'New purpose' })))).toMatchObject({ name: 'Renamed' })
  expect(await body(await routes(request('/' + bot.id + '/avatar', { avatar: 'blue', avatarBody: 'lofi-hitori' })))).toMatchObject({ avatar: 'blue', avatarBody: 'lofi-hitori' })
  const second = new Store(home); stores.push(second)
  const other = new ClientBotRegistry(second, inventory)
  expect(other.list()[0]).toMatchObject({ id: bot.id, name: 'Renamed', avatar: 'blue' })
  const device = await body(await routes(request('/devices', { label: 'Office', alias: 'office-host' })))
  expect(device).toMatchObject({ status: 'offline', engines: [] })
  expect((await body(await routes(request()))).devices).toContainEqual(expect.objectContaining({ id: device.id, status: 'offline' }))
  const offer = await body(await routes(request('/offers', profile('Proposed'))))
  expect(registry.list()).toHaveLength(1)
  expect(await body(await routes(request('/offers/' + offer.id + '/decision', { decision: 'accepted', note: 'Reviewed' })))).toMatchObject({ status: 'accepted' })
  expect(await body(await routes(request('/offers/' + offer.id + '/decision', { decision: 'accepted' })))).toMatchObject({ status: 'accepted' })
  expect(other.list()).toHaveLength(2)
  expect((await body(await routes(request('/offers')))).offers).toHaveLength(1)
})

test('claims a durable turn once across controllers and returns history and terminal receipts', async () => {
  let release!: (value: string) => void
  let calls = 0
  const done = new Promise<string>(resolve => { release = resolve })
  const { home, registry, routes } = setup(async (_bot, _prompt, _history, signal) => { expect(signal.aborted).toBe(false); calls++; return done })
  const bot = registry.create(profile())
  const send = request('/' + bot.id + '/turns', { id: 'turn-1', prompt: 'Hello' })
  const first = routes(send)
  await eventually(() => calls === 1)
  const secondStore = new Store(home); stores.push(secondStore)
  const secondRoutes = createClientRoutes({ registry: new ClientBotRegistry(secondStore, inventory), inventory, runTurn: async () => { calls++; return 'Duplicate' } })
  expect(await body(await secondRoutes(request('/' + bot.id + '/turns', { id: 'turn-1', prompt: 'Hello' })))).toMatchObject({ status: 'running' })
  expect((await body(await routes(request('/' + bot.id + '/turns')))).turns).toHaveLength(1)
  release('Reply')
  expect(await body(await first)).toMatchObject({ id: 'turn-1', status: 'completed', reply: 'Reply' })
  expect(await body(await secondRoutes(request('/' + bot.id + '/turns', { id: 'turn-1', prompt: 'Hello' })))).toMatchObject({ status: 'completed', reply: 'Reply' })
  expect(calls).toBe(1)
  expect((await secondRoutes(request('/' + bot.id + '/turns', { id: 'turn-1', prompt: 'Changed' })))?.status).toBe(409)
})

test('dispatches stable member identities, persists cancellation, and never overwrites terminal results', async () => {
  const releases: Array<(value: string) => void> = []
  const signals: AbortSignal[] = []
  const { registry, routes } = setup(async (_bot, _prompt, _history, signal) => { signals.push(signal); return new Promise<string>(resolve => releases.push(resolve)) })
  const a = registry.create(profile('A')); const b = registry.create(profile('B'))
  const team = await body(await routes(request('/teams', { name: 'Team', botIds: [b.id, a.id] })))
  const active = routes(request('/teams/' + team.id + '/dispatch', { id: 'dispatch-1', prompt: 'Work' }))
  await eventually(() => releases.length === 2)
  expect((await body(await routes(request('/teams/' + team.id + '/dispatch')))).dispatches[0]).toMatchObject({ active: true, results: [{ botId: b.id, body: { id: memberTurnId(team.id, 'dispatch-1', b.id), status: 'running' } }, { botId: a.id, body: { status: 'running' } }] })
  expect(await body(await routes(request('/teams/' + team.id + '/dispatch/dispatch-1/cancel', {})))).toMatchObject({ cancelledPending: true, interruptRequested: true, cancelledBeforeAdmission: false, uncertainEffects: true })
  expect(signals.every(signal => signal.aborted)).toBe(true)
  releases.forEach(release => release('Late result'))
  const result = await body(await active)
  expect(result.results.every((item: { body: { status: string } }) => item.body.status === 'interrupted')).toBe(true)
  expect(await body(await routes(request('/teams/' + team.id + '/dispatch', { id: 'dispatch-1', prompt: 'Work' })))).toMatchObject({ results: [{ botId: b.id, body: { status: 'interrupted' } }, { botId: a.id, body: { status: 'interrupted' } }] })
  expect(releases).toHaveLength(2)
})

test('supports encoded legacy identity without granting imported execution and rotates trigger tokens once', async () => {
  const { registry, store, routes } = setup()
  const id = 'legacy:' + 'a'.repeat(64)
  store.putDoc('client_bot_profile_v1', id, { id, version: 1, order: 0, name: 'Imported', purpose: 'Help', createdAt: '', avatar: 'initial', avatarBody: null, avatarSeed: null, execution: { enabled: false, validation: 'pending', device: 'local', deviceId: null, engine: 'ds-agent', toolScope: 'default' }, approvalGranted: false })
  expect(await body(await routes(request('/' + encodeURIComponent(id) + '/turns')))).toEqual({ turns: [] })
  expect((await routes(request('/' + id + '/turns', { id: 'new-turn', prompt: 'Run' })))?.status).toBe(503)
  expect(registry.history(id)).toEqual([])
  const bot = registry.create(profile())
  await routes(request('/' + bot.id + '/profile', { toolScope: 'conversation' }))
  const first = await body(await routes(request('/' + bot.id + '/trigger', { enabled: true, prompt: 'Check' })))
  expect(typeof first.token).toBe('string')
  expect(JSON.stringify(await body(await routes(request('/' + bot.id + '/trigger'))))).not.toContain(first.token)
  const second = await body(await routes(request('/' + bot.id + '/trigger', { enabled: true, prompt: 'New' })))
  expect(registry.authenticateTrigger(bot.id, 'Bearer ' + first.token)).toBeUndefined()
  expect(registry.authenticateTrigger(bot.id, 'Bearer ' + second.token)).toBe('New')
  await routes(request('/' + bot.id + '/trigger', { enabled: false }))
  expect(registry.authenticateTrigger(bot.id, 'Bearer ' + second.token)).toBeUndefined()
})

test('rejects malformed and oversized schemas, unavailable execution and unknown routes', async () => {
  const { routes, registry } = setup()
  expect(await routes(new Request('http://127.0.0.1/other'))).toBeUndefined()
  expect((await routes(request('/unknown')))?.status).toBe(404)
  expect((await routes(request('/bad%2Fid/turns')))?.status).toBe(400)
  expect((await routes(request('', { ...profile(), workspaceRoot: '/tmp' })))?.status).toBe(400)
  expect((await routes(request('', [])))?.status).toBe(400)
  expect((await routes(new Request('http://127.0.0.1/api/bots', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{' })))?.status).toBe(400)
  expect((await routes(request('', { text: 'x'.repeat(65536) })))?.status).toBe(413)
  expect((await routes(new Request('http://127.0.0.1/api/bots', { method: 'DELETE' })))?.status).toBe(405)
  const bot = registry.create(profile())
  const unavailable = createClientRoutes({ registry, inventory, runTurn: undefined })
  expect((await unavailable(request('/' + bot.id + '/turns', { id: 'turn-1', prompt: 'Hello' })))?.status).toBe(503)
  expect(registry.history(bot.id)).toEqual([])
})

test('bounds execution admission, preserves reads and duplicate receipts, and recovers after failures', async () => {
  let release!: () => void
  const done = new Promise<void>(resolve => { release = resolve })
  const { registry } = setup()
  const a = registry.create(profile('A')); const b = registry.create(profile('B'))
  let calls = 0
  const routes = createClientRoutes({ registry, inventory, maxConcurrentTurns: 1, runTurn: async () => { calls++; await done; throw new Error('secret executor failure') } })
  const active = routes(request('/' + a.id + '/turns', { id: 'turn-a', prompt: 'A' }))
  await eventually(() => calls === 1)
  expect((await routes(request('/' + b.id + '/turns', { id: 'turn-b', prompt: 'B' })))?.status).toBe(429)
  expect(await body(await routes(request('/' + a.id + '/turns', { id: 'turn-a', prompt: 'A' })))).toMatchObject({ status: 'running' })
  release()
  expect(await body(await active)).toMatchObject({ status: 'failed' })
  expect(await body(await routes(request('/' + b.id + '/turns', { id: 'turn-b', prompt: 'B' })))).toMatchObject({ status: 'failed' })
  expect(calls).toBe(2)
})

test('uses only exact configured adapters, redacts inventory extras, and probes only saved aliases', async () => {
  const { store, registry } = setup()
  const devices = [{ ...inventory[0], secret: 'do-not-expose' }, { id: 'remote', label: 'Remote', status: 'ready', engines: ['configured'] }]
  let localCalls = 0
  const remoteBots: string[] = []
  const aliases: string[] = []
  // The registry and controller deliberately receive the same inventory.
  const configured = new ClientBotRegistry(store, devices)
  const remote = configured.create({ ...profile('Remote'), device: 'remote', engine: 'configured' })
  const device = registry.addDevice({ label: 'Office', alias: 'office-host' })
  const routes = createClientRoutes({ registry: configured, inventory: () => devices, runTurn: async () => { localCalls++; return 'Local' }, adapters: { remote: { configured: async bot => { remoteBots.push(bot.id); return 'Remote reply' } } }, probeHost: async alias => { aliases.push(alias); return true } })
  expect(JSON.stringify(await body(await routes(request())))).not.toContain('do-not-expose')
  expect(await body(await routes(request('/' + remote.id + '/turns', { id: 'remote-turn', prompt: 'Remote' })))).toMatchObject({ status: 'completed', reply: 'Remote reply' })
  expect(remoteBots).toEqual([remote.id]); expect(localCalls).toBe(0)
  expect(await body(await routes(request('/devices/' + device.id + '/probe', {})))).toMatchObject({ reachable: true, runtimeReady: false })
  expect(aliases).toEqual(['office-host'])
  const noAdapter = createClientRoutes({ registry: configured, inventory: devices, runTurn: async () => { localCalls++; return 'Wrong fallback' } })
  expect((await noAdapter(request('/' + remote.id + '/turns', { id: 'remote-unconfigured', prompt: 'Do not fallback' })))?.status).toBe(503)
  expect(localCalls).toBe(0)
})

test('scopes single-turn cancellation and preserves previously completed turns', async () => {
  let release!: (reply: string) => void
  let signal: AbortSignal | undefined
  const { registry, routes } = setup(async (_bot, _prompt, _history, received) => { signal = received; return new Promise<string>(resolve => { release = resolve }) })
  const a = registry.create(profile('A')); const b = registry.create(profile('B'))
  const first = routes(request('/' + a.id + '/turns', { id: 'turn-a', prompt: 'A' }))
  await eventually(() => signal !== undefined)
  expect((await routes(request('/' + b.id + '/turns/turn-a/cancel', {})))?.status).toBe(404)
  expect(signal?.aborted).toBe(false)
  expect(await body(await routes(request('/' + a.id + '/turns/turn-a/cancel', {})))).toMatchObject({ interruptRequested: true, turn: { status: 'interrupted' } })
  release('Late')
  expect(await body(await first)).toMatchObject({ status: 'interrupted', reply: null })
  registry.beginTurn(a.id, 'done', 'Completed')
  registry.finishTurn(a.id, 'done', { status: 'completed', reply: 'Original' })
  expect(await body(await routes(request('/' + a.id + '/turns/done/cancel', {})))).toMatchObject({ interruptRequested: false, turn: { status: 'completed', reply: 'Original' } })
})

test('never treats an inherited adapter property as a configured executor', async () => {
  const { store } = setup()
  const devices = [{ id: 'remote', status: 'ready', engines: ['toString'] }]
  const registry = new ClientBotRegistry(store, devices)
  const bot = registry.create({ ...profile(), device: 'remote', engine: 'toString' })
  const routes = createClientRoutes({ registry, inventory: devices, adapters: { remote: {} } })
  expect((await routes(request('/' + bot.id + '/turns', { id: 'inherited', prompt: 'No fallback' })))?.status).toBe(503)
  expect(registry.history(bot.id)).toEqual([])
})

test('bounds host probes independently of execution and frees capacity after errors', async () => {
  const { registry } = setup()
  const device = registry.addDevice({ label: 'Office', alias: 'office-host' })
  let release!: () => void
  let started = 0
  const gate = new Promise<void>(resolve => { release = resolve })
  const routes = createClientRoutes({ registry, inventory, maxConcurrentTurns: 1, probeHost: async () => { started++; await gate; throw new Error('private probe diagnostics') } })
  const active = routes(request('/devices/' + device.id + '/probe', {}))
  await eventually(() => started === 1)
  expect((await routes(request('/devices/' + device.id + '/probe', {})))?.status).toBe(429)
  expect((await routes(request()))?.status).toBe(200)
  release()
  expect(await body(await active)).toEqual({ error: 'Workbench request failed.' })
  expect((await routes(request('/devices/' + device.id + '/probe', {})))?.status).toBe(500)
  expect(started).toBe(2)
})


test('reports durable queued cancellation acknowledgement without promising no effects for opaque executors', async () => {
  const { registry } = setup()
  const bot = registry.create(profile('Cancellation acknowledgement'))
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const routes = createClientRoutes({ registry, inventory, runTurn: async (_bot, _prompt, _history, signal, context) => {
    signal.addEventListener('abort', () => context?.onCancelOutcome?.({ cancelledBeforeAdmission: true, uncertainEffects: false, alreadyFinished: false }), { once: true })
    await gate; return 'Discarded after cancellation'
  } })
  const pending = routes(request('/' + bot.id + '/turns', { id: 'queued-ack', prompt: 'Queued' }))
  await eventually(() => registry.findTurn(bot.id, 'queued-ack')?.status === 'running')
  const result = await body(await routes(request('/' + bot.id + '/turns/queued-ack/cancel', {})))
  expect(result).toMatchObject({ interruptRequested: true, cancelledBeforeAdmission: true, uncertainEffects: false, turn: { status: 'interrupted' } })
  release(); await pending
})

test('preserves a committed Runtime result when cancellation acknowledgement says already finished', async () => {
  const { registry } = setup()
  const bot = registry.create(profile('Already finished'))
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const routes = createClientRoutes({ registry, inventory, runTurn: async (_bot, _prompt, _history, signal, context) => {
    signal.addEventListener('abort', () => context?.onCancelOutcome?.({ cancelledBeforeAdmission: false, uncertainEffects: false, alreadyFinished: true }), { once: true })
    await gate; return 'Committed result'
  } })
  const pending = routes(request('/' + bot.id + '/turns', { id: 'finished-ack', prompt: 'Done' }))
  await eventually(() => registry.findTurn(bot.id, 'finished-ack')?.status === 'running')
  expect(await body(await routes(request('/' + bot.id + '/turns/finished-ack/cancel', {})))).toMatchObject({ alreadyFinished: true, uncertainEffects: false, turn: { status: 'running' } })
  release()
  expect(await body(await pending)).toMatchObject({ status: 'completed', reply: 'Committed result' })
})

test('POST turn and refresh responses share bounded history text versions and remote metadata', async () => {
  const { store, registry, routes } = setup(async () => '界'.repeat(200000))
  const bot = registry.create(profile('Large reply'))
  const response = await routes(request('/' + bot.id + '/turns', { id: 'large-post', prompt: 'P'.repeat(6000) }))
  const projected = await body(response)
  expect(Buffer.byteLength(JSON.stringify(projected))).toBeLessThan(256 * 1024)
  expect(projected).toMatchObject({ replyTruncated: true, promptTruncated: true, replyOffset: expect.any(Number), replyVersion: expect.any(String), promptVersion: expect.any(String) })
  const history = createClientHistoryRoutes({ store, registry })
  const get = await body(history(request('/' + bot.id + '/turns')))
  expect(projected).toEqual(get.turns[0])
  const raw = registry.findTurn(bot.id, 'large-post')!
  store.putDoc('client_bot_turn_v1', raw.id, { ...raw, status: 'failed', refreshAvailable: true, remote: { state: 'uncertain', uncertainEffects: true, cancelRequestedAt: 'timestamp'.repeat(10000), secret: 'never-export-this' } })
  const refreshing = createClientRoutes({ registry, inventory, refreshTurn: async () => registry.findTurn(bot.id, raw.id)! })
  const refreshed = await body(await refreshing(request('/' + bot.id + '/turns/' + raw.id + '/refresh', {})))
  expect(refreshed).toMatchObject({ refreshAvailable: true, remote: { state: 'uncertain', uncertainEffects: true }, replyTruncated: true })
  expect(JSON.stringify(refreshed)).not.toContain('never-export-this')
  expect(refreshed.remote.cancelRequestedAt.length).toBeLessThanOrEqual(40)
})


test.each(['中'.repeat(6000), '😀'.repeat(3000), '\u0001'.repeat(5999) + 'x'])('accepts the full message character budget independent of JSON encoding', async prompt => {
  const { registry, routes } = setup(async (_bot, received) => { expect(received).toBe(prompt); return 'Done' })
  const bot = registry.create(profile())
  expect((await routes(request('/' + bot.id + '/turns', { id: 'unicode-budget', prompt })))?.status).toBe(201)
  expect((await routes(request('/' + bot.id + '/turns', { id: 'too-many-characters', prompt: '中'.repeat(6001) })))?.status).toBe(400)
  expect((await routes(request('/' + bot.id + '/turns', { id: 'too-many-bytes', prompt: 'x'.repeat(65536) })))?.status).toBe(413)
})
