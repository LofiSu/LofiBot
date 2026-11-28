import { createHash } from 'node:crypto'
import type { VerificationEvidence } from '../core/workflow-evidence.ts'

/** A host-owned isolated checkout. The execution adapter enforces its own sandbox and budget. */
export interface VerificationCheckout {
  inspect(): Promise<{ commit: string; clean: boolean }>
  run(argv: readonly string[]): Promise<Pick<VerificationEvidence, 'outcome' | 'environmentFingerprint'>>
  dispose(): Promise<void>
}

interface WorkflowVerifierOptions {
  repository: string
  command: {
    argv: readonly string[]
    environmentFingerprint: string
  }
  open(commit: string, signal?: AbortSignal): Promise<VerificationCheckout>
}

export function createWorkflowVerifier(options: WorkflowVerifierOptions) {
  const { repository, open } = options
  const argv = Object.freeze([...options.command.argv])
  const { environmentFingerprint } = options.command
  if (!repository.trim() || !argv[0]?.trim() || !environmentFingerprint.trim()) {
    throw new Error('verification requires a repository, owner command and execution environment')
  }
  const commandFingerprint = createHash('sha256').update(JSON.stringify(argv)).digest('hex')

  async function verify(commit: string, signal?: AbortSignal): Promise<VerificationEvidence> {
    if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(commit)) {
      throw new Error('verification requires a full commit ID')
    }
    signal?.throwIfAborted()
    const checkout = await (signal ? open(commit, signal) : open(commit))
    async function assertCheckout() {
      const actual = await checkout.inspect()
      if (!actual.clean || actual.commit !== commit) {
        throw new Error('verification checkout differs from the requested clean commit')
      }
    }
    try {
      await assertCheckout()
      const { outcome, environmentFingerprint: observed } = await checkout.run(argv)
      if (observed !== environmentFingerprint) throw new Error('verification environment differs from the configured environment')
      await assertCheckout()
      signal?.throwIfAborted()
      return { repository, commit, commandFingerprint, environmentFingerprint, outcome }
    } finally {
      await checkout.dispose()
    }
  }

  return { commandFingerprint, environmentFingerprint, verify }
}
