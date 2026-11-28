import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'

export interface InboxAppend {
  inboxId: string
  sourceNamespace: string
  sourceEventId: string
  routeKey: string
  payloadVersion: number
  /** Stable digest of the validated, redacted payload, independent of its storage reference. */
  payloadDigest: string
  payloadRef: string
  availableAt: number
  maxAttempts: number
}

export interface InboxEvent extends InboxAppend {
  id: string
  state: 'queued' | 'running' | 'completed' | 'failed'
  attempts: number
  conflictCount: number
  runId: string | null
  errorCode: string | null
}

export interface InboxClaim {
  id: string
  generation: number
}

export interface InboxRun extends InboxClaim {
  inboxId: string
  routeKey: string
  state: 'running' | 'completed' | 'waiting' | 'failed' | 'rescheduled' | 'abandoned'
  startedAt: number
  finishedAt: number | null
  sessionId: string | null
  jobId: string | null
}

type RunHandoff = { sessionId?: string; jobId?: string }
type RunTerminal = 'completed' | 'waiting' | 'failed'

const EVENT_COLUMNS = `id, inbox_id AS inboxId, source_namespace AS sourceNamespace,
  source_event_id AS sourceEventId, route_key AS routeKey, payload_version AS payloadVersion,
  payload_digest AS payloadDigest, payload_ref AS payloadRef, available_at AS availableAt,
  max_attempts AS maxAttempts, state, attempts, conflict_count AS conflictCount,
  run_id AS runId, error_code AS errorCode`

const RUN_COLUMNS = `id, inbox_id AS inboxId, route_key AS routeKey, state, generation,
  started_at AS startedAt, finished_at AS finishedAt, session_id AS sessionId, job_id AS jobId`

export const INBOX_SCHEMA = `
CREATE TABLE inbox_runs (
  id TEXT PRIMARY KEY,
  inbox_id TEXT NOT NULL,
  route_key TEXT NOT NULL,
  generation INTEGER NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('running', 'completed', 'waiting', 'failed', 'rescheduled', 'abandoned')),
  started_at INTEGER NOT NULL,
  finished_at INTEGER,
  session_id TEXT,
  job_id TEXT,
  UNIQUE (inbox_id, generation)
);

CREATE UNIQUE INDEX inbox_runs_one_active ON inbox_runs (inbox_id) WHERE state = 'running';

CREATE TABLE inbox_events (
  id TEXT PRIMARY KEY,
  inbox_id TEXT NOT NULL,
  source_namespace TEXT NOT NULL,
  source_event_id TEXT NOT NULL,
  route_key TEXT NOT NULL,
  payload_version INTEGER NOT NULL,
  payload_digest TEXT NOT NULL,
  payload_ref TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('queued', 'running', 'completed', 'failed')),
  available_at INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL,
  run_id TEXT REFERENCES inbox_runs (id),
  error_code TEXT,
  conflict_count INTEGER NOT NULL DEFAULT 0,
  UNIQUE (inbox_id, source_namespace, source_event_id)
);

CREATE INDEX inbox_events_due ON inbox_events (inbox_id, available_at) WHERE state = 'queued';
CREATE INDEX inbox_events_run ON inbox_events (run_id);
`

/** Durable delivery state. Ingress owns identities, payload redaction, and authorization. */
export class InboxStore {
  private readonly db: DatabaseSync
  private readonly atomic: <T>(work: () => T) => T

  constructor(db: DatabaseSync, atomic: <T>(work: () => T) => T) {
    this.db = db
    this.atomic = atomic
  }

