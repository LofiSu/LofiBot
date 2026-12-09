import { afterEach, describe, expect, it } from 'vitest'
import fs from 'node:fs'
import { SessionJournal } from '../src/harness/session.ts'
import type { Metrics } from '../src/metrics/metrics.ts'
import type { Ticket } from '../src/shared/types.ts'
import { Store } from '../src/store/sqlite.ts'
import { Watchdog, type WatchdogControl } from '../src/watchdog/watchdog.ts'
import { freshRuntime, tempHome } from './fixtures.ts'
import { ScriptedModel } from './scripted-model.ts'

const open: Store[] = []

afterEach(() => {
  for (const store of open.splice(0)) {
    if (store.isOpen) store.close()
  }
})

describe('watchdog failure origin', () => {
  it('persists the current model failure reason in a retryable assignment across restart', async () => {
    const home = tempHome()
    const runtime = freshRuntime({ home, model: new ScriptedModel(() => ({ text: 'unused' })) })
    const ticket = {
      id: 'ticket_quota', title: 'market close', brief: 'market close', originTriggerId: 'trg_quota',
      threadKeys: ['cli:local'], channels: [], inputs: [], speculative: false,
      mandate: { strength: 'explicit', policyVersion: 'policy-v1', scope: 'market close', actor: { source: 'cli', id: 'you' }, basis: 'addressed' },
      assignments: [{ id: 'asg_quota', state: 'running', speculative: false,
        workerSessionId: 'worker_ticket_quota', startedAt: '2026-01-01T00:00:00.000Z' }],
      createdAt: '2026-01-01T00:00:00.000Z',
    } as Ticket
    try {
      runtime.store.putDoc('ticket', ticket.id, ticket)
      const journal = new SessionJournal(`${home}/sessions`, runtime.store, () => {})
      journal.append('worker_ticket_quota', { kind: 'error', content: 'model error: HttpOpenAI 429: WorkBuddy 额度已用尽' })
      for (const name of ['a', 'b']) runtime.store.completeJob(runtime.store.createJob({ sessionId: 'worker_ticket_quota', ticketId: ticket.id, name }).id, 'failed')
      runtime.watchdog.tick()
      expect(runtime.store.getDoc<Ticket>('ticket', ticket.id)?.assignments[0]?.report?.text).toContain('WorkBuddy 额度已用尽')
      await runtime.finish()
      const reopened = Store.openReadOnly(home)
      try {
        const saved = reopened.getDoc<Ticket>('ticket', ticket.id)!
        expect(saved.assignments[0]?.state).toBe('ended')
        expect(saved.assignments[0]?.report?.kind).toBe('failed')
        expect(saved.assignments[0]?.report?.text).toContain('WorkBuddy 额度已用尽')
        expect(saved.ended).toBeUndefined()
      } finally { reopened.close() }
    } finally { if (runtime.store.isOpen) await runtime.finish(); fs.rmSync(home, { recursive: true, force: true }) }
  })
  it('routes a stuck assignment through watchdogFail instead of a worker report', () => {
    const home = tempHome()
    const store = new Store(home)
    open.push(store)
    store.putDoc('ticket', 'ticket_1', {
      id: 'ticket_1',
      title: 'stuck',
      brief: 'stuck',
      assignments: [{ id: 'asg_1', state: 'running', startedAt: '2026-01-01T00:00:00.000Z' }],
    } as unknown as Ticket)
    store.completeJob(store.createJob({ sessionId: 'worker_ticket_1', ticketId: 'ticket_1', name: 'a' }).id, 'failed')
    store.completeJob(store.createJob({ sessionId: 'worker_ticket_1', ticketId: 'ticket_1', name: 'b' }).id, 'failed')

    const calls: { ticketId: string; reason: string }[] = []
    const journal = new SessionJournal(`${home}/sessions`, store, () => {})
    journal.append('worker_ticket_1', { kind: 'error', content: 'model error: HttpOpenAI 429: WorkBuddy 额度已用尽' })
    const engine: WatchdogControl = {
      watchdogFail: (ticketId, reason) => {
        calls.push({ ticketId, reason })
        return { surfaced: false, verdict: 'hold' }
      },
    }
    const watchdog = new Watchdog({
      store,
      engine,
      journal,
      log: () => {},
      metrics: { increment: () => {} } as unknown as Metrics,
      intervalMs: 60_000,
      stuckMs: 60_000,
      now: () => Date.now(),
    })

    watchdog.tick()

    expect(calls).toHaveLength(1)
    expect(calls[0]?.ticketId).toBe('ticket_1')
    expect(calls[0]?.reason).toContain('WorkBuddy 额度已用尽')
    expect(store.listEvents().some(event => event.type === 'watchdog.fail')).toBe(true)
  })
})
