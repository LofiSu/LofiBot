import { WORKFLOW_RECONCILIATION_REQUIRED, type WorkflowClaim, type WorkflowOutcome, type WorkflowRun, type WorkflowStore } from '../store/workflows.ts'
import { checkBugFixVerification, type BugFixVerification, type VerificationEvidence } from './workflow-evidence.ts'

const STEPS = ['baseline', 'implement', 'candidate'] as const
const WORKFLOW_ID = 'bug-fix'
const WORKFLOW_VERSION = 1

type StartRequest = Omit<BugFixVerification, 'candidate'> & {
  ownerId: string
  ticketId: string
  source: string
  eventId: string
  deadlineAt: number
  maxAttempts: number
}

export interface WorkflowImplementationAdapter {
  id: string
  authorizationFingerprint: string
  implement(
    run: WorkflowRun, claim: WorkflowClaim, signal: AbortSignal, context: { ticketId: string; task: string },
  ): Promise<string>
}

interface BugFixWorkflowOptions {
  store: WorkflowStore
  now: () => number
  authorized(run: WorkflowRun): boolean
  verification?: { id: string; verify(commit: string): Promise<VerificationEvidence> }
  implementation?: { id: string; implement(run: WorkflowRun, claim: WorkflowClaim): Promise<string> }
}

/** Host-side coordinator. Adapters are selected by runtime configuration. */
export class BugFixWorkflow {
  constructor(private readonly options: BugFixWorkflowOptions) {}

  start({ ownerId, ticketId, source, eventId, deadlineAt, maxAttempts, ...input }: StartRequest): WorkflowRun {
    const { repository, baseline, commandFingerprint, environmentFingerprint, expectedFailure } = input
    if (!repository.trim() || !isCommit(baseline) || !commandFingerprint.trim() || !environmentFingerprint.trim()
      || !Number.isInteger(expectedFailure) || expectedFailure < 1 || expectedFailure > 255) {
      throw new Error('invalid bug-fix verification contract')
    }
    return this.options.store.create({
      ownerId, ticketId, source, eventId, deadlineAt, maxAttempts, input,
      targetRevision: baseline, workflowId: WORKFLOW_ID, workflowVersion: WORKFLOW_VERSION,
      steps: STEPS, now: this.options.now(),
    })
  }

  async advance(ownerId: string, runId: string, leaseMs: number): Promise<WorkflowRun | undefined> {
    const { store, now, authorized, verification, implementation } = this.options
    const run = store.get(ownerId, runId)
    if (!run || run.workflowId !== WORKFLOW_ID || run.workflowVersion !== WORKFLOW_VERSION) return undefined
    if (!authorized(run)) return undefined
    const next = run.steps.find(step => step.status === 'ready' || step.status === 'running')
    if (!next) return run
    const adapter = next.id === 'implement' ? implementation : verification
    const claim = store.claim(ownerId, runId, {
      now: now(), leaseMs, executor: adapter?.id ?? 'workflow-coordinator',
      expectedStepId: next.id, recoverExpired: next.id !== 'implement',
    }, () => authorized(run))
    if (!claim) return store.get(ownerId, runId)

    if (!authorized(run)) return undefined
    let outcome: WorkflowOutcome
    try {
      outcome = await this.execute(run, claim)
    } catch {
      outcome = { status: 'waiting', reason: claim.stepId === 'implement' ? WORKFLOW_RECONCILIATION_REQUIRED : 'executor-error' }
    }
    const saved = store.finish(claim, now(), outcome, () => authorized(run))
    return saved ? store.get(ownerId, runId) : undefined
  }

  private async execute(run: WorkflowRun, claim: WorkflowClaim): Promise<WorkflowOutcome> {
    const { implementation, verification } = this.options
    const input = readContract(run)
    if (!input) return { status: 'failed', reason: 'invalid-workflow-contract' }
    if (claim.stepId === 'implement') {
      if (!implementation) return { status: 'waiting', reason: 'implementation-adapter-unavailable' }
      const commit = await implementation.implement(run, claim)
      return isCommit(commit) && commit !== input.baseline
        ? { status: 'succeeded', evidence: { commit } }
        : { status: 'waiting', reason: 'candidate-commit-required' }
    }
    if (!verification) return { status: 'waiting', reason: 'verification-adapter-unavailable' }
    if (claim.stepId === 'baseline') {
      const observation = await verification.verify(input.baseline)
      if (observation.repository !== input.repository || observation.commit !== input.baseline) {
        return { status: 'waiting', reason: 'subject' }
      }
      if (observation.commandFingerprint !== input.commandFingerprint
        || observation.environmentFingerprint !== input.environmentFingerprint) {
        return { status: 'waiting', reason: 'verification-inputs' }
      }
      if (observation.outcome.kind !== 'exit' || observation.outcome.code !== input.expectedFailure) {
        return { status: 'waiting', reason: 'baseline-outcome' }
      }
      return { status: 'succeeded', evidence: { ...observation } }
    }
    const before = readObservation(run.steps.find(step => step.id === 'baseline')?.evidence)
    const candidate = run.steps.find(step => step.id === 'implement')?.evidence?.commit
    if (claim.stepId !== 'candidate' || !before || !isCommit(candidate)) {
      return { status: 'failed', reason: 'missing-workflow-evidence' }
    }
    const after = await verification.verify(candidate)
    const decision = checkBugFixVerification({ ...input, candidate }, before, after)
    return decision.ok
      ? { status: 'succeeded', evidence: { ...after } }
      : { status: 'waiting', reason: decision.reason }
  }
}

function isCommit(value: unknown): value is string {
  return typeof value === 'string' && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(value)
}

function readContract(run: WorkflowRun): Omit<BugFixVerification, 'candidate'> | undefined {
  const { repository, baseline, commandFingerprint, environmentFingerprint, expectedFailure } = run.input
  if (typeof repository === 'string' && isCommit(baseline) && baseline === run.targetRevision
    && typeof commandFingerprint === 'string' && typeof environmentFingerprint === 'string'
    && typeof expectedFailure === 'number') {
    return { repository, baseline, commandFingerprint, environmentFingerprint, expectedFailure }
  }
}

function readObservation(input: Record<string, unknown> | undefined): VerificationEvidence | undefined {
  if (!input) return undefined
  const { repository, commit, commandFingerprint, environmentFingerprint, outcome } = input
  if (typeof repository === 'string' && isCommit(commit) && typeof commandFingerprint === 'string'
    && typeof environmentFingerprint === 'string' && outcome && typeof outcome === 'object'
    && 'kind' in outcome && outcome.kind === 'exit' && 'code' in outcome && typeof outcome.code === 'number') {
    return { repository, commit, commandFingerprint, environmentFingerprint, outcome: { kind: 'exit', code: outcome.code } }
  }
}
