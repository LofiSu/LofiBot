import type { JournalEntry, SessionJournal } from '../harness/session.ts'
import type { Metrics } from '../metrics/metrics.ts'
import type { JobRow, SessionRow, Ticket } from '../shared/types.ts'
import type { Store } from '../store/sqlite.ts'
import { loadWatchdogRules, type WatchdogRules } from './rules.ts'

export function stuckSessions(sessions: SessionRow[], nowMs: number, stuckMs: number, activity: ReadonlyMap<string, number> = new Map()): SessionRow[] {
  return sessions.filter(session => {
    if (session.role !== 'worker' || session.status !== 'running') return false
    const seen = usableActivity(session.ticketId ? activity.get(session.ticketId) : undefined, nowMs)
    const beat = Date.parse(session.heartbeat)
    const last = Number.isFinite(seen) && (!Number.isFinite(beat) || seen > beat) ? seen : beat
    return nowMs - last > stuckMs
  })
}

export interface StuckAssignment {
  ticketId: string
  assignmentId: string
  sessionId: string
  reason: 'stale' | 'failed-jobs' | 'goal-drift'
}

/** A running assignment with no report, or two failed jobs, is the watchdog's signal. */
/**
 * The activity time is written by another thread or process while a tick is running, so it can be a few
 * milliseconds later than the tick's own `now`. That is the same instant, not evidence of tampering.
 * Anything further ahead than this is a bad clock or bad data and is ignored.
 */
export const ACTIVITY_CLOCK_SKEW_MS = 5_000
/** A usable activity time, or NaN when it is missing, non-finite or too far in the future. A time a few ms ahead is kept: it only makes the session look as fresh as "now". */
function usableActivity(seen: number | undefined, nowMs: number): number {
  return seen !== undefined && Number.isFinite(seen) && seen <= nowMs + ACTIVITY_CLOCK_SKEW_MS ? seen : Number.NaN
}

/**
 * `activity` maps a ticket id to the last time its executor was seen working outside the model loop
 * (an Agent CLI session writing events). A silent CLI is judged exactly like a silent built-in Worker;
 * one that is still producing output is alive however long the task runs.
 */
export function stuckAssignments(
  tickets: Ticket[],
  jobs: JobRow[],
  nowMs: number,
  stuckMs: number,
  activity: ReadonlyMap<string, number> = new Map(),
): StuckAssignment[] {
  const stuck: StuckAssignment[] = []
  for (const ticket of tickets) {
    if (ticket.ended) continue
    // A human pause or an owner approval wait is intentional idle time.
    if (ticket.collab?.paused) continue
    if (ticket.collab?.approvals?.some(approval => approval.status === 'pending')) continue
    const assignment = ticket.assignments.at(-1)
    if (!assignment || assignment.state !== 'running') continue
    const sessionId = assignment.workerSessionId ?? `worker_${ticket.id}`
    const failedJobs = jobs.filter(job => job.ticketId === ticket.id && job.status === 'failed').length
    if (failedJobs >= 2) {
      stuck.push({ ticketId: ticket.id, assignmentId: assignment.id, sessionId, reason: 'failed-jobs' })
      continue
    }
    // A progress report is a heartbeat, not an exemption. A worker that reports
    // "still working" and then hangs must still be detected.
    const reportedAt = Date.parse(assignment.report?.at ?? '')
    const started = Date.parse(assignment.startedAt ?? '')
    const active = usableActivity(activity.get(ticket.id), nowMs)
    const base = Number.isFinite(reportedAt) ? reportedAt : started
    const lastSeen = Number.isFinite(active) && (!Number.isFinite(base) || active > base) ? active : base
    if (!Number.isFinite(lastSeen) || nowMs - lastSeen <= stuckMs) continue
    stuck.push({ ticketId: ticket.id, assignmentId: assignment.id, sessionId, reason: 'stale' })
  }
  return stuck
}

/**
 * Rule-based goal drift (T43/T44): a running assignment whose latest report
 * explicitly says it left the ticket's scope. This is deliberately marker-based
 * so it cannot punish ordinary progress reports.
 */
export function driftAssignments(tickets: Ticket[], rules: WatchdogRules): StuckAssignment[] {
  const markers = rules.driftMarkers.map(marker => marker.toLowerCase())
  const hits: StuckAssignment[] = []
  for (const ticket of tickets) {
    if (ticket.ended || ticket.collab?.paused) continue
    if (ticket.collab?.approvals?.some(approval => approval.status === 'pending')) continue
    const assignment = ticket.assignments.at(-1)
    if (!assignment || assignment.state !== 'running') continue
    const text = assignment.report?.text?.toLowerCase()
    if (!text || !markers.some(marker => text.includes(marker))) continue
    hits.push({
      ticketId: ticket.id,
      assignmentId: assignment.id,
      sessionId: assignment.workerSessionId ?? `worker_${ticket.id}`,
      reason: 'goal-drift',
    })
  }
  return hits
}

export interface WatchdogControl {
  /** Watchdog-originated failure, so `watchdog.fail` is not confused with executor failures. */
  watchdogFail(ticketId: string, reason: string): {
    surfaced: boolean
    verdict: 'deliver' | 'discard' | 'hold'
  }
}

export class Watchdog {
  private readonly nudged = new Set<string>()
  /** One drift nudge per assignment; a later report is a new signal only via `nudged`. */
  private readonly drifted = new Set<string>()
  private readonly rules: WatchdogRules

