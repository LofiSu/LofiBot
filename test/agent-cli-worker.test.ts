import { execFile } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { afterEach, expect, it, vi } from 'vitest'
import { isConversationTicket } from '../src/core/conversation.ts'
import { AgentCliRunner } from '../src/env/agent-cli.ts'
import { parseMarketMarker } from '../src/harness/cli-worker.ts'
import type { Runtime } from '../src/runtime.ts'
import type { Ticket, Trigger } from '../src/shared/types.ts'
import { freshRuntime, shutdown, tempHome } from './fixtures.ts'
import { field, lastPrompt, ScriptedModel } from './scripted-model.ts'

// A claude-shaped fake (event shapes captured from claude 2.1.325). FAKE_MODE=hold waits for a release file.
const FAKE = `#!/usr/bin/env node
const fs = require('fs')
const args = process.argv.slice(2)
const stdin = fs.readFileSync(0, 'utf8')
const dir = process.env.FAKE_DIR
fs.appendFileSync(dir + '/calls.jsonl', JSON.stringify({ args, stdin, cwd: process.cwd() }) + '\\n')
const at = args.indexOf('--resume') >= 0 ? args.indexOf('--resume') : args.indexOf('--session-id')
const sid = args[at + 1]
const out = o => console.log(JSON.stringify(o))
const sleep = ms => new Promise(r => setTimeout(r, ms))
;(async () => {
  out({ type: 'system', subtype: 'init', session_id: sid })
  out({ type: 'assistant', message: { content: [{ type: 'text', text: 'looking' }, { type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'ls' } }] } })
  if (process.env.FAKE_MODE === 'hold') while (!fs.existsSync(dir + '/release')) await sleep(40)
  out({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'notes.txt', is_error: false }] } })
  const title = (/Task: (.*)/.exec(stdin) || [])[1] || '?'
  out({ type: 'result', subtype: 'success', is_error: false, result: 'Final report for ' + title, session_id: sid, total_cost_usd: 0, usage: { input_tokens: 11, output_tokens: 4 } })
})()
`

const runtimes: Runtime[] = []
const roots: string[] = []
afterEach(async () => {
  for (const runtime of runtimes.splice(0)) await shutdown(runtime)
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true })
})

function direct(id: string, text: string): Trigger {
  return {
    id, source: 'im', threads: [{ source: 'im', id: 'feishu:oc_p2p' }], actor: { source: 'im', id: 'ou_user' },
    human: true, addressed: 'direct', at: new Date().toISOString(), text,
    channel: { source: 'im', thread: 'feishu:oc_p2p', address: { provider: 'feishu', chat_id: 'oc_p2p', message_id: id } }, meta: {},
  }
}
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
function turnTools(request: { messages: Array<{ role: string; name?: string }> }): string[] {
  const last = request.messages.map(message => message.role).lastIndexOf('user')
  return request.messages.slice(last + 1).filter(message => message.role === 'tool').map(message => message.name ?? '')
}

