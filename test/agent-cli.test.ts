import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AgentCliRunner, agentCliArgs, parseAgentCliLine, type AgentCliConfig, type AgentCliEvent } from '../src/env/agent-cli.ts'

// The fakes emit the event shapes captured from claude 2.1.325 and codex-cli 0.164.0.
const FAKE_CLAUDE = `#!/usr/bin/env node
const fs = require('fs')
const args = process.argv.slice(2)
const mode = process.env.FAKE_MODE || 'ok'
const stdin = fs.readFileSync(0, 'utf8')
fs.appendFileSync('calls.jsonl', JSON.stringify({ args, stdin, pid: process.pid, secret: process.env.SECRET_TOKEN ?? null, leaked: process.env.LEAK_ME ?? null, xdg: process.env.XDG_DATA_HOME ?? null }) + '\\n')
const at = args.indexOf('--resume') >= 0 ? args.indexOf('--resume') : args.indexOf('--session-id')
const sid = args[at + 1]
const out = o => console.log(JSON.stringify(o))
const sleep = ms => new Promise(r => setTimeout(r, ms))
;(async () => {
  out({ type: 'system', subtype: 'init', session_id: sid, cwd: process.cwd(), tools: ['Bash'] })
  if (mode === 'gated') while (!fs.existsSync('release-init')) await sleep(10)
  if (mode === 'hang') { process.on('SIGTERM', () => process.exit(143)); setInterval(() => {}, 1000); return }
  if (mode === 'slow') await sleep(500)
  out({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'working' }, { type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'ls' } }] } })
  if (mode === 'slow') await sleep(500)
  out({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'a.txt', is_error: false }] } })
  if (mode === 'crash') { console.error('boom: cannot reach model'); process.exit(3) }
  if (mode === 'autherr') { out({ type: 'result', subtype: 'success', is_error: true, result: 'Not logged in · Please run /login', session_id: sid, total_cost_usd: 0, usage: { input_tokens: 0, output_tokens: 0 } }); return }
  out({ type: 'result', subtype: 'success', is_error: false, result: 'done: ' + stdin.slice(0, 40), session_id: sid, total_cost_usd: 0.01, usage: { input_tokens: 10, output_tokens: 5 } })
})()
`
const FAKE_CODEX = `#!/usr/bin/env node
const fs = require('fs')
const args = process.argv.slice(2)
const mode = process.env.FAKE_MODE || 'ok'
const stdin = fs.readFileSync(0, 'utf8')
fs.appendFileSync('calls.jsonl', JSON.stringify({ args, stdin, cwd: process.cwd() }) + '\\n')
const resume = args[1] === 'resume' ? args[2] : undefined
const out = o => console.log(JSON.stringify(o))
out({ type: 'thread.started', thread_id: resume || '01a260b3-74d8-7bc2-8b4e-c889eacd40c0' })
out({ type: 'turn.started' })
if (mode === 'reconnect') out({ type: 'error', message: 'Reconnecting... 2/5 (unexpected status 401 Unauthorized)' })
if (mode === 'failed') { out({ type: 'turn.failed', error: { message: 'model unavailable' } }); process.exit(1) }
out({ type: 'item.completed', item: { id: 'i1', type: 'command_execution', command: 'ls', aggregated_output: 'a.txt', exit_code: 0 } })
out({ type: 'item.completed', item: { id: 'i2', type: 'agent_message', text: 'codex done: ' + stdin.slice(0, 40) } })
out({ type: 'turn.completed', usage: { input_tokens: 20, output_tokens: 7 } })
`

const roots: string[] = []
const runners: AgentCliRunner[] = []
afterEach(() => {
  for (const runner of runners.splice(0)) { runner.detach(); for (const info of runner.list()) if (info.state === 'running') runner.cancel(info.key) }
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true })
})

