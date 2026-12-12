import fs from 'node:fs'
import path from 'node:path'
import { SessionJournal } from '../src/harness/session.ts'
import { expect, it, vi } from 'vitest'
import { imTrigger } from '../src/channels/im.ts'
import { cliTrigger } from '../src/channels/cli.ts'
import { desktopPreviewScope } from '../src/harness/desktop-reply-preview.ts'
import { bindRolePorts } from '../src/core/role-ports.ts'
import { withSessionRole } from '../src/core/session-role.ts'
import { LocalEnv } from '../src/env/local-env.ts'
import type { Model } from '../src/harness/model.ts'
import { ToolRegistry, type ToolDeps } from '../src/harness/tools.ts'
import type { Ticket } from '../src/shared/types.ts'
import { freshRuntime, shutdown, tempHome } from './fixtures.ts'
import { ScriptedModel } from './scripted-model.ts'
import { LocalTraceReader } from '../src/trace-viewer/local-reader.ts'

it('delivers a host failure receipt without a working model and keeps the ticket retryable', async () => {
  const model = new ScriptedModel(() => { throw new Error('HttpOpenAI 429: WorkBuddy 额度已用尽') })
  const home = tempHome()
  const rawDir = path.join(home, 'traces')
  const runtime = freshRuntime({ home, model, env: { LOFIBOT_TRACE_ENABLED: '1', LOFIBOT_TRACE_RAW_DIR: rawDir }, jobDelayMs: 0 })
  try {
    const trigger = cliTrigger({ id: 'model-quota-failure', text: 'Please investigate this public project' })
    runtime.engine.receive(trigger)
    const ticketId = runtime.engine.decide(trigger.id, { kind: 'accept', title: 'investigation', scope: trigger.text, strength: 'explicit', reason: 'owner request' }).ticketId!
    await runtime.harness.launch(runtime.store.getDoc<Ticket>('ticket', ticketId)!)
    await runtime.jobsSettled()
    const saved = runtime.store.getDoc<Ticket>('ticket', ticketId)!
    expect(saved.ended).toBeUndefined()
    expect(saved.assignments.at(-1)?.report).toMatchObject({ kind: 'failed', text: expect.stringContaining('额度已用尽') })
    const results = runtime.store.listReplies().filter(reply => reply.ticketId === ticketId && reply.purpose === 'result')
    expect(results).toHaveLength(1)
    expect(results[0]?.text).toContain('429')
    runtime.harness.recoverReportDeliveries(ticketId)
    await runtime.jobsSettled()
    expect(runtime.store.listReplies().filter(reply => reply.ticketId === ticketId && reply.purpose === 'result')).toHaveLength(1)
    await runtime['tracing']?.flush()
    const reader = new LocalTraceReader(rawDir)
    const details = reader.list().traces.map(trace => reader.detail(trace.id)!)
    const hostReports = details.flatMap(detail => detail.spans).filter(span =>
      span.attributes['tool.name'] === 'report_to_router' && span.attributes['lofibot.host_generated'] === true)
    expect(hostReports).toHaveLength(1)
    expect(hostReports[0]?.input).toMatchObject({ kind: 'failed', text: expect.stringContaining('额度已用尽') })
    await runtime.finish()
    const reopened = freshRuntime({ home, model, env: {}, jobDelayMs: 0 })
    try {
      reopened.harness.recoverReportDeliveries(ticketId)
      await reopened.jobsSettled()
      expect(reopened.store.listReplies().filter(reply => reply.ticketId === ticketId && reply.purpose === 'result')).toHaveLength(1)
      expect(reopened.store.getDoc<Ticket>('ticket', ticketId)?.ended).toBeUndefined()
    } finally { await reopened.finish() }
  } finally { if (runtime.store.isOpen) await runtime.finish(); fs.rmSync(runtime.home, { recursive: true, force: true }) }
})

