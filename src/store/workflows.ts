import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { WORKFLOW_GRAPH_SCHEMA_VERSION, WORKFLOW_REPLAY_SCHEMA_VERSION, WORKFLOW_SCHEMA_VERSION, WORKFLOW_WAKE_SCHEMA_VERSION } from './schema.ts'

export const WORKFLOW_RECONCILIATION_REQUIRED = 'execution-reconciliation-required'

export type WorkflowStatus = 'queued' | 'running' | 'waiting' | 'paused' | 'succeeded' | 'failed' | 'cancelled'
type WorkflowStepStatus = 'pending' | 'ready' | 'running' | 'waiting' | 'succeeded' | 'failed' | 'cancelled'
type WorkflowAttemptStatus = Exclude<WorkflowStepStatus, 'pending' | 'ready'> | 'expired'
type Evidence = Record<string, unknown>

export interface NewWorkflowRun {
  ownerId: string
  ticketId: string
  source: string
  eventId: string
  workflowId: string
  workflowVersion: number
  targetRevision: string
  input: Record<string, unknown>
  steps: readonly string[]
  dependencies?: Readonly<Record<string, readonly string[]>>
  maxParallel?: number
  now: number
  deadlineAt: number
  maxAttempts: number
  maxPolls?: number
}

export interface WorkflowRun extends Omit<NewWorkflowRun, 'steps' | 'now' | 'dependencies'> {
  id: string
  createdAt: number
  status: WorkflowStatus
  reason?: string
  steps: WorkflowStep[]
}

interface WorkflowStep {
  id: string
  status: WorkflowStepStatus
  attemptCount: number
  nextWakeAt?: number
  dependsOn?: readonly string[]
  evidence?: Evidence
  reason?: string
}

export interface WorkflowTicketProgress {
  id: string
  kind: string
  version: number
  status: WorkflowStatus
  steps: Array<{ id: string; status: WorkflowStepStatus; attempts: number; reason?: string; nextWakeAt?: number }>
}

export interface WorkflowClaim {
  ownerId: string
  runId: string
  stepId: string
  targetRevision: string
  attempt: number
  leaseGeneration: number
  executor: string
  startedAt: number
  leaseUntil: number
}

interface WorkflowAttempt extends WorkflowClaim {
  status: WorkflowAttemptStatus
  finishedAt?: number
  reason?: string
  evidence?: Evidence
}

export type WorkflowOutcome =
  | { status: 'succeeded'; evidence?: Evidence }
  | { status: 'failed'; reason: string; evidence?: Evidence }
  | { status: 'waiting'; reason: string; evidence?: Evidence; wakeAt?: number; wakeKind?: 'poll' | 'retry' }

type RunRow = Omit<WorkflowRun, 'input' | 'steps' | 'reason'> & { input: string; reason: string | null }
type StepRow = Omit<WorkflowStep, 'evidence' | 'reason' | 'nextWakeAt'> & {
  nextWakeAt: number | null
  evidence: string | null
  reason: string | null
}

const selectRun = (schemaVersion: number) => `SELECT id, owner_id AS ownerId, ticket_id AS ticketId, source, event_id AS eventId,
  workflow_id AS workflowId, workflow_version AS workflowVersion, target_revision AS targetRevision,
  input, created_at AS createdAt, deadline_at AS deadlineAt, max_attempts AS maxAttempts, ${schemaVersion >= WORKFLOW_WAKE_SCHEMA_VERSION ? 'max_polls' : '0'} AS maxPolls,
  ${schemaVersion >= WORKFLOW_GRAPH_SCHEMA_VERSION ? 'max_parallel' : '1'} AS maxParallel, status, reason
  FROM workflow_runs`

export class WorkflowStore {
  private readonly db: DatabaseSync
  private readonly schemaVersion: number
  private readonly write: <T>(work: () => T) => T
  private readonly snapshot: <T>(work: () => T) => T

  constructor(db: DatabaseSync, schemaVersion: number, write: <T>(work: () => T) => T, snapshot: <T>(work: () => T) => T) {
    this.db = db
    this.schemaVersion = schemaVersion
    this.write = write
    this.snapshot = snapshot
  }

