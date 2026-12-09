import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { expect, test } from 'vitest'
import { Store } from '../src/store/sqlite.ts'
import { ManagedRoutines } from '../src/harness/managed-routines.ts'
import { nextRoutineDue, RoutineScheduler } from '../src/harness/routines.ts'

const owner = { source: 'cli', thread: 'alice', actor: 'you' }
const input = { id: 'brief', prompt: 'Read public AI sources', everyMinutes: 5 }

test('persists scoped routines, revisions and reset cursors across reopen', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'lofibot-managed-'))
  let store = new Store(home)
  try {
    let manager = new ManagedRoutines(store, [])
    const created = manager.create(owner, input, 100)
    expect(created.revision).toBe(1)
    expect(store.routineLastRun('brief')).toBe(100)
    expect(manager.list({ ...owner, thread: 'bob' })).toEqual([])
    expect(() => manager.change({ ...owner, thread: 'bob' }, 'brief', 'pause', 200)).toThrow(/owner/)
    expect(manager.change(owner, 'brief', 'update', 200, input).revision).toBe(1)
    expect(store.routineLastRun('brief')).toBe(100)
    const paused = manager.change(owner, 'brief', 'pause', 200)
    expect(paused.revision).toBe(2)
    expect(manager.active()).toEqual([])
    store.close()
    store = new Store(home)
    manager = new ManagedRoutines(store, [])
    expect(manager.list(owner)[0]?.state).toBe('paused')
    expect(manager.change(owner, 'brief', 'resume', 300).revision).toBe(3)
    expect(store.routineLastRun('brief')).toBe(300)
    expect(store.alwaysOnStatus().nextTimerDueAt).toBe(300300)
    expect(manager.current('brief', 1)).toBe(false)
    expect(manager.current('brief', 3)).toBe(true)
    expect(manager.change(owner, 'brief', 'cancel', 400).state).toBe('canceled')
    expect(manager.current('brief', 3)).toBe(false)
    expect(() => manager.change(owner, 'brief', 'resume', 500)).toThrow(/canceled/)
  } finally { store.close(); fs.rmSync(home, { recursive: true, force: true }) }
})

test('reserves file IDs and prevents route override and duplicate creation', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'lofibot-managed-'))
  const store = new Store(home)
  try {
    const manager = new ManagedRoutines(store, [{ ...input, ...owner }])
    expect(() => manager.create(owner, input, 100)).toThrow(/reserved/)
    expect(() => manager.create(owner, { ...input, id: 'other', thread: 'victim' }, 100)).toThrow(/unknown key/)
    manager.create(owner, { ...input, id: 'other' }, 100)
    expect(() => manager.create(owner, { ...input, id: 'other' }, 100)).toThrow(/exists/)
  } finally { store.close(); fs.rmSync(home, { recursive: true, force: true }) }
})

test('managed daily routines require an explicit timezone instead of silently scheduling in UTC', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'lofibot-managed-zone-'))
  const store = new Store(home)
  try {
    const manager = new ManagedRoutines(store, [])
    expect(() => manager.create(owner, { id: 'us-close', prompt: 'At 16:10 America/New_York report the close', at: '16:10' }, 100))
      .toThrow(/timezone.*required/i)
    expect(manager.list(owner)).toEqual([])
    expect(manager.create(owner, { id: 'us-close', prompt: 'Report the close', at: '16:10', timezone: 'America/New_York' }, 100).spec)
      .toMatchObject({ at: '16:10', timezone: 'America/New_York' })
    expect(() => manager.change(owner, 'us-close', 'update', 200, { prompt: 'At 13:10 America/New_York check early close', at: '13:10' }))
      .toThrow(/timezone.*required/i)
    expect(manager.list(owner)[0]?.spec).toMatchObject({ at: '16:10', timezone: 'America/New_York' })
  } finally { store.close(); fs.rmSync(home, { recursive: true, force: true }) }
})

