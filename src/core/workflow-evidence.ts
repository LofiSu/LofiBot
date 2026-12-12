/** Observations produced by the verification adapter, scoped to its checkout. */
export interface VerificationEvidence {
  repository: string
  commit: string
  commandFingerprint: string
  environmentFingerprint: string
  outcome: { kind: 'exit'; code: number } | { kind: 'timeout' | 'signal' | 'execution-error' }
}

export interface BugFixVerification {
  repository: string
  baseline: string
  candidate: string
  commandFingerprint: string
  environmentFingerprint: string
  expectedFailure: number
}

type VerificationDecision =
  | { ok: true }
  | { ok: false; reason: 'subject' | 'verification-inputs' | 'baseline-outcome' | 'candidate-outcome' }

export function checkBugFixVerification(
  verification: BugFixVerification,
  before: VerificationEvidence,
  after: VerificationEvidence,
): VerificationDecision {
  if (verification.baseline === verification.candidate
    || before.repository !== verification.repository
    || after.repository !== verification.repository
    || before.commit !== verification.baseline
    || after.commit !== verification.candidate) {
    return { ok: false, reason: 'subject' }
  }
  if (before.commandFingerprint !== verification.commandFingerprint
    || after.commandFingerprint !== verification.commandFingerprint
    || before.environmentFingerprint !== verification.environmentFingerprint
    || after.environmentFingerprint !== verification.environmentFingerprint) {
    return { ok: false, reason: 'verification-inputs' }
  }
  if (!Number.isInteger(verification.expectedFailure)
    || verification.expectedFailure <= 0
    || verification.expectedFailure > 255
    || before.outcome.kind !== 'exit'
    || before.outcome.code !== verification.expectedFailure) {
    return { ok: false, reason: 'baseline-outcome' }
  }
  if (after.outcome.kind !== 'exit' || after.outcome.code !== 0) {
    return { ok: false, reason: 'candidate-outcome' }
  }
  return { ok: true }
}