  create(input: NewWorkflowRun, authorize: () => boolean = () => true): WorkflowRun {
    assertTimestamp(input.now)
    assertTimestamp(input.deadlineAt)
    const maxParallel = input.maxParallel ?? 1
    if (!positiveInteger(maxParallel) || maxParallel > 64) throw new Error('invalid workflow parallel budget')
    const maxPolls = input.maxPolls ?? 0
    if (!Number.isSafeInteger(maxPolls) || maxPolls < 0 || maxPolls > 1_000) throw new Error('invalid workflow poll budget')
    if (input.deadlineAt <= input.now || !positiveInteger(input.workflowVersion) || !positiveInteger(input.maxAttempts)) {
      throw new Error('invalid workflow version or budget')
    }
    if (input.steps.length === 0 || new Set(input.steps).size !== input.steps.length ||
        [...input.steps, input.ownerId, input.ticketId, input.source, input.eventId, input.workflowId, input.targetRevision]
          .some(value => !value.trim())) {
      throw new Error('workflow requires a scope, revision, and unique nonempty steps')
    }
    if (input.steps.length > 1_000) throw new Error('workflow has too many steps')
    const dependencies = checkedDependencies(input.steps, input.dependencies)
    return this.write(() => {
      if (!authorize()) throw new Error('workflow attachment is not authorized')
      const duplicate = this.db.prepare(`${selectRun(this.schemaVersion)} WHERE owner_id = ? AND source = ? AND event_id = ?`)
        .get(input.ownerId, input.source, input.eventId) as RunRow | undefined
      if (duplicate) return this.readRun(duplicate)
      if (!this.db.prepare("SELECT 1 FROM documents WHERE kind = 'ticket' AND id = ?").get(input.ticketId)) {
        throw new Error('workflow requires an existing ticket')
      }
      const id = randomUUID()
      const inserted = this.db.prepare(`INSERT INTO workflow_runs
        (id, owner_id, ticket_id, source, event_id, workflow_id, workflow_version, target_revision,
          input, created_at, deadline_at, max_attempts, max_polls, max_parallel, status)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued') ON CONFLICT(ticket_id) DO NOTHING`)
        .run(id, input.ownerId, input.ticketId, input.source, input.eventId, input.workflowId,
          input.workflowVersion, input.targetRevision, JSON.stringify(input.input), input.now, input.deadlineAt,
          input.maxAttempts, maxPolls, maxParallel)
      if (Number(inserted.changes) === 0) throw new Error('ticket already has a workflow')
      const insertStep = this.db.prepare(`INSERT INTO workflow_steps(run_id, id, position, status)
        VALUES (?, ?, ?, ?)`)
      input.steps.forEach((stepId, position) => insertStep.run(id, stepId, position,
        dependencies.get(stepId)!.length === 0 ? 'ready' : 'pending'))
      const edge = this.db.prepare('INSERT INTO workflow_step_dependencies(run_id, step_id, dependency_id) VALUES (?, ?, ?)')
      for (const [step, requires] of dependencies) {
        for (const dependency of requires) edge.run(id, step, dependency)
      }
      return this.readRun(this.find(input.ownerId, id)!)
    })
  }

  get(ownerId: string, runId: string): WorkflowRun | undefined {
    if (this.schemaVersion < WORKFLOW_SCHEMA_VERSION) return undefined
    return this.snapshot(() => {
      const row = this.find(ownerId, runId)
      return row && this.readRun(row)
    })
  }

  findByTicket(ownerId: string, ticketId: string): WorkflowRun | undefined {
    if (this.schemaVersion < WORKFLOW_SCHEMA_VERSION) return undefined
    return this.snapshot(() => {
      const row = this.db.prepare(`${selectRun(this.schemaVersion)} WHERE owner_id = ? AND ticket_id = ?`)
        .get(ownerId, ticketId) as RunRow | undefined
      return row && this.readRun(row)
    })
  }