function setup(mode: 'ok' | 'hold', overrides: Record<string, string | undefined> = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lofibot-cli-worker-'))
  roots.push(root)
  const dir = path.join(root, 'fake'); fs.mkdirSync(dir)
  const claude = path.join(dir, 'claude')
  fs.writeFileSync(claude, FAKE, { mode: 0o755 })
  const traces = path.join(root, 'traces')
  const home = tempHome()
  const workerCalls: string[] = []
  const model = new ScriptedModel(request => {
    if (request.role === 'worker') { workerCalls.push(lastPrompt(request)); return { text: 'builtin worker ran' } }
    if (request.role !== 'router') return { text: 'noop' }
    const prompt = lastPrompt(request)
    if (!prompt.startsWith('CONVERSATION_INBOUND')) return { text: 'noop' }
    const done = turnTools(request)
    const thread = 'im:feishu:oc_p2p'
    const longTask = prompt.includes('收盘日报')
    if (!done.includes('reply_user')) {
      return { toolCalls: [{ id: 'reply', name: 'reply_user', args: { ticketId: field(prompt, 'conversationTicketId'), text: longTask ? '好的，我安排去做。' : '在的。', purpose: 'progress', thread } }] }
    }
    if (longTask && !done.includes('dispatch_work')) {
      return { toolCalls: [{ id: 'dispatch', name: 'dispatch_work', args: { triggerId: field(prompt, 'triggerId'), conversationTicketId: field(prompt, 'conversationTicketId'), title: '收盘日报', scope: '生成收盘日报', thread } }] }
    }
    return { text: 'done' }
  })
  const env = {
    ...process.env, LOFIBOT_ALLOW_MOCK_FIXTURE: '1', LOFIBOT_ACTOR_ALLOWLIST: 'ou_user',
    LOFIBOT_AGENT_CLI: 'claude', LOFIBOT_AGENT_CLI_COMMAND: claude, LOFIBOT_AGENT_CLI_ENV: 'FAKE_MODE,FAKE_DIR',
    PATH: dir + path.delimiter + process.env.PATH, FAKE_MODE: mode, FAKE_DIR: dir, LOFIBOT_TRACE_ENABLED: '1', LOFIBOT_TRACE_RAW_DIR: traces, ...overrides,
  }
  const make = () => {
    const runtime = freshRuntime({ home, model, allowMockModel: true, batchWindowMs: 0, jobDelayMs: 0, env })
    runtime.start({ inbox: true, assessPending: false })
    runtimes.push(runtime)
    return runtime
  }
  const calls = () => (fs.existsSync(path.join(dir, 'calls.jsonl')) ? fs.readFileSync(path.join(dir, 'calls.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line) as { args: string[]; stdin: string; cwd: string }) : [])
  const work = (runtime: Runtime) => runtime.store.listDocs<Ticket>('ticket').find(ticket => !isConversationTicket(ticket))
  const resultReplies = (runtime: Runtime) => runtime.store.listReplies().filter(reply => reply.text.includes('Final report'))
  return { dir, traces, home, workerCalls, make, calls, work, resultReplies, release: () => fs.writeFileSync(path.join(dir, 'release'), '1') }
}

it('runs the ticket as a background Claude Code session: instant Router replies, gated result, trace of every step', async () => {
  const t = setup('hold')
  const runtime = t.make()
  expect(await runtime.submitInboxTrigger(direct('m1', '帮我写今天的收盘日报'), 30_000)).toBe('stored')
  await vi.waitFor(() => expect(t.calls()).toHaveLength(1), { timeout: 10_000 })

  // The CLI is running (held). The built-in Worker never ran, and the owner can keep talking.
  expect(t.workerCalls).toEqual([])
  const started = Date.now()
  expect(await runtime.submitInboxTrigger(direct('m2', '在吗？'), 30_000)).toBe('stored')
  expect(Date.now() - started).toBeLessThan(3_000)
  expect(runtime.store.listReplies().some(reply => reply.text === '在的。')).toBe(true)
  const work = t.work(runtime)!
  expect(work.ended).toBeUndefined()

  // The task prompt reached the CLI on stdin, in the ticket's own session directory.
  const [call] = t.calls()
  expect(call!.stdin).toContain('Task: 收盘日报')
  expect(call!.args).toContain('--session-id')
  expect(call!.cwd).toContain(path.join('agent-workspaces', work.id))
  // The session is addressable by ticket id, like `lofibot agent status <ticket>`.
  const reader = new AgentCliRunner({ dir: path.join(t.home, 'agent-sessions'), env: {} })
  expect(reader.info(work.id)).toMatchObject({ state: 'running', kind: 'claude', turns: 1 })

  t.release()
  await vi.waitFor(() => expect(t.resultReplies(runtime)).toHaveLength(1), { timeout: 15_000 })
  expect(t.resultReplies(runtime)[0]!.text).toBe('Final report for 收盘日报') // delivered unchanged
  await vi.waitFor(() => expect(runtime.store.getDoc<Ticket>('ticket', work.id)?.ended).toBeDefined(), { timeout: 10_000 })
  expect(reader.info(work.id)).toMatchObject({ state: 'completed', turns: 1, result: 'Final report for 收盘日报' })
  expect(t.workerCalls).toEqual([])

  // The CLI's steps are in the trace the panel reads.
  await vi.waitFor(() => {
    const rows = fs.readdirSync(t.traces).flatMap(name => fs.readFileSync(path.join(t.traces, name), 'utf8').trim().split('\n').map(line => JSON.parse(line) as { name: string; phase: string; attributes: Record<string, unknown>; output?: unknown }))
    const bash = rows.find(row => row.name === 'tool.invoke' && row.attributes['tool.name'] === 'Bash' && row.attributes['lofibot.agent_cli'] === 'claude' && row.phase === 'end')
    expect(bash?.output).toBe('notes.txt')
    expect(rows.some(row => row.name === 'agent.cli.message' && row.phase === 'end' && row.output === 'looking')).toBe(true)
    expect(rows.some(row => row.name === 'agent.cli.result' && row.attributes['llm.token_count.prompt'] === 11)).toBe(true)
  }, { timeout: 10_000 })
}, 60_000)

it('waits for the Agent CLI to report its result before standalone chat exits', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lofibot-cli-chat-'))
  roots.push(root)
  const home = path.join(root, 'home')
  const command = path.join(root, 'claude')
  fs.writeFileSync(command, FAKE.replace("if (process.env.FAKE_MODE === 'hold') while (!fs.existsSync(dir + '/release')) await sleep(40)", 'await sleep(750)'), { mode: 0o755 })

  const { stdout } = await promisify(execFile)(process.execPath,
    ['--import', 'tsx', 'src/cli/main.ts', 'chat', 'Write a standalone result'],
    { env: {
      PATH: process.env.PATH, HOME: root, NODE_NO_WARNINGS: '1', LOFIBOT_HOME: home,
      LOFIBOT_ALLOW_MOCK_FIXTURE: '1', LOFIBOT_AGENT_CLI: 'claude',
      LOFIBOT_AGENT_CLI_COMMAND: command, LOFIBOT_AGENT_CLI_ENV: 'FAKE_DIR', FAKE_DIR: root,
    }, timeout: 20_000 })

  expect(stdout).toContain('Final report for Write a standalone result')
  expect(stdout).toMatch(/purpose=result .*local-sent/)
}, 25_000)

it('reports a turn that finished while LofiBot was down exactly once and never reruns it', async () => {
  const t = setup('hold')
  const first = t.make()
  await first.submitInboxTrigger(direct('m1', '帮我写今天的收盘日报'), 30_000)
  await vi.waitFor(() => expect(t.calls()).toHaveLength(1), { timeout: 10_000 })
  const workId = t.work(first)!.id
  await first.finish() // LofiBot goes away; the CLI keeps running
  runtimes.splice(runtimes.indexOf(first), 1)
  t.release() // the CLI finishes while nobody is watching
  await vi.waitFor(() => expect(new AgentCliRunner({ dir: path.join(t.home, 'agent-sessions'), env: {} }).info(workId)?.state).toBe('completed'), { timeout: 10_000 })

  const second = t.make()
  await vi.waitFor(() => expect(t.resultReplies(second)).toHaveLength(1), { timeout: 15_000 })
  await second.drainInbox(); await sleep(500)
  expect(t.resultReplies(second)).toHaveLength(1)
  expect(t.calls()).toHaveLength(1) // not run a second time
  expect(t.workerCalls).toEqual([])
}, 60_000)

it('keeps implicit host CLIs out of offline fixture tasks', async () => {
  const t = setup('ok', { LOFIBOT_AGENT_CLI: undefined, LOFIBOT_AGENT_CLI_COMMAND: undefined, LOFIBOT_WORKER_BACKEND: undefined })
  const runtime = t.make()
  await runtime.submitInboxTrigger(direct('fixture', '帮我写今天的收盘日报'), 30_000)
  await runtime.routingSettled()
  await runtime.jobsSettled()
  expect(t.calls()).toHaveLength(0)
  expect(t.workerCalls.length).toBeGreaterThan(0)
}, 60_000)

it('discovers the installed CLI on first Worker dispatch without owner configuration', async () => {
  const t = setup('ok', { LOFIBOT_ALLOW_MOCK_FIXTURE: '0', LOFIBOT_AGENT_CLI: undefined, LOFIBOT_AGENT_CLI_COMMAND: undefined, LOFIBOT_WORKER_BACKEND: undefined })
  const runtime = t.make()
  await runtime.submitInboxTrigger(direct('discover', '帮我写今天的收盘日报'), 30_000)
  await runtime.routingSettled()
  await runtime.jobsSettled()
  expect(t.calls()).toHaveLength(1)
  expect(runtime.store.getDoc('worker_config', 'local_cli')).toEqual({ kind: 'claude' })
  expect(t.resultReplies(runtime)).toHaveLength(1)
  expect(t.workerCalls).toEqual([])
}, 60_000)

it('falls back to the built-in Worker when the configured CLI is not installed', async () => {
  const t = setup('ok', { LOFIBOT_AGENT_CLI_COMMAND: '/nonexistent/claude' })
  const runtime = t.make()
  await runtime.submitInboxTrigger(direct('m1', '帮我写今天的收盘日报'), 30_000)
  await vi.waitFor(() => expect(t.workerCalls.length).toBeGreaterThan(0), { timeout: 15_000 })
  expect(runtime.log.text()).toContain('not found on PATH; using the built-in Worker')
  expect(t.calls()).toHaveLength(0)
}, 60_000)

it('forces the built-in Worker with LOFIBOT_WORKER_BACKEND=builtin even when a CLI is configured', async () => {
  const t = setup('ok', { LOFIBOT_WORKER_BACKEND: 'builtin' })
  const runtime = t.make()
  await runtime.submitInboxTrigger(direct('m1', '帮我写今天的收盘日报'), 30_000)
  await vi.waitFor(() => expect(t.workerCalls.length).toBeGreaterThan(0), { timeout: 15_000 })
  expect(t.calls()).toHaveLength(0)
}, 60_000)

it('parses the market outcome marker only from the last lines of a final message', () => {
  expect(parseMarketMarker('报告正文\nLOFIBOT_MARKET: report 2026-12-09')).toEqual({ body: '报告正文', outcome: 'report', date: '2026-12-09' })
  expect(parseMarketMarker('无需播报\nLOFIBOT_MARKET: none\n')).toMatchObject({ body: '无需播报', outcome: 'none' })
  expect(parseMarketMarker('数据源失败\nlofibot_market: source-failure')).toMatchObject({ outcome: 'source-failure' })
  expect(parseMarketMarker('没有标记的正文')).toEqual({ body: '没有标记的正文' })
  expect(parseMarketMarker('LOFIBOT_MARKET: report 2026-12-09\n后面又写了很多\n行\n行\n行')).toEqual({ body: 'LOFIBOT_MARKET: report 2026-12-09\n后面又写了很多\n行\n行\n行' })
  expect(parseMarketMarker('正文\nLOFIBOT_MARKET: report 2026-13-99x')).toEqual({ body: '正文\nLOFIBOT_MARKET: report 2026-13-99x' })
})

// Direct tests of the launch/report state machine. A stub registry removes the report gate's own
// idempotency, so these fail if the host-side guards (reported marker, no-rerun rule) are removed.
import { Store } from '../src/store/sqlite.ts'
import { CliWorkers } from '../src/harness/cli-worker.ts'
import type { ToolRegistry } from '../src/harness/tools.ts'

function direct_setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lofibot-cli-unit-'))
  roots.push(root)
  const dir = path.join(root, 'fake'); fs.mkdirSync(dir)
  const claude = path.join(dir, 'claude'); fs.writeFileSync(claude, FAKE, { mode: 0o755 })
  const store = new Store(path.join(root, 'state'))
  const reports: Array<{ args: Record<string, unknown>; ctx: Record<string, unknown>; id: string }> = []
  const tools = { invoke: async (call: { id: string; args: Record<string, unknown> }, ctx: Record<string, unknown>) => { reports.push({ args: call.args, ctx, id: call.id }); return { verdict: 'deliver' } } } as unknown as ToolRegistry
  const runner = new AgentCliRunner({ dir: path.join(root, 'sessions'), env: { PATH: process.env.PATH, HOME: root, FAKE_DIR: dir, FAKE_MODE: 'ok' } })
  const worker = new CliWorkers({
    runner, config: { kind: 'claude', command: claude, env: ['FAKE_DIR', 'FAKE_MODE'] }, workspace: id => path.join(root, 'ws', id),
    store, tools, redact: text => text, log: () => undefined, assignmentStarted: () => undefined, assignmentPlaced: () => undefined,
  })
  const ticket = (assignmentId: string): Ticket => ({
    id: 'ticket_u1', title: '收盘日报', brief: '生成收盘日报', mandate: { strength: 'explicit', policyVersion: 'p', scope: 's', actor: { source: 'cli', id: 'you' }, basis: 'addressed' },
    threadKeys: ['cli:local'], channels: [{ source: 'cli', thread: 'local' }], inputs: [], speculative: false, originTriggerId: 'trg_u1', createdAt: new Date().toISOString(),
    assignments: [{ id: assignmentId, state: 'running', speculative: false }],
  } as unknown as Ticket)
  const calls = () => (fs.existsSync(path.join(dir, 'calls.jsonl')) ? fs.readFileSync(path.join(dir, 'calls.jsonl'), 'utf8').trim().split('\n').length : 0)
  const save = (value: Ticket) => store.putDoc('ticket', value.id, value)
  /** Another LofiBot process on the same state, with its own tool registry. */
  const another = (invoke: (call: { id: string; args: Record<string, unknown> }, ctx: Record<string, unknown>) => Promise<unknown>) => new CliWorkers({
    runner: new AgentCliRunner({ dir: path.join(root, 'sessions'), env: { PATH: process.env.PATH, HOME: root, FAKE_DIR: dir, FAKE_MODE: 'ok' } }),
    config: { kind: 'claude', command: claude, env: ['FAKE_DIR', 'FAKE_MODE'] }, workspace: id => path.join(root, 'ws', id),
    store, tools: { invoke } as unknown as ToolRegistry, redact: text => text, log: () => undefined, assignmentStarted: () => undefined, assignmentPlaced: () => undefined,
  })
  return { store, runner, worker, another, reports, calls, ticket, save, close: () => { runner.detach(); store.close() } }
}

it('reports a finished-but-unreported turn on relaunch and never runs it again (restart-recovery replacement assignment)', async () => {
  const u = direct_setup()
  try {
    u.save(u.ticket('asg_1'))
    // The first process dies before the report lands (modelled as a failing report: no marker is written).
    let attempts = 0
    const dying = u.another(async () => { attempts += 1; throw new Error('process died') })
    dying.launch(u.ticket('asg_1'))
    await vi.waitFor(() => expect(attempts).toBe(1), { timeout: 5000 })
    expect(u.reports).toHaveLength(0)
    // Restart recovery ends the interrupted assignment and relaunches a REPLACEMENT in a new process.
    u.save(u.ticket('asg_2'))
    const restarted = u.another(async (call, ctx) => { u.reports.push({ args: call.args, ctx, id: call.id }); return {} })
    restarted.launch(u.ticket('asg_2'))
    await vi.waitFor(() => expect(u.reports).toHaveLength(1), { timeout: 5000 })
    expect(u.calls()).toBe(1) // the CLI ran once
    expect(u.reports[0]!.args).toMatchObject({ kind: 'ready', deliver: true, text: 'Final report for 收盘日报' })
    expect(u.reports[0]!.ctx).toMatchObject({ role: 'worker', ticketId: 'ticket_u1', assignmentId: 'asg_2' })
    expect(u.reports[0]!.id).toBe('cli-report-ticket_u1-1')
  } finally { u.close() }
})

it('does not report the same turn twice across recover() and a later relaunch', async () => {
  const u = direct_setup()
  try {
    u.save(u.ticket('asg_1'))
    u.worker.launch(u.ticket('asg_1'))
    await vi.waitFor(() => expect(u.reports).toHaveLength(1), { timeout: 5000 })
    await sleep(200)
    u.worker.recover()
    u.worker.recover()
    await sleep(400)
    expect(u.reports).toHaveLength(1)
  } finally { u.close() }
})

it('runs a new turn in the same session for a genuine retry of a turn that was already reported', async () => {
  const u = direct_setup()
  try {
    u.save(u.ticket('asg_1'))
    u.worker.launch(u.ticket('asg_1'))
    await vi.waitFor(() => expect(u.reports).toHaveLength(1), { timeout: 5000 })
    await sleep(200)
    u.save(u.ticket('asg_2')) // `lofibot retry`: a new assignment after the first was reported
    u.worker.launch(u.ticket('asg_2'))
    await vi.waitFor(() => expect(u.reports).toHaveLength(2), { timeout: 5000 })
    expect(u.calls()).toBe(2)
    expect(u.runner.info('ticket_u1')).toMatchObject({ turns: 2, state: 'completed' })
    expect(u.reports[1]!.id).toBe('cli-report-ticket_u1-2')
  } finally { u.close() }
})

it('reports a failed CLI turn as a failure with the real reason and how to take the session over', async () => {
  const u = direct_setup()
  try {
    // A CLI that is not logged in: exit 0 with is_error (the shape captured from claude 2.1.325).
    const broken = path.join(path.dirname(path.dirname(u.runner['options' as never]?.['dir' as never] ?? '')), 'x')
    void broken
    const failing = '#!/usr/bin/env node\nrequire("fs").readFileSync(0)\nconsole.log(JSON.stringify({type:"system",subtype:"init",session_id:process.argv[process.argv.indexOf("--session-id")+1]}))\nconsole.log(JSON.stringify({type:"result",subtype:"success",is_error:true,result:"Not logged in · Please run /login"}))\n'
    const file = path.join(roots.at(-1)!, 'fake', 'claude-failing'); fs.writeFileSync(file, failing, { mode: 0o755 })
    const worker = new CliWorkers({
      runner: u.runner, config: { kind: 'claude', command: file }, workspace: id => path.join(roots.at(-1)!, 'ws2', id),
      store: u.store, tools: { invoke: async (call: { id: string; args: Record<string, unknown> }, ctx: Record<string, unknown>) => { u.reports.push({ args: call.args, ctx, id: call.id }); return {} } } as unknown as ToolRegistry,
      redact: text => text, log: () => undefined, assignmentStarted: () => undefined, assignmentPlaced: () => undefined,
    })
    u.save(u.ticket('asg_1'))
    worker.launch(u.ticket('asg_1'))
    await vi.waitFor(() => expect(u.reports).toHaveLength(1), { timeout: 5000 })
    expect(u.reports[0]!.args).toMatchObject({ kind: 'failed', deliver: true })
    expect(String(u.reports[0]!.args.text)).toContain('Not logged in')
    expect(String(u.reports[0]!.args.text)).toContain('lofibot agent open ticket_u1')
  } finally { u.close() }
})

// ---- Agent CLI steps in the trace: structure the panel reads --------------------------------
import { InMemorySpanExporter } from '@opentelemetry/sdk-trace'
import { createAgentTracing } from '../src/harness/tracing.ts'
import { LocalTraceReader } from '../src/trace-viewer/local-reader.ts'

// An opencode-shaped fake: usage arrives on every step_finish, and only reason=stop ends the turn.
const FAKE_OPENCODE = `#!/usr/bin/env node
const out = o => console.log(JSON.stringify(o)); const sid = 'ses_fake1'
require('fs').readFileSync(0)
out({ type: 'step_start', sessionID: sid, part: { type: 'step-start' } })
out({ type: 'tool_use', sessionID: sid, part: { type: 'tool', tool: 'bash', state: { status: 'completed', input: { command: 'ls' }, output: 'a.txt', metadata: { exit: 0 } } } })
out({ type: 'step_finish', sessionID: sid, part: { reason: 'tool-calls', tokens: { input: 100, output: 10 } } })
out({ type: 'step_start', sessionID: sid, part: { type: 'step-start' } })
out({ type: 'tool_use', sessionID: sid, part: { type: 'tool', tool: 'read', state: { status: 'completed', input: { path: 'a.txt' }, output: 'x', metadata: {} } } })
out({ type: 'step_finish', sessionID: sid, part: { reason: 'tool-calls', tokens: { input: 200, output: 20 } } })
out({ type: 'text', sessionID: sid, part: { type: 'text', text: 'opencode done' } })
out({ type: 'step_finish', sessionID: sid, part: { reason: 'stop', tokens: { input: 30, output: 5 } } })
`
function traced_setup(mode: 'ok' | 'hold' | 'fail', kind: 'claude' | 'opencode' = 'claude') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lofibot-cli-trace-')); roots.push(root)
  const dir = path.join(root, 'fake'); fs.mkdirSync(dir)
  const claude = path.join(dir, kind)
  const failing = '#!/usr/bin/env node\nrequire("fs").readFileSync(0)\nconsole.log(JSON.stringify({type:"system",subtype:"init",session_id:process.argv[process.argv.indexOf("--session-id")+1]}))\nconsole.log(JSON.stringify({type:"result",subtype:"success",is_error:true,result:"Not logged in · Please run /login"}))\n'
  fs.writeFileSync(claude, kind === 'opencode' ? FAKE_OPENCODE : mode === 'fail' ? failing : FAKE, { mode: 0o755 })
  const rawDir = path.join(root, 'traces')
  const tracer = createAgentTracing({ LOFIBOT_TRACE_ENABLED: '1' }, String, new InMemorySpanExporter(), { rawDir })!
  const store = new Store(path.join(root, 'state'))
  const reports: string[] = []
  const tools = { invoke: async (call: { id: string }) => { reports.push(call.id); return {} } } as unknown as ToolRegistry
  const env = { PATH: process.env.PATH, HOME: root, FAKE_DIR: dir, FAKE_MODE: mode }
  const runner = new AgentCliRunner({ dir: path.join(root, 'sessions'), env })
  const make = () => new CliWorkers({
    runner, config: { kind, command: claude, env: ['FAKE_DIR', 'FAKE_MODE'] }, workspace: id => path.join(root, 'ws', id),
    store, tools, tracing: tracer, redact: text => text, log: () => undefined, assignmentStarted: () => undefined, assignmentPlaced: () => undefined,
  })
  const ticket = {
    id: 'ticket_t1', title: '写日报', brief: '写日报', mandate: { strength: 'explicit', policyVersion: 'p', scope: 's', actor: { source: 'cli', id: 'you' }, basis: 'addressed' },
    threadKeys: ['cli:local'], channels: [{ source: 'cli', thread: 'local' }], inputs: [], speculative: false, originTriggerId: 'trg_t1', createdAt: new Date().toISOString(),
    assignments: [{ id: 'asg_1', state: 'running', speculative: false }],
  } as unknown as Ticket
  store.putDoc('ticket', ticket.id, ticket)
  const spans = async () => { await tracer.flush(); const reader = new LocalTraceReader(rawDir); const traces = reader.list().traces; expect(traces).toHaveLength(1); return reader.detail(traces[0]!.id)! }
  return { dir, tracer, store, runner, make, ticket, reports, spans, close: async () => { runner.detach(); await tracer.shutdown(); store.close() }, release: () => fs.writeFileSync(path.join(dir, 'release'), '1') }
}