it('recovers a model failure notification after its delivery transaction fails and Runtime restarts', async () => {
  const model = new ScriptedModel(() => { throw new Error('HTTP 429 quota exhausted') })
  const first = freshRuntime({ model, env: {}, jobDelayMs: 0 })
  const home = first.home
  try {
    const trigger = cliTrigger({ id: 'interrupted-model-failure', text: 'Investigate a public project' })
    first.engine.receive(trigger)
    const ticketId = first.engine.decide(trigger.id, { kind: 'accept', title: 'investigation', scope: trigger.text, strength: 'explicit', reason: 'owner request' }).ticketId!
    const original = first.engine.reply.bind(first.engine)
    const spy = vi.spyOn(first.engine, 'reply').mockImplementation((...args) => {
      original(...args)
      throw new Error('injected notification commit failure')
    })
    try {
      await first.harness.launch(first.store.getDoc<Ticket>('ticket', ticketId)!)
      await first.jobsSettled()
    } finally { spy.mockRestore() }
    expect(first.store.listReplies().filter(reply => reply.purpose === 'result')).toHaveLength(0)
    expect(first.store.listDocs('report_delivery')).toEqual([expect.objectContaining({ state: 'pending', text: expect.stringContaining('quota exhausted') })])
    expect(first.store.getDoc<Ticket>('ticket', ticketId)?.assignments.at(-1)?.report?.kind).toBe('failed')
    await first.finish()
    const second = freshRuntime({ home, model, env: {}, jobDelayMs: 0 })
    try {
      second.harness.recoverReportDeliveries(ticketId)
      await second.jobsSettled()
      second.harness.recoverReportDeliveries(ticketId)
      await second.jobsSettled()
      expect(second.store.listReplies().filter(reply => reply.purpose === 'result')).toEqual([
        expect.objectContaining({ text: expect.stringContaining('quota exhausted') }),
      ])
      expect(second.store.listDocs('report_delivery')).toEqual([expect.objectContaining({ state: 'enqueued' })])
      expect(second.store.getDoc<Ticket>('ticket', ticketId)?.ended).toBeUndefined()
    } finally { await second.finish() }
  } finally { if (first.store.isOpen) await first.finish(); fs.rmSync(home, { recursive: true, force: true }) }
})

it.each(['paused', 'canceled', 'superseded'])('does not send a model failure notification after the owner has %s the task', async state => {
  let interrupt = () => {}
  const runtime = freshRuntime({ model: new ScriptedModel(request => {
    if (request.role === 'worker') { interrupt(); throw new Error('HTTP 429 quota exhausted') }
    return { text: 'continue' }
  }), env: {}, jobDelayMs: 0 })
  try {
    const trigger = cliTrigger({ id: `held-failure-${state}`, text: 'Investigate a public project' })
    runtime.engine.receive(trigger)
    const ticketId = runtime.engine.decide(trigger.id, { kind: 'accept', title: 'investigation', scope: trigger.text, strength: 'explicit', reason: 'owner request' }).ticketId!
    interrupt = () => {
      if (state === 'paused') runtime.engine.pause(ticketId)
      else if (state === 'canceled') withSessionRole('router', () => runtime.engine.stop(ticketId, 'owner canceled', 'human', true))
      else {
        const ticket = runtime.store.getDoc<Ticket>('ticket', ticketId)!
        ticket.assignments.at(-1)!.state = 'ended'
        ticket.assignments.push({ id: 'replacement-assignment', state: 'running', speculative: false, startedAt: new Date().toISOString() })
        runtime.store.putDoc('ticket', ticketId, ticket)
      }
    }
    await runtime.harness.launch(runtime.store.getDoc<Ticket>('ticket', ticketId)!)
    await runtime.jobsSettled()
    expect(runtime.store.listDocs('report_delivery')).toHaveLength(0)
    expect(runtime.store.listReplies().some(reply => reply.text.includes('quota exhausted'))).toBe(false)
    if (state === 'superseded') expect(runtime.store.getDoc<Ticket>('ticket', ticketId)?.assignments.at(-1)).toMatchObject({ id: 'replacement-assignment', state: 'running' })
  } finally { await runtime.finish(); fs.rmSync(runtime.home, { recursive: true, force: true }) }
})