  /** Host-local receipt projection. Model and connector reads use the owner-scoped API. */
  blocksTicketDelivery(ticketId: string): boolean {
    if (this.schemaVersion < WORKFLOW_SCHEMA_VERSION) return false
    return this.db.prepare("SELECT 1 FROM workflow_runs WHERE ticket_id = ? AND status <> 'succeeded'")
      .get(ticketId) !== undefined
  }

  ticketProgress(ticketId: string): WorkflowTicketProgress | undefined {
    if (this.schemaVersion < WORKFLOW_SCHEMA_VERSION) return undefined
    return this.snapshot(() => {
      const run = this.db.prepare(`SELECT id, workflow_id AS kind, workflow_version AS version, status
        FROM workflow_runs WHERE ticket_id = ?`).get(ticketId) as Omit<WorkflowTicketProgress, 'steps'> | undefined
      if (!run) return undefined
      const wake = this.schemaVersion >= WORKFLOW_WAKE_SCHEMA_VERSION ? 'next_wake_at' : 'NULL'
      const steps = this.db.prepare(`SELECT id, status, attempt_count AS attempts, reason, ${wake} AS nextWakeAt
        FROM workflow_steps WHERE run_id = ? ORDER BY position`).all(run.id) as unknown as
        Array<Omit<WorkflowTicketProgress['steps'][number], 'reason' | 'nextWakeAt'> & {
          reason: string | null; nextWakeAt: number | null
        }>
      return { ...run, steps: steps.map(({ reason, nextWakeAt, ...step }) => ({
        ...step, ...(reason ? { reason } : {}), ...(nextWakeAt === null ? {} : { nextWakeAt }),
      })) }
    })
  }

  claim(ownerId: string, runId: string, options: {
    now: number; leaseMs: number; executor: string; expectedStepId?: string; recoverExpired?: boolean
  }, authorize: () => boolean = () => true): WorkflowClaim | undefined {
    const { now, leaseMs, executor, expectedStepId } = options
    assertTimestamp(now)
    if (!positiveInteger(leaseMs) || !executor.trim()) throw new Error('invalid workflow lease or executor')
    return this.write(() => {
      let run = this.find(ownerId, runId)
      if (!run || !this.ticketOpen(run.ticketId) || !authorize()) return undefined
      if (this.promoteDue(run, now)) run = this.find(ownerId, runId)
      if (!run || (run.status !== 'queued' && run.status !== 'running')) return undefined
      const { leased } = this.db.prepare(`SELECT count(*) AS leased FROM workflow_steps
        WHERE run_id = ? AND status = 'running' AND lease_until > ?`).get(runId, now) as { leased: number }
      if (leased >= (run.maxParallel ?? 1)) return undefined
      const step = this.db.prepare(`SELECT id, status, attempt_count AS attemptCount, poll_count AS pollCount
        FROM workflow_steps WHERE run_id = ? AND (? IS NULL OR id = ?)
          AND (status = 'ready' OR (status = 'running' AND lease_until <= ?))
        ORDER BY CASE status WHEN 'running' THEN 0 ELSE 1 END, position LIMIT 1`)
        .get(runId, expectedStepId ?? null, expectedStepId ?? null, now) as {
          id: string; status: 'ready' | 'running'; attemptCount: number; pollCount: number
        } | undefined
      if (!step) return undefined
      const legacyWrite = run.workflowId === 'swarm' || (step.id === 'implement'
        && ['bug-fix', 'feature', 'refactor', 'perf-issue'].includes(run.workflowId))
      const recoverExpired = options.recoverExpired ?? !legacyWrite
      const previous = step.status === 'running' && this.db.prepare(`SELECT replayable FROM workflow_attempts
        WHERE run_id = ? AND step_id = ? AND attempt = ? AND status = 'running'`)
        .get(runId, step.id, step.attemptCount) as { replayable: number } | undefined | false
      const canReplay = recoverExpired && Boolean(previous && previous.replayable === 1)
      this.endRunningAttempt(runId, step.id, now, 'expired', canReplay ? 'lease-expired' : WORKFLOW_RECONCILIATION_REQUIRED)
      if (step.status === 'running' && !canReplay) {
        this.db.prepare("UPDATE workflow_steps SET status = 'waiting', lease_until = NULL, reason = ? WHERE run_id = ? AND id = ?")
          .run(WORKFLOW_RECONCILIATION_REQUIRED, runId, step.id)
        this.refreshProgress(runId)
        return undefined
      }
      if (now >= run.deadlineAt || step.attemptCount - step.pollCount >= run.maxAttempts) {
        const reason = now >= run.deadlineAt ? 'deadline' : 'attempt-budget'
        this.failRun(runId, step.id, reason, now)
        return undefined
      }
      const attempt = step.attemptCount + 1
      const leaseUntil = Math.min(now + leaseMs, run.deadlineAt)
      this.db.prepare(`UPDATE workflow_steps SET status = 'running', attempt_count = ?, lease_until = ?, reason = NULL
        WHERE run_id = ? AND id = ?`).run(attempt, leaseUntil, runId, step.id)
      this.db.prepare(`INSERT INTO workflow_attempts
        (run_id, step_id, attempt, target_revision, executor, started_at, lease_until, replayable, status)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'running')`).run(runId, step.id, attempt, run.targetRevision, executor, now, leaseUntil,
        recoverExpired ? 1 : 0)
      this.setStatus(runId, 'running', null)
      return {
        ownerId, runId, stepId: step.id, targetRevision: run.targetRevision,
        attempt, leaseGeneration: attempt, executor, startedAt: now, leaseUntil,
      }
    })
  }

