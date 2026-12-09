import { describe, expect, it } from 'vitest'
import { completedFollowUp, futureFollowUp } from '../scripts/personal-agent-live/observation.ts'

const timer = { id: 'timer-1', scope_id: 'ticket-1', due_at: 180_000, kind: 'follow-up', state: 'pending' }
describe('actual persisted follow-up observation', () => {
  it('rejects early, past, cancelled and fabricated non-integer deadlines', () => {
    expect(futureFollowUp([timer], 10_000, 180_000)).toEqual(timer)
    expect(futureFollowUp([{ ...timer, due_at: 50_000 }], 10_000, 180_000)).toBeUndefined()
    expect(futureFollowUp([{ ...timer, due_at: 300_000 }], 10_000, 180_000)).toBeUndefined()
    expect(futureFollowUp([timer], 180_001, 180_000)).toBeUndefined()
    expect(futureFollowUp([{ ...timer, state: 'canceled' }, { ...timer, due_at: Infinity }], 0, 0)).toBeUndefined()
  })
  it('requires the exact timer event to have a completed actual inbox run', () => {
    const event = { source: 'follow-up', source_event_id: JSON.stringify(['ticket-1', 'timer-1', 180_000]), failed_at: null, run_id: 2 }
    expect(completedFollowUp({ inbox_events: [event], inbox_runs: [{ id: 2, finished_at: 190_000 }] }, timer)).toBe(true)
    expect(completedFollowUp({ inbox_events: [event], inbox_runs: [{ id: 2, finished_at: null }] }, timer)).toBe(false)
    expect(completedFollowUp({ inbox_events: [{ ...event, run_id: 3 }], inbox_runs: [{ id: 2, finished_at: 190_000 }] }, timer)).toBe(false)
    expect(completedFollowUp({ inbox_events: [{ ...event, source_event_id: JSON.stringify(['other-ticket', 'timer-1', 180_000]) }], inbox_runs: [{ id: 2, finished_at: 190_000 }] }, timer)).toBe(false)
  })
})

it('recognizes an unclaimed durable follow-up as a restart boundary without accepting completed work', async () => {
  const { followUpRestartBoundary } = await import('../scripts/personal-agent-live/observation.ts')
  const timer = { id: 'check', scope_id: 'ticket', due_at: 100, kind: 'follow-up', state: 'pending' }
  expect(followUpRestartBoundary({ timers: [timer] }, timer)).toBe('pending-timer')
  const event = { source: 'follow-up', source_event_id: JSON.stringify(['ticket', 'check', 100]), run_id: null, failed_at: null }
  expect(followUpRestartBoundary({ timers: [{ ...timer, state: 'fired' }], inbox_events: [event] }, timer)).toBe('queued-event')
  expect(followUpRestartBoundary({ timers: [{ ...timer, state: 'canceled' }], inbox_events: [event] }, timer)).toBeUndefined()
  expect(followUpRestartBoundary({ timers: [{ ...timer, state: 'fired' }], inbox_events: [{ ...event, run_id: 7 }] }, timer)).toBeUndefined()
  expect(followUpRestartBoundary({ timers: [{ ...timer, state: 'fired' }], inbox_events: [{ ...event, source_event_id: 'different' }] }, timer)).toBeUndefined()
})

it('observes only an actual active persisted routine and its completed exact occurrence', async () => {
  const { futureRoutine, completedRoutine } = await import('../scripts/personal-agent-live/observation.ts')
  const record = { id: 'daily-brief', revision: 3, state: 'active' }
  const snapshot = {
    documents: [{ kind: 'managed_routine', id: record.id, payload: JSON.stringify(record) }],
    timers: [{ id: record.id, kind: 'routine', state: 'pending', due_at: 180000 }],
  }
  const observed = futureRoutine(snapshot, 100, 180000)
  expect(observed).toEqual({ id: record.id, revision: 3, dueAt: 180000 })
  expect(futureRoutine(snapshot, 180001, 180000)).toBeUndefined()
  expect(futureRoutine({ ...snapshot, timers: [{ ...snapshot.timers[0], state: 'canceled' }] }, 100, 180000)).toBeUndefined()
  const occurrence = { routineId: record.id, revision: 3, trigger: { id: 'actual-trigger', at: new Date(180000).toISOString() } }
  const final = { documents: [ { kind: 'managed_routine', id: record.id, payload: JSON.stringify({ ...record, state: 'canceled' }) }, { kind: 'managed_routine_occurrence', payload: JSON.stringify(occurrence) } ], inbox_events: [{ source: 'scheduler', source_event_id: 'actual-trigger', run_id: 2, failed_at: null }], inbox_runs: [{ id: 2, finished_at: 190000 }] }
  expect(completedRoutine(final, observed!)).toBe(true)
  expect(completedRoutine({ ...final, inbox_runs: [{ id: 2, finished_at: null }] }, observed!)).toBe(false)
  expect(completedRoutine({ ...final, inbox_events: [] }, observed!)).toBe(false)
})

it('does not treat a queued submission acknowledgment as completed initial work', async () => {
  const { completedSubmission } = await import('../scripts/personal-agent-live/observation.ts')
  const event = { source_event_id: 'initial', source: 'im', run_id: 1, failed_at: null }
  expect(completedSubmission({ inbox_events: [event], inbox_runs: [{ id: 1, finished_at: null }] }, 'initial')).toBe(false)
  expect(completedSubmission({ inbox_events: [event], inbox_runs: [{ id: 1, finished_at: 10 }] }, 'initial')).toBe(true)
  expect(completedSubmission({ inbox_events: [{ ...event, failed_at: 9 }], inbox_runs: [{ id: 1, finished_at: 10 }] }, 'initial')).toBe(false)
})
