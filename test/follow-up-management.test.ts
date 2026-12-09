import fs from 'node:fs'
import { afterEach, expect, it, vi } from 'vitest'
import { cliTrigger } from '../src/channels/cli.ts'
import { bindRolePorts } from '../src/core/role-ports.ts'
import { withSessionRole } from '../src/core/session-role.ts'
import { LocalEnv } from '../src/env/local-env.ts'
import { ToolRegistry } from '../src/harness/tools.ts'
import { Runtime } from '../src/runtime.ts'
import { ScriptedModel } from './scripted-model.ts'
import { tempHome } from './fixtures.ts'

const runtimes: Runtime[] = []
afterEach(async () => { vi.restoreAllMocks(); for (const runtime of runtimes.splice(0)) { await runtime.finish(); fs.rmSync(runtime.home, { recursive: true, force: true }) } })
function setup() {
  const runtime = Runtime.create({ home: tempHome(), model: new ScriptedModel(() => ({ text: 'Done' })), jobDelayMs: 0 })
  runtimes.push(runtime); runtime.start({ inbox: true })
  const trigger = cliTrigger({ id: 'manage-timer', text: 'Please manage a future check' })
  runtime.engine.receive(trigger)
  const ticketId = runtime.engine.decide(trigger.id, { kind: 'accept', title: 'Future check', scope: 'Check later', strength: 'explicit', reason: 'test' }).ticketId!
  runtime.store.scheduleFollowUp({ id: 'original', ticketId, dueAt: Date.now() + 180_000, instruction: 'Check once' })
  const tools = new ToolRegistry({ store: runtime.store, ports: bindRolePorts(runtime.engine), env: new LocalEnv(`${runtime.home}/workspaces`), metrics: runtime.metrics,
    redact: String, log: () => {}, scheduleJob: () => {}, routerTurn: async () => {},
    manageFollowUp: (id, request) => runtime.manageFollowUp(id, request),
  })
  const call = (args: Record<string, unknown>) => withSessionRole('worker', () => tools.invoke({ id: 'management', name: 'manage_follow_up', args }, { sessionId: `worker_${ticketId}`, role: 'worker', ticketId }))
  return { runtime, tools, ticketId, call }
}

it('lists real timer IDs and atomically replaces an occurrence on owner correction', async () => {
  const { runtime, ticketId, call } = setup()
  expect(await call({ action: 'list' })).toMatchObject({ timers: [{ id: 'original', state: 'pending' }] })
  const dueAt = Date.now() + 300_000
  const result = await call({ action: 'update', id: 'original', due_at: new Date(dueAt).toISOString(), instruction: 'Use the corrected deadline' })
  expect(result).toMatchObject({ replacedId: 'original', scheduled: true })
  expect(runtime.store.getFollowUp(ticketId, 'original')?.state).toBe('canceled')
  expect(runtime.store.listFollowUps(ticketId).filter(timer => timer.state === 'pending')).toMatchObject([{ dueAt, instruction: 'Use the corrected deadline' }])
})

it('rejects invalid corrections and rolls back a failed replacement', async () => {
  const { runtime, ticketId, call } = setup()
  await expect(call({ action: 'update', id: 'original', due_at: '2000-01-01T00:00:00Z' })).rejects.toThrow(/one minute/)
  expect(runtime.store.getFollowUp(ticketId, 'original')?.state).toBe('pending')
  vi.spyOn(runtime.store, 'scheduleFollowUp').mockImplementation(() => { throw new Error('disk fault') })
  await expect(call({ action: 'update', id: 'original', due_at: new Date(Date.now() + 300_000).toISOString() })).rejects.toThrow('disk fault')
  expect(runtime.store.getFollowUp(ticketId, 'original')?.state).toBe('pending')
})

it('prevents cross-ticket Worker changes and excludes Watchdog', async () => {
  const { runtime, tools, ticketId, call } = setup()
  await expect(call({ action: 'cancel', id: 'original', ticketId: 'other' })).rejects.toThrow(/current worker ticket/)
  expect(runtime.store.getFollowUp(ticketId, 'original')?.state).toBe('pending')
  expect((await tools.specsFor('watchdog')).map(tool => tool.name)).not.toContain('manage_follow_up')
  expect(await call({ action: 'cancel', id: 'original' })).toMatchObject({ canceled: true })
  expect(await call({ action: 'cancel', id: 'original' })).toMatchObject({ canceled: false })
})

it('enforces Router shard ownership before listing or mutating a timer', async () => {
  const { tools, runtime, ticketId } = setup()
  const invoke = (sessionId: string) => withSessionRole('router', () => tools.invoke({ id: 'router-management', name: 'manage_follow_up', args: { action: 'list', ticketId } }, { sessionId, role: 'router' }))
  expect(await invoke('router')).toMatchObject({ ticketId, timers: [{ id: 'original' }] })
  await expect(invoke('router:other')).rejects.toThrow(/does not own/)
  expect(runtime.store.getFollowUp(ticketId, 'original')?.state).toBe('pending')
})

it('leaves an unchanged legacy occurrence intact instead of canceling and recreating it', async () => {
  const { runtime, ticketId, call } = setup()
  const timer = runtime.store.getFollowUp(ticketId, 'original')!
  expect(await call({ action: 'update', id: 'original', due_at: new Date(timer.dueAt).toISOString() })).toMatchObject({ id: 'original', unchanged: true, scheduled: false })
  expect(runtime.store.listFollowUps(ticketId)).toHaveLength(1)
})
