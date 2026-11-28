import { afterEach, describe, expect, it, vi } from 'vitest'
import { imTrigger } from '../src/channels/im.ts'
import { Runtime, type NativeBugFixOptions } from '../src/runtime.ts'
import type { Ticket } from '../src/shared/types.ts'
import { tempHome } from './fixtures.ts'
import { ScriptedModel } from './scripted-model.ts'

const baseline = 'a'.repeat(40)
const candidate = 'b'.repeat(40)
const contract = {
  repository: 'fixture/project', baseline, commandFingerprint: 'test-command',
  environmentFingerprint: 'environment', expectedFailure: 1,
}

function trigger(id = 'native', text = '@lofibot Run bug-fix: fix the list regression', actor = 'alex') {
  return imTrigger({ id, thread: id, text, actor })
}

function observation(commit: string) {
  return {
    repository: contract.repository, commandFingerprint: contract.commandFingerprint,
    environmentFingerprint: contract.environmentFingerprint, commit,
    outcome: { kind: 'exit' as const, code: commit === baseline ? 1 : 0 },
  }
}

function configuration(): Required<NativeBugFixOptions> {
  return {
    select: (_ticket, origin) => origin.source === 'im' && origin.actor.id === 'alex' && origin.text.includes('Run bug-fix:')
      ? { ...contract, ownerId: 'alex', timeoutMs: 10_000, maxAttempts: 3 }
      : undefined,
    authorize: () => true,
    admissionFingerprint: 'fixture-v1', requireInboxBinding: false,
    leaseMs: 2_000,
    verification: { id: 'verifier', verify: vi.fn(async commit => observation(commit)) },
    implementation: { id: 'implementer', authorizationFingerprint: 'fixture-implementation', implement: vi.fn(async () => candidate) },
  }
}

const runtimes: Runtime[] = []
afterEach(async () => {
  for (const runtime of runtimes.splice(0)) {
    if (runtime.store.isOpen) await runtime.finish()
  }
})

function start(nativeBugFix?: NativeBugFixOptions, home = tempHome()) {
  const worker = vi.fn()
  const runtime = Runtime.create({
    home, nativeBugFix, jobDelayMs: 5, singleSession: true,
    model: new ScriptedModel(request => {
      if (request.role === 'worker') worker(request)
      return { text: 'done' }
    }),
  })
  runtimes.push(runtime)
  return { runtime, worker }
}

function ticket(runtime: Runtime, origin = 'native') {
  const result = runtime.store.listDocs<Ticket>('ticket').find(row => row.originTriggerId === origin)
  if (!result) throw new Error('missing accepted ticket')
  return result
}

