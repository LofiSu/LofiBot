import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { readSpillFor } from '../src/memory/acl.ts'
import { expect, it } from 'vitest'
import { MIGRATIONS, migrate } from '../src/store/schema.ts'
import { Store } from '../src/store/sqlite.ts'

const event = {
  inboxId: 'owner',
  source: 'github',
  sourceEventId: 'delivery-1',
  payload: '{"version":1}',
  readyAt: 100,
}

it('persists acceptance, deduplicates per source, and detects conflicting payloads', () => {
  const home = mkdtempSync(join(tmpdir(), 'lofibot-inbox-'))
  const writer = new Store(home)
  try {
    expect(writer.appendInboxEvent(event)).toBe('accepted')
    writer.close()
    const reader = new Store(home)
    try {
      expect(reader.appendInboxEvent(event)).toBe('duplicate')
      expect(reader.appendInboxEvent({ ...event, payload: '{}' })).toBe('conflict')
      expect(reader.appendInboxEvent({ ...event, source: 'cli' })).toBe('accepted')
      expect(reader.claimInboxRun('owner', 99, 10)).toBeUndefined()
      expect(reader.claimInboxRun('owner', 100, 10)?.events.map(row => row.source))
        .toEqual(['github', 'cli'])
    } finally {
      reader.close()
    }
  } finally {
    writer.close()
    rmSync(home, { recursive: true, force: true })
  }
})

it('serializes claims between stores and leaves arrivals for the next run', () => {
  const home = mkdtempSync(join(tmpdir(), 'lofibot-inbox-'))
  const one = new Store(home)
  const two = new Store(home)
  try {
    one.appendInboxEvent(event)
    const first = one.claimInboxRun('owner', 100, 10)!
    expect(first.events).toHaveLength(1)
    two.appendInboxEvent({ ...event, sourceEventId: 'delivery-2' })
    expect(two.claimInboxRun('owner', 100, 10)).toBeUndefined()
    expect(one.finishInboxRun(first.id, 101)).toBe(true)
    expect(one.finishInboxRun(first.id, 102)).toBe(false)
    const next = two.claimInboxRun('owner', 102, 10)!
    expect(next.events.map(row => row.sourceEventId)).toEqual(['delivery-2'])
  } finally {
    two.close()
    one.close()
    rmSync(home, { recursive: true, force: true })
  }
})

it('batches only one route, in readiness order, within the limit', () => {
  const home = mkdtempSync(join(tmpdir(), 'lofibot-inbox-'))
  const store = new Store(home)
  try {
    store.appendInboxEvent({ ...event, route: 'one', readyAt: 103 })
    store.appendInboxEvent({ ...event, route: 'two', sourceEventId: 'other-route' })
    store.appendInboxEvent({ ...event, route: 'one', sourceEventId: 'earliest', readyAt: 99 })
    store.appendInboxEvent({ ...event, route: 'one', sourceEventId: 'middle', readyAt: 102 })
    const run = store.claimInboxRun('owner', 103, 2)!
    expect(run.events.map(row => row.sourceEventId)).toEqual(['earliest', 'middle'])
    expect(store.finishInboxRun(run.id, 104)).toBe(true)
    expect(store.claimInboxRun('owner', 104, 10)?.events.map(row => row.sourceEventId))
      .toEqual(['other-route'])
  } finally {
    store.close()
    rmSync(home, { recursive: true, force: true })
  }
})

it('requeues a dead owner atomically while preserving live owner claims', () => {
  const home = mkdtempSync(join(tmpdir(), 'lofibot-inbox-'))
  const store = new Store(home)
  try {
    store.appendInboxEvent(event)
    const first = store.claimInboxRun('owner', 100, 1, 1001)!
    expect(store.recoverInboxRuns(pid => pid === 1001, 101)).toBe(0)
    expect(store.claimInboxRun('owner', 101, 1, 1002)).toBeUndefined()
    expect(store.recoverInboxRuns(() => false, 102)).toBe(1)
    expect(store.finishInboxRun(first.id, 103)).toBe(false)
    const replacement = store.claimInboxRun('owner', 103, 1, 1002)!
    expect(replacement.id).not.toBe(first.id)
    expect(replacement.events[0]).toMatchObject({ sourceEventId: event.sourceEventId, attempts: 2 })
  } finally {
    store.close()
    rmSync(home, { recursive: true, force: true })
  }
})

