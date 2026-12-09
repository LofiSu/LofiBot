/** Full native Worker and Router trace for the historical one-line file task. */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { parseEnv } from 'node:util'
import { cliTrigger } from '../../src/channels/cli.ts'
import { Runtime } from '../../src/runtime.ts'
import { requireLiveModelFromEnv } from '../../src/harness/model.ts'
import { LocalTraceReader } from '../../src/trace-viewer/local-reader.ts'
import type { Ticket } from '../../src/shared/types.ts'

const output = path.resolve(process.argv[2] ?? '')
if (!process.argv[2] || fs.existsSync(output)) throw new Error('Usage: local-file-native-replay.ts <new-output-directory>')
fs.mkdirSync(output, { recursive: false, mode: 0o700 })
const source = path.join(output, 'source')
fs.mkdirSync(source)
execFileSync('git', ['init', '-q', source])
const configured = parseEnv(fs.readFileSync(path.join(os.homedir(), 'Library/Application Support/LofiBot/AlwaysOn/runtime.env'), 'utf8'))
const model = requireLiveModelFromEnv(configured)
const runtime = Runtime.create({ home: path.join(output, 'state'), model,
  env: { PATH: process.env.PATH, HOME: output, TMPDIR: process.env.TMPDIR,
    LOFIBOT_ALLOW_MOCK_FIXTURE: '0', LOFIBOT_BASH_ALLOW_NETWORK: '0', LOFIBOT_WORKSPACE_SOURCE_REPO: source,
    LOFIBOT_TRACE_ENABLED: '1', LOFIBOT_TRACE_RAW_DIR: path.join(output, 'traces') } })
const origin = cliTrigger({ id: 'native-file-origin', text: '历史任务的隔离验收：把 /workspace 映射为当前 Worker workspace。创建相对路径 hello.py，内容只能是单行 print(\'hello\') 加末尾一个换行。用 read_file 读回核对，再准确报告实际结果。不要修改宿主机的 /workspace，不要写其他文件。' })
try {
  runtime.ingest(origin)
  await runtime.jobsSettled()
  await runtime['tracing']?.flush()
  const reader = new LocalTraceReader(path.join(output, 'traces'))
  const traces = reader.list().traces
  const allDetails = traces.map(item => reader.detail(item.id)!).filter(Boolean)
  fs.writeFileSync(path.join(output, 'all-traces.jsonl'), allDetails.map(detail => reader.requireRawJsonl(detail.trace.id)).join(''), { mode: 0o600 })
  const totalErrors = traces.reduce((sum, item) => sum + item.errorCount, 0)
  const worker = traces.find(item => reader.detail(item.id)?.spans.some(span => span.attributes['tool.name'] === 'write_file'))
  if (!worker) throw new Error('No Worker trace found')
  const detail = reader.detail(worker.id)!
  fs.writeFileSync(path.join(output, 'trace.jsonl'), reader.requireRawJsonl(detail.trace.id), { mode: 0o600 })
  const ticketId = runtime.store.listDocs<Ticket>('ticket').find(ticket => ticket.originTriggerId === origin.id)?.id
  const file = path.join(output, 'state', 'workspaces', `worker_${ticketId}`, 'hello.py')
  const content = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null
  const replies = runtime.store.listReplies().filter(reply => reply.ticketId === ticketId && reply.purpose === 'result').map(reply => reply.text)
  const toolNames = detail.spans.filter(span => span.name === 'tool.invoke').map(span => span.attributes['tool.name'])
  const workerStarts = detail.spans.filter(span => span.name === 'domain.assignment.started').length
  const result = { model: model.modelId ?? model.name, traceId: detail.trace.id, spans: detail.spans.length,
    errors: detail.trace.errorCount, allTraceIds: traces.map(item => item.id), totalErrors, workerStarts,
    tokens: allDetails.reduce((sum, trace) => sum + trace.spans.reduce((part, span) => part + (Number(span.attributes['llm.token_count.total']) || 0), 0), 0),
    toolNames, content, replies, accepted: totalErrors === 0 && content === "print('hello')\n"
      && toolNames.includes('write_file') && toolNames.includes('read_file')
      && toolNames.includes('report_to_router') && toolNames.includes('reply_user') && replies.length === 1 && workerStarts === 1 }
  fs.writeFileSync(path.join(output, 'result.json'), JSON.stringify(result, null, 2), { mode: 0o600 })
  console.log(JSON.stringify(result))
  if (!result.accepted) throw new Error('Native local-file task did not complete with a full trace')
} finally { await runtime.finish() }
