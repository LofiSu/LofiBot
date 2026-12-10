import { rmSync } from 'node:fs'
import { expect, it, vi } from 'vitest'
import { ingestResidentTrigger } from '../src/cli/channel-resident-gate.ts'
import { cliTrigger } from '../src/channels/cli.ts'
import { imTrigger } from '../src/channels/im.ts'
import { Runtime } from '../src/runtime.ts'
import { tempHome } from './fixtures.ts'
import { lastPrompt, ScriptedModel } from './scripted-model.ts'

it('acknowledges durable input before running the normal ingress and restores on startup', async () => {
  const home = tempHome()
  const makeRuntime = () => Runtime.create({
    home,
    model: new ScriptedModel(() => ({ text: 'Done' })),
    jobDelayMs: 0,
  })
  let runtime = makeRuntime()
  try {
    const trigger = cliTrigger({ id: 'delivery-1', text: 'Review the release notes' })
    expect(runtime.acceptInboxTrigger(trigger)).toBe('accepted')
    expect(runtime.store.getDoc('trigger', trigger.id)).toBeUndefined()
    await runtime.finish()
    runtime = makeRuntime()
    runtime.start({ inbox: true })
    await runtime.drainInbox()
    expect(runtime.store.getDoc('disposition', trigger.id)).toBeDefined()
    expect(runtime.acceptInboxTrigger(trigger)).toBe('duplicate')
  } finally {
    await runtime.finish()
    rmSync(home, { recursive: true, force: true })
  }
})

it('rolls a due routine back if its schedule update fails', async () => {
  const home = tempHome()
  let clock = Date.parse('2026-11-05T08:00:00Z')
  const runtime = Runtime.create({
    home,
    model: new ScriptedModel(() => ({ text: 'Done' })),
    now: () => new Date(clock).toISOString(),
    jobDelayMs: 0,
    routines: [{
      id: 'check-release', everyMinutes: 5, prompt: 'Review the release notes',
      actor: 'you', source: 'cli', thread: 'local',
    }],
  })
  try {
    runtime.start({ inbox: true, routines: false })
    runtime.routines!.tick(clock)
    const original = runtime.store.saveRoutineTimer.bind(runtime.store)
    runtime.store.saveRoutineTimer = () => { throw new Error('injected schedule write failure') }
    clock += 5 * 60_000
    runtime.routines!.tick(clock)
    await runtime.drainInbox()
    expect(runtime.store.listDocs('trigger')).toHaveLength(0)

    runtime.store.saveRoutineTimer = original
    runtime.routines!.tick(clock)
    await runtime.drainInbox()
    expect(runtime.store.listDocs('trigger')).toHaveLength(1)
    expect(runtime.store.routineLastRun('check-release')).toBe(clock)
  } finally {
    await runtime.finish()
    rmSync(home, { recursive: true, force: true })
  }
})

it('acknowledges resident channel input while ingress is still busy', async () => {
  const home = tempHome()
  const runtime = Runtime.create({
    home,
    model: new ScriptedModel(() => ({ text: 'Done' })),
    jobDelayMs: 0,
  })
  const original = runtime.ingestAsync.bind(runtime)
  let release!: () => void
  const waiting = new Promise<void>(resolve => { release = resolve })
  runtime.ingestAsync = async (trigger, eventId) => {
    await waiting
    return original(trigger, eventId)
  }
  try {
    runtime.start({ inbox: true })
    const trigger = cliTrigger({ id: 'resident-delivery', text: 'Review the release' })
    await ingestResidentTrigger(runtime, trigger, { channel: 'feishu' })
    expect(runtime.store.getDoc('trigger', trigger.id)).toBeUndefined()
    release()
    await runtime.drainInbox()
    expect(runtime.store.getDoc('disposition', trigger.id)).toBeDefined()
  } finally {
    release()
    await runtime.finish()
    rmSync(home, { recursive: true, force: true })
  }
})