  finish(claim: WorkflowClaim, now: number, outcome: WorkflowOutcome, authorize: () => boolean = () => true): boolean {
    assertTimestamp(now)
    return this.write(() => {
      const run = this.find(claim.ownerId, claim.runId)
      if (!run || (run.status !== 'running' && run.status !== 'paused') || claim.targetRevision !== run.targetRevision ||
          claim.leaseGeneration !== claim.attempt || now < claim.startedAt || now >= run.deadlineAt) return false
      const active = this.db.prepare(`SELECT 1 FROM workflow_attempts
        WHERE run_id = ? AND step_id = ? AND attempt = ? AND status = 'running'
          AND target_revision = ? AND executor = ? AND started_at = ? AND lease_until = ? AND lease_until > ?`)
        .get(claim.runId, claim.stepId, claim.attempt, claim.targetRevision, claim.executor, claim.startedAt,
          claim.leaseUntil, now)
      if (!active || !this.ticketOpen(run.ticketId) || !authorize()) return false
      let status = outcome.status
      let reason = outcome.status === 'succeeded' ? null : outcome.reason
      let wakeAt: number | null = null
      const polling = outcome.status === 'waiting' && outcome.wakeKind === 'poll'
      if (outcome.status === 'waiting' && outcome.wakeAt !== undefined) {
        assertTimestamp(outcome.wakeAt)
        if (outcome.wakeAt <= now || reason === WORKFLOW_RECONCILIATION_REQUIRED) {
          throw new Error('invalid timed workflow wait')
        }
        wakeAt = Math.min(outcome.wakeAt, run.deadlineAt)
      } else if (polling) throw new Error('workflow poll requires a wake time')
      if (polling) {
        const { count } = this.db.prepare('SELECT poll_count AS count FROM workflow_steps WHERE run_id = ? AND id = ?')
          .get(claim.runId, claim.stepId) as { count: number }
        if (count >= (run.maxPolls ?? 0)) {
          status = 'failed'
          reason = 'poll-budget'
          wakeAt = null
        }
      }
      const evidence = outcome.evidence ? JSON.stringify(outcome.evidence) : null
      this.db.prepare(`UPDATE workflow_attempts SET status = ?, finished_at = ?, reason = ?, evidence = ?
        WHERE run_id = ? AND step_id = ? AND attempt = ?`)
        .run(status, now, reason, evidence, claim.runId, claim.stepId, claim.attempt)
      this.db.prepare(`UPDATE workflow_steps SET status = ?, lease_until = NULL, reason = ?, next_wake_at = ?,
        poll_count = poll_count + ? WHERE run_id = ? AND id = ?`)
        .run(status, reason, wakeAt, polling && status === 'waiting' ? 1 : 0, claim.runId, claim.stepId)
      if (status === 'failed') {
        this.failRun(claim.runId, claim.stepId, reason!, now)
        return true
      }
      if (status === 'succeeded') {
        this.db.prepare(`UPDATE workflow_steps AS step SET status = 'ready'
          WHERE step.run_id = ? AND step.status = 'pending' AND NOT EXISTS (
            SELECT 1 FROM workflow_step_dependencies edge
            JOIN workflow_steps parent ON parent.run_id = edge.run_id AND parent.id = edge.dependency_id
            WHERE edge.run_id = step.run_id AND edge.step_id = step.id AND parent.status <> 'succeeded'
          )`).run(claim.runId)
      }
      this.refreshProgress(claim.runId, run.status === 'paused')
      return true
    })
  }