async function fixture(options: { delayDelivery?: boolean; desktop?: boolean } = {}) {
  let ticketId = '', calls = 0, streams = 0
  const model: Model = { name: 'ReportRewriteFixture', classify: () => ({ pass: true, reason: 'test', strength: 'explicit' }), complete: async () => {
    if (calls++ === 0) return { toolCalls: [{ id: 'wrong-report', name: 'reply_user', args: { ticketId, text: '提醒 abc…wrong：已取消', purpose: 'result' } }] }
    return { text: 'done' }
  } }
  if (options.desktop) model.streamVisible = async request => { streams++; request.onText(request.messages.at(-1)?.content ?? '') }
  const runtime = freshRuntime({ model, env: {}, jobDelayMs: 0 })
  const trigger = options.desktop ? cliTrigger({ id: 'exact-report', text: 'manage reminders and return exact receipts' }) : imTrigger({ id: 'exact-report', thread: 'topic/report', text: '@lofibot manage reminders and return exact receipts' })
  if (options.desktop) { trigger.threads = [{ source: 'cli', id: 'desktop-report' }]; trigger.channel = { source: 'cli', thread: 'desktop-report', address: { desktop: '1' } } }
  runtime.engine.receive(trigger)
  ticketId = runtime.engine.decide(trigger.id, { kind: 'accept', title: 'report', scope: 'exact receipts', strength: 'explicit', reason: 'test' }).ticketId!
  const ticket = runtime.store.getDoc<Ticket>('ticket', ticketId)!
  runtime.engine.assignmentStarted(ticketId, ticket.assignments[0]!.id, `worker_${ticketId}`)
  const delayed: Parameters<ToolDeps['routerTurn']>[] = []
  const tools = new ToolRegistry({ store: runtime.store, ports: bindRolePorts(runtime.engine), env: new LocalEnv(`${runtime.home}/workspaces`), metrics: runtime.metrics,
    redact: String, log: () => {}, scheduleJob: () => {}, routerTurn: async (...args) => {
      if (options.delayDelivery) { delayed.push(args); return }
      await runtime.harness.routerTurn(...args)
    } })
  const report = (text: string, deliver = true, id = 'actual-report', kind = 'ready') => withSessionRole('worker', () => tools.invoke(
    { id, name: 'report_to_router', args: { text, deliver, kind } }, { sessionId: `worker_${ticketId}`, role: 'worker', ticketId }))
  return { runtime, ticketId, report, delayed, modelCalls: () => calls, streamCalls: () => streams }
}

it('delivers an approved report with exact IDs, URLs, values and newlines without a second model rewriting them', async () => {
  const { runtime, ticketId, report, modelCalls } = await fixture()
  const text = '已取消：01c433cce946d10c53e4f4386631a4320e58848be009576f11ba7e38cc86ad86\n待执行：2026-12-02T08:00:00.000Z\n报告：https://example.com/report?v=1&account=test\n总值：1234.56'
  try {
    await report(text)
    expect(runtime.store.listReplies().filter(reply => reply.ticketId === ticketId).map(reply => reply.text).join('\n')).toBe(text)
    expect(modelCalls()).toBe(0)
    expect(new SessionJournal(path.join(runtime.home, 'sessions'), runtime.store, () => {}).history('router').at(-1)).toMatchObject({ role: 'assistant', kind: 'report', content: expect.stringContaining('REPORT_DELIVERY_COMPLETE') })
  } finally { await shutdown(runtime); fs.rmSync(runtime.home, { recursive: true, force: true }) }
})

it('does not finish or deliver a task with an empty final report', async () => {
  const { runtime, ticketId, report } = await fixture()
  try {
    await expect(report('  \n  ')).rejects.toThrow(/nonempty report/i)
    expect(runtime.store.listReplies().filter(reply => reply.ticketId === ticketId)).toHaveLength(0)
    expect(runtime.store.getDoc<Ticket>('ticket', ticketId)?.ended).toBeUndefined()
  } finally { await shutdown(runtime); fs.rmSync(runtime.home, { recursive: true, force: true }) }
})