it('resumes the original worker after its scheduled follow-up becomes due', async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  const home = tempHome()
  const now = Date.parse('2026-11-05T08:00:00Z')
  const due = now + 120_000
  vi.setSystemTime(now)
  let scheduled = false
  let checks = 0
  const model = new ScriptedModel(request => {
    const prompt = lastPrompt(request)
    if (prompt.includes('Verify the release status now')) checks += 1
    if (!scheduled && prompt.includes('Arrange a future status check')) {
      scheduled = true
      return { toolCalls: [{
        id: 'schedule-1', name: 'schedule_follow_up',
        args: { due_at: new Date(due).toISOString(), instruction: 'Verify the release status now' },
      }] }
    }
    return { text: 'Done' }
  })
  const runtime = Runtime.create({ home, model, jobDelayMs: 0 })
  try {
    runtime.start({ inbox: true })
    const at = new Date(now).toISOString()
    const trigger = cliTrigger({ text: 'Arrange a future status check', at })
    const ticketId = 'ticket_follow_up'
    runtime.store.putDoc('ticket', ticketId, {
      id: ticketId, title: 'Release status', brief: trigger.text,
      mandate: { strength: 'explicit', policyVersion: 'policy-v1', scope: 'check status', actor: trigger.actor, basis: 'addressed' },
      threadKeys: ['cli:local'], channels: [trigger.channel!], inputs: [],
      assignments: [{ id: 'asg_1', state: 'running', speculative: false, startedAt: at }],
      speculative: false, originTriggerId: trigger.id, createdAt: at,
    })
    await runtime.harness.deliver(ticketId, trigger)
    expect(scheduled).toBe(true)
    await runtime.drainInbox()
    expect(checks).toBe(0)
    vi.setSystemTime(due)
    await runtime.drainInbox()
    expect(checks).toBe(1)
    await runtime.drainInbox()
    expect(checks).toBe(1)
  } finally {
    await runtime.finish()
    vi.useRealTimers()
    rmSync(home, { recursive: true, force: true })
  }
})

it('replays committed conversation handoff after a restart before delivery', async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  const home = tempHome()
  const now = Date.parse('2026-11-05T08:00:00Z')
  vi.setSystemTime(now)
  const makeRuntime = () => Runtime.create({
    home, model: new ScriptedModel(() => ({ text: 'Done' })), jobDelayMs: 0,
  })
  let runtime = makeRuntime()
  try {
    const trigger = { ...imTrigger({ id: 'handoff-1', thread: 'private', text: 'Hello' }), addressed: 'direct' as const }
    runtime.harness.conversationTurn = async () => { throw new Error('handoff interrupted') }
    runtime.start({ inbox: true })
    runtime.acceptInboxTrigger(trigger, 'feishu')
    await runtime.drainInbox()
    expect(runtime.store.getDoc('disposition', trigger.id)).toBeDefined()
    expect(runtime.store.getDoc('inbox_handoff', trigger.id)).toMatchObject({
      deliveries: [{ kind: 'conversation' }],
    })
    await runtime.finish()

    vi.setSystemTime(now + 1000)
    runtime = makeRuntime()
    const delivered: string[] = []
    runtime.harness.conversationTurn = async (_ticket, message) => { delivered.push(message.id) }
    runtime.start({ inbox: true })
    await runtime.drainInbox()
    await runtime.drainInbox()
    expect(delivered).toEqual([trigger.id])
  } finally {
    await runtime.finish()
    vi.useRealTimers()
    rmSync(home, { recursive: true, force: true })
  }
})

it('reuses the stored job id when an interrupted run is retried', async () => {
  const home = tempHome()
  const runtime = Runtime.create({ home, model: new ScriptedModel(() => ({ text: 'Done' })), jobDelayMs: 0 })
  try {
    runtime.acceptInboxTrigger(cliTrigger({ id: 'job-recovery', text: 'Review release' }))
    const interrupted = runtime.store.claimInboxRun('owner', Date.now(), 1)!
    const job = runtime.store.withInboxRun(interrupted.id, () => runtime.store.createJob({
      name: 'background check', sessionId: 'worker_removed_ticket', ticketId: 'removed_ticket',
    }))
    runtime.store.recoverInboxRuns(() => false, Date.now())
    runtime.start({ inbox: true })
    await runtime.drainInbox()
    await runtime.jobsSettled() // the recovered job is stopped by Worker-phase settling, not by the inbox
    expect(runtime.store.listJobs().map(item => [item.id, item.status])).toEqual([[job.id, 'stopped']])
  } finally {
    await runtime.finish()
    rmSync(home, { recursive: true, force: true })
  }
})