test('market close setup persists separate A-share, US early, and US regular wakeups atomically', async () => {
  const { Runtime } = await import('../src/runtime.ts')
  const { cliTrigger } = await import('../src/channels/cli.ts')
  const { ScriptedModel } = await import('./scripted-model.ts')
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'lofibot-market-close-'))
  const runtime = Runtime.create({ home, model: new ScriptedModel(() => ({ text: 'Done' })) })
  try {
    runtime.start({ inbox: true, routines: false })
    runtime.daemon.stop()
    const trigger = cliTrigger({ id: 'market-close-request', text: '每天 A 股和美股收盘后给我报告，包括提前收盘' })
    runtime.engine.receive(trigger)
    const ticketId = runtime.engine.decide(trigger.id, { kind: 'accept', title: 'Market close reports', scope: trigger.text, strength: 'explicit', reason: 'owner request' }).ticketId!
    const result = runtime.manageRoutine(ticketId, { action: 'create_market_close', chinaPrompt: 'Report A-share close', usPrompt: 'Report US close' }) as { routines: { id: string }[] }
    expect(result).toMatchObject({ routines: [
      { spec: { at: '15:20', timezone: 'Asia/Shanghai' } },
      { spec: { at: '13:20', timezone: 'America/New_York' } },
      { spec: { at: '16:20', timezone: 'America/New_York' } },
    ] })
    expect(result.routines.map(item => item.id)).toEqual([
      expect.stringMatching(/^market-cn-close-[a-f0-9]{8}$/),
      expect.stringMatching(/^market-us-early-[a-f0-9]{8}$/),
      expect.stringMatching(/^market-us-regular-[a-f0-9]{8}$/),
    ])
    expect(runtime.managedRoutines.list({ source: 'cli', thread: 'local', actor: 'you' })).toHaveLength(3)
    expect(() => runtime.manageRoutine(ticketId, { action: 'create_market_close', chinaPrompt: 'Repeat CN', usPrompt: 'Repeat US' })).toThrow(/exists/)
    expect(runtime.managedRoutines.list({ source: 'cli', thread: 'local', actor: 'you' })).toHaveLength(3)
  } finally { await runtime.finish(); fs.rmSync(home, { recursive: true, force: true }) }
})

test('market close routines actually wake at both US close times on an early-close weekday', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'lofibot-market-wake-'))
  const store = new Store(home)
  try {
    const manager = new ManagedRoutines(store, [])
    manager.createMarketClose(owner, 'A-share data', 'US data', Date.parse('2026-11-26T00:00:00Z'))
    const fired: { id: string; at: string }[] = []
    const lastRuns = new Map(manager.active().map(spec => [spec.id, store.routineLastRun(spec.id)!]))
    const scheduler = new RoutineScheduler(() => manager.active(), {
      now: () => Date.parse('2026-11-27T00:00:00Z'),
      lastRun: id => lastRuns.get(id),
      saveLastRun: (id, at) => { lastRuns.set(id, at) },
      fire: trigger => { fired.push({ id: trigger.meta?.routine as string, at: trigger.at }); return 'stored' },
    })
    scheduler.tick(Date.parse('2026-11-26T23:00:00Z'))
    fired.length = 0
    scheduler.tick(Date.parse('2026-11-27T18:19:59Z'))
    expect(fired).toEqual([{ id: expect.stringMatching(/^market-cn-close-/), at: '2026-11-27T07:20:00.000Z' }])
    scheduler.tick(Date.parse('2026-11-27T18:20:00Z'))
    expect(fired.at(-1)).toEqual({ id: expect.stringMatching(/^market-us-early-/), at: '2026-11-27T18:20:00.000Z' })
    scheduler.tick(Date.parse('2026-11-27T21:20:00Z'))
    expect(fired.at(-1)).toEqual({ id: expect.stringMatching(/^market-us-regular-/), at: '2026-11-27T21:20:00.000Z' })
    const early = manager.active().find(spec => spec.id.startsWith('market-us-early-'))!
    expect(new Date(nextRoutineDue(Date.parse('2026-07-02T17:20:00Z'), early)).toISOString())
      .toBe('2026-07-03T17:20:00.000Z')
  } finally { store.close(); fs.rmSync(home, { recursive: true, force: true }) }
})