  append(input: InboxAppend): { status: 'accepted' | 'duplicate' | 'conflict'; eventId: string } {
    assertKey(input.inboxId)
    assertKey(input.sourceNamespace)
    assertKey(input.sourceEventId)
    assertKey(input.routeKey)
    assertKey(input.payloadRef)
    assertInt(input.payloadVersion, 1)
    assertInt(input.availableAt, 0)
    assertInt(input.maxAttempts, 1, 100)
    if (!/^[a-f0-9]{64}$/.test(input.payloadDigest)) throw new Error('invalid inbox payload digest')

    return this.atomic(() => {
      const id = randomUUID()
      // Write first so a concurrent writer cannot invalidate a deferred read snapshot.
      const result = this.db.prepare(`
        INSERT INTO inbox_events (
          id, inbox_id, source_namespace, source_event_id, route_key, payload_version,
          payload_digest, payload_ref, state, available_at, max_attempts
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?)
        ON CONFLICT (inbox_id, source_namespace, source_event_id) DO NOTHING
      `).run(id, input.inboxId, input.sourceNamespace, input.sourceEventId, input.routeKey,
        input.payloadVersion, input.payloadDigest, input.payloadRef, input.availableAt, input.maxAttempts)
      if (result.changes !== 0) return { status: 'accepted', eventId: id }

      const original = this.db.prepare(`
        SELECT ${EVENT_COLUMNS} FROM inbox_events
        WHERE inbox_id = ? AND source_namespace = ? AND source_event_id = ?
      `).get(input.inboxId, input.sourceNamespace, input.sourceEventId) as unknown as InboxEvent
      if (original.payloadVersion === input.payloadVersion && original.payloadDigest === input.payloadDigest
        && original.routeKey === input.routeKey) return { status: 'duplicate', eventId: original.id }

      this.db.prepare('UPDATE inbox_events SET conflict_count = conflict_count + 1 WHERE id = ?').run(original.id)
      return { status: 'conflict', eventId: original.id }
    })
  }

  event(id: string): InboxEvent | undefined {
    return this.db.prepare(`SELECT ${EVENT_COLUMNS} FROM inbox_events WHERE id = ?`)
      .get(id) as unknown as InboxEvent | undefined
  }

  run(id: string): InboxRun | undefined {
    return this.db.prepare(`SELECT ${RUN_COLUMNS} FROM inbox_runs WHERE id = ?`)
      .get(id) as unknown as InboxRun | undefined
  }

  activeRun(inboxId: string): InboxRun | undefined {
    return this.db.prepare(`SELECT ${RUN_COLUMNS} FROM inbox_runs WHERE inbox_id = ? AND state = 'running'`)
      .get(inboxId) as unknown as InboxRun | undefined
  }

  /** Scan active runs by inbox ID so settling an earlier page cannot shift the next one. */
  listActiveRuns(
    { afterInboxId, limit = 100 }: { afterInboxId?: string; limit?: number } = {},
  ): { runs: InboxRun[]; nextCursor?: string } {
    if (afterInboxId !== undefined) assertKey(afterInboxId)
    assertInt(limit, 1, 100)
    const rows = this.db.prepare(`
      SELECT ${RUN_COLUMNS} FROM inbox_runs
      WHERE state = 'running' AND inbox_id > ?
      ORDER BY inbox_id LIMIT ?
    `).all(afterInboxId ?? '', limit + 1) as unknown as InboxRun[]
    if (rows.length <= limit) return { runs: rows }
    const runs = rows.slice(0, limit)
    return { runs, nextCursor: runs[limit - 1]!.inboxId }
  }

  /** List ready inboxes as a hint. Claim always rechecks eligibility transactionally. */
  dueInboxes(now: number, limit = 100): string[] {
    assertInt(now, 0)
    assertInt(limit, 1, 100)
    const rows = this.db.prepare(`
      SELECT event.inbox_id AS inboxId FROM inbox_events AS event
      WHERE event.state = 'queued' AND event.available_at <= ?
        AND NOT EXISTS (
          SELECT 1 FROM inbox_runs WHERE inbox_id = event.inbox_id AND state = 'running'
        )
      GROUP BY event.inbox_id
      ORDER BY min(event.available_at), event.inbox_id
      LIMIT ?
    `).all(now, limit) as { inboxId: string }[]
    return rows.map(row => row.inboxId)
  }

  /** The current rows linked to a run. An event moves to its next run when reclaimed. */
  eventsForRun(runId: string): InboxEvent[] {
    return this.db.prepare(`
      SELECT ${EVENT_COLUMNS} FROM inbox_events WHERE run_id = ? ORDER BY available_at, rowid
    `).all(runId) as unknown as InboxEvent[]
  }

