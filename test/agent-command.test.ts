import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { agentCliConfig, agentOpenCommand, runAgentCommand } from '../src/cli/agent-command.ts'

const FAKE = (kind: 'claude' | 'codex') => `#!/usr/bin/env node
const fs = require('fs'); const args = process.argv.slice(2); const stdin = fs.readFileSync(0, 'utf8')
fs.appendFileSync('calls.jsonl', JSON.stringify({ args, stdin }) + '\\n')
const out = o => console.log(JSON.stringify(o))
const sid = ${kind === 'claude'
  ? "args[(args.indexOf('--resume') >= 0 ? args.indexOf('--resume') : args.indexOf('--session-id')) + 1]"
  : "(args[1] === 'resume' ? args[2] : '01a260b3-74d8-7bc2-8b4e-c889eacd40c0')"}
${kind === 'claude'
  ? `out({ type: 'system', subtype: 'init', session_id: sid })
out({ type: 'assistant', message: { content: [{ type: 'text', text: 'thinking' }, { type: 'tool_use', name: 'Bash', input: { command: 'ls' } }] } })
out({ type: 'result', subtype: 'success', is_error: false, result: 'report ready: ' + stdin, session_id: sid, usage: { input_tokens: 1, output_tokens: 1 } })`
  : `out({ type: 'thread.started', thread_id: sid }); out({ type: 'item.completed', item: { type: 'agent_message', text: 'codex says ' + stdin } }); out({ type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } })`}
`
const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }) })

function setup(env: NodeJS.ProcessEnv = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lofibot-agent-cmd-'))
  roots.push(root)
  const bin = path.join(root, 'bin'); fs.mkdirSync(bin)
  for (const kind of ['claude', 'codex'] as const) fs.writeFileSync(path.join(bin, kind), FAKE(kind), { mode: 0o755 })
  const home = path.join(root, 'home'); fs.mkdirSync(home)
  const lines: string[] = []
  const run = (...args: string[]) => runAgentCommand(args, {
    home, env: { PATH: process.env.PATH, HOME: root, LOFIBOT_AGENT_CLI_COMMAND: path.join(bin, env.LOFIBOT_AGENT_CLI === 'codex' ? 'codex' : 'claude'), ...env },
    out: line => lines.push(line), stdin: () => 'task from stdin',
  })
  return { root, bin, home, lines, run }
}

it('defaults to Claude Code and runs a task to completion with --wait, then lists it', async () => {
  const t = setup()
  expect(await t.run('start', 'daily', '--wait', 'write', 'the', 'report')).toBe(0)
  expect(t.lines[0]).toMatch(/^started daily \(claude\) in .*agent-workspaces\/daily$/)
  expect(t.lines.at(-1)).toBe('report ready: write the report')
  t.lines.length = 0
  await t.run('status')
  expect(t.lines[0]).toMatch(/^daily\tclaude\tcompleted\tturns=1\t[0-9a-f-]{36}\treport ready/)
})

it('writes a standalone CLI turn to the configured raw trace directory', async () => {
  const traceDir = path.join(os.tmpdir(), `lofibot-agent-command-traces-${Date.now()}`)
  const t = setup({ LOFIBOT_TRACE_ENABLED: '1', LOFIBOT_TRACE_RAW_DIR: traceDir })
  expect(await t.run('start', 'traced', '--wait', 'trace this')).toBe(0)
  const files = fs.readdirSync(traceDir).filter(name => name.endsWith('.jsonl'))
  expect(files.length).toBeGreaterThan(0)
  const records = files.flatMap(name => fs.readFileSync(path.join(traceDir, name), 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)))
  expect(records.some(record => record.name === 'agent.cli.turn')).toBe(true)
  expect(records.some(record => record.name === 'agent.cli.result')).toBe(true)
  fs.rmSync(traceDir, { recursive: true, force: true })
})

it('starts in the background and lets a later command read progress and continue the same session', async () => {
  const t = setup()
  expect(await t.run('start', 'job', 'first')).toBe(0)
  for (let i = 0; i < 60; i++) { t.lines.length = 0; await t.run('status', 'job'); if (t.lines[0]!.includes('\tcompleted\t')) break; await new Promise(resolve => setTimeout(resolve, 100)) }
  expect(t.lines[0]).toContain('\tcompleted\t')
  t.lines.length = 0
  await t.run('events', 'job')
  expect(t.lines.map(line => line.split(' ').slice(0, 3).join(' '))).toEqual(['#1 t1 session', '#2 t1 text', '#3 t1 tool_call', '#4 t1 result'])
  expect(t.lines[2]).toContain('Bash {"command":"ls"}')
  expect(await t.run('continue', 'job', '--wait', 'again')).toBe(0)
  expect(t.lines.at(-1)).toBe('report ready: again')
  t.lines.length = 0
  await t.run('events', 'job', '--after', '4')
  expect(t.lines[0]).toMatch(/^#5 t2 session/)
  t.lines.length = 0
  await t.run('events', 'job', '--raw', '--after', '4')
  expect(JSON.parse(t.lines[0]!)).toMatchObject({ type: 'system', subtype: 'init' }) // the CLI's own line, verbatim
})

it('writes a cancellation trace after cancelling a detached turn', async () => {
  const traceDir = path.join(os.tmpdir(), `lofibot-agent-command-cancel-traces-${Date.now()}`)
  const t = setup({ LOFIBOT_TRACE_ENABLED: '1', LOFIBOT_TRACE_RAW_DIR: traceDir })
  expect(await t.run('start', 'cancel-traced', 'first')).toBe(0)
  expect(await t.run('cancel', 'cancel-traced')).toBe(0)
  const files = fs.readdirSync(traceDir).filter(name => name.endsWith('.jsonl'))
  expect(files.length).toBeGreaterThan(0)
  const records = files.flatMap(name => fs.readFileSync(path.join(traceDir, name), 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)))
  expect(records.some(record => record.name === 'agent.cli.turn')).toBe(true)
  fs.rmSync(traceDir, { recursive: true, force: true })
})

