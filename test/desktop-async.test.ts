import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { afterEach, expect, it, vi } from 'vitest'
import { chatTurn } from '../src/cli/desktop-chat.ts'
import { DesktopReplyLedger, openDesktopReplies, runDesktopRepliesPoll } from '../src/cli/desktop-poll.ts'
import { readDesktopHistory } from '../src/cli/desktop-history.ts'
import { Runtime } from '../src/runtime.ts'
import { threadKey } from '../src/shared/types.ts'
import { field, lastPrompt, ScriptedModel } from './scripted-model.ts'
import { tempHome } from './fixtures.ts'

// A claude-shaped fake that holds until a release file exists, then reports a final result.
const FAKE = `#!/usr/bin/env node
const fs = require('fs'); const args = process.argv.slice(2)
const stdin = fs.readFileSync(0, 'utf8'); const dir = process.env.FAKE_DIR
fs.appendFileSync(dir + '/calls.jsonl', JSON.stringify({ args }) + '\\n')
const at = args.indexOf('--resume') >= 0 ? args.indexOf('--resume') : args.indexOf('--session-id'); const sid = args[at + 1]
const out = o => console.log(JSON.stringify(o)); const sleep = ms => new Promise(r => setTimeout(r, ms))
;(async () => {
  out({ type: 'system', subtype: 'init', session_id: sid })
  while (!fs.existsSync(dir + '/release')) await sleep(40)
  out({ type: 'result', subtype: 'success', is_error: false, result: 'Final report: ' + (/Task: (.*)/.exec(stdin) || [])[1], session_id: sid, usage: { input_tokens: 1, output_tokens: 1 } })
})()
`

const roots: string[] = []
const runtimes: Runtime[] = []
afterEach(async () => {
  for (const runtime of runtimes.splice(0)) await runtime.finish().catch(() => undefined)
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true })
})

const session = 'desktop-local'
function setup(withCli = true) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lofibot-desktop-async-')); roots.push(root)
  const dir = path.join(root, 'fake'); fs.mkdirSync(dir)
  fs.writeFileSync(path.join(dir, 'claude'), FAKE, { mode: 0o755 })
  const home = tempHome(); roots.push(home)
  // The Router answers first, in the owner's language; the Worker (CLI or built-in) does the task.
  const model = new ScriptedModel(request => {
    if (request.role === 'worker') return { text: 'builtin worker ran' }
    if (request.role !== 'router') return { text: 'noop' }
    const prompt = lastPrompt(request)
    const replied = request.messages.slice(request.messages.map(m => m.role).lastIndexOf('user') + 1).some(m => m.role === 'tool' && m.name === 'reply_user')
    if (prompt.startsWith('TICKET_CREATED') && !replied) {
      return { toolCalls: [{ id: 'r', name: 'reply_user', args: { ticketId: field(prompt, 'ticketId'), text: '好的，我来处理。', purpose: 'progress' } }] }
    }
    return { text: 'done' }
  })
  const env = { ...process.env, LOFIBOT_ALLOW_MOCK_FIXTURE: '1',
    ...(withCli ? { LOFIBOT_AGENT_CLI: 'claude', LOFIBOT_AGENT_CLI_COMMAND: path.join(dir, 'claude'), LOFIBOT_AGENT_CLI_ENV: 'FAKE_DIR', FAKE_DIR: dir } : {}) }
  const open = (existingHome = home) => {
    const runtime = Runtime.create({ home: existingHome, model, env, jobDelayMs: 0 })
    runtime.startForegroundChat(threadKey({ source: 'cli', id: session }))
    runtimes.push(runtime)
    return runtime
  }
  return { dir, home, open, release: () => fs.writeFileSync(path.join(dir, 'release'), '1') }
}

type Frame = { type: string; text: string }
/** A turn that should have returned must fail fast with a clear message, not hang until the test times out. */
const within = <T>(label: string, ms: number, work: Promise<T>): Promise<T> => Promise.race([work,
  new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`${label} still pending after ${ms}ms`)), ms))])
const poll = (runtime: Runtime, ledger: DesktopReplyLedger, id = 'poll-1', conversation = 'local') => {
  const frames: Array<Record<string, unknown>> = []
  runDesktopRepliesPoll(runtime.store, 'desktop-' + conversation, conversation, ledger, { type: 'replies.poll', requestId: id }, frame => frames.push(frame as Record<string, unknown>))
  return frames[0] as { type: string; requestId: string; replies: Array<{ id: string; text: string; taskId: string }>; open: number }
}

