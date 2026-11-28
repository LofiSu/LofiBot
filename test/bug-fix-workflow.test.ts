import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { BugFixWorkflow } from '../src/core/bug-fix-workflow.ts'
import { Store } from '../src/store/sqlite.ts'

const baseline = 'a'.repeat(40)
const candidate = 'b'.repeat(40)

describe('native bug-fix workflow', () => {
  it('resumes the next step and delivers only after comparing both commit observations', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'lofibot-workflow-'))
    let store = new Store(home)
    const verify = vi.fn(async (commit: string) => ({
      repository: 'project', commit, commandFingerprint: 'test-v1', environmentFingerprint: 'env-v1',
      outcome: { kind: 'exit', code: commit === baseline ? 1 : 0 } as const,
    }))
    const implement = vi.fn(async () => candidate)
    const service = () => new BugFixWorkflow({
      store: store.workflows, now: () => 1000, authorized: () => true,
      verification: { id: 'local-verifier', verify }, implementation: { id: 'worker', implement },
    })
    try {
      store.putDoc('ticket', 't1', { id: 't1' })
      const run = service().start({
        ownerId: 'owner', ticketId: 't1', source: 'cli', eventId: 'event',
        repository: 'project', baseline, commandFingerprint: 'test-v1',
        environmentFingerprint: 'env-v1', expectedFailure: 1, deadlineAt: 60_000, maxAttempts: 3,
      })
      await service().advance('owner', run.id, 1000)
      expect(store.workflows.get('owner', run.id)?.status).not.toBe('succeeded')
      store.close()
      store = new Store(home)
      await service().advance('owner', run.id, 1000)
      expect(store.workflows.get('owner', run.id)?.status).not.toBe('succeeded')
      await service().advance('owner', run.id, 1000)
      expect(store.workflows.get('owner', run.id)?.status).toBe('succeeded')
      expect(verify.mock.calls.map(([commit]) => commit)).toEqual([baseline, candidate])
      expect(implement).toHaveBeenCalledOnce()
    } finally {
      store.close()
      fs.rmSync(home, { recursive: true, force: true })
    }
  })
  it('does not rerun an expired implementation attempt or resume it as an ordinary wait', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'lofibot-workflow-'))
    const store = new Store(home)
    let now = 1_000
    const implement = vi.fn(async () => candidate)
    const service = new BugFixWorkflow({
      store: store.workflows, now: () => now, authorized: () => true,
      verification: { id: 'verifier', verify: async commit => ({
        repository: 'project', commit, commandFingerprint: 'test-v1', environmentFingerprint: 'env-v1',
        outcome: { kind: 'exit', code: 1 },
      }) },
      implementation: { id: 'implementer', implement },
    })
    try {
      store.putDoc('ticket', 't1', { id: 't1' })
      const run = service.start({
        ownerId: 'owner', ticketId: 't1', source: 'cli', eventId: 'event',
        repository: 'project', baseline, commandFingerprint: 'test-v1',
        environmentFingerprint: 'env-v1', expectedFailure: 1, deadlineAt: 60_000, maxAttempts: 3,
      })
      await service.advance('owner', run.id, 100)
      expect(store.workflows.claim('owner', run.id, { now, executor: 'dead-implementer', leaseMs: 100 })?.stepId).toBe('implement')
      now += 100
      await service.advance('owner', run.id, 100)
      const parked = store.workflows.get('owner', run.id)
      expect(parked).toMatchObject({ status: 'waiting', reason: 'execution-reconciliation-required' })
      expect(store.workflows.control('owner', run.id, 'pause', now)).toBe(true)
      expect(store.workflows.control('owner', run.id, 'resume', now)).toBe(false)
      expect(implement).not.toHaveBeenCalled()
    } finally {
      store.close()
      fs.rmSync(home, { recursive: true, force: true })
    }
  })

  it('retains uncertainty when a running implementation is cancelled', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'lofibot-workflow-'))
    const store = new Store(home)
    try {
      store.putDoc('ticket', 't1', { id: 't1' })
      const run = store.workflows.create({
        ownerId: 'owner', ticketId: 't1', source: 'cli', eventId: 'event',
        workflowId: 'bug-fix', workflowVersion: 1, targetRevision: baseline, input: {},
        steps: ['implement'], now: 100, deadlineAt: 1_000, maxAttempts: 2,
      })
      const lease = store.workflows.claim('owner', run.id, { now: 100, leaseMs: 100, executor: 'implementer' })!
      store.workflows.cancelForTicket('t1', 110)
      expect(store.workflows.get('owner', run.id)).toMatchObject({
        status: 'cancelled', steps: [{ status: 'cancelled', reason: 'execution-reconciliation-required' }],
      })
      expect(store.workflows.attempts('owner', run.id)).toMatchObject([
        { status: 'cancelled', reason: 'execution-reconciliation-required' },
      ])
      expect(store.workflows.finish(lease, 120, { status: 'succeeded', evidence: { commit: candidate } })).toBe(false)
    } finally {
      store.close()
      fs.rmSync(home, { recursive: true, force: true })
    }
  })

})