  control(ownerId: string, runId: string, action: 'pause' | 'resume' | 'cancel', now: number): boolean {
    assertTimestamp(now)
    return this.write(() => {
      const run = this.find(ownerId, runId)
      if (!run || run.status === 'succeeded' || run.status === 'failed' || run.status === 'cancelled') return false
      if (action === 'cancel') {
        this.cancel(runId, now)
      } else if (action === 'pause') {
        this.setStatus(runId, 'paused', null)
      } else {
        if (run.status !== 'paused' && run.status !== 'waiting') return false
        const wake = this.schemaVersion >= WORKFLOW_WAKE_SCHEMA_VERSION ? 'next_wake_at IS NULL' : '1'
        const retryable = `status = 'waiting' AND reason IS NOT ? AND ${wake}`
        const actionable = this.db.prepare(`SELECT 1 FROM workflow_steps
          WHERE run_id = ? AND (status IN ('ready', 'running') OR (${retryable}))`)
          .get(runId, WORKFLOW_RECONCILIATION_REQUIRED)
        const timed = this.schemaVersion >= WORKFLOW_WAKE_SCHEMA_VERSION
          && this.db.prepare(`SELECT 1 FROM workflow_steps
            WHERE run_id = ? AND status = 'waiting' AND next_wake_at IS NOT NULL`).get(runId)
        if (!actionable && (!timed || run.status !== 'paused')) return false
        this.db.prepare(`UPDATE workflow_steps SET status = 'ready', reason = NULL
          WHERE run_id = ? AND ${retryable}`).run(runId, WORKFLOW_RECONCILIATION_REQUIRED)
        this.refreshProgress(runId)
      }
      return true
    })
  }

  nextWakeAt(ownerId: string, runId: string): number | undefined {
    if (this.schemaVersion < WORKFLOW_WAKE_SCHEMA_VERSION) return undefined
    const row = this.db.prepare(`SELECT min(step.next_wake_at) AS due FROM workflow_steps step
      JOIN workflow_runs run ON run.id = step.run_id
      WHERE run.owner_id = ? AND run.id = ? AND run.status IN ('waiting', 'running', 'queued') AND step.status = 'waiting'`)
      .get(ownerId, runId) as { due: number | null }
    return row.due ?? undefined
  }

  wakeDue(ownerId: string, runId: string, now: number, authorize: () => boolean = () => true): boolean {
    assertTimestamp(now)
    return this.write(() => {
      const run = this.find(ownerId, runId)
      return Boolean(run && this.ticketOpen(run.ticketId) && authorize() && this.promoteDue(run, now))
    })
  }

  private promoteDue(run: RunRow, now: number): boolean {
    if ((run.status !== 'waiting' && run.status !== 'queued' && run.status !== 'running')
      || this.schemaVersion < WORKFLOW_WAKE_SCHEMA_VERSION) return false
    const step = this.db.prepare(`SELECT id FROM workflow_steps WHERE run_id = ? AND status = 'waiting'
      AND next_wake_at <= ? ORDER BY position LIMIT 1`).get(run.id, now) as { id: string } | undefined
    if (!step) return false
    if (now >= run.deadlineAt) this.failRun(run.id, step.id, 'deadline', now)
    else {
      this.db.prepare(`UPDATE workflow_steps SET status = 'ready', reason = NULL, next_wake_at = NULL
        WHERE run_id = ? AND id = ?`).run(run.id, step.id)
      this.refreshProgress(run.id)
    }
    return true
  }

