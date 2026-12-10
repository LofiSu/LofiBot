import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { agentCliOpenCommand, agentCliArgs, AgentCliRunner, parseAgentCliLine, resolveAgentCliCommand, type AgentCliConfig, type AgentCliKind, type AgentCliSessionInfo } from '../src/env/agent-cli.ts'

// Lines below are the real output captured from opencode 1.19.0, pi 1.4.0, Hermes 1.0.0 and
// CodeWhale 0.10.5 (see docs/AGENT_CLI.md for what was and was not verified per CLI).
const L = (value: unknown): string => JSON.stringify(value)
const OC = { sid: 'ses_d9f254278ffepEOmaGJEbETmaz' }
const opencodeLines = {
  stepStart: L({ type: 'step_start', timestamp: 1796921279000, sessionID: OC.sid, part: { id: 'prt_1', messageID: 'msg_1', sessionID: OC.sid, type: 'step-start' } }),
  tool: L({ type: 'tool_use', timestamp: 1796921280419, sessionID: OC.sid, part: { type: 'tool', tool: 'bash', callID: '4f1b520b', state: { status: 'completed', input: { command: 'echo hello-from-tool' }, output: 'hello-from-tool\n', metadata: { exit: 0 }, title: 'echo hello-from-tool' } } }),
  toolFinish: L({ type: 'step_finish', sessionID: OC.sid, part: { reason: 'tool-calls', type: 'step-finish', tokens: { total: 6586, input: 397, output: 20, reasoning: 25, cache: { write: 0, read: 6144 } }, cost: 0 } }),
  text: L({ type: 'text', sessionID: OC.sid, part: { type: 'text', text: 'done', time: { start: 1, end: 2 } } }),
  stop: L({ type: 'step_finish', sessionID: OC.sid, part: { reason: 'stop', type: 'step-finish', tokens: { total: 6598, input: 430, output: 12, reasoning: 12, cache: { write: 0, read: 6144 } }, cost: 0 } }),
  error: L({ type: 'error', timestamp: 1796921300191, sessionID: OC.sid, error: { name: 'UnknownError', data: { message: 'Unexpected server error. Check server logs for details.', ref: 'err_a1ec4be5' } } }),
}
const piLines = {
  session: (id: string) => L({ type: 'session', version: 3, id, timestamp: '2026-12-10T16:51:35.460Z', cwd: '/tmp/x' }),
  toolStart: L({ type: 'tool_execution_start', toolCallId: 'call_abc', toolName: 'bash', args: { command: 'ls -la' } }),
  toolEnd: L({ type: 'tool_execution_end', toolCallId: 'call_abc', toolName: 'bash', result: { content: [{ type: 'text', text: 'a.txt' }], details: {} }, isError: false }),
  assistantOk: L({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'all done' }], stopReason: 'stop', usage: { input: 100, output: 7, totalTokens: 107 } } }),
  assistant401: L({ type: 'message_end', message: { role: 'assistant', content: [], api: 'anthropic-messages', stopReason: 'error', usage: { input: 0, output: 0 }, errorMessage: '401 {"type":"error","error":{"type":"authentication_error"}}' } }),
  user: L({ type: 'message_end', message: { role: 'user', content: [{ type: 'text', text: 'say hi' }] } }),
  settled: L({ type: 'agent_settled', aborted: false }),
}

