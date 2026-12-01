import { fork, type ChildProcess } from 'node:child_process'
import { createRequire } from 'node:module'
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseEnv } from 'node:util'
import { DatabaseSync } from 'node:sqlite'
import { createAgentTracing } from '../../src/harness/tracing.ts'
import { requireLiveModelFromEnv } from '../../src/harness/model.ts'
import { completedFollowUp, futureFollowUp } from './observation.ts'
import { casePrompt, type CaseName } from './scenarios.ts'

// Explicit finite acceptance, never a project scheduler. No live run is part of pnpm test.
const name = process.argv[2]
if (name !== 'stocks' && name !== 'x') throw new Error('Usage: node --import tsx scripts/personal-agent-live/run.ts stocks|x [evidence-directory]')
const caseName: CaseName = name
let evidence = path.resolve(process.argv[3] ?? path.join('/tmp', `lofibot-personal-${name}-${Date.now()}`))
if (existsSync(evidence)) throw new Error('Evidence directory must be new; failed attempts are never overwritten')
mkdirSync(evidence, { recursive: true, mode: 0o700 })
chmodSync(evidence, 0o700)
// macOS SBPL matches canonical paths; /tmp is a symlink to /private/tmp.
evidence = realpathSync(evidence)
const api = Object.fromEntries(Object.entries(parseEnv(readFileSync(path.join(homedir(), 'Library/Application Support/LofiBot/AlwaysOn/runtime.env'), 'utf8')))
  .filter(([key]) => key.startsWith('LOFIBOT_API_') || key === 'LOFIBOT_PROVIDER'))