it('delivers only one US market report per owner and trading date across early and regular wakes', async () => {
  const runtime = freshRuntime({ model: new ScriptedModel(() => ({ text: 'done' })), env: {}, jobDelayMs: 0 })
  try {
    const owner = { source: 'cli', thread: 'local', actor: 'you' }
    const routines = runtime.managedRoutines.createMarketClose(owner, 'CN', 'US', Date.parse('2026-11-26T00:00:00Z')).routines
    const ports = bindRolePorts(runtime.engine)
    const tools = new ToolRegistry({ store: runtime.store, ports, env: new LocalEnv(`${runtime.home}/workspaces`), metrics: runtime.metrics,
      redact: String, log: () => {}, scheduleJob: () => {}, routerTurn: (...args) => runtime.harness.routerTurn(...args) })
    for (const [index, routine] of routines.filter(item => item.id.includes('market-us-')).entries()) {
      const trigger = runtime.managedRoutines.occurrence(routine.spec, new Date(Date.parse('2026-11-27T18:20:00Z') + index * 3 * 60 * 60_000).toISOString())
      runtime.engine.receive(trigger)
      const ticketId = runtime.engine.decide(trigger.id, { kind: 'accept', title: 'US close report', scope: trigger.text, strength: 'explicit', reason: 'scheduled owner request' }).ticketId!
      await expect(withSessionRole('router', () => tools.invoke({ id: `direct-market-${index}`, name: 'reply_user', args: {
        ticketId, text: 'Unstructured market report', purpose: 'result',
      } }, { sessionId: 'router', role: 'router' }))).rejects.toThrow(/report_to_router/)
      const assignment = runtime.store.getDoc<Ticket>('ticket', ticketId)!.assignments[0]!
      runtime.engine.assignmentStarted(ticketId, assignment.id, `worker_${ticketId}`)
      if (index === 0) {
        await expect(withSessionRole('worker', () => tools.invoke({ id: 'missing-market-outcome', name: 'report_to_router', args: {
          text: 'Unmarked report', kind: 'ready', deliver: true,
        } }, { sessionId: `worker_${ticketId}`, role: 'worker', ticketId }))).rejects.toThrow(/marketOutcome/)
        await expect(withSessionRole('worker', () => tools.invoke({ id: 'wrong-market-date', name: 'report_to_router', args: {
          text: 'Wrong date', kind: 'ready', deliver: true, marketOutcome: 'report', marketDate: '2026-11-28',
        } }, { sessionId: `worker_${ticketId}`, role: 'worker', ticketId }))).rejects.toThrow(/occurrence date/)
      }
      await withSessionRole('worker', () => tools.invoke({ id: `market-${index}`, name: 'report_to_router', args: {
        text: `US close report ${index}`, kind: 'ready', deliver: true, marketOutcome: 'report', marketDate: '2026-11-27',
      } }, { sessionId: `worker_${ticketId}`, role: 'worker', ticketId }))
    }
    expect(runtime.store.listReplies().filter(reply => reply.purpose === 'result').map(reply => reply.text)).toEqual(['US close report 0'])
  } finally { await shutdown(runtime); fs.rmSync(runtime.home, { recursive: true, force: true }) }
})