  recoverableTicketIds(): string[] {
    if (this.schemaVersion < WORKFLOW_SCHEMA_VERSION) return []
    const rows = this.db.prepare(`SELECT run.ticket_id AS ticketId FROM workflow_runs run
      JOIN documents ticket ON ticket.kind = 'ticket' AND ticket.id = run.ticket_id
      WHERE (run.status IN ('queued', 'running', 'succeeded')
        ${this.schemaVersion >= WORKFLOW_WAKE_SCHEMA_VERSION ? "OR (run.status = 'waiting' AND EXISTS (SELECT 1 FROM workflow_steps s WHERE s.run_id = run.id AND s.next_wake_at IS NOT NULL))" : ''})
        AND CASE WHEN json_valid(ticket.payload) THEN json_extract(ticket.payload, '$.ended') IS NULL ELSE 0 END
      ORDER BY run.created_at, run.id`).all() as unknown as Array<{ ticketId: string }>
    return rows.map(row => row.ticketId)
  }

  private ticketOpen(ticketId: string): boolean {
    return this.db.prepare(`SELECT 1 FROM documents WHERE kind = 'ticket' AND id = ?
      AND CASE WHEN json_valid(payload) THEN json_extract(payload, '$.ended') IS NULL ELSE 0 END`)
      .get(ticketId) !== undefined
  }

  pauseForTicket(ticketId: string): void {
    if (this.schemaVersion < WORKFLOW_SCHEMA_VERSION) return
    this.write(() => {
      this.db.prepare(`UPDATE workflow_runs SET status = 'paused', reason = NULL WHERE ticket_id = ?
        AND status NOT IN ('succeeded', 'failed', 'cancelled')`).run(ticketId)
    })
  }

  cancelForTicket(ticketId: string, now: number): void {
    if (this.schemaVersion < WORKFLOW_SCHEMA_VERSION) return
    assertTimestamp(now)
    this.write(() => {
      const run = this.db.prepare(`SELECT id FROM workflow_runs WHERE ticket_id = ?
        AND status NOT IN ('succeeded', 'failed', 'cancelled')`).get(ticketId) as { id: string } | undefined
      if (run) this.cancel(run.id, now)
    })
  }

  repairEndedTickets(now: number): void {
    if (this.schemaVersion < WORKFLOW_SCHEMA_VERSION) return
    assertTimestamp(now)
    this.write(() => {
      const runs = this.db.prepare(`SELECT run.id FROM workflow_runs run
        JOIN documents t ON t.kind = 'ticket' AND t.id = run.ticket_id
        WHERE run.status NOT IN ('succeeded', 'failed', 'cancelled')
          AND CASE WHEN json_valid(t.payload) THEN json_extract(t.payload, '$.ended') IS NOT NULL ELSE 0 END`)
        .all() as { id: string }[]
      for (const run of runs) this.cancel(run.id, now)
    })
  }

  private cancel(runId: string, now: number): void {
    const uncertain = this.stopUnfinished(runId, now, 'cancelled')
    this.setStatus(runId, 'cancelled', uncertain ? WORKFLOW_RECONCILIATION_REQUIRED : 'cancelled')
  }