it('persists foreground messages when an owner run prevents an immediate claim', async () => {
  const home = tempHome()
  const runtime = Runtime.create({ home, model: new ScriptedModel(() => ({ text: 'Done' })), jobDelayMs: 0 })
  try {
    runtime.acceptInboxTrigger(cliTrigger({ id: 'earlier', text: 'Earlier message' }))
    const active = runtime.store.claimInboxRun('owner', Date.now(), 1)!
    const trigger = cliTrigger({ id: 'foreground', text: 'Check the release' })
    await expect(runtime.submitInboxTrigger(trigger)).resolves.toBe('queued')
    expect(runtime.store.getDoc('trigger', trigger.id)).toBeUndefined()

    runtime.store.finishInboxRun(active.id, Date.now())
    await expect(runtime.submitInboxTrigger(trigger)).resolves.toBe('stored')
    expect(runtime.store.getDoc('disposition', trigger.id)).toBeDefined()
  } finally {
    await runtime.finish()
    rmSync(home, { recursive: true, force: true })
  }
})

it('does not run global startup recovery while another owner run is alive', async () => {
  const home = tempHome()
  const runtime = Runtime.create({ home, model: new ScriptedModel(() => ({ text: 'Done' })), jobDelayMs: 0 })
  try {
    runtime.acceptInboxTrigger(cliTrigger({ id: 'active-startup-run', text: 'Still working' }))
    const active = runtime.store.claimInboxRun('owner', Date.now(), 1)!
    const recover = vi.spyOn(runtime.engine, 'recoverInterrupted')
    runtime.start({ inbox: true, assessPending: false })
    await runtime.drainInbox()
    expect(recover).not.toHaveBeenCalled()
    expect(runtime.store.finishInboxRun(active.id, Date.now())).toBe(true)
  } finally {
    await runtime.finish()
    rmSync(home, { recursive: true, force: true })
  }
})

it('evaluates the claimed batch before waiting for its assessments or releasing the run', async () => {
  const home = tempHome()
  const runtime = Runtime.create({
    home, model: new ScriptedModel(() => ({ text: 'Done' })), batchWindowMs: 60_000, jobDelayMs: 0,
  })
  try {
    const trace: string[] = []
    const evaluate = runtime.engine.evaluateDue.bind(runtime.engine)
    vi.spyOn(runtime.engine, 'evaluateDue').mockImplementation(thread => {
      trace.push('evaluate')
      return evaluate(thread)
    })
    const settle = runtime.assessmentsSettled.bind(runtime)
    vi.spyOn(runtime, 'assessmentsSettled').mockImplementation(() => {
      trace.push('assess')
      return settle()
    })
    const trigger = cliTrigger({ id: 'inbox-eval-window', text: 'Check the release status' })
    runtime.start({ inbox: true })
    await runtime.drainInbox()
    trace.length = 0
    runtime.acceptInboxTrigger(trigger)
    await runtime.drainInbox()
    expect(trace).toEqual(['evaluate', 'assess'])
    expect(runtime.store.inboxEventState('owner', { source: 'cli', sourceEventId: trigger.id })).toBe('finished')
  } finally {
    await runtime.finish()
    rmSync(home, { recursive: true, force: true })
  }
})

it('routes identical provider event IDs independently across namespaces', async () => {
  const home = tempHome()
  const runtime = Runtime.create({ home, model: new ScriptedModel(() => ({ text: 'Done' })) })
  try {
    const first = { ...imTrigger({ id: 'shared-id', thread: 'first', text: 'Hello first' }), addressed: 'direct' as const }
    const second = { ...imTrigger({ id: 'shared-id', thread: 'second', text: 'Hello second' }), addressed: 'direct' as const }
    const received: string[] = []
    runtime.harness.conversationTurn = async (_ticket, trigger) => { received.push(trigger.threads[0]!.id) }
    runtime.acceptInboxTrigger(first, 'provider-one')
    runtime.acceptInboxTrigger(second, 'provider-two')
    runtime.start({ inbox: true })
    await runtime.drainInbox()
    expect(received.sort()).toEqual(['first', 'second'])
    expect(runtime.acceptInboxTrigger(second, 'provider-two')).toBe('duplicate')
    await runtime.drainInbox()
    expect(received).toHaveLength(2)
  } finally {
    await runtime.finish()
    rmSync(home, { recursive: true, force: true })
  }
})

