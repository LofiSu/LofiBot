import type { Ticket, Trigger } from '../shared/types.ts'
import type { Store } from '../store/sqlite.ts'
import type { WorkflowRun } from '../store/workflows.ts'
import { BugFixWorkflow, type WorkflowImplementationAdapter } from './bug-fix-workflow.ts'
import { pendingApproval } from './collab.ts'
import type { BugFixVerification, VerificationEvidence } from './workflow-evidence.ts'

export type NativeBugFixSelection = Omit<BugFixVerification, 'candidate'> & {
  ownerId: string
  timeoutMs: number
  maxAttempts: number
}

export interface NativeBugFixOptions {
  /** Select an explicitly authorized workflow using a configured immutable baseline. */
  select(ticket: Ticket, origin: Trigger): NativeBugFixSelection | undefined
  /** Rechecked on admission, claim, and completion using current host authority. */
  authorize(ticket: Ticket, origin: Trigger, selection: NativeBugFixSelection): boolean
  leaseMs: number
  verification?: { id: string; verify(commit: string, signal: AbortSignal): Promise<VerificationEvidence> }
  implementation?: WorkflowImplementationAdapter
  admissionFingerprint?: string
  requireInboxBinding?: boolean
}

interface DispatchOptions {
  store: Store
  config: NativeBugFixOptions
  now: () => number
  recoverWake: (ticketId: string) => Promise<boolean>
  complete: (ticketId: string) => void
  log: (line: string) => void
}

/** Schedules persisted workflow steps without claiming a Worker mesh slot. */
export class WorkflowDispatch {
  private readonly service: BugFixWorkflow
  private readonly active = new Map<string, { abort: AbortController; task: Promise<void> }>()
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>()
  private stopping = false

  constructor(private readonly opts: DispatchOptions) {
    const { store, config, now } = opts
    this.service = new BugFixWorkflow({
      store: store.workflows, now,
      authorized: (run, phase) => this.authorized(run, phase === 'claim'),
      verification: config.verification,
      implementation: config.implementation && {
        id: config.implementation.id,
        implement: (run, claim, signal) => {
          const ticket = store.getDoc<Ticket>('ticket', run.ticketId)
          if (!ticket || signal.aborted || !this.authorized(run, true)) throw new Error('native implementation is not authorized')
          return config.implementation!.implement(run, claim, signal, { ticketId: ticket.id, task: ticket.brief })
        },
      },
      commit: work => store.atomic(work, 'immediate'),
      onSucceeded: run => this.settleSucceeded(run),
    })
  }

  get admissionFingerprint(): string | undefined {
    return this.opts.config.admissionFingerprint
  }