it('keeps the US market-date report claim after a process restart', async () => {
  const first = freshRuntime({ model: new ScriptedModel(() => ({ text: 'done' })), env: {}, jobDelayMs: 0 })
  const home = first.home
  try {
    const owner = { source: 'cli', thread: 'local', actor: 'you' }
    const routines = first.managedRoutines.createMarketClose(owner, 'CN', 'US', Date.parse('2026-11-26T00:00:00Z')).routines
      .filter(item => item.id.includes('market-us-'))
    const submit = async (runtime: typeof first, index: number) => {
      const routine = routines[index]!
      const trigger = runtime.managedRoutines.occurrence(routine.spec, new Date(Date.parse('2026-11-27T18:20:00Z') + index * 3 * 60 * 60_000).toISOString())
      runtime.engine.receive(trigger)
      const ticketId = runtime.engine.decide(trigger.id, { kind: 'accept', title: 'US close report', scope: trigger.text, strength: 'explicit', reason: 'scheduled owner request' }).ticketId!
      const assignment = runtime.store.getDoc<Ticket>('ticket', ticketId)!.assignments[0]!
      runtime.engine.assignmentStarted(ticketId, assignment.id, `worker_${ticketId}`)
      const tools = new ToolRegistry({ store: runtime.store, ports: bindRolePorts(runtime.engine), env: new LocalEnv(`${runtime.home}/workspaces`), metrics: runtime.metrics,
        redact: String, log: () => {}, scheduleJob: () => {}, routerTurn: (...args) => runtime.harness.routerTurn(...args) })
      await withSessionRole('worker', () => tools.invoke({ id: `market-restart-${index}`, name: 'report_to_router', args: {
        text: `US report ${index}`, kind: 'ready', deliver: true, marketOutcome: 'report', marketDate: '2026-11-27',
      } }, { sessionId: `worker_${ticketId}`, role: 'worker', ticketId }))
    }
    await submit(first, 0)
    expect(first.store.listReplies().filter(reply => reply.purpose === 'result').map(reply => reply.text)).toEqual(['US report 0'])
    await first.finish()
    const second = freshRuntime({ home, model: new ScriptedModel(() => ({ text: 'done' })), env: {}, jobDelayMs: 0 })
    try {
      await submit(second, 1)
      expect(second.store.listReplies().filter(reply => reply.purpose === 'result').map(reply => reply.text)).toEqual(['US report 0'])
      expect(second.store.listDocs<{ reason?: string }>('report_delivery').some(record => record.reason === 'duplicate-market-report')).toBe(true)
    } finally { await second.finish() }
  } finally { await shutdown(first); fs.rmSync(home, { recursive: true, force: true }) }
})

it('binds reports to the current Worker ticket without inviting a model-supplied ticket ID', async () => {
  const { runtime, ticketId, report } = await fixture()
  try {
    const spec = (await runtime['tools'].specsFor('worker', `worker_${ticketId}`)).find(item => item.name === 'report_to_router')
    expect(spec?.parameters.properties).not.toHaveProperty('ticketId')
    await expect(withSessionRole('worker', () => runtime['tools'].invoke({ id: 'wrong-ticket', name: 'report_to_router',
      args: { ticketId: 'another-ticket', text: 'wrong destination', deliver: true, kind: 'ready' } },
    { sessionId: `worker_${ticketId}`, role: 'worker', ticketId }))).rejects.toThrow(/does not match this session/)
    await report('Bound to current ticket')
    expect(runtime.store.listReplies().filter(reply => reply.ticketId === ticketId && reply.purpose === 'result').map(reply => reply.text))
      .toEqual(['Bound to current ticket'])
  } finally { await shutdown(runtime); fs.rmSync(runtime.home, { recursive: true, force: true }) }
})

it('classifies a Router update before Worker completion as progress, leaving one final result', async () => {
  const { runtime, ticketId, report } = await fixture()
  try {
    await withSessionRole('router', () => runtime['tools'].invoke({ id: 'early-update', name: 'reply_user',
      args: { ticketId, text: 'I have started the Worker.' } }, { sessionId: 'router', role: 'router' }))
    await report('Verified final receipt')
    expect(runtime.store.listReplies().filter(reply => reply.ticketId === ticketId).map(reply => ({ text: reply.text, purpose: reply.purpose })))
      .toEqual([{ text: 'I have started the Worker.', purpose: 'progress' }, { text: 'Verified final receipt', purpose: 'result' }])
  } finally { await shutdown(runtime); fs.rmSync(runtime.home, { recursive: true, force: true }) }
})