describe('Runtime native workflow dispatch', () => {
  it('routes a selected accepted ticket and keeps ordinary tickets on the existing Worker path', async () => {
    const config = configuration()
    const { runtime, worker } = start(config)
    expect(runtime.ingest(trigger())).toBe('stored')
    expect(runtime.store.workflows.findByTicket('alex', ticket(runtime).id)?.status).toBe('queued')
    await runtime.jobsSettled()

    const completed = ticket(runtime)
    expect(completed.ended?.outcome).toBe('ready')
    expect(runtime.store.workflows.findByTicket('alex', completed.id)?.status).toBe('succeeded')
    expect(config.verification.verify).toHaveBeenCalledTimes(2)
    expect(config.implementation.implement).toHaveBeenCalledTimes(1)
    expect(worker).not.toHaveBeenCalled()

    expect(runtime.ingest(trigger('ordinary', '@lofibot review the list behavior'))).toBe('stored')
    await runtime.jobsSettled()
    expect(runtime.store.workflows.findByTicket('alex', ticket(runtime, 'ordinary').id)).toBeUndefined()
    expect(worker).toHaveBeenCalled()
  })

  it('resumes after a persisted first step without rerunning it or starting a generic Worker', async () => {
    const first = configuration()
    const { runtime } = start(first)
    const origin = trigger()
    runtime.engine.receive(origin)
    runtime.engine.evaluateDue()
    const original = ticket(runtime)
    const run = runtime.store.workflows.findByTicket('alex', original.id)!
    const claim = runtime.store.workflows.claim('alex', run.id, {
      now: Date.now(), leaseMs: 1_000, executor: 'verifier',
    })!
    expect(runtime.store.workflows.finish(claim, Date.now(), {
      status: 'succeeded', evidence: observation(baseline),
    })).toBe(true)
    await runtime.finish()

    const next = configuration()
    const restarted = start(next, runtime.home)
    restarted.runtime.start()
    await restarted.runtime.jobsSettled()
    expect(next.verification.verify).toHaveBeenCalledExactlyOnceWith(candidate, expect.any(AbortSignal))
    expect(next.implementation.implement).toHaveBeenCalledTimes(1)
    expect(ticket(restarted.runtime).ended?.outcome).toBe('ready')
    const replies = restarted.runtime.store.listReplies().filter(reply => reply.purpose === 'workflow-result')
    expect(replies).toHaveLength(1)
    await restarted.runtime.finish()
    const reopened = start(undefined, runtime.home).runtime
    expect(reopened.store.listReplies().filter(reply => reply.purpose === 'workflow-result')).toEqual(replies)
    expect(restarted.worker).not.toHaveBeenCalled()
  })

  it('deduplicates active dispatch across startup and stop aborts a running adapter', async () => {
    const config = configuration()
    let started!: () => void
    const entered = new Promise<void>(resolve => { started = resolve })
    config.verification.verify = vi.fn((_commit: string, signal: AbortSignal) => {
      started()
      return new Promise<never>((_resolve, reject) => {
        if (signal.aborted) reject(signal.reason)
        else signal.addEventListener('abort', () => { reject(signal.reason) }, { once: true })
      })
    })
    const { runtime, worker } = start(config)
    runtime.ingest(trigger())
    await entered
    runtime.start()
    runtime.start()
    expect(config.verification.verify).toHaveBeenCalledTimes(1)
    expect(worker).not.toHaveBeenCalled()
    runtime.engine.stop(ticket(runtime).id, 'stop fixture')
    await runtime.jobsSettled()
    expect(runtime.store.workflows.findByTicket('alex', ticket(runtime).id)?.status).toBe('cancelled')
    expect(config.implementation.implement).not.toHaveBeenCalled()
  })

  it('cancels by persisted Ticket ID even when the restarted runtime has no workflow profile', async () => {
    const first = start(configuration()).runtime
    first.engine.receive(trigger())
    first.engine.evaluateDue()
    const original = ticket(first)
    const run = first.store.workflows.findByTicket('alex', original.id)!
    const claim = first.store.workflows.claim('alex', run.id, {
      now: Date.now(), leaseMs: 5_000, executor: 'dead-verifier',
    })!
    await first.finish()

    const second = start(undefined, first.home).runtime
    second.engine.stop(original.id, 'cancel from a runtime without the profile')
    expect(second.store.workflows.get('alex', run.id)?.status).toBe('cancelled')
    expect(second.store.workflows.attempts('alex', run.id)).toMatchObject([
      { status: 'cancelled', attempt: claim.attempt },
    ])
  })

  it.each(['authorized', 'absent', 'revoked'] as const)('keeps an approval continuation native with profile %s', async profile => {
    const initial = start(configuration()).runtime
    initial.engine.receive(trigger())
    initial.engine.evaluateDue()
    const original = ticket(initial)
    const { approval } = initial.engine.requestApproval(original.id, { action: 'continue the authorized repair' })
    await initial.finish()

    const config = profile === 'absent' ? undefined : configuration()
    if (config && profile === 'revoked') config.authorize = () => false
    const { runtime, worker } = start(config, initial.home)
    const genericResume = vi.spyOn(runtime.harness, 'resume')
    await runtime.decideApproval(original.id, approval.id, 'approved')
    await runtime.jobsSettled()
    expect(genericResume).not.toHaveBeenCalled()
    expect(worker).not.toHaveBeenCalled()
    expect(runtime.store.workflows.findByTicket('alex', original.id)?.status).toBe(profile === 'authorized' ? 'succeeded' : 'queued')
    if (config) expect(config.implementation.implement).toHaveBeenCalledTimes(profile === 'authorized' ? 1 : 0)
  })

  it('keeps the Ticket paused when the native profile is unavailable', async () => {
    const initial = start(configuration()).runtime
    initial.engine.receive(trigger())
    initial.engine.evaluateDue()
    const original = ticket(initial)
    initial.pause(original.id)
    await initial.finish()

    const absent = start(undefined, initial.home).runtime
    await expect(absent.resume(original.id)).rejects.toThrow('native workflow is unavailable')
    expect(ticket(absent).collab?.paused).toBeDefined()
    expect(absent.store.workflows.findByTicket('alex', original.id)?.status).toBe('paused')
  })

  it('schedules lease recovery at expiry and does not steal unexpired work', async () => {
    const config = configuration()
    const seeded = start(config)
    seeded.runtime.engine.receive(trigger())
    seeded.runtime.engine.evaluateDue()
    const run = seeded.runtime.store.workflows.findByTicket('alex', ticket(seeded.runtime).id)!
    const claim = seeded.runtime.store.workflows.claim('alex', run.id, {
      now: Date.now(), leaseMs: 1_500, executor: 'dead-verifier',
    })!
    await seeded.runtime.finish()

    const next = configuration()
    const restarted = start(next, seeded.runtime.home)
    restarted.runtime.start()
    await restarted.runtime.jobsSettled()
    expect(next.verification.verify).not.toHaveBeenCalled()
    await vi.waitFor(() => expect(ticket(restarted.runtime).ended?.outcome).toBe('ready'), { timeout: 4_000 })
    expect(restarted.runtime.store.workflows.attempts('alex', run.id)[1]?.startedAt).toBeGreaterThanOrEqual(claim.leaseUntil)
    expect(restarted.runtime.store.workflows.attempts('alex', run.id)[0]).toMatchObject({
      attempt: claim.attempt, status: 'expired',
    })
    expect(restarted.worker).not.toHaveBeenCalled()
  })
})
