import { describe, expect, it } from 'vitest'
import { checkBugFixVerification, type VerificationEvidence } from '../src/core/workflow-evidence.ts'

const baseline = 'a'.repeat(40)
const candidate = 'b'.repeat(40)
const fingerprint = 'c'.repeat(64)
const environment = 'd'.repeat(64)
const evidence = (commit: string, exitCode: number): VerificationEvidence => ({
  repository: 'project',
  commit,
  commandFingerprint: fingerprint,
  environmentFingerprint: environment,
  outcome: { kind: 'exit', code: exitCode },
})

function check(before: VerificationEvidence, after: VerificationEvidence) {
  return checkBugFixVerification({
    repository: 'project', baseline, candidate, commandFingerprint: fingerprint, environmentFingerprint: environment, expectedFailure: 1,
  }, before, after)
}

describe('bug-fix verification evidence', () => {
  it('requires the configured regression to fail on the baseline and pass on the candidate', () => {
    expect(check(evidence(baseline, 1), evidence(candidate, 0))).toEqual({ ok: true })
    expect(check(evidence(baseline, 2), evidence(candidate, 0))).toEqual({ ok: false, reason: 'baseline-outcome' })
    expect(check(evidence(baseline, 1), evidence(candidate, 1))).toEqual({ ok: false, reason: 'candidate-outcome' })
    expect(check({ ...evidence(baseline, 1), outcome: { kind: 'timeout' } }, evidence(candidate, 0)))
      .toEqual({ ok: false, reason: 'baseline-outcome' })
  })

  it('rejects an unrelated checkout or changed verification inputs', () => {
    expect(check(evidence(baseline, 1), evidence(baseline, 0))).toEqual({ ok: false, reason: 'subject' })
    expect(check(evidence(baseline, 1), { ...evidence(candidate, 0), repository: 'another-project' }))
      .toEqual({ ok: false, reason: 'subject' })
    expect(check(evidence(baseline, 1), { ...evidence(candidate, 0), commandFingerprint: 'e'.repeat(64) }))
      .toEqual({ ok: false, reason: 'verification-inputs' })
    expect(check(evidence(baseline, 1), { ...evidence(candidate, 0), environmentFingerprint: 'e'.repeat(64) }))
      .toEqual({ ok: false, reason: 'verification-inputs' })
  })
})