it('answers at once while the Agent CLI works, then delivers the result through a poll exactly once', async () => {
  const t = setup(); const runtime = t.open(); const ledger = new DesktopReplyLedger()
  const frames: Frame[] = []
  const started = Date.now()
  await within('the background turn', 8_000, chatTurn(runtime, session, '帮我写今天的收盘日报', (type, text) => frames.push({ type, text }), undefined, undefined, undefined, { background: true, ledger }))
  expect(Date.now() - started).toBeLessThan(5_000)
  // The turn ended with the Router's own answer; the task was announced and is still running.
  expect(frames.filter(frame => frame.type === 'reply')).toEqual([{ type: 'reply', text: '好的，我来处理。' }])
  expect(frames.some(frame => frame.type === 'task')).toBe(true)
  expect(JSON.stringify(frames)).not.toContain('Final report')
  expect(poll(runtime, ledger)).toMatchObject({ type: 'replies.snapshot', requestId: 'poll-1', replies: [], open: 1 })

  t.release()
  await vi.waitFor(() => expect(poll(runtime, ledger, 'poll-2').replies).toHaveLength(1), { timeout: 15_000 })
  // (The poll above already delivered it; the next ones must not repeat it.)
  const again = poll(runtime, ledger, 'poll-3')
  expect(again.replies).toEqual([])
  await vi.waitFor(() => expect(poll(runtime, ledger, 'poll-4').open).toBe(0), { timeout: 10_000 })
  // It is a real saved reply: a reload shows it too, with the same id.
  const saved = readDesktopHistory(runtime.store, session).filter(entry => entry.role === 'assistant').map(entry => entry.text)
  expect(saved.some(text => text.startsWith('Final report: '))).toBe(true)
}, 60_000)

it('keeps the original contract for a client that did not ask for async: one response, after the work is done', async () => {
  const t = setup(); const runtime = t.open()
  const frames: Frame[] = []
  const turn = chatTurn(runtime, session, '帮我写今天的收盘日报', (type, text) => frames.push({ type, text }))
  let finished = false
  void turn.then(() => { finished = true })
  await new Promise(resolve => setTimeout(resolve, 1_500))
  expect(finished).toBe(false) // still waiting for the CLI
  t.release()
  await turn
  const reply = frames.filter(frame => frame.type === 'reply')
  expect(reply).toHaveLength(1)
  expect(reply[0]!.text).toContain('Final report: ')
}, 60_000)

it('serves other requests (tasks, history, polls) while a task is running instead of queueing them behind it', async () => {
  const t = setup(); const runtime = t.open(); const ledger = new DesktopReplyLedger()
  await within('the background turn', 8_000, chatTurn(runtime, session, '帮我写今天的收盘日报', () => undefined, undefined, undefined, undefined, { background: true, ledger }))
  // The bridge is free: a poll is answered immediately even though the CLI is still held.
  const started = Date.now()
  expect(poll(runtime, ledger).open).toBe(1)
  expect(Date.now() - started).toBeLessThan(500)
  t.release()
  await runtime.jobsSettled()
  expect(poll(runtime, ledger, 'poll-9').replies).toHaveLength(1)
}, 60_000)

it('treats a silent Router with background work as working, not as an error; and still errors when nothing is happening', async () => {
  const t = setup()
  const silent = new ScriptedModel(request => (request.role === 'router' ? { text: 'noop' } : { text: 'x' }))
  const runtime = Runtime.create({ home: t.home, model: silent, jobDelayMs: 0, env: { ...process.env, LOFIBOT_ALLOW_MOCK_FIXTURE: '1', LOFIBOT_AGENT_CLI: 'claude',
    LOFIBOT_AGENT_CLI_COMMAND: path.join(t.dir, 'claude'), LOFIBOT_AGENT_CLI_ENV: 'FAKE_DIR', FAKE_DIR: t.dir } })
  runtime.startForegroundChat(threadKey({ source: 'cli', id: session })); runtimes.push(runtime)
  const frames: Frame[] = []
  await within('the background turn', 8_000, chatTurn(runtime, session, '帮我写今天的收盘日报', (type, text) => frames.push({ type, text }), undefined, undefined, undefined, { background: true, ledger: new DesktopReplyLedger() }))
  expect(frames.filter(frame => frame.type === 'reply')).toEqual([{ type: 'reply', text: expect.stringContaining('Working on it in the background') }])
  t.release()
  await runtime.jobsSettled()

  // No work in flight and no reply: the same failure as before.
  const idle = setup(false)
  const idleRuntime = Runtime.create({ home: idle.home, model: new ScriptedModel(() => ({ text: 'noop' })), jobDelayMs: 0, env: { ...process.env, LOFIBOT_ALLOW_MOCK_FIXTURE: '1' } })
  idleRuntime.startForegroundChat(threadKey({ source: 'cli', id: session })); runtimes.push(idleRuntime)
  await chatTurn(idleRuntime, session, 'hello there', () => undefined, undefined, undefined, undefined, { background: true }).then(
    () => undefined, error => expect(String(error)).toContain('finished without a reply'))
}, 60_000)

it('rejects a malformed poll', () => {
  const t = setup(false); const runtime = t.open()
  const frames: Array<Record<string, unknown>> = []
  const ask = (request: Record<string, unknown>) => runDesktopRepliesPoll(runtime.store, session, 'local', new DesktopReplyLedger(), request, frame => frames.push(frame as Record<string, unknown>))
  ask({ type: 'replies.poll', requestId: '../../bad id' })
  ask({ type: 'replies.poll' })
  ask({ type: 'replies.poll', requestId: 42 })
  expect(frames).toEqual(Array.from({ length: 3 }, () => ({ type: 'request.error', requestId: null, code: 'invalid_request', message: 'Invalid request ID.' })))
})