it('records one Agent CLI turn span with every step nested under it, tool calls paired with results, and exact token usage', async () => {
  const t = traced_setup('ok')
  try {
    await t.tracer.run('ticket.exec', 'CHAIN', {}, {}, async () => { t.make().launch(t.ticket) })
    await vi.waitFor(() => expect(t.reports).toHaveLength(1), { timeout: 8000 })
    const detail = await t.spans()
    const byId = new Map(detail.spans.map(span => [span.id, span]))
    const turn = detail.spans.find(span => span.name === 'agent.cli.turn')!
    expect(turn).toMatchObject({ label: 'Agent CLI · claude · 第 1 轮', category: 'agent', status: 'OK' })
    expect(byId.get(turn.parentId!)?.name).toBe('ticket.exec') // hangs where the Worker was launched
    const children = detail.spans.filter(span => span.parentId === turn.id)
    expect(children.map(span => span.label)).toEqual(['Agent 会话已建立', 'Agent 回复', '工具 · Bash（claude）', 'Agent 本轮结束'])
    const bash = children.find(span => span.toolName === 'Bash')!
    expect(bash.input).toEqual({ command: 'ls' })
    expect(bash.output).toBe('notes.txt')
    // Tokens are on exactly one span per report, so a plain sum is exact.
    const sum = (key: string) => children.reduce((total, span) => total + (typeof span.attributes[key] === 'number' ? span.attributes[key] as number : 0), 0)
    expect([sum('llm.token_count.prompt'), sum('llm.token_count.completion')]).toEqual([11, 4])
    expect(detail.trace.models).toContain('claude（CLI）')
    // The gated report is the LofiBot Worker's own action: not labelled as the CLI's and not nested under the finished turn.
    const report = detail.spans.find(span => span.toolName === 'report_to_router')
    expect(report?.label).toBe('工具 · report_to_router')
    expect(report?.parentId).not.toBe(turn.id)
  } finally { await t.close() }
})