describe('argv per CLI (the task is never in argv)', () => {
  const sid = 'ses_abc123'
  it.each<[AgentCliKind, AgentCliConfig, string | undefined, string | undefined, string[]]>([
    ['opencode', { kind: 'opencode' }, undefined, undefined, ['run', '--format', 'json']],
    ['opencode', { kind: 'opencode', model: 'p/m', permissionMode: 'bypassPermissions' }, sid, undefined, ['run', '--format', 'json', '-m', 'p/m', '--auto', '-s', sid]],
    ['pi', { kind: 'pi' }, undefined, '22222222-3333-4444-8555-666666666666', ['-p', '--mode', 'json', '--session-id', '22222222-3333-4444-8555-666666666666']],
    ['pi', { kind: 'pi', model: 'anthropic/claude-sonnet-4-5' }, '22222222-3333-4444-8555-666666666666', undefined, ['-p', '--mode', 'json', '--session-id', '22222222-3333-4444-8555-666666666666', '--model', 'anthropic/claude-sonnet-4-5']],
    ['deepseek', { kind: 'deepseek' }, undefined, undefined, ['exec', '--output-format', 'stream-json', '--permission-mode', 'accept-edits']],
    ['deepseek', { kind: 'deepseek', permissionMode: 'full-access', model: 'deepseek-flash' }, sid, undefined, ['exec', '--output-format', 'stream-json', '--permission-mode', 'full-access', '--model', 'deepseek-flash', '--resume', sid]],
  ])('%s', (_kind, config, resumeId, newId, expected) => {
    expect(agentCliArgs(config, resumeId, newId)).toEqual(expected)
  })

  it('hermes uses the same named, create-if-missing session on every turn and yolo only when the owner opts in', () => {
    const base = ['chat', '--query-file', '-', '--format', 'stream-json', '-c', 'lofibot-1234-t1', '--create-if-missing']
    expect(agentCliArgs({ kind: 'hermes' }, undefined, undefined, 'lofibot-1234-t1')).toEqual(base)
    expect(agentCliArgs({ kind: 'hermes' }, 'local-529a', undefined, 'lofibot-1234-t1')).toEqual(base) // the name, not the id, addresses it
    expect(agentCliArgs({ kind: 'hermes', permissionMode: 'bypassPermissions', model: 'anthropic/claude-sonnet-4' }, undefined, undefined, 'n')).toEqual([...base.slice(0, 6), 'n', '--create-if-missing', '--yolo', '-m', 'anthropic/claude-sonnet-4'])
    expect(agentCliArgs({ kind: 'hermes', permissionMode: 'acceptEdits' }, undefined, undefined, 'n')).not.toContain('--yolo')
  })
})