it('retries only failed events in a partially successful run', () => {
  const home = mkdtempSync(join(tmpdir(), 'lofibot-inbox-'))
  const store = new Store(home)
  try {
    store.appendInboxEvent(event)
    store.appendInboxEvent({ ...event, sourceEventId: 'failing' })
    const run = store.claimInboxRun('owner', 100, 2)!
    expect(store.retryInboxRun(run.id, 101, 200, [run.events[1]!.id])).toBe(true)
    expect(store.claimInboxRun('owner', 199, 2)).toBeUndefined()
    expect(store.claimInboxRun('owner', 200, 2)?.events.map(row => row.sourceEventId))
      .toEqual(['failing'])
  } finally {
    store.close()
    rmSync(home, { recursive: true, force: true })
  }
})

it('finds only the unfinished jobs linked to a retried inbox run across reopen', async () => {
  const home = mkdtempSync(join(tmpdir(), 'lofibot-inbox-'))
  let store = new Store(home)
  try {
    store.appendInboxEvent(event)
    const interrupted = store.claimInboxRun('owner', 100, 1, 1001)!
    const spec = { sessionId: 'worker_ticket_1', ticketId: 'ticket_1', name: 'check' }
    const heartbeat = new Date(100).toISOString()
    store.withInboxRun(interrupted.id, () => store.startInboxSession({
      id: spec.sessionId, ticketId: spec.ticketId, role: 'worker', status: 'running', heartbeat, createdAt: heartbeat,
    }))
    store.createJob(spec)
    const completed = store.withInboxRun(interrupted.id, () => store.createJob(spec))
    store.completeJob(completed.id)
    const pending = await store.withInboxRun(interrupted.id, async () => {
      await Promise.resolve()
      return store.createJob(spec)
    })
    const undelivered = store.withInboxRun(interrupted.id, () => store.createJob(spec))
    const cleanup = store.withInboxRun(interrupted.id, () => store.createJob(spec))
    store.completeJob(cleanup.id, 'stopped')
    store.putDoc('job_execution', cleanup.id, {version:1,state:'cancelled',delivery:'cancelled',cleanupState:'pending'})
    store.putDoc('job_execution', completed.id, {version:1,state:'succeeded',delivery:'delivered',cleanupState:'complete'})
    store.atomic(() => {
      store.completeJob(undelivered.id)
      store.putDoc('job_completion', undelivered.id, { prompt: 'JOB_DONE' })
    })
    store.close()
    store = new Store(home)
    expect(store.inboxRunSessions(interrupted.id)).toEqual([spec.sessionId])
    expect(store.recoverInboxRuns(() => false, 101)).toBe(1)
    const replacement = store.claimInboxRun('owner', 101, 1)!
    expect(store.recoverableInboxJobs(replacement.id)).toEqual([
      pending, expect.objectContaining({ id: undelivered.id, status: 'succeeded' }),
      expect.objectContaining({ id: cleanup.id, status: 'stopped' }),
    ])
    expect(store.pendingJobCleanups()).toEqual([expect.objectContaining({id:cleanup.id,status:'stopped'})])
    expect(store.listJobs()).toHaveLength(5)
  } finally {
    store.close()
    rmSync(home, { recursive: true, force: true })
  }
})

it('pauses new claims from another connection without losing accepted events or stopping the current run', () => {
  const home = mkdtempSync(join(tmpdir(), 'lofibot-inbox-'))
  const worker = new Store(home)
  const owner = new Store(home)
  try {
    worker.appendInboxEvent(event)
    const run = worker.claimInboxRun('owner', 100, 1)!
    owner.setInboxClaimsPaused(true)
    worker.appendInboxEvent({ ...event, sourceEventId: 'queued-while-paused' })
    expect(owner.alwaysOnStatus()).toMatchObject({ claimsPaused: true, activeRuns: 1, queued: 1 })
    expect(worker.finishInboxRun(run.id, 101)).toBe(true)
    expect(worker.claimInboxRun('owner', 101, 1)).toBeUndefined()
    owner.setInboxClaimsPaused(false)
    expect(worker.claimInboxRun('owner', 102, 1)?.events[0]?.sourceEventId).toBe('queued-while-paused')
  } finally {
    owner.close()
    worker.close()
    rmSync(home, { recursive: true, force: true })
  }
})