it('marks a failed Agent CLI turn ERROR with the real reason so the panel points at it', async () => {
  const t = traced_setup('fail')
  try {
    await t.tracer.run('ticket.exec', 'CHAIN', {}, {}, async () => { t.make().launch(t.ticket) })
    await vi.waitFor(() => expect(t.reports).toHaveLength(1), { timeout: 8000 })
    const detail = await t.spans()
    const turn = detail.spans.find(span => span.name === 'agent.cli.turn')!
    expect(turn.status).toBe('ERROR')
    expect(detail.trace.errorReason).toContain('Not logged in')
    const result = detail.spans.find(span => span.name === 'agent.cli.result')!
    expect(result).toMatchObject({ status: 'ERROR', label: 'Agent 本轮结束' })
  } finally { await t.close() }
})

it('does not lose or duplicate a tool call whose result arrives after a restart', async () => {
  const t = traced_setup('hold')
  try {
    await t.tracer.run('ticket.exec', 'CHAIN', {}, {}, async () => { t.make().launch(t.ticket) })
    // The CLI has printed its tool call and is waiting; this process "dies" after mirroring it.
    await vi.waitFor(() => expect(t.runner.events('ticket_t1').some(event => event.type === 'tool_call')).toBe(true), { timeout: 8000 })
    const first = t.make()
    first.trace('ticket_t1')
    expect((await t.spans()).spans.filter(span => span.toolName === 'Bash')).toHaveLength(0) // not emitted until its result exists
    t.release()
    await vi.waitFor(() => expect(t.runner.info('ticket_t1')?.state).toBe('completed'), { timeout: 8000 })
    const second = t.make() // a new process: nothing held in memory
    second.trace('ticket_t1', true)
    second.trace('ticket_t1', true)
    const bash = (await t.spans()).spans.filter(span => span.toolName === 'Bash')
    expect(bash).toHaveLength(1)
    expect(bash[0]).toMatchObject({ input: { command: 'ls' }, output: 'notes.txt' })
  } finally { await t.close() }
})