it('keeps an explicitly requested Worker update as progress when the CLI text ends with a full stop', async () => {
  const runtime = freshRuntime({ model: new ScriptedModel(() => ({ text: 'done' })), env: {}, jobDelayMs: 0 })
  const trigger = cliTrigger({ id: 'cli-worker-punctuation', text: 'modify the repository and run tests.' })
  runtime.engine.receive(trigger)
  const ticketId = runtime.engine.decide(trigger.id, { kind: 'accept', title: 'worker task', scope: trigger.text, strength: 'explicit', reason: 'test' }).ticketId!
  const ticket = runtime.store.getDoc<Ticket>('ticket', ticketId)!
  runtime.engine.assignmentStarted(ticketId, ticket.assignments[0]!.id, `worker_${ticketId}`)
  try {
    await withSessionRole('router', () => runtime['tools'].invoke({ id: 'worker-update', name: 'reply_user', args: {
      ticketId, text: 'I will modify the repository and run tests.', purpose: 'progress',
    } }, { sessionId: 'router', role: 'router' }))
    const reply = runtime.store.listReplies().find(item => item.ticketId === ticketId && item.text === 'I will modify the repository and run tests.')
    expect(reply).toMatchObject({ purpose: 'progress', text: 'I will modify the repository and run tests.' })
    expect(runtime.store.getDoc<Ticket>('ticket', ticketId)?.ended).toBeUndefined()
  } finally { await shutdown(runtime); fs.rmSync(runtime.home, { recursive: true, force: true }) }
})

it('keeps a gate-held report internal even if the Router model would otherwise call reply_user', async () => {
  const { runtime, ticketId, report, modelCalls } = await fixture()
  try {
    await report('Internal-only findings', false)
    expect(runtime.store.listReplies().filter(reply => reply.ticketId === ticketId)).toHaveLength(0)
    expect(modelCalls()).toBe(0)
  } finally { await shutdown(runtime); fs.rmSync(runtime.home, { recursive: true, force: true }) }
})

it('retains an approved delivery durably before dispatch and replays the same dispatch only once', async () => {
  const { runtime, ticketId, report, delayed } = await fixture({ delayDelivery: true })
  try {
    await report('准确回执 abcdef0123456789')
    expect(runtime.store.listDocs('report_delivery')).toHaveLength(1)
    expect(runtime.store.listReplies().filter(reply => reply.ticketId === ticketId)).toHaveLength(0)
    await runtime.harness.routerTurn(...delayed[0]!)
    await runtime.harness.routerTurn(...delayed[0]!)
    expect(runtime.store.listReplies().filter(reply => reply.ticketId === ticketId).map(reply => reply.text)).toEqual(['准确回执 abcdef0123456789'])
  } finally { await shutdown(runtime); fs.rmSync(runtime.home, { recursive: true, force: true }) }
})

it.each([false, true])('suppresses a delayed failure explanation when a newer assignment has replaced it (legacy=%s)', async legacy => {
  const { runtime, ticketId, report, delayed } = await fixture({ delayDelivery: true })
  try {
    await report('Previous attempt failed: quota exhausted', true, 'old-failure', 'failed')
    if (legacy) {
      const receipt = runtime.store.listDocs<{ id: string; reportKind?: string }>('report_delivery')[0]!
      delete receipt.reportKind
      runtime.store.putDoc('report_delivery', receipt.id, receipt)
    }
    runtime.engine.retryTicket(ticketId, 'provider restored')
    await runtime.harness.routerTurn(...delayed[0]!)
    expect(runtime.store.listReplies().filter(reply => reply.ticketId === ticketId)).toHaveLength(0)
    expect(runtime.store.listDocs('report_delivery')).toEqual([expect.objectContaining({ state: 'suppressed', reason: 'superseded-failure' })])
  } finally { await runtime.finish(); fs.rmSync(runtime.home, { recursive: true, force: true }) }
})