  private stopUnfinished(runId: string, now: number, reason: string): boolean {
    const clearWake = this.schemaVersion >= WORKFLOW_WAKE_SCHEMA_VERSION ? 'next_wake_at = NULL,' : ''
    const nonreplayable = this.schemaVersion >= WORKFLOW_REPLAY_SCHEMA_VERSION
      ? `SELECT 1 FROM workflow_attempts attempt WHERE attempt.run_id = step.run_id AND attempt.step_id = step.id
          AND attempt.attempt = step.attempt_count AND attempt.status = 'running' AND attempt.replayable = 0`
      : `SELECT 1 FROM workflow_runs run WHERE run.id = step.run_id AND
          (run.workflow_id = 'swarm' OR (step.id = 'implement'
            AND run.workflow_id IN ('bug-fix', 'feature', 'refactor', 'perf-issue')))`
    this.db.prepare(`UPDATE workflow_steps AS step SET status = 'cancelled', lease_until = NULL, ${clearWake}
      reason = CASE WHEN reason = ? OR (status = 'running' AND EXISTS (${nonreplayable}))
        THEN ? ELSE ? END
      WHERE run_id = ? AND status IN ('pending', 'ready', 'running', 'waiting')`).run(
      WORKFLOW_RECONCILIATION_REQUIRED, WORKFLOW_RECONCILIATION_REQUIRED, reason, runId,
    )
    this.db.prepare(`UPDATE workflow_attempts AS attempt SET status = 'cancelled', finished_at = MAX(started_at, ?),
      reason = (SELECT step.reason FROM workflow_steps step WHERE step.run_id = attempt.run_id AND step.id = attempt.step_id)
      WHERE run_id = ? AND status = 'running'`).run(now, runId)
    return this.db.prepare('SELECT 1 FROM workflow_steps WHERE run_id = ? AND reason = ?')
      .get(runId, WORKFLOW_RECONCILIATION_REQUIRED) !== undefined
  }

  attempts(ownerId: string, runId: string): WorkflowAttempt[] {
    if (this.schemaVersion < WORKFLOW_SCHEMA_VERSION) return []
    const rows = this.db.prepare(`SELECT w.owner_id AS ownerId, a.run_id AS runId, a.step_id AS stepId,
      a.target_revision AS targetRevision, a.attempt, a.attempt AS leaseGeneration, a.executor, a.status,
      a.started_at AS startedAt, a.lease_until AS leaseUntil, a.finished_at AS finishedAt, a.reason, a.evidence
      FROM workflow_attempts a JOIN workflow_runs w ON a.run_id = w.id
      JOIN workflow_steps s ON s.run_id = a.run_id AND s.id = a.step_id
      WHERE w.owner_id = ? AND w.id = ? ORDER BY s.position, a.attempt`).all(ownerId, runId) as unknown as
      (Omit<WorkflowAttempt, 'evidence' | 'finishedAt' | 'reason'> & {
        evidence: string | null; finishedAt: number | null; reason: string | null
      })[]
    return rows.map(({ evidence, finishedAt, reason, ...row }) => ({
      ...row, evidence: evidence === null ? undefined : JSON.parse(evidence) as Evidence,
      finishedAt: finishedAt ?? undefined, reason: reason ?? undefined,
    }))
  }

  private find(ownerId: string, runId: string): RunRow | undefined {
    return this.db.prepare(`${selectRun(this.schemaVersion)} WHERE owner_id = ? AND id = ?`).get(ownerId, runId) as RunRow | undefined
  }

  private readRun({ input, reason, ...row }: RunRow): WorkflowRun {
    const wake = this.schemaVersion >= WORKFLOW_WAKE_SCHEMA_VERSION ? 's.next_wake_at' : 'NULL'
    const steps = this.db.prepare(`SELECT s.id, s.status, s.attempt_count AS attemptCount, s.reason, a.evidence, ${wake} AS nextWakeAt
      FROM workflow_steps s LEFT JOIN workflow_attempts a
        ON a.run_id = s.run_id AND a.step_id = s.id AND a.attempt = s.attempt_count
      WHERE s.run_id = ? ORDER BY s.position`).all(row.id) as unknown as StepRow[]
    const dependencies = new Map<string, string[]>()
    if (this.schemaVersion >= WORKFLOW_GRAPH_SCHEMA_VERSION) {
      const edges = this.db.prepare(`SELECT edge.step_id AS step, edge.dependency_id AS dependency
        FROM workflow_step_dependencies edge
        JOIN workflow_steps parent ON parent.run_id = edge.run_id AND parent.id = edge.dependency_id
        WHERE edge.run_id = ? ORDER BY parent.position`).all(row.id) as { step: string; dependency: string }[]
      for (const edge of edges) {
        const parents = dependencies.get(edge.step) ?? []
        parents.push(edge.dependency)
        dependencies.set(edge.step, parents)
      }
    }
    return {
      ...row, input: JSON.parse(input) as Record<string, unknown>, reason: reason ?? undefined,
      steps: steps.map(({ evidence, reason: stepReason, nextWakeAt, ...step }, index) => ({
        dependsOn: this.schemaVersion >= WORKFLOW_GRAPH_SCHEMA_VERSION
          ? dependencies.get(step.id) ?? [] : index === 0 ? [] : [steps[index - 1]!.id],
        ...(nextWakeAt === null ? {} : { nextWakeAt }),
        ...step, reason: stepReason ?? undefined, evidence: evidence === null ? undefined : JSON.parse(evidence) as Evidence,
      })),
    }
  }

