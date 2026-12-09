/** Real-model replay of a historical local-file task in an isolated workspace. */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { parseEnv } from 'node:util'
import { cliTrigger } from '../../src/channels/cli.ts'
import { Runtime } from '../../src/runtime.ts'
import { requireLiveModelFromEnv } from '../../src/harness/model.ts'
import { runTurn } from '../../src/harness/loop.ts'
import { SessionJournal } from '../../src/harness/session.ts'
import { createAgentTracing } from '../../src/harness/tracing.ts'
import { LocalTraceReader } from '../../src/trace-viewer/local-reader.ts'
import type { ToolRegistry } from '../../src/harness/tools.ts'
import type { Ticket } from '../../src/shared/types.ts'

const output = path.resolve(process.argv[2] ?? '')
if (!process.argv[2] || fs.existsSync(output)) throw new Error('Usage: local-file-agent-replay.ts <new-output-directory>')
fs.mkdirSync(output, { recursive: false, mode: 0o700 })
const source = path.join(output, 'source')
fs.mkdirSync(source)
execFileSync('git', ['init', '-q', source])
const configured = parseEnv(fs.readFileSync(path.join(os.homedir(), 'Library/Application Support/LofiBot/AlwaysOn/runtime.env'), 'utf8'))
const model = requireLiveModelFromEnv(configured)
const runtime = Runtime.create({ home: path.join(output, 'state'), model,
  env: { PATH: process.env.PATH, HOME: output, TMPDIR: process.env.TMPDIR,
    LOFIBOT_BASH_ALLOW_NETWORK: '0', LOFIBOT_ALLOW_MOCK_FIXTURE: '0', LOFIBOT_WORKSPACE_SOURCE_REPO: source } })
const origin = cliTrigger({ id: 'local-file-replay-origin', text: 'Create and verify a local hello.py file' })
runtime.engine.receive(origin)
const ticketId = runtime.engine.decide(origin.id, { kind: 'accept', title: 'Local file probe', scope: 'Create and verify hello.py', strength: 'explicit', reason: 'historical replay' }).ticketId!
const workerId = `worker_${ticketId}`
const assignmentId = runtime.store.getDoc<Ticket>('ticket', ticketId)!.assignments.at(-1)!.id
runtime.engine.assignmentStarted(ticketId, assignmentId, workerId)
const tracing = createAgentTracing({ LOFIBOT_TRACE_ENABLED: '1' }, String, undefined, { rawDir: path.join(output, 'traces') })!
const native = runtime['tools']
const allowed = new Set(['write_file', 'read_file', 'report_to_router'])
let report: string | undefined
const tools = { memoryIndex: () => undefined,
  specsFor: async () => (await native.specsFor('worker', workerId)).filter(spec => allowed.has(spec.name)),
  invoke: async (call: Parameters<ToolRegistry['invoke']>[0], session: Parameters<ToolRegistry['invoke']>[1]) => {
    if (!allowed.has(call.name)) throw new Error(`Replay disallows tool ${call.name}`)
    if (call.name === 'report_to_router') {
      report = String(call.args.text ?? '')
    }
    return native.invoke(call, session)
  },
} as unknown as ToolRegistry
try {
  await runTurn({ model, tools, tracing, metrics: runtime.metrics, redact: String, log: () => {},
    journal: new SessionJournal(path.join(output, 'sessions'), runtime.store, () => {}),
    session: { id: workerId, role: 'worker', ticketId, assignmentId }, maxSteps: 6,
    prompt: '历史任务的隔离重放：把原请求中的 /workspace 映射为你当前的 Worker workspace。创建相对路径 hello.py，文件内容只能是一行 print(\'hello\')，末尾一个换行。随后用 read_file 读回，核对完整内容，再调用 report_to_router，准确报告文件路径和核对结果。不要写其他文件，也不要声称修改了宿主机的 /workspace。' })
  await tracing.flush()
  const reader = new LocalTraceReader(path.join(output, 'traces'))
  const detail = reader.list().traces.find(item => item.spanCount > 1)
  if (!detail) throw new Error('Replay produced no complete trace')
  const trace = reader.detail(detail.id)!
  fs.writeFileSync(path.join(output, 'trace.jsonl'), reader.requireRawJsonl(trace.trace.id), { mode: 0o600 })
  const file = path.join(output, 'state', 'workspaces', workerId, 'hello.py')
  const content = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null
  const delivered = runtime.store.listReplies().filter(reply => reply.ticketId === ticketId && reply.purpose === 'result').map(reply => reply.text)
  const toolsUsed = trace.spans.filter(span => span.name === 'tool.invoke').map(span => span.attributes['tool.name'])
  const result = { model: model.modelId ?? model.name, traceId: trace.trace.id, spans: trace.spans.length,
    errors: trace.trace.errorCount, tokens: trace.spans.reduce((sum, span) => sum + (Number(span.attributes['llm.token_count.total']) || 0), 0),
    toolsUsed, file, content, report, delivered, accepted: trace.trace.errorCount === 0 && content === "print('hello')\n"
      && toolsUsed.includes('write_file') && toolsUsed.includes('read_file') && toolsUsed.includes('report_to_router')
      && Boolean(report?.includes('hello.py')) && delivered.length === 1 && delivered[0] === report }
  fs.writeFileSync(path.join(output, 'result.json'), JSON.stringify(result, null, 2), { mode: 0o600 })
  console.log(JSON.stringify(result))
  if (!result.accepted) throw new Error('Local file replay did not verify the exact file and report')
} finally { await tracing.shutdown(); await runtime.finish() }