  attach(ticket: Ticket): WorkflowRun | undefined {
    if (this.opts.config.requireInboxBinding && (!this.admissionFingerprint
      || this.opts.store.getDoc('native_workflow_required', ticket.originTriggerId) !== this.admissionFingerprint)) return
    const found = this.selection(ticket)
    if (!found) return
    const { origin, selection: { timeoutMs, ...selection } } = found
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) throw new Error('invalid native workflow timeout')
    return this.service.start({
      ...selection, ticketId: ticket.id, eventId: origin.id, source: origin.source,
      deadlineAt: this.opts.now() + timeoutMs,
      implementationFingerprint: this.opts.config.implementation?.authorizationFingerprint,
    })
  }

  recover(): void {
    const { store } = this.opts
    for (const ticket of store.listDocs<Ticket>('ticket')) {
      if (!ticket.ended && store.workflows.ticketProgress(ticket.id)) void this.kick(ticket.id)
    }
  }

  canContinue(ticketId: string): boolean {
    const run = this.runForTicket(ticketId)
    return run !== undefined && this.authorized(run, true)
  }

  kick(ticketId: string): Promise<void> {
    const active = this.active.get(ticketId)
    if (active) return active.task
    if (this.stopping) return Promise.resolve()
    this.clearTimer(ticketId)
    const abort = new AbortController()
    const task = Promise.resolve().then(() => this.drive(ticketId, abort.signal)).catch(() => {
      this.opts.log(`[workflow] dispatch failed ticketId=${ticketId}`)
    }).finally(() => this.active.delete(ticketId))
    this.active.set(ticketId, { abort, task })
    return task
  }

  clearPendingWake(ticketId: string): void {
    this.clearTimer(ticketId)
  }

  release(ticketId: string): boolean {
    const run = this.runForTicket(ticketId)
    if (!run || !this.authorized(run)) return false
    if (run.status === 'paused' || run.status === 'waiting') {
      return this.opts.store.workflows.control(run.ownerId, run.id, 'resume', this.opts.now())
    }
    return run.status === 'queued' || run.status === 'running' || run.status === 'succeeded'
  }

  ended(ticketId: string): void {
    this.clearTimer(ticketId)
    this.active.get(ticketId)?.abort.abort()
  }

  async drain(): Promise<void> {
    while (this.active.size) await Promise.all([...this.active.values()].map(entry => entry.task))
  }

  async stop(): Promise<void> {
    this.stopping = true
    for (const ticketId of this.timers.keys()) this.clearTimer(ticketId)
    for (const entry of this.active.values()) entry.abort.abort()
    await this.drain()
  }

  private async drive(ticketId: string, signal: AbortSignal): Promise<void> {
    const { store, config } = this.opts
    while (!signal.aborted && !this.stopping && store.isOpen) {
      const ticket = store.getDoc<Ticket>('ticket', ticketId)
      if (!ticket || ticket.ended || ticket.collab?.paused || pendingApproval(ticket)) return
      const run = this.runForTicket(ticketId)
      if (!run || !this.authorized(run)) return
      if (run.status === 'succeeded') {
        store.atomic(() => this.settleSucceeded(run), 'immediate')
        return
      }
      if (run.status !== 'queued' && run.status !== 'running') return

      const advanced = await this.service.advance(run.ownerId, run.id, config.leaseMs, signal)
      if (advanced) continue
      if (signal.aborted || this.stopping) return
      const next = store.workflows.get(run.ownerId, run.id)
      if (next?.status === 'queued' || next?.status === 'succeeded') {
        // A different process may have won this step between selection and
        // claim. Only loop immediately when persisted progress changed.
        if (next.steps.some((step, index) => step.status !== run.steps[index]?.status)) continue
      }
      if (next?.status === 'running') {
        const current = store.workflows.attempts(run.ownerId, run.id).find(attempt => attempt.status === 'running')
        if (current) this.schedule(ticketId, current.leaseUntil)
      }
      return
    }
  }

  private settleSucceeded(run: WorkflowRun): void {
    const ticket = this.opts.store.getDoc<Ticket>('ticket', run.ticketId)
    if (!ticket || ticket.ended || ticket.collab?.paused || pendingApproval(ticket) || !this.authorized(run)) return
    this.opts.complete(ticket.id)
  }

  private schedule(ticketId: string, leaseUntil: number): void {
    this.clearTimer(ticketId)
    const delay = Math.min(2_147_483_647, Math.max(1, leaseUntil - this.opts.now()))
    const timer = setTimeout(() => {
      this.timers.delete(ticketId)
      const retry = () => this.schedule(ticketId, this.opts.now() + 1_000)
      void this.opts.recoverWake(ticketId).then(claimed => {
        if (!claimed) retry()
      }, retry)
    }, delay)
    timer.unref()
    this.timers.set(ticketId, timer)
  }

  private clearTimer(ticketId: string): void {
    const timer = this.timers.get(ticketId)
    if (timer) clearTimeout(timer)
    this.timers.delete(ticketId)
  }

  private runForTicket(ticketId: string): WorkflowRun | undefined {
    const ticket = this.opts.store.getDoc<Ticket>('ticket', ticketId)
    const selected = ticket && this.selection(ticket)
    if (selected) return this.opts.store.workflows.findByTicket(selected.selection.ownerId, ticketId)
  }

  private selection(ticket: Ticket): { origin: Trigger; selection: NativeBugFixSelection } | undefined {
    const origin = this.opts.store.getDoc<Trigger>('trigger', ticket.originTriggerId)
    if (!origin?.human || ticket.speculative || ticket.mandate.strength !== 'explicit'
      || origin.actor.id !== ticket.mandate.actor.id || origin.actor.source !== ticket.mandate.actor.source) return undefined
    const selection = this.opts.config.select(ticket, origin)
    if (selection) return { origin, selection }
  }

  private authorized(run: Pick<WorkflowRun, 'ownerId' | 'ticketId' | 'targetRevision'>, claiming = false): boolean {
    if (this.stopping) return false
    const { store, config } = this.opts
    const ticket = store.getDoc<Ticket>('ticket', run.ticketId)
    if (!ticket || ticket.ended || (claiming && (ticket.collab?.paused || pendingApproval(ticket)))) return false
    const selected = this.selection(ticket)
    if (!selected || selected.selection.ownerId !== run.ownerId || selected.selection.baseline !== run.targetRevision) return false
    const { origin, selection } = selected
    if (config.requireInboxBinding
      && store.getDoc('native_workflow_required', origin.id) !== config.admissionFingerprint) return false
    const existing = store.workflows.findByTicket(run.ownerId, run.ticketId)
    if (existing && (
      existing.input.repository !== selection.repository ||
      existing.input.commandFingerprint !== selection.commandFingerprint ||
      existing.input.environmentFingerprint !== selection.environmentFingerprint ||
      existing.input.expectedFailure !== selection.expectedFailure ||
      existing.input.implementationFingerprint !== config.implementation?.authorizationFingerprint
    )) return false
    return config.authorize(ticket, origin, selection)
  }
}