describe('parsing real captured events', () => {
  it('opencode: tool steps continue the turn, only reason=stop ends it, usage is per step, session id rides on every event', () => {
    expect(parseAgentCliLine('opencode', opencodeLines.stepStart)).toEqual([{ type: 'other', sessionId: OC.sid }])
    expect(parseAgentCliLine('opencode', opencodeLines.tool)).toEqual([
      { type: 'tool_call', tool: 'bash', input: { command: 'echo hello-from-tool' }, sessionId: OC.sid },
      { type: 'tool_result', tool: 'bash', output: 'hello-from-tool\n', isError: false },
    ])
    expect(parseAgentCliLine('opencode', opencodeLines.toolFinish)).toEqual([{ type: 'other', sessionId: OC.sid, usage: { input: 397, output: 20 } }])
    expect(parseAgentCliLine('opencode', opencodeLines.text)).toEqual([{ type: 'text', text: 'done', sessionId: OC.sid }])
    expect(parseAgentCliLine('opencode', opencodeLines.stop)[0]).toMatchObject({ type: 'result', isError: false, usage: { input: 430, output: 12 } })
    expect(parseAgentCliLine('opencode', opencodeLines.error)[0]).toMatchObject({ type: 'result', isError: true, text: 'UnknownError: Unexpected server error. Check server logs for details.' })
    expect(parseAgentCliLine('opencode', L({ type: 'tool_use', sessionID: OC.sid, part: { type: 'tool', tool: 'read', state: { status: 'error', input: { path: 'x' }, error: 'ENOENT' } } }))[1]).toMatchObject({ type: 'tool_result', isError: true, output: 'ENOENT' })
  })

  it('pi: a 401 is a failed assistant message (the process exits 0), success carries text and tool events carry results', () => {
    expect(parseAgentCliLine('pi', piLines.session('abc'))).toEqual([{ type: 'session', sessionId: 'abc' }])
    expect(parseAgentCliLine('pi', piLines.toolStart)).toEqual([{ type: 'tool_call', tool: 'bash', input: { command: 'ls -la' } }])
    expect(parseAgentCliLine('pi', piLines.toolEnd)).toEqual([{ type: 'tool_result', tool: 'bash', output: 'a.txt', isError: false }])
    expect(parseAgentCliLine('pi', piLines.assistantOk)).toEqual([{ type: 'text', text: 'all done', usage: { input: 100, output: 7 } }])
    expect(parseAgentCliLine('pi', piLines.assistant401)[0]).toMatchObject({ type: 'text', isError: true, text: expect.stringContaining('401') })
    expect(parseAgentCliLine('pi', piLines.user)).toEqual([{ type: 'other' }])
    expect(parseAgentCliLine('pi', piLines.settled)).toEqual([{ type: 'result', text: '', isError: false }])
    expect(parseAgentCliLine('pi', L({ type: 'agent_settled', aborted: true }))[0]).toMatchObject({ isError: true })
  })

  it('hermes: init then a result with exit_code and tokens', () => {
    expect(parseAgentCliLine('hermes', L({ type: 'system', subtype: 'init', model: 'm', session_id: '', timestamp: 1 }))).toEqual([{ type: 'session', sessionId: undefined }])
    const failed = parseAgentCliLine('hermes', L({ type: 'result', session_id: 'local-529a', exit_code: 1, text: "Anthropic rejected your sign-in, so the model can't be reached.", tokens: { input: 0, output: 0, total: 0 } }))
    expect(failed[0]).toMatchObject({ type: 'result', isError: true, sessionId: 'local-529a', text: expect.stringContaining('rejected') })
    expect(parseAgentCliLine('hermes', L({ type: 'result', session_id: 's', exit_code: 0, text: 'ok', tokens: { input: 5, output: 2 } }))[0]).toMatchObject({ isError: false, usage: { input: 5, output: 2 } })
  })

  it('codewhale: the receipt carries the session id, the terminal metadata decides failure, the error text is kept', () => {
    expect(parseAgentCliLine('deepseek', L({ type: 'provider_request_receipt', receipt: { session_id: 'da3e2480-371e-41e5-adcf-07d91a2b4378', turn_id: 't' } }))).toEqual([{ type: 'other', sessionId: 'da3e2480-371e-41e5-adcf-07d91a2b4378' }])
    expect(parseAgentCliLine('deepseek', L({ type: 'error', error: 'Responses API request failed: Authentication failed' }))).toEqual([{ type: 'error', text: 'Responses API request failed: Authentication failed' }])
    expect(parseAgentCliLine('deepseek', L({ type: 'metadata', meta: { receipt_kind: 'terminal', stop_reason: 'failed' } }))[0]).toMatchObject({ type: 'result', isError: true })
    expect(parseAgentCliLine('deepseek', L({ type: 'metadata', meta: { receipt_kind: 'provider' } }))).toEqual([{ type: 'other' }])
    expect(parseAgentCliLine('deepseek', L({ type: 'done', schema_version: 1, schema: 'codewhale.exec-stream' }))).toEqual([{ type: 'other' }])
  })
})

describe('open command per CLI', () => {
  const info = (kind: AgentCliKind, extra: Partial<AgentCliSessionInfo>): AgentCliSessionInfo => ({ key: 'k', kind, cwd: '/w', state: 'completed', turns: 1, startedAt: '', updatedAt: '', ...extra })
  it.each<[AgentCliKind, Partial<AgentCliSessionInfo>, string]>([
    ['claude', { cliSessionId: 'abc' }, 'claude --resume abc'],
    ['codex', { cliSessionId: 'abc' }, 'codex resume abc'],
    ['opencode', { cliSessionId: 'ses_1' }, 'opencode -s ses_1'],
    ['pi', { cliSessionId: 'abc' }, 'pi --session abc'],
    ['deepseek', { cliSessionId: 'abc' }, 'codewhale resume abc'],
    ['hermes', { cliSessionId: 'local-1' }, 'hermes --resume local-1'],
    ['hermes', { cliSessionName: 'lofibot-1-k' }, 'hermes --resume lofibot-1-k'],
  ])('%s', (kind, extra, expected) => { expect(agentCliOpenCommand(info(kind, extra))).toBe(expected) })
})