test('scheduled market wake does not send a canned acknowledgement before its report', async () => {
  const { Runtime } = await import('../src/runtime.ts')
  const { ScriptedModel } = await import('./scripted-model.ts')
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'lofibot-market-ack-'))
  const runtime = Runtime.create({ home, model: new ScriptedModel(() => ({ text: 'done' })) })
  try {
    const routine = runtime.managedRoutines.createMarketClose(owner, 'CN', 'US', 100).routines[0]!
    const trigger = runtime.managedRoutines.occurrence(routine.spec, '2026-12-04T07:20:00.000Z')
    runtime.engine.receive(trigger)
    runtime.engine.decide(trigger.id, { kind: 'accept', title: 'A-share close', scope: trigger.text, strength: 'explicit', reason: 'scheduled owner request' })
    expect(runtime.store.listReplies().filter(reply => reply.purpose === 'acknowledgement')).toEqual([])
  } finally { await runtime.finish(); fs.rmSync(home, { recursive: true, force: true }) }
})

test('market close presets for two owner conversations do not collide', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'lofibot-market-owners-'))
  const store = new Store(home)
  try {
    const manager = new ManagedRoutines(store, [])
    const first = manager.createMarketClose(owner, 'CN', 'US', 100).routines
    const secondOwner = { ...owner, thread: 'bob' }
    const second = manager.createMarketClose(secondOwner, 'CN', 'US', 100).routines
    expect(new Set([...first, ...second].map(item => item.id)).size).toBe(6)
    expect(manager.list(owner)).toHaveLength(3)
    expect(manager.list(secondOwner)).toHaveLength(3)
  } finally { store.close(); fs.rmSync(home, { recursive: true, force: true }) }
})

test('Runtime discovers persisted managed routines while resident and after reopening', async () => {
  const { Runtime } = await import('../src/runtime.ts')
  const { ScriptedModel } = await import('./scripted-model.ts')
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'lofibot-managed-'))
  let now = 100
  let runtime = Runtime.create({ home, model: new ScriptedModel(() => ({ text: 'Done' })), now: () => new Date(now).toISOString() })
  try {
    runtime.start({ inbox: true })
    runtime.managedRoutines.create(owner, input, now)
    expect(runtime.routines?.list().map(spec => spec.id)).toEqual(['brief'])
    now = 300100
    expect(runtime.routines?.tick(now)).toEqual(['brief'])
    runtime.managedRoutines.change(owner, 'brief', 'pause', now)
    expect(runtime.routines?.list()).toEqual([])
    await runtime.finish()
    runtime = Runtime.create({ home, model: new ScriptedModel(() => ({ text: 'Done' })), now: () => new Date(now).toISOString() })
    runtime.start({ inbox: true })
    expect(runtime.managedRoutines.list(owner)[0]?.state).toBe('paused')
    runtime.managedRoutines.change(owner, 'brief', 'resume', now)
    expect(runtime.routines?.list().map(spec => spec.id)).toEqual(['brief'])
  } finally { await runtime.finish(); fs.rmSync(home, { recursive: true, force: true }) }
})

test('queued occurrence is bound to immutable revision, prompt and destination', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'lofibot-managed-'))
  const store = new Store(home)
  try {
    const manager = new ManagedRoutines(store, [])
    manager.create(owner, input, 100)
    const occurrence = manager.occurrence(manager.active()[0]!, new Date(300100).toISOString())
    expect(manager.admits(occurrence)).toBe(true)
    expect(manager.admits({ ...occurrence, text: 'Different instruction' })).toBe(false)
    manager.change(owner, 'brief', 'update', 300200, { ...input, prompt: 'New brief' })
    expect(manager.admits(occurrence)).toBe(false)
    const next = manager.occurrence(manager.active()[0]!, new Date(600200).toISOString())
    expect(next.id).not.toBe(occurrence.id)
    expect(manager.admits(next)).toBe(true)
    manager.change(owner, 'brief', 'cancel', 600300)
    expect(manager.admits(next)).toBe(false)
  } finally { store.close(); fs.rmSync(home, { recursive: true, force: true }) }
})