it('recovers an approved report after the ticket has ended and a new Runtime owns the store', async () => {
  const { runtime, ticketId, report } = await fixture({ delayDelivery: true })
  const home = runtime.home
  try {
    await report('重启后仍需交付的原始报告')
    expect(runtime.store.getDoc<Ticket>('ticket', ticketId)?.ended?.outcome).toBe('ready')
    await runtime.finish()
    const recovered = freshRuntime({ home, model: new ScriptedModel(() => ({ text: 'done' })), env: {}, jobDelayMs: 0 })
    try {
      recovered.start({ assessPending: false })
      await recovered.drain()
      expect(recovered.store.listReplies().filter(reply => reply.ticketId === ticketId).map(reply => reply.text)).toEqual(['重启后仍需交付的原始报告'])
    } finally { await recovered.finish() }
  } finally { await shutdown(runtime); fs.rmSync(home, { recursive: true, force: true }) }
})

it('rolls back both reply and delivery marker when reply persistence fails, then retries once', async () => {
  const { runtime, ticketId, report, delayed } = await fixture({ delayDelivery: true })
  try {
    await report('待重试的准确原文')
    const original = runtime.engine.reply.bind(runtime.engine)
    const failure = new Error('injected commit failure')
    const spy = vi.spyOn(runtime.engine, 'reply').mockImplementation((...args) => { original(...args); throw failure })
    try { await expect(runtime.harness.routerTurn(...delayed[0]!)).rejects.toBe(failure) } finally { spy.mockRestore() }
    expect(runtime.store.listReplies().filter(reply => reply.ticketId === ticketId)).toHaveLength(0)
    expect(runtime.store.listDocs<{ state: string }>('report_delivery')[0]!.state).toBe('pending')
    await runtime.harness.routerTurn(...delayed[0]!)
    expect(runtime.store.listReplies().filter(reply => reply.ticketId === ticketId).map(reply => reply.text)).toEqual(['待重试的准确原文'])
  } finally { await shutdown(runtime); fs.rmSync(runtime.home, { recursive: true, force: true }) }
})

it('holds an already-approved queued report while paused, then delivers it after resume', async () => {
  const { runtime, ticketId, report, delayed } = await fixture({ delayDelivery: true })
  try {
    await report('暂停期间不交付的准确原文', true, 'waiting-report', 'waiting')
    runtime.engine.pause(ticketId, { by: 'human' })
    await runtime.harness.routerTurn(...delayed[0]!)
    expect(runtime.store.listReplies().filter(reply => reply.ticketId === ticketId)).toHaveLength(0)
    expect(runtime.store.listDocs<{ state: string }>('report_delivery')[0]!.state).toBe('pending')
    runtime.engine.resume(ticketId, { by: 'human' })
    runtime.harness.recoverReportDeliveries()
    await runtime.harness.jobsSettled()
    expect(runtime.store.listReplies().filter(reply => reply.ticketId === ticketId).map(reply => reply.text)).toEqual(['暂停期间不交付的准确原文'])
  } finally { await shutdown(runtime); fs.rmSync(runtime.home, { recursive: true, force: true }) }
})

it('suppresses a previously approved report when the owner stops its still-open ticket', async () => {
  const { runtime, ticketId, report, delayed } = await fixture({ delayDelivery: true })
  try {
    await report('停止后不应发出的报告', true, 'waiting-report', 'waiting')
    runtime.engine.stop(ticketId, 'owner stop', 'human')
    await runtime.harness.routerTurn(...delayed[0]!)
    expect(runtime.store.listReplies().filter(reply => reply.ticketId === ticketId)).toHaveLength(0)
    expect(runtime.store.listDocs<{ state: string }>('report_delivery')[0]!.state).toBe('suppressed')
  } finally { await shutdown(runtime); fs.rmSync(runtime.home, { recursive: true, force: true }) }
})