// ---- end to end with fake executables that print the captured shapes ------------------------
const FAKE = `#!/usr/bin/env node
const fs = require('fs')
const args = process.argv.slice(2)
const stdin = fs.readFileSync(0, 'utf8')
const mode = process.env.FAKE_MODE || 'ok'
const kind = process.env.FAKE_KIND
fs.appendFileSync(process.env.FAKE_DIR + '/calls.jsonl', JSON.stringify({ kind, args, stdin }) + '\\n')
const out = o => console.log(JSON.stringify(o))
const flag = name => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined }
if (kind === 'opencode') {
  const sid = flag('-s') || 'ses_fake' + Math.random().toString(36).slice(2, 10)
  out({ type: 'step_start', sessionID: sid, part: { type: 'step-start' } })
  if (mode === 'error') { out({ type: 'error', sessionID: sid, error: { name: 'UnknownError', data: { message: 'boom' } } }); process.exit(1) }
  out({ type: 'tool_use', sessionID: sid, part: { type: 'tool', tool: 'bash', state: { status: 'completed', input: { command: 'ls' }, output: 'a.txt', metadata: { exit: 0 } } } })
  out({ type: 'step_finish', sessionID: sid, part: { reason: 'tool-calls', tokens: { input: 10, output: 2 } } })
  out({ type: 'step_start', sessionID: sid, part: { type: 'step-start' } })
  out({ type: 'text', sessionID: sid, part: { type: 'text', text: 'opencode final: ' + stdin.trim() } })
  out({ type: 'step_finish', sessionID: sid, part: { reason: 'stop', tokens: { input: 20, output: 3 } } })
} else if (kind === 'pi') {
  const sid = flag('--session-id')
  out({ type: 'session', version: 3, id: sid, cwd: process.cwd() })
  out({ type: 'agent_start' })
  out({ type: 'message_end', message: { role: 'user', content: [{ type: 'text', text: stdin }] } })
  if (mode === 'error') {
    out({ type: 'message_end', message: { role: 'assistant', content: [], stopReason: 'error', usage: { input: 0, output: 0 }, errorMessage: '401 invalid x-api-key' } })
    out({ type: 'agent_end', messages: [], willRetry: false }); out({ type: 'agent_settled', aborted: false }); process.exit(0) // pi exits 0 on a provider error
  }
  out({ type: 'tool_execution_start', toolCallId: 'c1', toolName: 'bash', args: { command: 'ls' } })
  out({ type: 'tool_execution_end', toolCallId: 'c1', toolName: 'bash', result: { content: [{ type: 'text', text: 'a.txt' }] }, isError: false })
  out({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'pi final: ' + stdin.trim() }], stopReason: 'stop', usage: { input: 30, output: 4 } } })
  out({ type: 'agent_settled', aborted: false })
} else if (kind === 'hermes') {
  out({ type: 'system', subtype: 'init', model: 'm', session_id: '' })
  if (mode === 'error') { out({ type: 'result', session_id: 'local-fake1', exit_code: 1, text: 'Provider rejected your sign-in', tokens: { input: 0, output: 0 } }); process.exit(1) }
  out({ type: 'result', session_id: 'local-fake1', exit_code: 0, text: 'hermes final: ' + stdin.trim(), tokens: { input: 40, output: 5 } })
} else if (kind === 'deepseek') {
  out({ type: 'provider_request_receipt', receipt: { session_id: 'da3e2480-371e-41e5-adcf-07d91a2b4378' } })
  if (mode === 'error') {
    out({ type: 'error', error: 'Authentication failed: key invalid' })
    out({ type: 'metadata', meta: { receipt_kind: 'terminal', stop_reason: 'failed' } })
    out({ type: 'done', schema_version: 1 }); process.exit(1)
  }
  out({ type: 'text', text: 'codewhale final: ' + stdin.trim() })
  out({ type: 'metadata', meta: { receipt_kind: 'terminal', stop_reason: 'end_turn' } })
  out({ type: 'done', schema_version: 1 })
}
`
const COMMAND_NAME: Record<string, string> = { opencode: 'opencode', pi: 'pi', hermes: 'hermes', deepseek: 'codewhale' }