const model = requireLiveModelFromEnv(api)
const secrets = Object.entries(api).filter(([key, value]) => /key|token|secret|password/i.test(key) && value).flatMap(([, value]) => value ? [value] : [])
const redact = (text: string) => secrets.reduce((safe, secret) => safe.split(secret).join('[redacted]'), text)
const env: NodeJS.ProcessEnv = {
  PATH: process.env.PATH, HOME: evidence, TMPDIR: process.env.TMPDIR, NODE_NO_WARNINGS: '1',
  LOFIBOT_ALLOW_MOCK_FIXTURE: '0', LOFIBOT_ACTOR_ALLOWLIST: 'acceptance-owner', LOFIBOT_AUTO_DREAM: '0',
  LOFIBOT_BASH_ALLOW_NETWORK: '0', LOFIBOT_SANDBOX_READ_ISOLATION: 'strict', LOFIBOT_TRACE_ENABLED: '1',
  LOFIBOT_TRACE_ENDPOINT: 'http://127.0.0.1:6006/v1/traces',
}
const tracer = createAgentTracing(env, redact, undefined, { project: 'LofiBot Personal Acceptance' })
if (!tracer) throw new Error('Local Phoenix tracing must be configured for this acceptance')
const home = path.join(evidence, 'state')
const cwd = path.join(evidence, 'empty-cwd')
mkdirSync(home, { mode: 0o700 })
mkdirSync(cwd, { mode: 0o700 })
const loader = createRequire(import.meta.url).resolve('tsx')
const lifecycle: unknown[] = []
function record(event: unknown) {
  lifecycle.push(event)
  appendFileSync(path.join(evidence, 'controller.jsonl'), redact(JSON.stringify(event)) + '\n', { mode: 0o600 })
}
const children = new Set<ChildProcess>()
const deadline = Date.now() + 8 * 60_000
const pause = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))
function snapshot(): Record<string, unknown[]> {
  const dbPath = path.join(home, 'lofibot.db')
  if (!existsSync(dbPath)) return {}
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try {
    const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(row => row.name))
    return Object.fromEntries(['timers', 'inbox_runs', 'inbox_events', 'sessions', 'outbox', 'documents', 'messages'].filter(table => tables.has(table)).map(table => [table, db.prepare(`SELECT * FROM ${table}`).all()]))
  } finally { db.close() }
}
async function waitUntil(predicate: () => boolean) {
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error('Bounded eight-minute case deadline exceeded')
    await pause(500)
  }
}
interface ProcessHandle { child: ChildProcess; messages: Record<string, unknown>[] }
async function launch(): Promise<ProcessHandle> {
  const configPath = path.join(evidence, 'child-config.json')
  writeFileSync(configPath, JSON.stringify({ home, evidence, parent: tracer!.carrier(), project: 'LofiBot Personal Acceptance', env }), { mode: 0o600 })
  const child = fork(fileURLToPath(new URL('./agent-child.ts', import.meta.url)), [configPath], {
    cwd, env: { ...env, ...api }, execArgv: ['--import', loader], stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  })
  children.add(child)
  const messages: Record<string, unknown>[] = []
  child.on('message', message => { const event = message as Record<string, unknown>; messages.push(event); record(event) })
  child.on('error', () => { messages.push({ type: 'error' }); record({ type: 'spawn-error', at: new Date().toISOString() }) })
  child.on('exit', (code, signal) => { children.delete(child); record({ type: 'exit', pid: child.pid, code, signal, at: new Date().toISOString() }) })
  for (const stream of [child.stdout, child.stderr]) stream?.on('data', chunk => appendFileSync(path.join(evidence, 'runtime.log'), redact(String(chunk)), { mode: 0o600 }))
  await waitUntil(() => { if (child.exitCode !== null || messages.some(message => message.type === 'error')) throw new Error('Agent exited before ready'); return messages.some(message => message.type === 'ready') })
  return { child, messages }
}
async function stop(handle: ProcessHandle) {
  handle.child.send({ type: 'stop' })
  await waitUntil(() => handle.messages.some(message => message.type === 'stopped'))
  await waitUntil(() => !children.has(handle.child))
}
try {
  await tracer.run('personal.case', 'CHAIN', { 'case.name': name }, { case: name, publicOnly: true, localDeliveryOnly: true }, async () => {
    const followUpAt = new Date(Date.now() + 180_000).toISOString()
    const prompt = casePrompt(caseName, followUpAt)
    writeFileSync(path.join(evidence, 'request.json'), JSON.stringify({ case: name, prompt, followUpAt, model: model.name, configuredModel: api.LOFIBOT_API_MODEL, startedAt: new Date().toISOString(), delivery: 'controlled local test, no external messaging' }, null, 2), { mode: 0o600 })
    const first = await launch()
    first.child.send({ type: 'submit', id: `acceptance-${name}-${Date.now()}`, text: prompt })
    await waitUntil(() => first.messages.some(message => message.type === 'settled' || message.type === 'error'))
    if (first.messages.some(message => message.type === 'error')) throw new Error('Initial Agent turn failed')
    const before = snapshot()
    writeFileSync(path.join(evidence, 'before-restart.json'), redact(JSON.stringify(before, null, 2)), { mode: 0o600 })
    const timers = before.timers ?? []
    const pending = futureFollowUp(timers, Date.now(), Date.parse(followUpAt))
    if (!pending) throw new Error('Agent did not persist the requested future follow-up; no timer is fabricated')
    const dueAt = pending.due_at
    record({ type: 'persisted-timer', timer: pending, observedAt: new Date().toISOString() })
    await stop(first)
    // Observer waits; the Agent runtime remains the only business scheduler.
    await waitUntil(() => Date.now() > dueAt + 1500)
    const second = await launch()
    if (first.child.pid === second.child.pid) throw new Error('Expected distinct real Agent PIDs')
    await waitUntil(() => (snapshot().timers ?? []).some(row => {
      const timer = row as Record<string, unknown>
      return timer.id === pending.id && timer.scope_id === pending.scope_id && timer.state === 'fired'
    }))
    // Give the actual follow-up Worker a bounded opportunity to settle; retain all rows.
    await waitUntil(() => completedFollowUp(snapshot(), pending))
    await stop(second)
    const after = snapshot()
    writeFileSync(path.join(evidence, 'after-restart.json'), redact(JSON.stringify(after, null, 2)), { mode: 0o600 })
    const carrier = tracer!.carrier()
    writeFileSync(path.join(evidence, 'result.json'), JSON.stringify({ status: 'NEEDS_ARTIFACT_AND_TRACE_REVIEW', traceId: carrier?.traceId,
      phoenixTraceUrl: carrier ? `http://127.0.0.1:6006/trace/${carrier.traceId}` : null,
      firstPid: first.child.pid, secondPid: second.child.pid, timer: pending, lifecycle,
      limitations: ['Local delivery only; no actual Feishu or X publication', 'Minute-scale follow-up does not establish daily/multi-day reliability', 'Market calendar replay is not live timer evidence', 'X historical content cannot establish fresh monitoring', 'Artifact correctness, memory tool use, dedup and source freshness require trace review; not auto-PASS'] }, null, 2), { mode: 0o600 })
  })
  console.log(JSON.stringify({ evidence, result: 'Runner completed; review artifacts and trace before grading' }))
} catch (error) {
  tracer.outcome('failed', true)
  const reason = error instanceof Error ? redact(error.message) : 'Acceptance failed'
  writeFileSync(path.join(evidence, 'failure.json'), JSON.stringify({ reason, at: new Date().toISOString(), snapshot: snapshot(), lifecycle }, null, 2), { mode: 0o600 })
  console.error(JSON.stringify({ evidence, failed: reason }))
  process.exitCode = 1
} finally {
  const cleanup = [...children].map(child => new Promise<void>(resolve => {
    const timeout = setTimeout(() => { child.kill('SIGKILL'); resolve() }, 10_000)
    child.once('exit', () => { clearTimeout(timeout); resolve() })
    child.kill('SIGTERM')
  }))
  await Promise.all(cleanup)
  await tracer.shutdown()
}