it('records a tool call that never got a result as unanswered instead of dropping it', async () => {
  const t = traced_setup('ok')
  try {
    t.runner.start('ticket_t1', fs.mkdtempSync(path.join(roots.at(-1)!, 'cwd-')), 'x', { kind: 'claude', command: path.join(t.dir, 'claude'), env: ['FAKE_DIR', 'FAKE_MODE'] })
    await t.runner.done('ticket_t1')
    // Rewrite the log so the last tool call has no result, as after a crash mid-call.
    const file = path.join(roots.at(-1)!, 'sessions', 'ticket_t1', 'events.jsonl')
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').split('\n').filter(line => line && !line.includes('"type":"tool_result"') && JSON.parse(line).type !== 'tool_result').join('\n') + '\n')
    // No launch here, so give the mirrored steps one parent; otherwise each becomes its own trace.
    await t.tracer.run('ticket.exec', 'CHAIN', {}, {}, async () => { t.make().trace('ticket_t1', true) })
    const bash = (await t.spans()).spans.find(span => span.toolName === 'Bash')!
    expect(bash.output).toBe('（Agent 没有返回这次调用的结果）')
    expect(bash.attributes['lofibot.agent_cli_unanswered']).toBe(true)
  } finally { await t.close() }
})

it('opencode: each tool step reports its usage on one span, so the per-step usage sums exactly and nothing is counted twice', async () => {
  const t = traced_setup('ok', 'opencode')
  try {
    await t.tracer.run('ticket.exec', 'CHAIN', {}, {}, async () => { t.make().launch(t.ticket) })
    await vi.waitFor(() => expect(t.reports).toHaveLength(1), { timeout: 8000 })
    const detail = await t.spans()
    const turn = detail.spans.find(span => span.name === 'agent.cli.turn')!
    const children = detail.spans.filter(span => span.parentId === turn.id)
    expect(children.map(span => span.label)).toEqual(['工具 · bash（opencode）', 'Agent 用量', '工具 · read（opencode）', 'Agent 用量', 'Agent 回复', 'Agent 本轮结束'])
    const sum = (key: string) => children.reduce((total, span) => total + (typeof span.attributes[key] === 'number' ? span.attributes[key] as number : 0), 0)
    expect([sum('llm.token_count.prompt'), sum('llm.token_count.completion')]).toEqual([330, 35]) // 100+200+30, 10+20+5
    expect(t.runner.info('ticket_t1')?.usage).toEqual({ input: 330, output: 35 }) // the trace agrees with the session record
  } finally { await t.close() }
})