const roots: string[] = []
const runners: AgentCliRunner[] = []
afterEach(() => {
  for (const runner of runners.splice(0)) { runner.detach(); for (const info of runner.list()) if (info.state === 'running') runner.cancel(info.key) }
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true })
})
function setup(kind: 'opencode' | 'pi' | 'hermes' | 'deepseek', mode = 'ok') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `lofibot-kinds-${kind}-`)); roots.push(root)
  const bin = path.join(root, 'bin'); fs.mkdirSync(bin)
  fs.writeFileSync(path.join(bin, COMMAND_NAME[kind]!), FAKE, { mode: 0o755 })
  const work = path.join(root, 'work'); fs.mkdirSync(work)
  const env = { PATH: `${bin}:${process.env.PATH}`, HOME: root, FAKE_KIND: kind, FAKE_MODE: mode, FAKE_DIR: work }
  const runner = new AgentCliRunner({ dir: path.join(root, 'sessions'), env }); runners.push(runner)
  const config: AgentCliConfig = { kind, env: ['FAKE_KIND', 'FAKE_MODE', 'FAKE_DIR'] }
  const calls = () => fs.readFileSync(path.join(work, 'calls.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line) as { kind: string; args: string[]; stdin: string })
  return { root, work, runner, config, env, calls }
}

describe('end to end with a fake CLI per kind', () => {
  it('opencode: finds the binary on PATH, takes the session id from events, resumes with -s, sums per-step usage', async () => {
    const t = setup('opencode')
    expect(resolveAgentCliCommand(t.config, t.env)).toBe(path.join(t.root, 'bin', 'opencode'))
    t.runner.start('t1', t.work, '--task starting with a dash', t.config)
    const first = await t.runner.done('t1')
    expect(first).toMatchObject({ state: 'completed', result: 'opencode final: --task starting with a dash', usage: { input: 30, output: 5 } })
    expect(first.cliSessionId).toMatch(/^ses_fake/)
    expect(t.calls()[0]).toMatchObject({ args: ['run', '--format', 'json'], stdin: '--task starting with a dash' })
    expect(t.runner.events('t1').map(event => event.type)).toEqual(['other', 'tool_call', 'tool_result', 'other', 'other', 'text', 'result'])
    t.runner.continue('t1', 'more')
    const second = await t.runner.done('t1')
    expect(second).toMatchObject({ state: 'completed', turns: 2, cliSessionId: first.cliSessionId })
    expect(t.calls()[1]!.args).toEqual(['run', '--format', 'json', '-s', first.cliSessionId])
  })

  it('opencode: an error event fails the turn with its message', async () => {
    const t = setup('opencode', 'error')
    t.runner.start('t1', t.work, 'x', t.config)
    expect(await t.runner.done('t1')).toMatchObject({ state: 'failed', error: 'UnknownError: boom', exitCode: 1 })
  })

  it('pi: assigns the session id up front, reuses it on every turn, reads tool and message events', async () => {
    const t = setup('pi')
    const started = t.runner.start('t1', t.work, 'summarise', t.config)
    expect(started.cliSessionId).toMatch(/^[0-9a-f-]{36}$/)
    const first = await t.runner.done('t1')
    expect(first).toMatchObject({ state: 'completed', result: 'pi final: summarise', usage: { input: 30, output: 4 } })
    expect(t.calls()[0]!.args).toEqual(['-p', '--mode', 'json', '--session-id', started.cliSessionId])
    t.runner.continue('t1', 'again')
    await t.runner.done('t1')
    expect(t.calls()[1]!.args).toEqual(['-p', '--mode', 'json', '--session-id', started.cliSessionId]) // same flag, same session
    expect(t.runner.events('t1').filter(event => event.turn === 1).map(event => event.type)).toEqual(['session', 'other', 'other', 'tool_call', 'tool_result', 'text', 'result'])
  })

  it('pi: a provider error exits 0 but the turn is a failure with the real message (not a completed empty result)', async () => {
    const t = setup('pi', 'error')
    t.runner.start('t1', t.work, 'x', t.config)
    const info = await t.runner.done('t1')
    expect(info).toMatchObject({ state: 'failed', exitCode: 0, error: '401 invalid x-api-key' })
    expect(info.result).toBeUndefined()
  })

  it('hermes: names the session after the ticket and this home, resumes by that name, takes the id from result', async () => {
    const t = setup('hermes')
    const started = t.runner.start('t1', t.work, 'report please', t.config)
    expect(started.cliSessionName).toMatch(/^lofibot-[0-9a-f]{8}-t1$/)
    const first = await t.runner.done('t1')
    expect(first).toMatchObject({ state: 'completed', result: 'hermes final: report please', cliSessionId: 'local-fake1', usage: { input: 40, output: 5 } })
    expect(t.calls()[0]).toMatchObject({ args: ['chat', '--query-file', '-', '--format', 'stream-json', '-c', started.cliSessionName, '--create-if-missing'], stdin: 'report please' })
    t.runner.continue('t1', 'more')
    await t.runner.done('t1')
    expect(t.calls()[1]!.args).toContain(started.cliSessionName!)
  })

  it('hermes: sessions of two LofiBot homes never share a CLI session name', () => {
    const a = setup('hermes'); const b = setup('hermes')
    expect(a.runner.start('same-key', a.work, 'x', a.config).cliSessionName).not.toBe(b.runner.start('same-key', b.work, 'x', b.config).cliSessionName)
  })

  it('hermes: a non-zero exit_code is a failure with the real text', async () => {
    const t = setup('hermes', 'error')
    t.runner.start('t1', t.work, 'x', t.config)
    expect(await t.runner.done('t1')).toMatchObject({ state: 'failed', error: 'Provider rejected your sign-in', exitCode: 1 })
  })

  it('deepseek (codewhale): resolves codewhale, reports the session id from the receipt, keeps the error text', async () => {
    const ok = setup('deepseek')
    ok.runner.start('t1', ok.work, 'hello', ok.config)
    const first = await ok.runner.done('t1')
    expect(first).toMatchObject({ state: 'completed', result: 'codewhale final: hello', cliSessionId: 'da3e2480-371e-41e5-adcf-07d91a2b4378' })
    ok.runner.continue('t1', 'more')
    await ok.runner.done('t1')
    expect(ok.calls()[1]!.args).toContain('--resume'); expect(ok.calls()[1]!.args).toContain('da3e2480-371e-41e5-adcf-07d91a2b4378')

    const bad = setup('deepseek', 'error')
    bad.runner.start('t1', bad.work, 'x', bad.config)
    expect(await bad.runner.done('t1')).toMatchObject({ state: 'failed', error: 'Authentication failed: key invalid', exitCode: 1 })
  })

  it('every kind: the task arrives on stdin and a hostile task cannot reach argv', async () => {
    const hostile = '--dangerously-skip-permissions $(touch pwned) `id`'
    for (const kind of ['opencode', 'pi', 'hermes', 'deepseek'] as const) {
      const t = setup(kind)
      t.runner.start('t1', t.work, hostile, t.config)
      await t.runner.done('t1')
      const [call] = t.calls()
      expect(call!.stdin).toBe(hostile)
      expect(call!.args.join(' ')).not.toContain('dangerously')
      expect(fs.existsSync(path.join(t.work, 'pwned'))).toBe(false)
    }
  })
})