  claim(inboxId: string, now: number, limit = 1): (InboxRun & { events: InboxEvent[] }) | undefined {
    assertKey(inboxId)
    assertInt(now, 0)
    assertInt(limit, 1, 100)
    return this.atomic(() => {
      const run = this.db.prepare(`
        INSERT INTO inbox_runs (id, inbox_id, route_key, generation, state, started_at)
        SELECT ?, inbox_id, route_key,
          (SELECT coalesce(max(generation), 0) + 1 FROM inbox_runs WHERE inbox_id = ?),
          'running', ?
        FROM inbox_events
        WHERE inbox_id = ? AND state = 'queued' AND available_at <= ?
          AND NOT EXISTS (SELECT 1 FROM inbox_runs WHERE inbox_id = ? AND state = 'running')
        ORDER BY available_at, rowid LIMIT 1
        RETURNING ${RUN_COLUMNS}
      `).get(randomUUID(), inboxId, now, inboxId, now, inboxId) as unknown as InboxRun | undefined
      if (!run) return undefined

      this.db.prepare(`
        UPDATE inbox_events SET state = 'running', run_id = ?, attempts = attempts + 1, error_code = NULL
        WHERE id IN (
          SELECT id FROM inbox_events
          WHERE inbox_id = ? AND route_key = ? AND state = 'queued' AND available_at <= ?
          ORDER BY available_at, rowid LIMIT ?
        )
      `).run(run.id, inboxId, run.routeKey, now, limit)
      return { ...run, events: this.eventsForRun(run.id) }
    })
  }

  attach(claim: InboxClaim, handoff: RunHandoff): boolean {
    if (handoff.sessionId !== undefined) assertKey(handoff.sessionId)
    if (handoff.jobId !== undefined) assertKey(handoff.jobId)
    const session = handoff.sessionId ?? null
    const job = handoff.jobId ?? null
    return this.atomic(() => this.db.prepare(`
      UPDATE inbox_runs SET session_id = coalesce(?, session_id), job_id = coalesce(?, job_id)
      WHERE id = ? AND generation = ? AND state = 'running'
        AND (? IS NULL OR session_id IS NULL OR session_id = ?)
        AND (? IS NULL OR job_id IS NULL OR job_id = ?)
    `).run(session, job, claim.id, claim.generation, session, session, job, job).changes !== 0)
  }

  finish(claim: InboxClaim, now: number, state: RunTerminal): boolean {
    return this.settle(claim, now, state, null, null)
  }

  reschedule(claim: InboxClaim, now: number, availableAt: number, errorCode: string): boolean {
    return this.settle(claim, now, 'rescheduled', availableAt, errorCode)
  }

  /** Only call after establishing the previous owner stopped and replay is safe. */
  recoverAbandoned(claim: InboxClaim, now: number): boolean {
    return this.settle(claim, now, 'abandoned', now, 'abandoned')
  }

  private settle(
    claim: InboxClaim,
    now: number,
    state: Exclude<InboxRun['state'], 'running'>,
    availableAt: number | null,
    errorCode: string | null,
  ): boolean {
    assertInt(now, 0)
    if (availableAt !== null) assertInt(availableAt, now)
    if (errorCode !== null && !/^[a-zA-Z0-9_.-]{1,64}$/.test(errorCode)) {
      throw new Error('invalid inbox error code')
    }
    return this.atomic(() => {
      const run = this.db.prepare(`
        UPDATE inbox_runs SET state = ?, finished_at = ?
        WHERE id = ? AND generation = ? AND state = 'running' AND started_at <= ?
      `).run(state, now, claim.id, claim.generation, now)
      if (!run.changes) return false

      if (availableAt === null) {
        this.db.prepare(`
          UPDATE inbox_events SET state = ? WHERE run_id = ? AND state = 'running'
        `).run(state === 'failed' ? 'failed' : 'completed', claim.id)
      } else {
        this.db.prepare(`
          UPDATE inbox_events
          SET state = CASE WHEN attempts >= max_attempts THEN 'failed' ELSE 'queued' END,
              available_at = ?, error_code = ?
          WHERE run_id = ? AND state = 'running'
        `).run(availableAt, errorCode, claim.id)
      }
      return true
    })
  }
}

function assertKey(value: string): void {
  if (!value.trim() || value.length > 1024 || value.includes('\0')) throw new Error('invalid inbox key')
}

function assertInt(value: number, minimum: number, maximum = Number.MAX_SAFE_INTEGER): void {
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) throw new Error('invalid inbox integer')
}