it('delivers only the polling conversation\'s own replies and open tasks', async () => {
  const t = setup(false); const runtime = t.open()
  const ledgerOther = new DesktopReplyLedger()
  await chatTurn(runtime, 'desktop-other', '帮我写今天的收盘日报', () => undefined, undefined, undefined, undefined, { background: true, ledger: ledgerOther })
  // The other conversation's Router answer and running task belong to it alone.
  expect(poll(runtime, new DesktopReplyLedger(), 'mine', 'local')).toMatchObject({ replies: [], open: 0 })
  const theirs = poll(runtime, new DesktopReplyLedger(), 'theirs', 'other')
  expect(theirs.open).toBe(1)
  expect(theirs.replies.map(reply => reply.text)).toEqual(['好的，我来处理。'])
}, 30_000)

it('reports a CLI result that finished while the window was closed, on the next open, through the poll', async () => {
  const t = setup(); const first = t.open()
  await chatTurn(first, session, '帮我写今天的收盘日报', () => undefined, undefined, undefined, undefined, { background: true, ledger: new DesktopReplyLedger() })
  await first.finish() // the window closes; the CLI keeps running
  runtimes.splice(runtimes.indexOf(first), 1)
  t.release()
  await new Promise(resolve => setTimeout(resolve, 800)) // it finishes with nobody watching

  const second = t.open()
  const ledger = openDesktopReplies(second, session) // exactly what the bridge does when a window connects
  // Polling marks what it returns, so collect across polls: the Router's answer, already saved and
  // shown by the history, must never come back; only the result that arrived later.
  const received: string[] = []
  await vi.waitFor(() => { received.push(...poll(second, ledger, `p-${received.length}-${Date.now()}`).replies.map(reply => reply.text)); expect(received.length).toBeGreaterThan(0) }, { timeout: 15_000 })
  await new Promise(resolve => setTimeout(resolve, 500))
  received.push(...poll(second, ledger, 'p-last').replies.map(reply => reply.text))
  expect(received).toEqual([expect.stringContaining('Final report: ')])
}, 60_000)

it('jobsSettled waits for an Agent CLI turn but routingSettled and finish do not', async () => {
  const t = setup(); const runtime = t.open()
  await chatTurn(runtime, session, '帮我写今天的收盘日报', () => undefined, undefined, undefined, undefined, { background: true })
  let settled = false
  void runtime.jobsSettled().then(() => { settled = true })
  await runtime.routingSettled() // returns although the CLI is held
  await new Promise(resolve => setTimeout(resolve, 600))
  expect(settled).toBe(false)
  const closing = Date.now()
  await runtime.finish() // must not wait for the held CLI (it outlives the process by design)
  expect(Date.now() - closing).toBeLessThan(5_000)
  runtimes.splice(runtimes.indexOf(runtime), 1)
  t.release()
}, 60_000)

// ---- the real bridge process: capability negotiation and a poll over the wire ---------------------
it('the bridge advertises chat.async and replies.poll and answers a poll over the protocol', async () => {
  const home = tempHome(); roots.push(home)
  const child = spawn(process.execPath, ['--import', 'tsx', 'src/cli/main.ts', 'desktop-bridge'], {
    env: { PATH: process.env.PATH, HOME: home, NODE_NO_WARNINGS: '1', LOFIBOT_HOME: home, LOFIBOT_ALLOW_MOCK_FIXTURE: '1', LOFIBOT_DESKTOP_PROTOCOL: '1' }, stdio: ['pipe', 'pipe', 'inherit'] })
  const lines = createInterface({ input: child.stdout })
  const frames: Array<Record<string, any>> = []
  lines.on('line', line => frames.push(JSON.parse(line)))
  try {
    await vi.waitFor(() => expect(frames.some(frame => frame.type === 'status' && frame.text === 'Ready')).toBe(true), { timeout: 20_000 })
    expect(frames[0]).toMatchObject({ type: 'hello', text: { version: 1, capabilities: expect.arrayContaining(['chat', 'chat.async', 'replies.poll']) } })
    child.stdin.write(JSON.stringify({ type: 'replies.poll', requestId: 'wire-1' }) + '\n')
    await vi.waitFor(() => expect(frames.some(frame => frame.type === 'replies.snapshot')).toBe(true), { timeout: 10_000 })
    expect(frames.find(frame => frame.type === 'replies.snapshot')).toEqual({ type: 'replies.snapshot', requestId: 'wire-1', replies: [], open: 0 })
    child.stdin.write(JSON.stringify({ type: 'replies.poll', requestId: 'bad id!' }) + '\n')
    await vi.waitFor(() => expect(frames.some(frame => frame.type === 'request.error')).toBe(true), { timeout: 10_000 })
  } finally {
    child.stdin.write('{"shutdown":true}\n'); child.stdin.end()
    await new Promise(resolve => { child.on('exit', resolve); setTimeout(() => { child.kill('SIGKILL'); resolve(undefined) }, 10_000) })
  }
}, 60_000)