function setup(env: Record<string, string> = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lofibot-agent-cli-'))
  roots.push(root)
  const bin = path.join(root, 'bin'); fs.mkdirSync(bin)
  for (const [name, body] of [['claude', FAKE_CLAUDE], ['codex', FAKE_CODEX]] as const) fs.writeFileSync(path.join(bin, name), body, { mode: 0o755 })
  const work = path.join(root, 'work'); fs.mkdirSync(work)
  const events: AgentCliEvent[] = []
  const ended: string[] = []
  const make = () => {
    const runner = new AgentCliRunner({
      dir: path.join(root, 'sessions'), env: { PATH: process.env.PATH, HOME: root, SECRET_TOKEN: 's3cret', LEAK_ME: 'no', ...env },
      onEvent: (_key, event) => events.push(event), onTurnEnd: info => ended.push(`${info.key}:${info.state}`),
    })
    runners.push(runner)
    return runner
  }
  const cfg = (kind: 'claude' | 'codex', extra: Partial<AgentCliConfig> = {}): AgentCliConfig => ({ kind, command: path.join(bin, kind), env: ['SECRET_TOKEN', 'FAKE_MODE'], ...extra })
  const calls = () => fs.readFileSync(path.join(work, 'calls.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line) as { args: string[]; stdin: string; pid: number; secret: string | null; leaked: string | null; xdg: string | null })
  return { root, work, make, cfg, events, ended, calls }
}

describe('argv and stream parsing', () => {
  it('builds headless argv without the task and resumes by the stored session id', () => {
    const id = '11111111-2222-4333-8444-555555555555'
    expect(agentCliArgs({ kind: 'claude' }, undefined, id)).toEqual(['-p', '--output-format', 'stream-json', '--verbose', '--permission-mode', 'acceptEdits', '--session-id', id])
    expect(agentCliArgs({ kind: 'claude', model: 'm', permissionMode: 'plan' }, id)).toEqual(['-p', '--output-format', 'stream-json', '--verbose', '--permission-mode', 'plan', '--model', 'm', '--resume', id])
    expect(agentCliArgs({ kind: 'codex' })).toEqual(['exec', '--json', '--skip-git-repo-check', '-c', 'sandbox_mode="workspace-write"', '-'])
    // `codex exec resume` accepts neither -s nor -C, so resume must not pass them.
    const resumed = agentCliArgs({ kind: 'codex', sandbox: 'read-only' }, id)
    expect(resumed.slice(0, 3)).toEqual(['exec', 'resume', id])
    expect(resumed).not.toContain('-s'); expect(resumed).not.toContain('-C')
    expect(resumed).toContain('sandbox_mode="read-only"')
  })

  it('normalizes captured claude and codex events and never drops unknown lines', () => {
    const claudeErr = parseAgentCliLine('claude', JSON.stringify({ type: 'result', subtype: 'success', is_error: true, result: 'Not logged in · Please run /login', terminal_reason: 'api_error' }))
    expect(claudeErr[0]).toMatchObject({ type: 'result', isError: true, text: 'Not logged in · Please run /login' })
    expect(parseAgentCliLine('claude', JSON.stringify({ type: 'system', subtype: 'init', session_id: 'abc' }))[0]).toMatchObject({ type: 'session', sessionId: 'abc' })
    expect(parseAgentCliLine('codex', JSON.stringify({ type: 'thread.started', thread_id: 'tid' }))[0]).toMatchObject({ type: 'session', sessionId: 'tid' })
    // Codex retries report `error` without ending the turn.
    expect(parseAgentCliLine('codex', JSON.stringify({ type: 'error', message: 'Reconnecting... 2/5' }))[0]).toMatchObject({ type: 'error' })
    expect(parseAgentCliLine('codex', JSON.stringify({ type: 'turn.failed', error: { message: 'x' } }))[0]).toMatchObject({ type: 'result', isError: true, text: 'x' })
    expect(parseAgentCliLine('codex', 'WARNING: not json')[0]).toMatchObject({ type: 'other', text: 'WARNING: not json' })
  })
})

describe('Claude Code sessions', () => {
  it('runs a turn from stdin, keeps the stream verbatim and continues the same CLI session', async () => {
    const t = setup(); const runner = t.make()
    // A leading dash and quotes would break an argv-based prompt.
    const task = `--dangerously-skip-permissions "写日报" $(touch pwned)`
    const started = runner.start('ticket_1', t.work, task, t.cfg('claude'))
    expect(started.state).toBe('running')
    const first = await runner.done('ticket_1')
    expect(first).toMatchObject({ state: 'completed', turns: 1, result: `done: ${task.slice(0, 40)}` })
    expect(first.usage).toEqual({ input: 10, output: 5 })
    const [call] = t.calls()
    expect(call.stdin).toBe(task)
    expect(call.args).not.toContain(task)
    expect(call.args).toContain('--session-id')
    expect(call.xdg).toContain(path.join(t.root, 'sessions', 'ticket_1', '.opencode', 'data'))
    expect(fs.existsSync(path.join(t.work, 'pwned'))).toBe(false)
    const events = runner.events('ticket_1')
    expect(events.map(event => event.type)).toEqual(['session', 'text', 'tool_call', 'tool_result', 'result'])
    expect(events.map(event => event.seq)).toEqual([1, 2, 3, 4, 5])
    expect(JSON.parse(events[0]!.raw)).toMatchObject({ type: 'system', subtype: 'init' })
    expect(t.events).toHaveLength(5)

    runner.continue('ticket_1', '再补一张表')
    const second = await runner.done('ticket_1')
    expect(second).toMatchObject({ state: 'completed', turns: 2 })
    const resumed = t.calls()[1]!
    expect(resumed.args).toContain('--resume'); expect(resumed.args).not.toContain('--session-id')
    expect(resumed.args[resumed.args.indexOf('--resume') + 1]).toBe(first.cliSessionId)
    expect(second.cliSessionId).toBe(first.cliSessionId)
    expect(runner.events('ticket_1', 5).every(event => event.turn === 2)).toBe(true)
    expect(t.ended).toEqual(['ticket_1:completed', 'ticket_1:completed'])
  })

  it('treats an exit-0 result with is_error as a failure (claude exits 0 when not logged in)', async () => {
    const t = setup({ FAKE_MODE: 'autherr' }); const runner = t.make()
    runner.start('s', t.work, 'task', t.cfg('claude'))
    const info = await runner.done('s')
    expect(info).toMatchObject({ state: 'failed', exitCode: 0, error: 'Not logged in · Please run /login' })
  })

  it('reports a crash without a result with its exit code and stderr', async () => {
    const t = setup({ FAKE_MODE: 'crash' }); const runner = t.make()
    runner.start('s', t.work, 'task', t.cfg('claude'))
    const info = await runner.done('s')
    expect(info.state).toBe('failed')
    expect(info.exitCode).toBe(3)
    expect(info.error).toContain('without a result')
    expect(info.error).toContain('boom: cannot reach model')
  })

  it('cancels a hung turn and kills its process', async () => {
    const t = setup({ FAKE_MODE: 'hang' }); const runner = t.make()
    runner.start('s', t.work, 'task', t.cfg('claude'))
    for (let i = 0; i < 50 && !fs.existsSync(path.join(t.work, 'calls.jsonl')); i++) await new Promise(r => setTimeout(r, 50))
    const pid = t.calls()[0]!.pid
    expect(() => process.kill(pid, 0)).not.toThrow()
    runner.cancel('s')
    const info = await runner.done('s')
    expect(info).toMatchObject({ state: 'cancelled' })
    await new Promise(r => setTimeout(r, 200))
    expect(() => process.kill(pid, 0)).toThrow()
  })

  it('fails a turn that exceeds its time limit and kills it', async () => {
    const t = setup({ FAKE_MODE: 'hang' }); const runner = t.make()
    runner.start('s', t.work, 'task', t.cfg('claude', { timeoutMs: 600 }))
    const info = await runner.done('s')
    expect(info.state).toBe('failed')
    expect(info.error).toContain('timed out')
  })

  it('re-attaches after the controlling process restarts and does not duplicate events', async () => {
    const t = setup({ FAKE_MODE: 'slow' }); const first = t.make()
    first.start('s', t.work, 'task', t.cfg('claude'))
    await new Promise(r => setTimeout(r, 250))
    first.detach() // the LofiBot process goes away; the CLI keeps running
    const second = t.make()
    expect(second.recover().map(info => info.key)).toEqual(['s'])
    const info = await second.done('s')
    expect(info.state).toBe('completed')
    const events = second.events('s')
    expect(events.map(event => event.seq)).toEqual(events.map((_, index) => index + 1))
    expect(events.filter(event => event.type === 'result')).toHaveLength(1)
  })

  it('passes only the base environment plus names the owner opted into', async () => {
    const t = setup(); const runner = t.make()
    runner.start('s', t.work, 'task', t.cfg('claude'))
    await runner.done('s')
    expect(t.calls()[0]).toMatchObject({ secret: 's3cret', leaked: null })
  })

  it('rejects unsafe or conflicting requests', async () => {
    const t = setup({ FAKE_MODE: 'hang' }); const runner = t.make()
    expect(() => runner.start('../escape', t.work, 'x', t.cfg('claude'))).toThrow('invalid agent session key')
    expect(() => runner.start('s', path.join(t.root, 'missing'), 'x', t.cfg('claude'))).toThrow('working directory does not exist')
    expect(() => runner.start('s', t.work, '   ', t.cfg('claude'))).toThrow('must not be empty')
    runner.start('s', t.work, 'x', t.cfg('claude'))
    expect(() => runner.start('s', t.work, 'x', t.cfg('claude'))).toThrow('already exists')
    expect(() => runner.continue('s', 'more')).toThrow('still running')
    expect(() => runner.continue('nope', 'more')).toThrow('unknown agent session')
  })
})

describe('Codex sessions', () => {
  it('takes the session id from thread.started, resumes with exec resume and uses the last message as the result', async () => {
    const t = setup(); const runner = t.make()
    runner.start('c1', t.work, '总结仓库', t.cfg('codex'))
    const first = await runner.done('c1')
    expect(first).toMatchObject({ state: 'completed', cliSessionId: '01a260b3-74d8-7bc2-8b4e-c889eacd40c0', result: 'codex done: 总结仓库', usage: { input: 20, output: 7 } })
    expect(runner.events('c1').map(event => event.type)).toEqual(['session', 'other', 'tool_result', 'text', 'result'])
    runner.continue('c1', '继续')
    await runner.done('c1')
    const resumed = t.calls()[1]!
    expect(resumed.args.slice(0, 3)).toEqual(['exec', 'resume', first.cliSessionId])
    expect(resumed.stdin).toBe('继续')
  })

  it('does not treat a transient reconnect error as the end of a turn, but does treat turn.failed as failure', async () => {
    const ok = setup({ FAKE_MODE: 'reconnect' }); const a = ok.make()
    a.start('c', ok.work, 'x', ok.cfg('codex'))
    expect((await a.done('c')).state).toBe('completed')
    expect(a.events('c').some(event => event.type === 'error')).toBe(true)

    const bad = setup({ FAKE_MODE: 'failed' }); const b = bad.make()
    b.start('c', bad.work, 'x', bad.cfg('codex'))
    expect(await b.done('c')).toMatchObject({ state: 'failed', error: 'model unavailable' })
  })
})

describe('sessions without a watching process', () => {
  it('settles a finished detached turn when someone later asks for its status', async () => {
    const t = setup(); const starter = t.make()
    starter.start('s', t.work, 'task', t.cfg('claude'))
    starter.detach() // the `lofibot agent start` process exits right after launching
    await new Promise(resolve => setTimeout(resolve, 800)) // the CLI finishes with nobody watching
    const reader = t.make() // a later `lofibot agent status`
    expect(reader.info('s')).toMatchObject({ state: 'completed', turns: 1, result: 'done: task' })
    expect(reader.events('s').map(event => event.type)).toEqual(['session', 'text', 'tool_call', 'tool_result', 'result'])
    expect(reader.list().map(info => info.key)).toEqual(['s'])
  })

  it('times out a hung turn even when only a later reader notices', async () => {
    const t = setup({ FAKE_MODE: 'hang' }); const starter = t.make()
    starter.start('s', t.work, 'task', t.cfg('claude', { timeoutMs: 400 }))
    starter.detach()
    await new Promise(resolve => setTimeout(resolve, 700))
    expect(t.make().info('s')).toMatchObject({ state: 'failed', error: expect.stringContaining('timed out') })
  })

  it('keeps one ordered copy of every event when two processes read the same session at once', async () => {
    const t = setup({ FAKE_MODE: 'slow' }); const watcher = t.make()
    watcher.start('s', t.work, 'task', t.cfg('claude'))
    const reader = spawn(process.execPath, ['--import', 'tsx', path.resolve('test/helpers/agent-cli-reader.ts'), path.join(t.root, 'sessions'), 's', '2500'], { stdio: ['ignore', 'pipe', 'inherit'] })
    let out = ''
    reader.stdout.on('data', chunk => { out += String(chunk) })
    const info = await watcher.done('s')
    await new Promise<void>(resolve => reader.on('exit', () => resolve()))
    expect(info.state).toBe('completed')
    expect(JSON.parse(out).state).toBe('completed')
    const events = watcher.events('s')
    expect(events.map(event => event.seq)).toEqual(events.map((_, index) => index + 1))
    expect(events.filter(event => event.type === 'result')).toHaveLength(1)
    expect(events).toHaveLength(5)
    expect(watcher.info('s')?.usage).toEqual({ input: 10, output: 5 }) // not double-counted
  })

  it('does not lose a cancel to a concurrent reader', async () => {
    const t = setup({ FAKE_MODE: 'hang' }); const runner = t.make()
    runner.start('s', t.work, 'task', t.cfg('claude'))
    const reader = spawn(process.execPath, ['--import', 'tsx', path.resolve('test/helpers/agent-cli-reader.ts'), path.join(t.root, 'sessions'), 's', '1500'], { stdio: ['ignore', 'ignore', 'inherit'] })
    await new Promise(resolve => setTimeout(resolve, 300))
    runner.cancel('s')
    expect((await runner.done('s')).state).toBe('cancelled')
    await new Promise<void>(resolve => reader.on('exit', () => resolve()))
    expect(t.make().info('s')?.state).toBe('cancelled')
  })

  it('does not append the same output twice when a second reader arrives mid-read (deterministic)', async () => {
    const t = setup()
    const dir = path.join(t.root, 'sessions')
    let other: AgentCliRunner | undefined
    let armed = false
    const env = { PATH: process.env.PATH, HOME: t.root, SECRET_TOKEN: 's3cret', FAKE_MODE: 'gated' }
    const first = new AgentCliRunner({ dir, env, beforeOffsetCommit: () => { if (armed) { armed = false; other!.info('s') } } })
    other = new AgentCliRunner({ dir, env })
    runners.push(first, other)
    first.start('s', t.work, 'task', t.cfg('claude'))
    first.detach() // only explicit info() calls advance the session, so the interleaving is exact
    const output = path.join(dir, 's', 'turn-1.out')
    await vi.waitFor(() => expect(fs.readFileSync(output, 'utf8'), fs.readFileSync(path.join(dir, 's', 'turn-1.err'), 'utf8')).toMatch(/\n$/))
    armed = true
    first.info('s') // reads the init line; the second reader arrives before the offset is committed
    expect(first.events('s').map(event => event.type)).toEqual(['session'])
    expect(armed).toBe(false)
    fs.writeFileSync(path.join(t.work, 'release-init'), '')
    const final = await (async () => { for (let i = 0; i < 60; i++) { const info = first.info('s'); if (info?.state !== 'running') return info; await new Promise(resolve => setTimeout(resolve, 50)) } })()
    expect(final?.state).toBe('completed')
    expect(first.events('s').map(event => event.seq)).toEqual([1, 2, 3, 4, 5])
    expect(first.info('s')?.usage).toEqual({ input: 10, output: 5 })
  })
})
