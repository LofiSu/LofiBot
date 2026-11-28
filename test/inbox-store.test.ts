import { execFile } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Store } from '../src/store/sqlite.ts'
import type { InboxAppend } from '../src/store/inbox.ts'

let home: string
let first: Store
let second: Store

const append: InboxAppend = {
  inboxId: 'owner-a', sourceNamespace: 'feishu', sourceEventId: 'evt-1',
  routeKey: 'room-a', payloadVersion: 1, payloadDigest: 'a'.repeat(64), payloadRef: 'spill_1',
  availableAt: 100, maxAttempts: 2,
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'lofibot-inbox-'))
  first = new Store(home)
  second = new Store(home)
})

afterEach(() => {
  first.close()
  second.close()
  rmSync(home, { recursive: true, force: true })
})

describe('durable inbox store', () => {
  it('deduplicates by inbox and source and records conflicting payloads without changing the original', () => {
    const accepted = first.inbox.append(append)
    expect(accepted.status).toBe('accepted')
    expect(second.inbox.append({ ...append, payloadRef: 'spill_2', availableAt: 200 }))
      .toEqual({ status: 'duplicate', eventId: accepted.eventId })
    expect(second.inbox.append({ ...append, payloadDigest: 'b'.repeat(64) }))
      .toEqual({ status: 'conflict', eventId: accepted.eventId })
    expect(first.inbox.event(accepted.eventId)).toMatchObject({
      payloadRef: 'spill_1', availableAt: 100, conflictCount: 1, attempts: 0,
    })
    expect(second.inbox.append({ ...append, routeKey: 'room-b' }).status).toBe('conflict')
    expect(second.inbox.append({ ...append, sourceNamespace: 'github' }).status).toBe('accepted')
    expect(second.inbox.append({ ...append, inboxId: 'owner-b' }).status).toBe('accepted')
  })

  it('claims a bounded same-route batch and permits only one active run per inbox', () => {
    const a = first.inbox.append(append)
    const b = first.inbox.append({ ...append, sourceEventId: 'evt-2', routeKey: 'room-b' })
    const c = first.inbox.append({ ...append, sourceEventId: 'evt-3' })
    const d = first.inbox.append({ ...append, sourceEventId: 'evt-4', availableAt: 120 })
    const e = first.inbox.append({ ...append, sourceEventId: 'evt-5' })
    expect(first.inbox.dueInboxes(99)).toEqual([])
    expect(first.inbox.dueInboxes(100)).toEqual(['owner-a'])
    expect(first.inbox.claim('owner-a', 99, 2)).toBeUndefined()
    const run = first.inbox.claim('owner-a', 100, 2)!
    expect(run.events.map(event => event.id)).toEqual([a.eventId, c.eventId])
    expect(run.events.every(event => event.attempts === 1)).toBe(true)
    expect(second.inbox.claim('owner-a', 150, 2)).toBeUndefined()
    expect(second.inbox.dueInboxes(150)).toEqual([])
    expect(second.inbox.event(d.eventId)?.state).toBe('queued')
    expect(second.inbox.event(e.eventId)?.state).toBe('queued')
    expect(first.inbox.attach(run, { sessionId: 'session-a', jobId: 'job-a' })).toBe(true)
    expect(second.inbox.run(run.id)).toMatchObject({ sessionId: 'session-a', jobId: 'job-a' })
    expect(second.inbox.attach(run, { sessionId: 'session-b' })).toBe(false)
    expect(first.inbox.finish(run, 105, 'waiting')).toBe(true)
    expect(second.inbox.event(a.eventId)?.state).toBe('completed')
    expect(second.inbox.run(run.id)?.state).toBe('waiting')
    expect(second.inbox.claim('owner-a', 110, 2)?.events.map(event => event.id)).toEqual([b.eventId])
  })

  it('commits only one claim when separate processes race for the same inbox', async () => {
    const { eventId } = first.inbox.append(append)
    const startAt = Date.now() + 500
    const storeUrl = new URL('../src/store/sqlite.ts', import.meta.url).href
    const worker = `
      const [storeUrl, home, startAt] = process.argv.slice(1)
      const { Store } = await import(storeUrl)
      const store = new Store(home)
      const delay = Number(startAt) - Date.now()
      if (delay > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delay)
      console.log(JSON.stringify(store.inbox.claim('owner-a', 100)?.events[0]?.id ?? null))
      store.close()
    `
    const claim = () => promisify(execFile)(process.execPath, [
      '--experimental-strip-types', '--input-type=module', '-e', worker,
      storeUrl, home, String(startAt),
    ], { timeout: 15_000 })
    const reports = await Promise.all([claim(), claim()])
    expect(reports.map(report => JSON.parse(report.stdout)).filter(Boolean)).toEqual([eventId])
    expect(first.inbox.event(eventId)).toMatchObject({ attempts: 1, state: 'running' })
    expect(second.inbox.activeRun('owner-a')?.generation).toBe(1)
  })

  it('recovers an explicitly abandoned claim after restart and rejects old-generation updates', () => {
    const { eventId } = first.inbox.append(append)
    const original = first.inbox.claim('owner-a', 100)!
    first.close()
    first = new Store(home)
    expect(first.inbox.claim('owner-a', 1000)).toBeUndefined()
    expect(first.inbox.activeRun('owner-a')).toMatchObject({ id: original.id, generation: original.generation })
    expect(first.inbox.eventsForRun(original.id)).toEqual(original.events)
    expect(second.inbox.recoverAbandoned({ ...original, generation: original.generation + 1 }, 1000)).toBe(false)
    expect(first.inbox.recoverAbandoned(original, 1000)).toBe(true)
    const replacement = second.inbox.claim('owner-a', 1000)!
    expect(replacement.generation).toBe(original.generation + 1)
    expect(replacement.events[0]).toMatchObject({ id: eventId, attempts: 2 })
    expect(first.inbox.finish(original, 1000, 'completed')).toBe(false)
    expect(first.inbox.reschedule(original, 1000, 1010, 'old')).toBe(false)
    expect(first.inbox.attach(original, { jobId: 'late' })).toBe(false)
    expect(second.inbox.reschedule(replacement, 1005, 1015, 'transient')).toBe(true)
    expect(first.inbox.event(eventId)).toMatchObject({ state: 'failed', errorCode: 'transient' })
    expect(first.inbox.claim('owner-a', 2000)).toBeUndefined()
  })

  it('discovers running-only inboxes after reopening and pages safely while recovering them', () => {
    for (const inboxId of ['owner-c', 'owner-a', 'owner-b']) {
      first.inbox.append({ ...append, inboxId })
      expect(first.inbox.claim(inboxId, 100)).toBeDefined()
    }
    first.close()
    first = new Store(home)
    expect(first.inbox.dueInboxes(1000)).toEqual([])

    const pageOne = first.inbox.listActiveRuns({ limit: 2 })
    expect(pageOne.runs.map(run => run.inboxId)).toEqual(['owner-a', 'owner-b'])
    expect(pageOne.nextCursor).toBe('owner-b')
    for (const run of pageOne.runs) expect(second.inbox.recoverAbandoned(run, 1000)).toBe(true)

    const pageTwo = first.inbox.listActiveRuns({ limit: 2, afterInboxId: pageOne.nextCursor! })
    expect(pageTwo.runs.map(run => run.inboxId)).toEqual(['owner-c'])
    expect(pageTwo.nextCursor).toBeUndefined()
    expect(second.inbox.recoverAbandoned(pageTwo.runs[0]!, 1000)).toBe(true)
    expect(first.inbox.listActiveRuns()).toEqual({ runs: [] })
  })

  it('reschedules inside retry budget without dropping the prior run history', () => {
    const { eventId } = first.inbox.append(append)
    const run = first.inbox.claim('owner-a', 100)!
    expect(first.inbox.reschedule(run, 110, 130, 'transient')).toBe(true)
    expect(second.inbox.run(run.id)?.state).toBe('rescheduled')
    expect(second.inbox.claim('owner-a', 129)).toBeUndefined()
    const retry = second.inbox.claim('owner-a', 130)!
    expect(second.inbox.finish(retry, 131, 'completed')).toBe(true)
    expect(first.inbox.event(eventId)).toMatchObject({ state: 'completed', attempts: 2 })
  })
})
