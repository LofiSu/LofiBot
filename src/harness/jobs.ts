import { UserError } from '../shared/errors.ts'
import type { JobRow } from '../shared/types.ts'
import type { Store } from '../store/sqlite.ts'

/** Delivery cancellation is distinct from the immutable execution result. */
export function jobDeliveryCancelled(store: Store, jobId: string): boolean {
  return store.getDoc('job_completion_cancelled', jobId) !== undefined
}

export function cancelOwnedJob(store: Store, jobId: string, owner: { sessionId: string; ticketId?: string }): {
  jobId: string; status: JobRow['status']; completion: 'cancelled'; alreadyTerminal: boolean
} {
  return store.atomic(() => {
    const job = store.getJob(jobId)
    if (!job) throw new UserError('job not found')
    if (job.sessionId !== owner.sessionId || !owner.ticketId || job.ticketId !== owner.ticketId) {
      throw new UserError('job ownership mismatch')
    }
    const alreadyTerminal = job.status !== 'running'
    store.putDoc('job_completion_cancelled', jobId, { version: 1, at: new Date().toISOString() })
    store.deleteDoc('job_completion', jobId)
    if (!alreadyTerminal) store.completeJob(jobId, 'stopped')
    return { jobId, status: store.getJob(jobId)!.status, completion: 'cancelled', alreadyTerminal }
  })
}