import { setLink } from '../src/core/correlation.ts'
it('tells the Agent CLI about related earlier tasks (id, title, state, matched key) and nothing from their contents', () => {
  const u = direct_setup()
  try {
    const current = u.ticket('asg_1')
    u.save(current)
    expect(u.worker.task(current, false)).not.toContain('Related earlier tasks')
    const earlier = { ...u.ticket('asg_0'), id: 'ticket_old', title: '审 PR 285', brief: 'SECRET-BRIEF-TEXT', ended: { outcome: 'ready', by: 'worker', at: '2026-12-09T00:00:00Z' } } as unknown as Ticket
    u.save(earlier)
    // A link as Ticket creation records it, with the key that matched.
    u.store.putDoc('ticket_link', 'ticket_old|ticket_u1', { a: 'ticket_u1', b: 'ticket_old', via: ['gh:lofisu/lofibot#285'], origin: 'auto', at: '2026-12-10T00:00:00Z' })
    const prompt = u.worker.task(current, false)
    expect(prompt).toContain('Related earlier tasks')
    expect(prompt).toContain('- ticket_old "审 PR 285" (ended:ready) via gh:lofisu/lofibot#285')
    expect(prompt).not.toContain('SECRET-BRIEF-TEXT') // titles and keys only, never another task's contents
    setLink(u.store, 'ticket_u1', 'ticket_old', false, '2026-12-10T01:00:00Z') // the owner removes it
    expect(u.worker.task(current, false)).not.toContain('Related earlier tasks')
  } finally { u.close() }
})