  private refreshProgress(runId: string, paused = false): void {
    const current = this.db.prepare(`SELECT status, reason FROM workflow_steps
      WHERE run_id = ? AND status <> 'succeeded'
      ORDER BY CASE status WHEN 'running' THEN 0 WHEN 'ready' THEN 1 WHEN 'waiting' THEN 2 ELSE 3 END, position
      LIMIT 1`).get(runId) as { status: WorkflowStepStatus; reason: string | null } | undefined
    if (!current) this.setStatus(runId, 'succeeded', null)
    else if (!paused) {
      if (current.status === 'running') this.setStatus(runId, 'running', null)
      else if (current.status === 'ready') this.setStatus(runId, 'queued', null)
      else if (current.status === 'waiting') this.setStatus(runId, 'waiting', current.reason)
      else throw new Error('workflow has no actionable dependency')
    }
  }

  private setStatus(runId: string, status: WorkflowStatus, reason: string | null): void {
    this.db.prepare('UPDATE workflow_runs SET status = ?, reason = ? WHERE id = ?').run(status, reason, runId)
  }

  private failRun(runId: string, stepId: string, reason: string, now: number): void {
    this.db.prepare(`UPDATE workflow_steps SET status = 'failed', lease_until = NULL, next_wake_at = NULL, reason = ?
      WHERE run_id = ? AND id = ?`).run(reason, runId, stepId)
    this.stopUnfinished(runId, now, 'dependency-failed')
    this.setStatus(runId, 'failed', reason)
  }

  private endRunningAttempt(runId: string, stepId: string, now: number, status: 'expired', reason: string): void {
    this.db.prepare(`UPDATE workflow_attempts SET status = ?, finished_at = ?, reason = ?
      WHERE run_id = ? AND step_id = ? AND status = 'running'`).run(status, now, reason, runId, stepId)
  }
}

function checkedDependencies(steps: readonly string[], requested?: Readonly<Record<string, readonly string[]>>) {
  const known = new Set(steps)
  const edges = new Map<string, readonly string[]>()
  if (requested && Object.keys(requested).some(step => !known.has(step))) throw new Error('unknown workflow step')
  steps.forEach((step, index) => {
    const requires = requested ? (Object.hasOwn(requested, step) ? requested[step]! : [])
      : index === 0 ? [] : [steps[index - 1]!]
    if (new Set(requires).size !== requires.length || requires.some(parent => !known.has(parent) || parent === step)) {
      throw new Error('invalid workflow dependencies')
    }
    edges.set(step, [...requires])
  })
  const indegrees = new Map<string, number>()
  const children = new Map<string, string[]>()
  for (const [step, parents] of edges) {
    indegrees.set(step, parents.length)
    for (const parent of parents) {
      const list = children.get(parent) ?? []
      list.push(step)
      children.set(parent, list)
    }
  }
  const queue = steps.filter(step => indegrees.get(step) === 0)
  for (let index = 0; index < queue.length; index++) {
    for (const child of children.get(queue[index]!) ?? []) {
      const remaining = indegrees.get(child)! - 1
      indegrees.set(child, remaining)
      if (remaining === 0) queue.push(child)
    }
  }
  if (queue.length !== steps.length) throw new Error('cyclic workflow dependencies')
  return edges
}

function positiveInteger(value: number): boolean {
  return Number.isSafeInteger(value) && value > 0
}

function assertTimestamp(value: number): void {
  if (!Number.isSafeInteger(value) || value < 0) throw new Error('invalid workflow timestamp')
}
