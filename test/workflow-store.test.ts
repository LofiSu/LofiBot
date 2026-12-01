import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { MIGRATIONS, migrate, WORKFLOW_GRAPH_SCHEMA_VERSION, WORKFLOW_WAKE_SCHEMA_VERSION } from '../src/store/schema.ts'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { WORKFLOW_RECONCILIATION_REQUIRED } from '../src/store/workflows.ts'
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

  it('joins independent steps and enforces the parallel budget across connections', () => {
    const run = store.workflows.create({
      ...input, steps: ['a', 'b', 'c', 'join'], maxParallel: 2, dependencies: { join: ['a', 'b', 'c'] },
    })
    const second = new Store(home)
    try {
      const take = (connection: Store, expectedStepId: string) => connection.workflows.claim('owner', run.id, {
        now: 100, leaseMs: 100, executor: 'fixture', expectedStepId,
      })
      const a = take(store, 'a')!
      const b = take(second, 'b')!
      expect(a.stepId).toBe('a')
      expect(b.stepId).toBe('b')
      expect(take(store, 'c')).toBeUndefined()
      expect(store.workflows.finish(a, 101, { status: 'succeeded' })).toBe(true)
      const c = take(second, 'c')!
      expect(c.stepId).toBe('c')
      expect(second.workflows.finish(b, 101, { status: 'succeeded' })).toBe(true)
      expect(take(store, 'join')).toBeUndefined()
      expect(second.workflows.finish(c, 102, { status: 'succeeded' })).toBe(true)
      expect(store.workflows.get('owner', run.id)?.steps.at(-1)).toMatchObject({
        id: 'join', dependsOn: ['a', 'b', 'c'], status: 'ready',
      })
      expect(store.workflows.finish(take(store, 'join')!, 103, { status: 'succeeded' })).toBe(true)
      expect(second.workflows.get('owner', run.id)?.status).toBe('succeeded')
    } finally {
      second.close()
    }
  })

  it('preserves an independent timed wait while resuming a paused graph', () => {
    const run = store.workflows.create({
      ...input, steps: ['timed', 'ready'], maxParallel: 2, dependencies: {},
    })
    const take = (step: string, now: number) => store.workflows.claim('owner', run.id, {
      now, leaseMs: 100, executor: 'fixture', expectedStepId: step,
    })
    expect(store.workflows.finish(take('timed', 100)!, 101, {
      status: 'waiting', reason: 'retry-later', wakeAt: 150,
    })).toBe(true)
    expect(store.workflows.control('owner', run.id, 'pause', 102)).toBe(true)
    expect(store.workflows.control('owner', run.id, 'resume', 103)).toBe(true)
    expect(store.workflows.nextWakeAt('owner', run.id)).toBe(150)
    const ready = take('ready', 104)!
    expect(take('timed', 149)).toBeUndefined()
    const timed = take('timed', 150)!
    expect(timed.stepId).toBe('timed')
    expect(store.workflows.finish(timed, 151, { status: 'failed', reason: 'fixture-failed' })).toBe(true)
    expect(store.workflows.finish(ready, 152, { status: 'succeeded' })).toBe(false)
    expect(store.workflows.get('owner', run.id)?.steps).toMatchObject([
      { id: 'timed', status: 'failed' }, { id: 'ready', status: 'cancelled' },
    ])
  })

  it('keeps reconciliation evidence for every active Swarm shard on cancellation', () => {
    const run = store.workflows.create({
      ...input, workflowId: 'swarm', steps: ['first', 'second'], maxParallel: 2, dependencies: {},
    })
    const first = store.workflows.claim('owner', run.id, { now: 100, leaseMs: 100, executor: 'fixture', recoverExpired: false })!
    const second = store.workflows.claim('owner', run.id, { now: 100, leaseMs: 100, executor: 'fixture', recoverExpired: false })!
    expect(store.workflows.control('owner', run.id, 'cancel', 101)).toBe(true)
    expect(store.workflows.attempts('owner', run.id).map(attempt => attempt.reason)).toEqual([
      WORKFLOW_RECONCILIATION_REQUIRED, WORKFLOW_RECONCILIATION_REQUIRED,
    ])
    for (const claim of [first, second]) {
      expect(store.workflows.finish(claim, 102, { status: 'succeeded' })).toBe(false)
    }
  })

  it('does not replay an expired write when the recovering executor requests replay', () => {
    const run = store.workflows.create({ ...input, steps: ['custom-write'] })
    const old = store.workflows.claim('owner', run.id, {
      now: 100, leaseMs: 100, executor: 'original', recoverExpired: false,
    })!
    expect(store.workflows.claim('owner', run.id, {
      now: 200, leaseMs: 100, executor: 'replacement', recoverExpired: true,
    })).toBeUndefined()
    expect(store.workflows.get('owner', run.id)?.steps[0]).toMatchObject({
      status: 'waiting', reason: WORKFLOW_RECONCILIATION_REQUIRED,
    })
    expect(store.workflows.finish(old, 201, { status: 'succeeded' })).toBe(false)
  })

  it('rejects cycles and unknown dependencies before creating a run', () => {
    expect(() => store.workflows.create({ ...input, dependencies: { baseline: ['candidate'], candidate: ['baseline'] } }))
      .toThrow(/cyclic/)
    expect(() => store.workflows.create({ ...input, dependencies: { baseline: ['missing'] } }))
      .toThrow(/invalid workflow dependencies/)
    expect(store.workflows.findByTicket('owner', input.ticketId)).toBeUndefined()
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
  it('recovers timed waits across reopen and keeps polls separate from retry attempts', () => {
    const run = store.workflows.create({ ...input, maxAttempts: 1, maxPolls: 1 })
    const lease = (now: number) => store.workflows.claim('owner', run.id, { now, leaseMs: 100, executor: 'observer' })
    expect(store.workflows.finish(lease(100)!, 110, {
      status: 'waiting', reason: 'checks-pending', wakeAt: 250, wakeKind: 'poll', evidence: { check: 'queued' },
    })).toBe(true)
    store.close()
    store = new Store(home)
    expect(store.workflows.recoverableTicketIds()).toEqual(['ticket_1'])
    expect(store.workflows.nextWakeAt('other', run.id)).toBeUndefined()
    expect(store.workflows.nextWakeAt('owner', run.id)).toBe(250)
    expect(lease(249)).toBeUndefined()
    expect(store.workflows.control('owner', run.id, 'pause', 249)).toBe(true)
    expect(store.workflows.wakeDue('owner', run.id, 250)).toBe(false)
    expect(store.workflows.control('owner', run.id, 'resume', 260)).toBe(true)
    expect(store.workflows.wakeDue('owner', run.id, 260, () => false)).toBe(false)
    const next = lease(260)!
    expect(next).toMatchObject({ attempt: 2, stepId: 'baseline' })
    expect(store.workflows.finish(next, 270, { status: 'waiting', reason: 'checks-pending', wakeAt: 400, wakeKind: 'poll' }))
      .toBe(true)
    expect(store.workflows.get('owner', run.id)).toMatchObject({ status: 'failed', reason: 'poll-budget' })
    expect(store.workflows.attempts('owner', run.id)[0]?.evidence).toEqual({ check: 'queued' })
  })

})