it('preserves long reports through channel rendering, including all trailing identifiers and line breaks', async () => {
  const { runtime, ticketId, report } = await fixture()
  const text = Array.from({ length: 350 }, (_, index) => `记录 ${index} 数值 1234.56 id abcdef0123456789 完整证据`).join('\n') + '\n最后一个真实 ID：01c433cce946d10c53e4f4386631a4320e58848be009576f11ba7e38cc86ad86'
  try {
    await report(text)
    expect(runtime.store.listReplies().filter(reply => reply.ticketId === ticketId).map(reply => reply.text)).toEqual([text])
  } finally { await shutdown(runtime); fs.rmSync(runtime.home, { recursive: true, force: true }) }
})

it('presents an authorized desktop report once without any second model call or duplicate replay preview', async () => {
  const { runtime, ticketId, report, delayed, streamCalls } = await fixture({ delayDelivery: true, desktop: true })
  const previews: string[] = []
  const text = '完整报告，只展示一次，真实 ID abcdef0123456789'
  try {
    await report(text)
    await desktopPreviewScope.run({ session: 'desktop-report', signal: new AbortController().signal, ownsTicket: id => id === ticketId, write: chunk => { if (chunk) previews.push(chunk) } }, async () => {
      await runtime.harness.routerTurn(...delayed[0]!)
      await runtime.harness.routerTurn(...delayed[0]!)
    })
    expect(streamCalls()).toBe(0)
    expect(previews).toEqual([text])
    expect(runtime.store.listReplies().filter(reply => reply.ticketId === ticketId && reply.purpose === 'result').map(reply => reply.text)).toEqual([text])
  } finally { await shutdown(runtime); fs.rmSync(runtime.home, { recursive: true, force: true }) }
})

it('allows a later follow-up assignment to reuse a provider call ID without dropping or confusing its report', async () => {
  const { runtime, ticketId, report } = await fixture()
  try {
    await report('首轮真实回执', true, 'provider-call-1', 'waiting')
    runtime.engine.retryTicket(ticketId, 'scheduled follow-up')
    const assignment = runtime.store.getDoc<Ticket>('ticket', ticketId)!.assignments.at(-1)!
    runtime.engine.assignmentStarted(ticketId, assignment.id, `worker_${ticketId}`)
    await report('新一轮不同的真实回执', true, 'provider-call-1', 'ready')
    expect(runtime.store.listReplies().filter(reply => reply.ticketId === ticketId).map(reply => reply.text)).toEqual(['首轮真实回执', '新一轮不同的真实回执'])
    expect(runtime.store.listDocs('report_delivery')).toHaveLength(2)
  } finally { await shutdown(runtime); fs.rmSync(runtime.home, { recursive: true, force: true }) }
})

it('distinguishes progress and final reports when separate model responses reuse a call ID in one assignment', async () => {
  let workerResponses = 0
  const model: Model = { name: 'RepeatedProviderCallFixture', classify: () => ({ pass: true, reason: 'test', strength: 'explicit' }), complete: async request => {
    if (request.role !== 'worker') return { text: 'launch' }
    const index = workerResponses++
    if (index < 2) return { toolCalls: [{ id: 'provider-call-1', name: 'report_to_router', args: {
      text: index === 0 ? '真实中间进度，任务仍在执行' : '真实最终报告，任务已完成', deliver: true, kind: index === 0 ? 'progress' : 'ready',
    } }] }
    return { text: 'done' }
  } }
  const runtime = freshRuntime({ model, env: {}, jobDelayMs: 0 })
  try {
    runtime.ingest(imTrigger({ id: 'repeated-provider-call', thread: 'topic/progress', text: '@lofibot complete a task and report progress' }))
    await runtime.jobsSettled()
    expect(runtime.store.listReplies().filter(reply => reply.purpose === 'result').map(reply => reply.text)).toEqual(['真实中间进度，任务仍在执行', '真实最终报告，任务已完成'])
    expect(runtime.store.listDocs<Ticket>('ticket')[0]!.ended?.outcome).toBe('ready')
  } finally { await runtime.finish(); fs.rmSync(runtime.home, { recursive: true, force: true }) }
})