test('Runtime suppresses a canceled queued occurrence and admits its current successor', async () => {
  const { Runtime } = await import('../src/runtime.ts')
  const { ScriptedModel } = await import('./scripted-model.ts')
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'lofibot-managed-'))
  let now = Date.now()
  const runtime = Runtime.create({ home, model: new ScriptedModel(() => ({ text: 'Done' })), now: () => new Date(now).toISOString(), jobDelayMs: 0 })
  try {
    // Queue while durable ingress is enabled, but stop automatic pumping so correction wins admission.
    runtime.start({ inbox: true, routines: false })
    runtime.daemon.stop()
    const original = runtime.managedRoutines.create(owner, input, now)
    const old = runtime.managedRoutines.occurrence(original.spec, new Date(now + 300000).toISOString())
    runtime.acceptInboxTrigger(old, 'scheduler', true)
    runtime.managedRoutines.change(owner, 'brief', 'pause', now)
    await runtime.drainInbox()
    expect(runtime.store.getDoc('trigger', old.id)).toBeUndefined()
    runtime.managedRoutines.change(owner, 'brief', 'resume', now)
    now += 300000
    const next = runtime.managedRoutines.occurrence(runtime.managedRoutines.active()[0]!, new Date(now).toISOString())
    runtime.acceptInboxTrigger(next, 'scheduler', true)
    await runtime.drainInbox()
    expect(runtime.store.getDoc('trigger', next.id)).toMatchObject({ text: input.prompt, channel: { thread: owner.thread } })
  } finally { await runtime.finish(); fs.rmSync(home, { recursive: true, force: true }) }
})

test('occurrences retain the host channel address including desktop destination', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'lofibot-managed-'))
  const store = new Store(home)
  try {
    const manager = new ManagedRoutines(store, [])
    const destination = { ...owner, address: { desktop: '1', workspaceRoot: '/example/project' } }
    const record = manager.create(destination, input, 100)
    expect(manager.occurrence(record.spec, new Date(300100).toISOString()).channel?.address).toEqual(destination.address)
  } finally { store.close(); fs.rmSync(home, { recursive: true, force: true }) }
})

test.each(['active', 'paused', 'canceled'] as const)('rejects ambiguous configured ID after reopen with a %s managed record', state => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'lofibot-managed-'))
  let store = new Store(home)
  try {
    const manager = new ManagedRoutines(store, [])
    manager.create(owner, input, 100)
    if (state !== 'active') manager.change(owner, 'brief', state === 'paused' ? 'pause' : 'cancel', 200)
    store.close()
    store = new Store(home)
    expect(() => new ManagedRoutines(store, [{ ...input, ...owner }])).toThrow(/conflicts.*brief/)
  } finally { store.close(); fs.rmSync(home, { recursive: true, force: true }) }
})

test.each(['file', 'managed'] as const)('host management rejects self-replication from %s scheduled work', async kind => {
  const { Runtime } = await import('../src/runtime.ts')
  const { ScriptedModel } = await import('./scripted-model.ts')
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'lofibot-managed-'))
  const runtime = Runtime.create({ home, model: new ScriptedModel(() => ({ text: 'Done' })), routines: kind === 'file' ? [{ ...input, ...owner }] : [] })
  try {
    runtime.start({ inbox: true })
    runtime.daemon.stop()
    const spec = kind === 'file' ? { ...input, ...owner } : runtime.managedRoutines.create(owner, input, Date.now()).spec
    const trigger = runtime.managedRoutines.occurrence(spec, new Date().toISOString())
    runtime.engine.receive(trigger)
    const ticketId = runtime.engine.decide(trigger.id, { kind: 'accept', title: 'Scheduled brief', scope: 'Read sources', strength: 'explicit', reason: 'test' }).ticketId!
    expect(() => runtime.manageRoutine(ticketId, { action: 'create', spec: { ...input, id: 'duplicate' } })).toThrow(/scheduled occurrence/)
    expect(runtime.managedRoutines.list(owner).filter(record => record.id === 'duplicate')).toEqual([])
  } finally { await runtime.finish(); fs.rmSync(home, { recursive: true, force: true }) }
})

