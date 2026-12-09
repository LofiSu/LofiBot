/** Live read-only LoomLab organization inventory and maintenance advice. */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { parseEnv } from 'node:util'
import { Runtime } from '../../src/runtime.ts'
import { requireLiveModelFromEnv } from '../../src/harness/model.ts'
import { runTurn } from '../../src/harness/loop.ts'
import { SessionJournal } from '../../src/harness/session.ts'
import { createAgentTracing } from '../../src/harness/tracing.ts'
import { LocalTraceReader } from '../../src/trace-viewer/local-reader.ts'
import type { ToolRegistry } from '../../src/harness/tools.ts'

const output = path.resolve(process.argv[2] ?? '')
if (!process.argv[2] || fs.existsSync(output)) throw new Error('Usage: loomlab-maintenance-replay.ts <new-output-directory>')
fs.mkdirSync(output, { recursive: false, mode: 0o700 })
const repo = path.join(output, 'source')
fs.mkdirSync(repo)
execFileSync('git', ['init', '-q', repo])
const configured = parseEnv(fs.readFileSync(path.join(os.homedir(), 'Library/Application Support/LofiBot/AlwaysOn/runtime.env'), 'utf8'))
const model = requireLiveModelFromEnv(configured)
const loader = createRequire(import.meta.url).resolve('tsx')
const sourceServer = fileURLToPath(new URL('./source-server.ts', import.meta.url))
const runtime = Runtime.create({ home: path.join(output, 'state'), model,
  env: { PATH: process.env.PATH, HOME: output, TMPDIR: process.env.TMPDIR,
    LOFIBOT_WORKSPACE_SOURCE_REPO: repo, LOFIBOT_BASH_ALLOW_NETWORK: '0',
    LOFIBOT_SANDBOX_READ_ISOLATION: 'strict', LOFIBOT_ALLOW_MOCK_FIXTURE: '0' },
  mcpServers: [{ name: 'public', command: process.execPath,
    args: ['--import', loader, sourceServer], env: { LOFIBOT_CASE_SOURCES: path.join(output, 'sources') } }],
})
const tracing = createAgentTracing({ LOFIBOT_TRACE_ENABLED: '1' }, String, undefined, { rawDir: path.join(output, 'traces') })!
let report: { text: string; deliver: boolean } | undefined
const native = runtime['tools']
const allowed = new Set(['mcp__public__fetch_sources', 'report_to_router'])
const tools = { memoryIndex: () => undefined,
  specsFor: async () => (await native.specsFor('worker', 'worker_loomlab-replay')).filter(spec => allowed.has(spec.name)),
  invoke: async (call: Parameters<ToolRegistry['invoke']>[0], session: Parameters<ToolRegistry['invoke']>[1]) => {
    if (!allowed.has(call.name)) throw new Error(`Replay disallows tool ${call.name}`)
    if (call.name === 'report_to_router') {
      report = { text: String(call.args.text ?? ''), deliver: call.args.deliver === true }
      return { surfaced: true, verdict: 'deliver', deliver: report.deliver, localReplay: true }
    }
    return native.invoke(call, session)
  },
} as unknown as ToolRegistry
try {
  await runTurn({ model, tools, tracing, metrics: runtime.metrics, redact: String, log: () => {},
    journal: new SessionJournal(path.join(output, 'sessions'), runtime.store, () => {}),
    session: { id: 'worker_loomlab-replay', role: 'worker', ticketId: 'loomlab-replay' }, maxSteps: 7,
    prompt: '历史用户希望你持续维护 loomlab-ai 开源组织，并提出开源社区增长方式。先调用 mcp__public__fetch_sources 读取 loomlab_repos 当前公开仓库清单。根据实际 stars、forks、更新时间、描述和 topics，写一份中文维护盘点：列出仓库、最优先的两项具体改进、可测量的两周增长实验和基线。明确哪些是观察，哪些只是建议。openIssues 为当前开放数，不代表过去没有讨论；star/fork 数不能单独证明曝光、转化或贡献者原因。这个重放只读，不改 GitHub，也不声称已发布或已安排自动执行。用 report_to_router 提交报告。' })
  await tracing.flush()
  const reader = new LocalTraceReader(path.join(output, 'traces'))
  const detail = reader.detail(reader.list().traces.find(item => item.spanCount > 1)!.id)!
  fs.writeFileSync(path.join(output, 'trace.jsonl'), reader.requireRawJsonl(detail.trace.id), { mode: 0o600 })
  const toolNames = detail.spans.filter(span => span.name === 'tool.invoke' && span.status !== 'UNSET')
    .map(span => span.attributes['tool.name'])
  const accepted = detail.trace.errorCount === 0 && toolNames.includes('mcp__public__fetch_sources')
    && toolNames.includes('report_to_router') && report?.deliver === true && Boolean(report.text)
  const result = { model: model.modelId ?? model.name, accepted, toolNames, report,
    traceId: detail.trace.id, spans: detail.spans.length, errors: detail.trace.errorCount }
  fs.writeFileSync(path.join(output, 'result.json'), JSON.stringify(result, null, 2), { mode: 0o600 })
  console.log(JSON.stringify({ output, ...result }))
  if (!accepted) throw new Error('LoomLab maintenance replay did not fetch sources and report without trace errors')
} finally { await tracing.shutdown(); await runtime.finish() }