// ---- the watchdog must not kill a CLI that is working (found with a real OpenCode stock-report task) ----
const FAKE_SLOW = `#!/usr/bin/env node
const fs = require('fs'); const args = process.argv.slice(2); fs.readFileSync(0)
const at = args.indexOf('--resume') >= 0 ? args.indexOf('--resume') : args.indexOf('--session-id'); const sid = args[at + 1]
const out = o => console.log(JSON.stringify(o)); const sleep = ms => new Promise(r => setTimeout(r, ms))
;(async () => {
  out({ type: 'system', subtype: 'init', session_id: sid })
  // Keeps producing output every 300ms for ~9s: far longer than the 6s stuck limit used below, yet each gap is
  // a twentieth of it, so a loaded machine has to stall the process for seconds before it looks silent.
  for (let i = 0; i < 30; i++) { await sleep(300); out({ type: 'assistant', message: { content: [{ type: 'text', text: 'step ' + i }] } }) }
  if (process.env.FAKE_SILENT === '1') await sleep(30000)
  out({ type: 'result', subtype: 'success', is_error: false, result: 'Final report: slow task', session_id: sid, usage: { input_tokens: 1, output_tokens: 1 } })
})()
`
function slow(silent: boolean) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lofibot-cli-slow-')); roots.push(root)
  const dir = path.join(root, 'fake'); fs.mkdirSync(dir)
  fs.writeFileSync(path.join(dir, 'claude'), FAKE_SLOW, { mode: 0o755 })
  const home = tempHome()
  const model = new ScriptedModel(request => {
    if (request.role !== 'router') return { text: 'noop' }
    const prompt = lastPrompt(request)
    const replied = request.messages.slice(request.messages.map(m => m.role).lastIndexOf('user') + 1).some(m => m.role === 'tool')
    if (!prompt.startsWith('CONVERSATION_INBOUND') || replied) return { text: 'done' }
    const thread = 'im:feishu:oc_p2p'
    return { toolCalls: [{ id: 'd', name: 'dispatch_work', args: { triggerId: field(prompt, 'triggerId'), conversationTicketId: field(prompt, 'conversationTicketId'), title: '慢任务', scope: '慢任务', thread } }] }
  })
  const runtime = freshRuntime({ home, model, allowMockModel: true, batchWindowMs: 0, jobDelayMs: 0, stuckMs: 6_000, watchdogIntervalMs: 500,
    env: { ...process.env, LOFIBOT_ALLOW_MOCK_FIXTURE: '1', LOFIBOT_ACTOR_ALLOWLIST: 'ou_user', LOFIBOT_AGENT_CLI: 'claude',
      LOFIBOT_AGENT_CLI_COMMAND: path.join(dir, 'claude'), LOFIBOT_AGENT_CLI_ENV: 'FAKE_SILENT', FAKE_SILENT: silent ? '1' : '0' } })
  runtime.start({ inbox: true, assessPending: false })
  runtimes.push(runtime)
  return runtime
}
const work = (runtime: Runtime) => runtime.store.listDocs<Ticket>('ticket').find(ticket => ticket.assignments.length && !ticket.conversation)

it('a CLI that keeps working past the watchdog limit is not failed and its result is delivered', async () => {
  const runtime = slow(false)
  await runtime.submitInboxTrigger(direct('m1', '帮我做个慢任务'), 30_000)
  await vi.waitFor(() => expect(runtime.store.listReplies().some(reply => reply.text.includes('Final report: slow task'))).toBe(true), { timeout: 45_000 })
  const ticket = work(runtime)!
  expect(ticket.assignments.at(-1)?.report?.kind).not.toBe('failed')
  expect(runtime.log.text()).not.toContain('[watchdog] nudge session=worker_' + ticket.id)
}, 60_000)

it('a CLI that goes silent is still failed by the watchdog and the owner is told', async () => {
  const runtime = slow(true)
  await runtime.submitInboxTrigger(direct('m1', '帮我做个会卡住的任务'), 30_000)
  await vi.waitFor(() => expect(work(runtime)?.assignments.at(-1)?.report?.kind).toBe('failed'), { timeout: 60_000 })
}, 90_000)
