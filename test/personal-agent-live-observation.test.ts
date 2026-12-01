import { describe, expect, it } from 'vitest'
import { completedFollowUp, futureFollowUp } from '../scripts/personal-agent-live/observation.ts'

const timer = { id: 'timer-1', scope_id: 'ticket-1', due_at: 180_000, kind: 'follow-up', state: 'pending' }
describe('actual persisted follow-up observation', () => {
  it('rejects early, past, cancelled and fabricated non-integer deadlines', () => {
    expect(futureFollowUp([timer], 10_000, 180_000)).toEqual(timer)
    expect(futureFollowUp([{ ...timer, due_at: 50_000 }], 10_000, 180_000)).toBeUndefined()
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