it('delivers a persisted job completion even after the job is already succeeded', async () => {
  const home = tempHome()
  const completions: string[] = []
  const model = new ScriptedModel(request => {
    const prompt = lastPrompt(request)
    if (prompt.startsWith('JOB_DONE')) completions.push(prompt)
    return { text: 'Done' }
  })
  const runtime = Runtime.create({ home, model, jobDelayMs: 0 })
  try {
    const event = cliTrigger({ id: 'stored-job-callback', text: 'Check the release' })
    runtime.acceptInboxTrigger(event)
    const run = runtime.store.claimInboxRun('owner', Date.now(), 1)!
    const ticketId = 'callback-ticket'
    const job = runtime.store.withInboxRun(run.id, () => runtime.store.createJob({
      ticketId, sessionId: 'worker_callback-ticket', name: 'Release verification',
    }))
    runtime.store.atomic(() => {
      runtime.store.completeJob(job.id)
      runtime.store.putDoc('job_completion', job.id, { prompt: `JOB_DONE\njobId=${job.id}` })
    })
    runtime.store.putDoc('ticket', ticketId, {
      id: ticketId, title: 'Release', brief: event.text,
      mandate: { strength: 'explicit', policyVersion: 'policy-v1', scope: 'check status', actor: event.actor, basis: 'addressed' },
      threadKeys: ['cli:local'], channels: [event.channel!], inputs: [],
      assignments: [{ id: 'asg_callback', state: 'ended', speculative: false }],
      speculative: false, originTriggerId: 'original-release', createdAt: event.at,
    })
    runtime.store.recoverInboxRuns(() => false, Date.now())
    runtime.start({ inbox: true })
    await runtime.drainInbox()
    await runtime.drainInbox()
    await runtime.jobsSettled() // the persisted completion runs as Worker-phase work
    expect(completions).toEqual([`JOB_DONE\njobId=${job.id}`])
    expect(runtime.store.getDoc('job_completion', job.id)).toBeUndefined()
  } finally {
    await runtime.finish()
    rmSync(home, { recursive: true, force: true })
  }
})

it('never evaluates a pending thread outside the claimed batch', async () => {
  const home = tempHome()
  const runtime = Runtime.create({ home, model: new ScriptedModel(() => ({ text: 'Done' })), jobDelayMs: 0 })
  try {
    const foreign = imTrigger({ id: 'foreign-pending', thread: 'foreign', text: 'Review the backlog', addressed: true })
    runtime.store.putDoc('trigger', foreign.id, foreign)
    runtime.store.putDoc('thread', 'im:foreign', {
      key: 'im:foreign', ref: foreign.threads[0], createdAt: foreign.at,
      subscriptions: [], correlated: [], pending: [foreign.id], meta: {},
    })
    runtime.start({ inbox: true })
    const own = cliTrigger({ id: 'own-batch', text: 'Check the release' })
    runtime.acceptInboxTrigger(own)
    await runtime.drainInbox()
    expect(runtime.store.getDoc('disposition', own.id)).toBeDefined()
    expect(runtime.store.getDoc('thread', 'im:foreign')).toMatchObject({ pending: [foreign.id] })
  } finally {
    await runtime.finish()
    rmSync(home, { recursive: true, force: true })
  }
})

it('keeps a direct owner action exclusive until its Worker operation finishes', async () => {
  const home = tempHome()
  const model = new ScriptedModel(() => ({ text: 'Done' }))
  const owner = Runtime.create({ home, model, jobDelayMs: 0 })
  const standby = Runtime.create({ home, model, jobDelayMs: 0 })
  const recover = vi.spyOn(standby.engine, 'recoverInterrupted')
  let release!: () => void
  const wait = new Promise<void>(resolve => { release = resolve })
  const running = owner.withOwnerInboxClaim(async () => {
    const date = new Date().toISOString()
    owner.store.upsertSession({ id: 'router', role: 'router', status: 'running', heartbeat: date, createdAt: date })
    await wait
  })
  try {
    standby.start({ inbox: true })
    await standby.drainInbox()
    expect(recover).not.toHaveBeenCalled()
    expect(standby.store.listSessions().find(row => row.id === 'router')?.status).toBe('running')
    const action = vi.fn(async () => undefined)
    await expect(standby.withOwnerInboxClaim(action)).rejects.toThrow('owner inbox is busy')
    expect(action).not.toHaveBeenCalled()
  } finally {
    release()
    await running
    await standby.finish()
    await owner.finish()
    rmSync(home, { recursive: true, force: true })
  }
})

