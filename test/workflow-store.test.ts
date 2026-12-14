import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Store } from '../src/store/sqlite.ts'

describe('durable workflow steps', () => {
  let home: string
  let store: Store
  const input = {
    ownerId: 'owner',
    ticketId: 'ticket_1',
    source: 'chat',
    eventId: 'message_1',
    workflowId: 'bug-fix',
    workflowVersion: 1,
    targetRevision: 'base',
    input: { repo: 'test/repo' },
    steps: ['baseline', 'implementation', 'candidate'],
    now: 100,
    deadlineAt: 1_000,
    maxAttempts: 2,
  }

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'workflow-store-'))
    store = new Store(home)
    store.putDoc('ticket', 'ticket_1', { id: 'ticket_1' })
    store.putDoc('ticket', 'ticket_2', { id: 'ticket_2' })
  })

  afterEach(() => {
    store.close()
    fs.rmSync(home, { recursive: true, force: true })
  })

  function claim(now: number) {
    const run = store.workflows.create(input)
    const result = store.workflows.claim('owner', run.id, { now, leaseMs: 100, executor: 'fixture' })
    if (!result) throw new Error('expected an eligible step')
    return result
  }

  it('deduplicates source events within the owner and seals the initial input', () => {
    const run = store.workflows.create(input)
    expect(store.workflows.create({ ...input, targetRevision: 'changed' })).toEqual(run)
    expect(store.workflows.findByTicket('owner', 'ticket_1')).toEqual(run)
    expect(store.workflows.get('other', run.id)).toBeUndefined()
    expect(store.workflows.findByTicket('other', 'ticket_1')).toBeUndefined()
    expect(() => store.workflows.create({ ...input, ownerId: 'other' })).toThrow()
    expect(store.workflows.create({ ...input, ownerId: 'other', ticketId: 'ticket_2' }).id).not.toBe(run.id)
    expect(() => store.workflows.create({ ...input, eventId: 'new', ticketId: 'missing' })).toThrow()
  })

  it('fences expired and replaced claims across independent connections', () => {
    const first = claim(100)
    const secondStore = new Store(home)
    try {
      const next = (now: number) => secondStore.workflows.claim('owner', first.runId, {
        now, leaseMs: 100, executor: 'replacement',
      })
      const successful = { status: 'succeeded', evidence: { exitCode: 1 } } as const
      expect(next(199)).toBeUndefined()
      expect(store.workflows.finish(first, 200, successful)).toBe(false)
      const successor = next(200)!
      expect(successor).toMatchObject({ stepId: first.stepId, attempt: 2, leaseGeneration: 2 })
      expect(store.workflows.finish(first, 201, successful)).toBe(false)
      expect(store.workflows.finish({ ...successor, targetRevision: 'wrong' }, 201, successful)).toBe(false)
      expect(store.workflows.finish({ ...successor, ownerId: 'other' }, 201, successful)).toBe(false)
      expect(store.workflows.finish(successor, 201, successful, () => false)).toBe(false)
      expect(secondStore.workflows.attempts('owner', first.runId).map(row => row.status)).toEqual(['expired', 'running'])
      expect(secondStore.workflows.finish(successor, 201, successful)).toBe(true)
    } finally {
      secondStore.close()
    }
  })

  it('keeps completed evidence through restart and stops claims while paused', () => {
    const baseline = claim(100)
    expect(store.workflows.control('other', baseline.runId, 'pause', 101)).toBe(false)
    expect(store.workflows.control('owner', baseline.runId, 'pause', 101)).toBe(true)
    expect(store.workflows.finish(baseline, 102, { status: 'succeeded', evidence: { exitCode: 1 } })).toBe(true)
    store.close()
    store = new Store(home)
    expect(store.workflows.get('owner', baseline.runId)).toMatchObject({
      status: 'paused',
      steps: [{ id: 'baseline', status: 'succeeded', evidence: { exitCode: 1 } },
        { id: 'implementation', status: 'ready' }, { id: 'candidate', status: 'pending' }],
    })
    expect(store.workflows.claim('owner', baseline.runId, { now: 103, leaseMs: 100, executor: 'fixture' })).toBeUndefined()
    expect(store.workflows.control('owner', baseline.runId, 'resume', 104)).toBe(true)
    expect(claim(105).stepId).toBe('implementation')
    expect(store.workflows.control('owner', baseline.runId, 'cancel', 106)).toBe(true)
    expect(store.workflows.control('owner', baseline.runId, 'resume', 107)).toBe(false)
    expect(store.workflows.get('owner', baseline.runId)?.status).toBe('cancelled')
  })

  it('succeeds only after the last step and rolls its state back with the outer transaction', () => {
    const baseline = claim(100)
    expect(() => store.atomic(() => {
      expect(store.workflows.finish(baseline, 101, { status: 'succeeded' })).toBe(true)
      throw new Error('rollback')
    })).toThrow('rollback')
    expect(store.workflows.finish(baseline, 102, { status: 'succeeded' })).toBe(true)
    const implementation = claim(103)
    expect(store.workflows.finish(implementation, 104, { status: 'succeeded' })).toBe(true)
    expect(store.workflows.get('owner', baseline.runId)?.status).not.toBe('succeeded')
    const candidate = claim(105)
    expect(candidate.stepId).toBe('candidate')
    expect(store.workflows.finish(candidate, 106, { status: 'succeeded' })).toBe(true)
    expect(store.workflows.get('owner', baseline.runId)?.status).toBe('succeeded')
  })

  it('records attempt and deadline exhaustion as terminal failures', () => {
    const first = claim(100)
    claim(200)
    expect(store.workflows.claim('owner', first.runId, { now: 300, leaseMs: 100, executor: 'fixture' })).toBeUndefined()
    expect(store.workflows.get('owner', first.runId)).toMatchObject({ status: 'failed', reason: 'attempt-budget' })
    const run = store.workflows.create({ ...input, ticketId: 'ticket_2', eventId: 'message_2', deadlineAt: 115 })
    const bounded = store.workflows.claim('owner', run.id, { now: 110, leaseMs: 100, executor: 'fixture' })!
    expect(bounded.leaseUntil).toBe(115)
    expect(store.workflows.finish(bounded, 115, { status: 'succeeded' })).toBe(false)
    expect(store.workflows.claim('owner', run.id, { now: 115, leaseMs: 100, executor: 'fixture' })).toBeUndefined()
    expect(store.workflows.get('owner', run.id)).toMatchObject({ status: 'failed', reason: 'deadline' })
  })
})