test('host management binds a normal owner request to its original conversation and clock', async () => {
  const { Runtime } = await import('../src/runtime.ts')
  const { cliTrigger } = await import('../src/channels/cli.ts')
  const { ScriptedModel } = await import('./scripted-model.ts')
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'lofibot-managed-'))
  const now = Date.now()
  const runtime = Runtime.create({ home, model: new ScriptedModel(() => ({ text: 'Done' })), now: () => new Date(now).toISOString() })
  try {
    runtime.start({ inbox: true })
    runtime.daemon.stop()
    const trigger = cliTrigger({ id: 'standing-request', text: 'Every five minutes check the public release notes.' })
    runtime.engine.receive(trigger)
    const ticketId = runtime.engine.decide(trigger.id, { kind: 'accept', title: 'Standing check', scope: trigger.text, strength: 'explicit', reason: 'test' }).ticketId!
    expect(runtime.manageRoutine(ticketId, { action: 'create', spec: input })).toMatchObject({ state: 'active', revision: 1, createdAt: now, spec: { source: trigger.channel!.source, thread: trigger.channel!.thread, actor: trigger.actor.id } })
    expect(runtime.manageRoutine(ticketId, { action: 'list' })).toMatchObject({ routines: [{ id: 'brief' }] })
    expect(runtime.manageRoutine(ticketId, { action: 'pause', id: 'brief' })).toMatchObject({ state: 'paused', revision: 2 })
    expect(runtime.manageRoutine(ticketId, { action: 'resume', id: 'brief' })).toMatchObject({ state: 'active', revision: 3 })
    expect(runtime.manageRoutine(ticketId, { action: 'cancel', id: 'brief' })).toMatchObject({ state: 'canceled', revision: 4 })
  } finally { await runtime.finish(); fs.rmSync(home, { recursive: true, force: true }) }
})

test('Router binds an omitted routine ticket ID to its current accepted turn', async () => {
  const { Runtime } = await import('../src/runtime.ts')
  const { cliTrigger } = await import('../src/channels/cli.ts')
  const { lastPrompt, ScriptedModel } = await import('./scripted-model.ts')
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'lofibot-router-routine-'))
  const model = new ScriptedModel(request => {
    if (request.tools.length === 0 && request.messages.at(-1)?.content.startsWith('MAIN_ASSESSMENT')) {
      return { text: JSON.stringify({ kind: 'accept', title: 'daily close', scope: 'set a routine', strength: 'explicit', reason: 'owner request' }) }
    }
    if (request.role === 'router' && lastPrompt(request).startsWith('TICKET_CREATED')
      && !request.messages.some(message => message.role === 'tool' && message.name === 'manage_routine')) {
      return { toolCalls: [{ id: 'create-routine', name: 'manage_routine', args: { action: 'create', spec: {
        id: 'daily-close', at: '15:05', timezone: 'Asia/Shanghai', prompt: 'Report the A-share close',
      } } }] }
    }
    return { text: 'done' }
  })
  const runtime = Runtime.create({ home, model, env: { LOFIBOT_ALLOW_MOCK_FIXTURE: '1' } })
  try {
    runtime.start({ inbox: true, routines: false })
    runtime.daemon.stop()
    runtime.ingest(cliTrigger({ id: 'routine-router-origin', text: 'Every day after A-share close, report it.' }))
    await runtime.jobsSettled()
    expect(runtime.managedRoutines.list({ source: 'cli', thread: 'local', actor: 'you' })).toMatchObject([
      { id: 'daily-close', state: 'active', spec: { at: '15:05', timezone: 'Asia/Shanghai' } },
    ])
  } finally { await runtime.finish(); fs.rmSync(home, { recursive: true, force: true }) }
})

test('persists only host trace parents across reopen and preserves the original parent on no-op updates', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'lofibot-managed-'))
  let store = new Store(home)
  const first = { traceId: 'a'.repeat(32), spanId: '1'.repeat(16), traceFlags: 1 }
  const second = { traceId: 'b'.repeat(32), spanId: '2'.repeat(16), traceFlags: 1 }
  let current = first
  try {
    let manager = new ManagedRoutines(store, [], () => current)
    manager.create(owner, input, 100)
    expect(manager.parent('brief')).toEqual(first)
    current = second
    manager.change(owner, 'brief', 'update', 200, input)
    expect(manager.parent('brief')).toEqual(first)
    manager.change(owner, 'brief', 'update', 300, { ...input, prompt: 'Corrected brief' })
    expect(manager.parent('brief')).toEqual(second)
    expect(() => manager.create(owner, { ...input, id: 'forged', traceParent: first }, 400)).toThrow(/unknown key/)
    store.close()
    store = new Store(home)
    manager = new ManagedRoutines(store, [])
    expect(manager.parent('brief')).toEqual(second)
  } finally { store.close(); fs.rmSync(home, { recursive: true, force: true }) }
})
