import { expect, test } from 'vitest'
import { RoutineScheduler, type RoutineSpec } from '../src/harness/routines.ts'

test('resident scheduler discovers newly created routines and stops paused routines without restart', () => {
  let active: RoutineSpec[] = []
  let now = 0
  const positions = new Map<string, number>()
  const fired: string[] = []
  const scheduler = new RoutineScheduler(() => active, {
    now: () => now,
    lastRun: id => positions.get(id),
    saveLastRun: (id, at) => { positions.set(id, at) },
    fire: trigger => { fired.push(trigger.id); return 'filtered' },
  })
  expect(scheduler.tick()).toEqual([])
  active = [{ id: 'daily', everyMinutes: 5, prompt: 'Check sources', source: 'cli', thread: 'local', actor: 'you' }]
  scheduler.tick()
  now = 300_000
  expect(scheduler.tick()).toEqual(['daily'])
  active = []
  now = 600_000
  expect(scheduler.tick()).toEqual([])
  expect(scheduler.list()).toEqual([])
  expect(fired).toEqual(['trg_routine_daily_300000'])
})