it('keeps a spooled body private until ingress and keeps only its digest after completion', () => {
  const home = mkdtempSync(join(tmpdir(), 'lofibot-inbox-'))
  const store = new Store(home)
  const reader = new DatabaseSync(store.path, { readOnly: true })
  try {
    const spooled = { ...event, payload: 'Private body '.repeat(30), spool: true }
    expect(store.appendInboxEvent(spooled)).toBe('accepted')
    expect(store.appendInboxEvent(spooled)).toBe('duplicate')
    const pending = reader.prepare('SELECT payload, spool_spill_id AS spill FROM inbox_events').get()!
    expect(pending.payload).toBe('')
    const spill = String(pending.spill)
    expect(store.getSpill(spill)).toBe(spooled.payload)
    expect(() => readSpillFor(store, spill, { ticketId: 'unrelated' })).toThrow('not visible')

    const first = store.claimInboxRun('owner', 100, 1)!
    expect(first.events[0]?.payload).toBe(spooled.payload)
    store.retryInboxRun(first.id, 100, 101)
    expect(store.getSpill(spill)).toBe(spooled.payload)

    const second = store.claimInboxRun('owner', 101, 1)!
    expect(second.events[0]?.payload).toBe(spooled.payload)
    expect(store.finishInboxRun(second.id, 102)).toBe(true)
    expect(store.getSpill(spill)).toBeUndefined()
    expect(reader.prepare('SELECT payload, spool_spill_id AS spill FROM inbox_events').get())
      .toMatchObject({ payload: '', spill: null })
    expect(store.appendInboxEvent(spooled)).toBe('duplicate')
    expect(store.appendInboxEvent({ ...spooled, payload: 'Changed' })).toBe('conflict')
  } finally {
    reader.close()
    store.close()
    rmSync(home, { recursive: true, force: true })
  }
})

it('prunes terminal v12 payloads on migration while preserving deduplication', () => {
  const home = mkdtempSync(join(tmpdir(), 'lofibot-inbox-'))
  const db = new DatabaseSync(join(home, 'lofibot.db'))
  try {
    migrate(db, MIGRATIONS.filter(step => step.version <= 12), 12)
    db.prepare("INSERT INTO inbox_runs(id, inbox_id, started_at, finished_at, pid) VALUES (1, 'owner', 100, 101, 1)").run()
    db.prepare(`
      INSERT INTO inbox_events(inbox_id, source, source_event_id, route, payload, ready_at, run_id)
      VALUES (?, ?, ?, '', ?, ?, 1)
    `).run(event.inboxId, event.source, event.sourceEventId, event.payload, event.readyAt)
    migrate(db)
    expect(db.prepare('SELECT payload FROM inbox_events').get()?.payload).toBe('')
    const store = new Store(home)
    try {
      expect(store.appendInboxEvent(event)).toBe('duplicate')
      expect(store.appendInboxEvent({ ...event, payload: 'changed' })).toBe('conflict')
    } finally {
      store.close()
    }
  } finally {
    db.close()
    rmSync(home, { recursive: true, force: true })
  }
})

it('releases only the recovery claims owned by the closing store connection', () => {
  const home = mkdtempSync(join(tmpdir(), 'lofibot-inbox-'))
  const original = new Store(home)
  const replacement = new Store(home)
  try {
    const claim = original.claimInboxRecovery('owner', 100)!
    expect(claim).toEqual(expect.any(Number))
    expect(replacement.claimInboxRecovery('owner', 101)).toBeUndefined()
    original.close()
    expect(replacement.claimInboxRecovery('owner', 102)).toEqual(expect.any(Number))
  } finally {
    replacement.close()
    original.close()
    rmSync(home, { recursive: true, force: true })
  }
})