it('leaves an unclaimed route pending even when it shares the batch primary thread', async () => {
  const home = tempHome()
  const runtime = Runtime.create({ home, model: new ScriptedModel(() => ({ text: 'Done' })), jobDelayMs: 0 })
  try {
    const foreign = cliTrigger({ id: 'same-thread-other-route', text: 'Review a separate task' })
    foreign.threads.push({ source: 'cli', id: 'related' })
    runtime.store.putDoc('trigger', foreign.id, foreign)
    runtime.store.putDoc('thread', 'cli:local', {
      key: 'cli:local', ref: foreign.threads[0], createdAt: foreign.at,
      subscriptions: [], correlated: [], pending: [foreign.id], meta: {},
    })
    runtime.start({ inbox: true })
    const own = cliTrigger({ id: 'same-thread-claimed', text: 'Check the release' })
    runtime.acceptInboxTrigger(own)
    await runtime.drainInbox()
    expect(runtime.store.getDoc('disposition', own.id)).toBeDefined()
    expect(runtime.store.getDoc('thread', 'cli:local')).toMatchObject({ pending: [foreign.id] })
  } finally {
    await runtime.finish()
    rmSync(home, { recursive: true, force: true })
  }
})

it('leaves a deferred inbox trigger for its event claim during startup recovery', async () => {
  const home = tempHome()
  const model = new ScriptedModel(() => ({ text: 'Done' }))
  const runtime = Runtime.create({ home, model, jobDelayMs: 0 })
  try {
    const trigger = cliTrigger({ id: 'deferred-inbox-retry', text: 'Check the release status' })
    runtime.store.putDoc('inbox_trigger_owner', trigger.id, { sourceKey: JSON.stringify(['cli', trigger.id]) })
    runtime.store.putDoc('trigger', trigger.id, trigger)
    runtime.store.putDoc('thread', 'cli:local', {
      key: 'cli:local', ref: trigger.threads[0], createdAt: trigger.at,
      subscriptions: [], correlated: [], pending: [trigger.id], deferred: true, meta: {},
    })
    runtime.start({ inbox: true })
    await runtime.drainInbox()
    expect(runtime.store.getDoc('thread', 'cli:local')).toMatchObject({ pending: [trigger.id], deferred: true })
  } finally {
    await runtime.finish()
    rmSync(home, { recursive: true, force: true })
  }
})

it('does not execute a canceled follow-up that was durably queued before cancellation', async () => {
  const home = tempHome()
  let checks = 0
  const runtime = Runtime.create({ home, jobDelayMs: 0, model: new ScriptedModel(request => {
    if (lastPrompt(request).includes('must-not-run-after-cancel')) checks += 1
    return { text: 'Done' }
  }) })
  try {
    runtime.start({ inbox: true })
    const at = new Date().toISOString()
    runtime.store.putDoc('ticket', 'canceled-check', {
      id: 'canceled-check', title: 'A canceled reminder', brief: 'check later',
      mandate: { strength: 'explicit', policyVersion: 'policy-v1', scope: 'check later', actor: { source: 'cli', id: 'you' }, basis: 'addressed' },
      threadKeys: ['cli:local'], channels: [{ source: 'cli', thread: 'local' }], inputs: [],
      assignments: [{ id: 'old', state: 'ended', speculative: false, report: { kind: 'waiting', text: 'waiting' } }],
      speculative: false, originTriggerId: 'initial', createdAt: at,
    })
    runtime.store.scheduleFollowUp({ id: 'cancel-this', ticketId: 'canceled-check', dueAt: Date.now(), instruction: 'must-not-run-after-cancel' })
    runtime.store.fireDueFollowUps(Date.now(), () => true)
    expect(runtime.store.cancelFollowUp('canceled-check', 'cancel-this')).toBe(true)
    await runtime.drainInbox()
    expect(checks).toBe(0)
    expect(runtime.store.getFollowUp('canceled-check', 'cancel-this')?.state).toBe('canceled')
  } finally { await runtime.finish(); rmSync(home, { recursive: true, force: true }) }
})

