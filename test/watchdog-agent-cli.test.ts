import { describe, expect, it } from 'vitest'
import { stuckAssignments, stuckSessions } from '../src/watchdog/watchdog.ts'
import type { Ticket } from '../src/shared/types.ts'

const NOW = Date.parse('2026-12-11T05:00:00Z')
const minutesAgo = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString()
const ticket = (startedMinutesAgo: number): Ticket => ({
  id: 'ticket_2', title: '收盘日报', brief: 'x', mandate: { strength: 'explicit', policyVersion: 'p', scope: 's', actor: { source: 'cli', id: 'you' }, basis: 'addressed' },
  threadKeys: ['cli:local'], channels: [{ source: 'cli', thread: 'local' }], inputs: [], speculative: false, originTriggerId: 't', createdAt: minutesAgo(startedMinutesAgo),
  assignments: [{ id: 'asg_1', state: 'running', speculative: false, startedAt: minutesAgo(startedMinutesAgo) }],
} as unknown as Ticket)

describe('watchdog and a background Agent CLI', () => {
  it('still treats a silent assignment as stuck (the unchanged rule for the built-in Worker)', () => {
    expect(stuckAssignments([ticket(10)], [], NOW, 60_000)).toMatchObject([{ ticketId: 'ticket_2', reason: 'stale' }])
  })

  it('does not call a CLI session stuck while it is still producing output, however long the task runs', () => {
    // Started 10 minutes ago, but its CLI wrote an event 5 seconds ago.
    const alive = new Map([['ticket_2', NOW - 5_000]])
    expect(stuckAssignments([ticket(10)], [], NOW, 60_000, alive)).toEqual([])
  })

  it('does catch a CLI session that has gone silent for longer than the limit', () => {
    const silent = new Map([['ticket_2', NOW - 5 * 60_000]])
    expect(stuckAssignments([ticket(10)], [], NOW, 60_000, silent)).toMatchObject([{ ticketId: 'ticket_2', reason: 'stale' }])
  })

  it('a later CLI event cannot hide a stale assignment on a different ticket', () => {
    const other = new Map([['ticket_other', NOW - 1_000]])
    expect(stuckAssignments([ticket(10)], [], NOW, 60_000, other)).toMatchObject([{ ticketId: 'ticket_2' }])
  })

  it('an activity time a few milliseconds after the tick began is the same instant, not bad data', () => {
    // Found by a flaky end-to-end run: the CLI wrote an event 1ms after the watchdog took its clock reading.
    for (const skew of [1, 250, 4_999]) {
      expect(stuckAssignments([ticket(10)], [], NOW, 60_000, new Map([['ticket_2', NOW + skew]])), `+${skew}ms`).toEqual([])
    }
    // The tolerance buys milliseconds, not minutes: a slightly-future time still goes stale like any other.
    expect(stuckAssignments([ticket(10)], [], NOW + 70_000, 60_000, new Map([['ticket_2', NOW + 1_000]]))).toMatchObject([{ reason: 'stale' }])
  })

  it('applies the same tolerance to the session-row check', () => {
    const row = { id: 'worker_ticket_2', role: 'worker', ticketId: 'ticket_2', status: 'running', heartbeat: minutesAgo(10), createdAt: minutesAgo(10) } as never
    expect(stuckSessions([row], NOW, 60_000, new Map([['ticket_2', NOW + 3]]))).toEqual([])
    expect(stuckSessions([row], NOW, 60_000, new Map([['ticket_2', NOW - 5 * 60_000]]))).toHaveLength(1)
    expect(stuckSessions([row], NOW, 60_000, new Map([['ticket_2', NOW + 3_600_000]]))).toHaveLength(1)
  })

  it('ignores a nonsensical activity time instead of trusting it', () => {
    for (const bad of [NaN, Infinity, NOW + 3_600_000]) {
      expect(stuckAssignments([ticket(10)], [], NOW, 60_000, new Map([['ticket_2', bad]])), String(bad)).toMatchObject([{ reason: 'stale' }])
    }
  })
})