  constructor(private readonly opts: {
    store: Store
    engine: WatchdogControl
    journal: SessionJournal
    log: (line: string) => void
    metrics: Metrics
    /** Last time an executor outside the model loop (an Agent CLI) was seen working, by ticket id. */
    activity?: () => ReadonlyMap<string, number>
    intervalMs: number
    stuckMs: number
    /** Terminal-path callback for a speculative workdir (promote on deliver, delete on discard). */
    settle?: (sessionId: string, verdict: 'deliver' | 'discard' | 'hold') => void
    now?: () => number
  }) {
    this.rules = loadWatchdogRules()
  }

  get intervalMs(): number {
    return this.opts.intervalMs
  }

  tick(): void {
    if (!this.opts.store.isOpen) return
    const db = this.opts.store.health()
    const now = this.opts.now?.() ?? Date.now()
    const tickets = this.opts.store.listDocs<Ticket>('ticket')
    const activity = this.opts.activity?.() ?? new Map<string, number>()
    const stuck = stuckAssignments(tickets, this.opts.store.listJobs(), now, this.opts.stuckMs, activity)
    const drift = driftAssignments(tickets, this.rules)
      .filter(hit => !stuck.some(other => other.assignmentId === hit.assignmentId))
    const hits = [...stuck, ...drift]
    this.opts.log(`[watchdog] tick db=${db} stuck=${stuck.length} drift=${drift.length}`)
    if (hits.length === 0) {
      this.opts.metrics.increment('watchdog.idle')
    }
    const handled = new Set<string>()
    for (const hit of hits) {
      handled.add(hit.sessionId)
      handled.add(hit.ticketId)
      if (hit.reason === 'goal-drift') this.nudgeDrift(hit)
      else if (hit.reason === 'failed-jobs' || this.nudged.has(hit.assignmentId)) this.fail(hit)
      else this.nudge(hit)
    }
    // A human pause and an owner approval wait are both intentional idle time.
    // The stale running session row on either must not be nudged every tick.
    const idleTickets = new Set(
      tickets
        .filter(ticket =>
          ticket.ended
          || ticket.collab?.paused
          || ticket.collab?.approvals?.some(approval => approval.status === 'pending'))
        .map(ticket => ticket.id),
    )
    for (const session of stuckSessions(this.opts.store.listSessions(), now, this.opts.stuckMs, activity)) {
      if (handled.has(session.id) || (session.ticketId != null && handled.has(session.ticketId))) continue
      if (session.ticketId && idleTickets.has(session.ticketId)) continue
      this.opts.journal.append(session.id, {
        role: 'user',
        kind: 'nudge',
        content: `watchdog nudge ticketId=${session.ticketId ?? ''}`,
      })
      this.opts.log(`[watchdog] nudge session=${session.id} ticketId=${session.ticketId ?? ''}`)
      this.opts.metrics.increment('watchdog.nudge')
    }
  }

  private nudge(hit: StuckAssignment): void {
    this.nudged.add(hit.assignmentId)
    const entry: JournalEntry = {
      role: 'user',
      kind: 'nudge',
      content: `watchdog nudge ticketId=${hit.ticketId}`,
    }
    this.opts.journal.append(hit.sessionId, { ...entry })
    this.opts.store.addEvent('watchdog.nudge', {
      ticketId: hit.ticketId,
      assignmentId: hit.assignmentId,
      sessionId: hit.sessionId,
    })
    this.opts.log(`[watchdog] nudge session=${hit.sessionId} ticketId=${hit.ticketId}`)
    this.opts.metrics.increment('watchdog.nudge')
  }

  private nudgeDrift(hit: StuckAssignment): void {
    if (this.drifted.has(hit.assignmentId)) return
    this.drifted.add(hit.assignmentId)
    this.opts.journal.append(hit.sessionId, {
      role: 'user',
      kind: 'nudge',
      content: `watchdog drift ticketId=${hit.ticketId}`,
    })
    this.opts.store.addEvent('watchdog.nudge', {
      ticketId: hit.ticketId,
      assignmentId: hit.assignmentId,
      sessionId: hit.sessionId,
      reason: 'goal-drift',
    })
    this.opts.log(`[watchdog] drift nudge session=${hit.sessionId} ticketId=${hit.ticketId}`)
    this.opts.metrics.increment('watchdog.nudge')
  }

  private fail(hit: StuckAssignment): void {
    this.nudged.delete(hit.assignmentId)
    const fallback = hit.reason === 'failed-jobs' ? this.rules.reasons['failed-jobs'] : this.rules.reasons.stale
    const assignment = this.opts.store.getDoc<Ticket>('ticket', hit.ticketId)?.assignments
      .find(item => item.id === hit.assignmentId)
    const startedAt = Date.parse(assignment?.startedAt ?? '')
    const modelFailure = this.opts.journal.history(hit.sessionId).reverse().find(entry =>
      entry.kind === 'error' && entry.content?.startsWith('model error: ')
      && Number.isFinite(startedAt) && Number.isFinite(Date.parse(entry.t ?? ''))
      && Date.parse(entry.t!) >= startedAt)?.content
    const text = modelFailure ? `${fallback}; ${modelFailure.slice(0, 1200)}` : fallback
    const result = this.opts.engine.watchdogFail(hit.ticketId, text)
    // A watchdog fail is a terminal path: roll back the speculative workdir too.
    this.opts.settle?.(hit.sessionId, result.verdict)
    this.opts.store.addEvent('watchdog.fail', {
      ticketId: hit.ticketId,
      assignmentId: hit.assignmentId,
    })
    this.opts.log(`[watchdog] fail ticketId=${hit.ticketId}`)
  }
}