it.each([1, 2])('allows the last of %s claimed follow-ups to complete its ticket', async count => {
  const home = tempHome()
  const reported = new Set<string>()
  const runtime = Runtime.create({ home, jobDelayMs: 0, model: new ScriptedModel(request => {
    const prompt = lastPrompt(request)
    if (request.role === 'worker' && !reported.has(prompt)) {
      reported.add(prompt)
      return { toolCalls: [{ id: 'finish-current-check', name: 'report_to_router', args: { kind: 'ready', deliver: false, text: 'Current one-shot check completed' } }] }
    }
    return { text: 'Done' }
  }) })
  try {
    runtime.start({ inbox: true })
    runtime.store.putDoc('ticket', 'final-check', {
      id: 'final-check', title: 'Final check', brief: 'Check once',
      mandate: { strength: 'explicit', policyVersion: 'policy-v1', scope: 'Check once', actor: { source: 'cli', id: 'you' }, basis: 'addressed' },
      threadKeys: ['cli:local'], channels: [{ source: 'cli', thread: 'local' }], inputs: [],
      assignments: [{ id: 'prior', state: 'ended', speculative: false, report: { kind: 'waiting', text: 'waiting' } }],
      speculative: false, originTriggerId: 'initial', createdAt: new Date().toISOString(),
    })
    for (let index = 0; index < count; index++) runtime.store.scheduleFollowUp({ id: `final-${index}`, ticketId: 'final-check', dueAt: Date.now() - count + index, instruction: `Finish one-shot check ${index}` })
    await runtime.drainInbox()
    expect(reported.size).toBe(count)
    expect(runtime.store.getDoc<{ ended?: { outcome: string } }>('ticket', 'final-check')?.ended?.outcome).toBe('ready')
    expect(runtime.store.hasOutstandingFollowUp('final-check')).toBe(false)
  } finally { await runtime.finish(); rmSync(home, { recursive: true, force: true }) }
})

it('does not replay a handled occurrence recovered before inbox run completion', async () => {
  const home = tempHome()
  let repeated = 0
  const runtime = Runtime.create({ home, jobDelayMs: 0, model: new ScriptedModel(request => {
    if (lastPrompt(request).includes('already-handled-occurrence')) repeated += 1
    return { text: 'Done' }
  }) })
  try {
    runtime.start({ inbox: true })
    await runtime.drainInbox()
    runtime.store.putDoc('ticket', 'crash-after-handled', {
      id: 'crash-after-handled', title: 'Two checks', brief: 'Check twice',
      mandate: { strength: 'explicit', policyVersion: 'policy-v1', scope: 'Check twice', actor: { source: 'cli', id: 'you' }, basis: 'addressed' },
      threadKeys: ['cli:local'], channels: [{ source: 'cli', thread: 'local' }], inputs: [],
      assignments: [{ id: 'prior', state: 'ended', speculative: false, report: { kind: 'waiting', text: 'waiting' } }],
      speculative: false, originTriggerId: 'initial', createdAt: new Date().toISOString(),
    })
    const completed = { id: 'handled', ticketId: 'crash-after-handled', dueAt: Date.now() - 1, instruction: 'already-handled-occurrence' }
    runtime.store.scheduleFollowUp(completed)
    runtime.store.scheduleFollowUp({ id: 'future', ticketId: completed.ticketId, dueAt: Date.now() + 180_000, instruction: 'Still pending' })
    runtime.store.fireDueFollowUps(Date.now(), () => true)
    const interrupted = runtime.store.claimInboxRun('owner', Date.now(), 1, 99_999_999)!
    expect(interrupted.events).toHaveLength(1)
    runtime.store.finishFollowUp(completed, Date.now())
    expect(runtime.store.recoverInboxRuns(pid => pid !== 99_999_999, Date.now())).toBe(1)
    await runtime.drainInbox()
    expect(repeated).toBe(0)
    expect(runtime.store.getFollowUp(completed.ticketId, 'future')?.state).toBe('pending')
  } finally { await runtime.finish(); rmSync(home, { recursive: true, force: true }) }
})