it('backfills the predecessor chain without changing steps or wake times', () => {
  const db = new DatabaseSync(':memory:')
  try {
    migrate(db, MIGRATIONS.filter(item => item.version <= WORKFLOW_WAKE_SCHEMA_VERSION), WORKFLOW_WAKE_SCHEMA_VERSION)
    db.exec(`
      INSERT INTO workflow_runs (id, owner_id, ticket_id, source, event_id, workflow_id, workflow_version,
        target_revision, input, created_at, deadline_at, max_attempts, status)
      VALUES ('run', 'owner', 'ticket', 'cli', 'event', 'repair', 1, 'base', '{}', 100, 1000, 2, 'waiting');
      INSERT INTO workflow_steps (run_id, id, position, status, next_wake_at)
      VALUES ('run', 'one', 0, 'succeeded', NULL),
        ('run', 'two', 1, 'waiting', 250), ('run', 'three', 2, 'pending', NULL);
    `)
    migrate(db)
    expect(db.prepare('SELECT max_parallel FROM workflow_runs').get()).toMatchObject({ max_parallel: 1 })
    expect(db.prepare('SELECT step_id, dependency_id FROM workflow_step_dependencies ORDER BY dependency_id').all())
      .toEqual([{ step_id: 'two', dependency_id: 'one' }, { step_id: 'three', dependency_id: 'two' }])
    expect(db.prepare("SELECT status, next_wake_at FROM workflow_steps WHERE id = 'two'").get())
      .toMatchObject({ status: 'waiting', next_wake_at: 250 })
  } finally {
    db.close()
  }
})

it('fences an active legacy Swarm write after a v16 database is reopened', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'workflow-replay-migration-'))
  try {
    const db = new DatabaseSync(path.join(home, 'lofibot.db'))
    try {
      migrate(db, MIGRATIONS.filter(item => item.version <= WORKFLOW_GRAPH_SCHEMA_VERSION), WORKFLOW_GRAPH_SCHEMA_VERSION)
      db.exec(`
        INSERT INTO workflow_runs (id, owner_id, ticket_id, source, event_id, workflow_id, workflow_version,
          target_revision, input, created_at, deadline_at, max_attempts, status)
        VALUES ('run', 'owner', 'ticket', 'cli', 'event', 'swarm', 1, 'base', '{}', 100, 1000, 2, 'running');
        INSERT INTO workflow_steps (run_id, id, position, status, attempt_count, lease_until)
        VALUES ('run', 'write', 0, 'running', 1, 200);
        INSERT INTO workflow_attempts (run_id, step_id, attempt, target_revision, executor, started_at, lease_until, status)
        VALUES ('run', 'write', 1, 'base', 'old-host', 100, 200, 'running');
      `)
    } finally {
      db.close()
    }
    const reopened = new Store(home)
    try {
      reopened.putDoc('ticket', 'ticket', { id: 'ticket' })
      expect(reopened.workflows.claim('owner', 'run', {
        now: 200, leaseMs: 50, executor: 'replacement', recoverExpired: true,
      })).toBeUndefined()
      expect(reopened.workflows.attempts('owner', 'run')).toMatchObject([
        { status: 'expired', reason: WORKFLOW_RECONCILIATION_REQUIRED },
      ])
      expect(reopened.workflows.get('owner', 'run')?.status).toBe('waiting')
    } finally {
      reopened.close()
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})
