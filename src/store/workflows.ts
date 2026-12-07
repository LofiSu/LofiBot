import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { WORKFLOW_SCHEMA_VERSION } from './schema.ts'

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
  now: number
  deadlineAt: number
  maxAttempts: number
}

export interface WorkflowRun extends Omit<NewWorkflowRun, 'steps' | 'now'> {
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
  evidence?: Evidence
  reason?: string
}

export interface WorkflowTicketProgress {
  id: string
  kind: string
  version: number
  status: WorkflowStatus
  steps: Array<{ id: string; status: WorkflowStepStatus; attempts: number; reason?: string }>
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
  | { status: 'failed' | 'waiting'; reason: string }

type RunRow = Omit<WorkflowRun, 'input' | 'steps' | 'reason'> & { input: string; reason: string | null }
type StepRow = Omit<WorkflowStep, 'evidence' | 'reason'> & {
  evidence: string | null
  reason: string | null
}

const SELECT_RUN = `SELECT id, owner_id AS ownerId, ticket_id AS ticketId, source, event_id AS eventId,
  workflow_id AS workflowId, workflow_version AS workflowVersion, target_revision AS targetRevision,
  input, created_at AS createdAt, deadline_at AS deadlineAt, max_attempts AS maxAttempts, status, reason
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

  create(input: NewWorkflowRun): WorkflowRun {
    assertTimestamp(input.now)
    assertTimestamp(input.deadlineAt)
    if (input.deadlineAt <= input.now || !positiveInteger(input.workflowVersion) || !positiveInteger(input.maxAttempts)) {
      throw new Error('invalid workflow version or budget')
    }
    if (input.steps.length === 0 || new Set(input.steps).size !== input.steps.length ||
        [...input.steps, input.ownerId, input.ticketId, input.source, input.eventId, input.workflowId, input.targetRevision]
          .some(value => !value.trim())) {
      throw new Error('workflow requires a scope, revision, and unique nonempty steps')
    }
    return this.write(() => {
      const duplicate = this.db.prepare(`${SELECT_RUN} WHERE owner_id = ? AND source = ? AND event_id = ?`)
        .get(input.ownerId, input.source, input.eventId) as RunRow | undefined
      if (duplicate) return this.readRun(duplicate)
      if (!this.db.prepare("SELECT 1 FROM documents WHERE kind = 'ticket' AND id = ?").get(input.ticketId)) {
        throw new Error('workflow requires an existing ticket')
      }
      const id = randomUUID()
      const inserted = this.db.prepare(`INSERT INTO workflow_runs
        (id, owner_id, ticket_id, source, event_id, workflow_id, workflow_version, target_revision,
          input, created_at, deadline_at, max_attempts, status)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued') ON CONFLICT(ticket_id) DO NOTHING`)
        .run(id, input.ownerId, input.ticketId, input.source, input.eventId, input.workflowId,
          input.workflowVersion, input.targetRevision, JSON.stringify(input.input), input.now, input.deadlineAt,
          input.maxAttempts)
      if (Number(inserted.changes) === 0) throw new Error('ticket already has a workflow')
      const insertStep = this.db.prepare(`INSERT INTO workflow_steps(run_id, id, position, status)
        VALUES (?, ?, ?, ?)`)
      input.steps.forEach((stepId, position) => insertStep.run(id, stepId, position, position === 0 ? 'ready' : 'pending'))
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
      const row = this.db.prepare(`${SELECT_RUN} WHERE owner_id = ? AND ticket_id = ?`)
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
      const steps = this.db.prepare(`SELECT id, status, attempt_count AS attempts, reason
        FROM workflow_steps WHERE run_id = ? ORDER BY position`).all(run.id) as unknown as
        Array<Omit<WorkflowTicketProgress['steps'][number], 'reason'> & { reason: string | null }>
      return { ...run, steps: steps.map(({ reason, ...step }) => ({ ...step, ...(reason ? { reason } : {}) })) }
    })
  }

  claim(ownerId: string, runId: string, options: {
    now: number; leaseMs: number; executor: string; expectedStepId?: string; recoverExpired?: boolean
  }, authorize: () => boolean = () => true): WorkflowClaim | undefined {
    const { now, leaseMs, executor, expectedStepId, recoverExpired = true } = options
    assertTimestamp(now)
    if (!positiveInteger(leaseMs) || !executor.trim()) throw new Error('invalid workflow lease or executor')
    return this.write(() => {
      const run = this.find(ownerId, runId)
      if (!run || (run.status !== 'queued' && run.status !== 'running') || !authorize()) return undefined
      const step = this.db.prepare(`SELECT id, status, attempt_count AS attemptCount, lease_until AS leaseUntil
        FROM workflow_steps WHERE run_id = ? AND status IN ('ready', 'running') ORDER BY position LIMIT 1`)
        .get(runId) as { id: string; status: 'ready' | 'running'; attemptCount: number; leaseUntil: number | null } | undefined
      if (!step || (expectedStepId !== undefined && expectedStepId !== step.id)
        || (step.status === 'running' && step.leaseUntil! > now)) return undefined
      this.endRunningAttempt(runId, step.id, now, 'expired', recoverExpired ? 'lease-expired' : WORKFLOW_RECONCILIATION_REQUIRED)
      if (step.status === 'running' && !recoverExpired) {
        this.db.prepare("UPDATE workflow_steps SET status = 'waiting', lease_until = NULL, reason = ? WHERE run_id = ? AND id = ?")
          .run(WORKFLOW_RECONCILIATION_REQUIRED, runId, step.id)
        this.setStatus(runId, 'waiting', WORKFLOW_RECONCILIATION_REQUIRED)
        return undefined
      }
      if (now >= run.deadlineAt || step.attemptCount >= run.maxAttempts) {
        const reason = now >= run.deadlineAt ? 'deadline' : 'attempt-budget'
        this.failRun(runId, step.id, reason)
        return undefined
      }
      const attempt = step.attemptCount + 1
      const leaseUntil = Math.min(now + leaseMs, run.deadlineAt)
      this.db.prepare(`UPDATE workflow_steps SET status = 'running', attempt_count = ?, lease_until = ?, reason = NULL
        WHERE run_id = ? AND id = ?`).run(attempt, leaseUntil, runId, step.id)
      this.db.prepare(`INSERT INTO workflow_attempts
        (run_id, step_id, attempt, target_revision, executor, started_at, lease_until, status)
        VALUES (?, ?, ?, ?, ?, ?, ?, 'running')`).run(runId, step.id, attempt, run.targetRevision, executor, now, leaseUntil)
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
      if (!active || !authorize()) return false
      const reason = outcome.status === 'succeeded' ? null : outcome.reason
      const evidence = outcome.status === 'succeeded' && outcome.evidence ? JSON.stringify(outcome.evidence) : null
      this.db.prepare(`UPDATE workflow_attempts SET status = ?, finished_at = ?, reason = ?, evidence = ?
        WHERE run_id = ? AND step_id = ? AND attempt = ?`)
        .run(outcome.status, now, reason, evidence, claim.runId, claim.stepId, claim.attempt)
      this.db.prepare(`UPDATE workflow_steps SET status = ?, lease_until = NULL, reason = ?
        WHERE run_id = ? AND id = ?`).run(outcome.status, reason, claim.runId, claim.stepId)
      if (outcome.status === 'failed') {
        this.failRun(claim.runId, claim.stepId, outcome.reason)
      } else if (outcome.status === 'waiting') {
        if (run.status !== 'paused') this.setStatus(claim.runId, 'waiting', reason)
      } else {
        const next = this.db.prepare(`UPDATE workflow_steps SET status = 'ready' WHERE run_id = ?
          AND position = (SELECT MIN(position) FROM workflow_steps WHERE run_id = ? AND status = 'pending')`)
          .run(claim.runId, claim.runId)
        if (Number(next.changes) === 0) this.setStatus(claim.runId, 'succeeded', null)
        else if (run.status !== 'paused') this.setStatus(claim.runId, 'queued', null)
      }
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
        if (this.db.prepare("SELECT 1 FROM workflow_steps WHERE run_id = ? AND status = 'waiting' AND reason = ?")
          .get(runId, WORKFLOW_RECONCILIATION_REQUIRED)) return false
        this.db.prepare(`UPDATE workflow_steps SET status = 'ready', reason = NULL
          WHERE run_id = ? AND status = 'waiting'`).run(runId)
        this.setStatus(runId, this.db.prepare("SELECT 1 FROM workflow_steps WHERE run_id = ? AND status = 'running'")
          .get(runId) ? 'running' : 'queued', null)
      }
      return true
    })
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
    const irreversible = this.db.prepare(`SELECT step.id FROM workflow_steps step
      JOIN workflow_runs run ON run.id = step.run_id
      WHERE run.id = ? AND run.workflow_id = 'bug-fix' AND step.id = 'implement' AND step.status = 'running'`)
      .get(runId) as { id: string } | undefined
    this.db.prepare(`UPDATE workflow_attempts SET status = 'cancelled', finished_at = MAX(started_at, ?),
      reason = CASE WHEN step_id = ? THEN ? ELSE 'cancelled' END
      WHERE run_id = ? AND status = 'running'`).run(now, irreversible?.id ?? null, WORKFLOW_RECONCILIATION_REQUIRED, runId)
    this.db.prepare(`UPDATE workflow_steps SET status = 'cancelled', lease_until = NULL,
      reason = CASE WHEN id = ? OR reason = ? THEN ? ELSE 'cancelled' END
      WHERE run_id = ? AND status <> 'succeeded'`).run(
      irreversible?.id ?? null, WORKFLOW_RECONCILIATION_REQUIRED, WORKFLOW_RECONCILIATION_REQUIRED, runId,
    )
    this.setStatus(runId, 'cancelled', irreversible ? WORKFLOW_RECONCILIATION_REQUIRED : 'cancelled')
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

  stepAttemptsForTrace(ownerId: string, ticketId: string, stepId: string) {
    if (this.schemaVersion < WORKFLOW_SCHEMA_VERSION) return
    return this.snapshot(() => {
      const step = this.db.prepare(`SELECT s.run_id AS runId, s.status, s.attempt_count AS attemptCount
        FROM workflow_steps s JOIN workflow_runs w ON w.id = s.run_id
        WHERE w.owner_id = ? AND w.ticket_id = ? AND s.id = ?`).get(ownerId, ticketId, stepId) as
        { runId: string; status: WorkflowStepStatus; attemptCount: number } | undefined
      if (!step) return
      if (step.attemptCount > 500) throw new Error('workflow step exceeds the statechart trace limit')
      const attempts = this.db.prepare(`SELECT attempt, status FROM workflow_attempts
        WHERE run_id = ? AND step_id = ? ORDER BY attempt LIMIT 501`)
        .all(step.runId, stepId) as Array<{ attempt: number; status: WorkflowAttemptStatus }>
      if (attempts.length !== step.attemptCount || attempts.some((row, index) => row.attempt !== index + 1)) {
        throw new Error('workflow step attempt history is incomplete')
      }
      return { status: step.status, attempts }
    })
  }

  private find(ownerId: string, runId: string): RunRow | undefined {
    return this.db.prepare(`${SELECT_RUN} WHERE owner_id = ? AND id = ?`).get(ownerId, runId) as RunRow | undefined
  }

  private readRun({ input, reason, ...row }: RunRow): WorkflowRun {
    const steps = this.db.prepare(`SELECT s.id, s.status, s.attempt_count AS attemptCount, s.reason, a.evidence
      FROM workflow_steps s LEFT JOIN workflow_attempts a
        ON a.run_id = s.run_id AND a.step_id = s.id AND a.attempt = s.attempt_count
      WHERE s.run_id = ? ORDER BY s.position`).all(row.id) as unknown as StepRow[]
    return {
      ...row, input: JSON.parse(input) as Record<string, unknown>, reason: reason ?? undefined,
      steps: steps.map(({ evidence, reason: stepReason, ...step }) => ({
        ...step, reason: stepReason ?? undefined, evidence: evidence === null ? undefined : JSON.parse(evidence) as Evidence,
      })),
    }
  }

  private setStatus(runId: string, status: WorkflowStatus, reason: string | null): void {
    this.db.prepare('UPDATE workflow_runs SET status = ?, reason = ? WHERE id = ?').run(status, reason, runId)
  }

  private failRun(runId: string, stepId: string, reason: string): void {
    this.db.prepare(`UPDATE workflow_steps SET status = 'failed', lease_until = NULL, reason = ?
      WHERE run_id = ? AND id = ?`).run(reason, runId, stepId)
    this.db.prepare(`UPDATE workflow_steps SET status = 'cancelled', reason = 'dependency-failed'
      WHERE run_id = ? AND status = 'pending'`).run(runId)
    this.setStatus(runId, 'failed', reason)
  }

  private endRunningAttempt(runId: string, stepId: string, now: number, status: 'expired', reason: string): void {
    this.db.prepare(`UPDATE workflow_attempts SET status = ?, finished_at = ?, reason = ?
      WHERE run_id = ? AND step_id = ? AND status = 'running'`).run(status, now, reason, runId, stepId)
  }
}

function positiveInteger(value: number): boolean {
  return Number.isSafeInteger(value) && value > 0
}

function assertTimestamp(value: number): void {
  if (!Number.isSafeInteger(value) || value < 0) throw new Error('invalid workflow timestamp')
}