it('writes a trace when a detached turn is observed after the owner process restarts', async () => {
  const traceDir = path.join(os.tmpdir(), `lofibot-agent-command-detached-traces-${Date.now()}`)
  const t = setup({ LOFIBOT_TRACE_ENABLED: '1', LOFIBOT_TRACE_RAW_DIR: traceDir })
  expect(await t.run('start', 'detached-traced', 'first')).toBe(0)
  for (let i = 0; i < 60; i++) {
    t.lines.length = 0
    await t.run('status', 'detached-traced')
    if (t.lines[0]?.includes('\tcompleted\t')) break
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  const files = fs.readdirSync(traceDir).filter(name => name.endsWith('.jsonl'))
  expect(files.length).toBeGreaterThan(0)
  const records = files.flatMap(name => fs.readFileSync(path.join(traceDir, name), 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)))
  expect(records.some(record => record.name === 'agent.cli.turn')).toBe(true)
  fs.rmSync(traceDir, { recursive: true, force: true })
})

it('reads the task from stdin when given "-" and supports Codex', async () => {
  const t = setup({ LOFIBOT_AGENT_CLI: 'codex' })
  expect(await t.run('start', 'c', '--wait', '-')).toBe(0)
  expect(t.lines.at(-1)).toBe('codex says task from stdin')
  t.lines.length = 0
  await t.run('open', 'c')
  expect(t.lines[0]).toMatch(/^cd '.*agent-workspaces\/c' && codex resume 01a260b3-74d8-7bc2-8b4e-c889eacd40c0$/)
})

it('prints a safely quoted command to continue the session in the native CLI', async () => {
  const t = setup()
  await t.run('start', 'o', '--wait', 'x')
  const info = { key: 'o', kind: 'claude' as const, cliSessionId: '11111111-2222-4333-8444-555555555555', cwd: "/tmp/it's here", state: 'completed' as const, turns: 1, startedAt: '', updatedAt: '' }
  expect(agentOpenCommand(info)).toBe(`cd '/tmp/it'\\''s here' && claude --resume 11111111-2222-4333-8444-555555555555`)
  expect(() => agentOpenCommand({ ...info, cliSessionId: undefined })).toThrow('never reported a CLI session id')
})

it('reports failures with a non-zero exit code and rejects bad input without starting anything', async () => {
  const t = setup({ LOFIBOT_AGENT_CLI_COMMAND: '/nonexistent/claude' })
  expect(await t.run('start', 'bad', '--wait', 'x')).toBe(1)
  expect(t.lines.join('\n')).toContain('failed')
  await expect(t.run('start', 'k')).rejects.toThrow('usage')
  await expect(t.run('start', 'k', '--kind', 'gemini', 'x')).rejects.toThrow('--kind must be one of')
  await expect(t.run('start', 'k', '--bogus', 'x')).rejects.toThrow('unknown option --bogus')
  await expect(t.run('start', 'k', '--timeout-min', '0', 'x')).rejects.toThrow('positive')
  await expect(t.run('status', 'nope')).rejects.toThrow('unknown agent session nope')
  await expect(t.run('events', 'nope')).rejects.toThrow('unknown agent session nope')
  await expect(t.run('open', 'nope')).rejects.toThrow('unknown agent session nope')
  await expect(t.run('start', '../x', 'task')).rejects.toThrow('invalid agent session key')
  expect(await t.run('bogus')).toBe(1)
})

it('reads owner configuration from the environment and passes only listed secret names', () => {
  const config = agentCliConfig({ LOFIBOT_AGENT_CLI: 'codex', LOFIBOT_AGENT_CLI_MODEL: 'm', LOFIBOT_AGENT_CLI_SANDBOX: 'read-only', LOFIBOT_AGENT_CLI_ENV: 'ANTHROPIC_API_KEY, bad name,OPENAI_API_KEY' })
  expect(config).toEqual({ kind: 'codex', model: 'm', sandbox: 'read-only', env: ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY'] })
  expect(agentCliConfig({}).kind).toBe('claude')
  expect(() => agentCliConfig({ LOFIBOT_AGENT_CLI: 'gemini' })).toThrow('LOFIBOT_AGENT_CLI must be one of')
})
