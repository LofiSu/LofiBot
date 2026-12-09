/** Live, isolated historical Trending-to-code replay. No publishing. */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { parseEnv } from 'node:util'
import { fetchSources } from './sources.ts'
import { Runtime } from '../../src/runtime.ts'
import { requireLiveModelFromEnv } from '../../src/harness/model.ts'
import { runTurn } from '../../src/harness/loop.ts'
import { SessionJournal } from '../../src/harness/session.ts'
import { createAgentTracing } from '../../src/harness/tracing.ts'
import { LocalTraceReader } from '../../src/trace-viewer/local-reader.ts'
import type { ToolRegistry } from '../../src/harness/tools.ts'

const output = path.resolve(process.argv[2] ?? '')
if (!process.argv[2] || fs.existsSync(output)) throw new Error('Usage: trending-build-replay.ts <new-output-directory>')
fs.mkdirSync(output, { recursive: false, mode: 0o700 })
const repo = path.join(output, 'source')
fs.mkdirSync(repo)
execFileSync('git', ['init', '-q', repo])
const configured = parseEnv(fs.readFileSync(path.join(os.homedir(), 'Library/Application Support/LofiBot/AlwaysOn/runtime.env'), 'utf8'))
const model = requireLiveModelFromEnv(configured)
const snapshot = (await fetchSources(['github_trending_daily'], path.join(output, 'sources')))[0] as { available: boolean; reason?: string; sha256?: string }
if (!snapshot.available || !snapshot.sha256) throw new Error(`Live Trending snapshot unavailable: ${snapshot.reason ?? 'unknown'}`)
const snapshotPath = fs.readdirSync(path.join(output, 'sources')).map(name => path.join(output, 'sources', name))
  .find(name => name.endsWith(`${snapshot.sha256!.slice(0, 12)}.json`))
const loader = createRequire(import.meta.url).resolve('tsx')
const sourceServer = fileURLToPath(new URL('./source-server.ts', import.meta.url))
const runtime = Runtime.create({ home: path.join(output, 'state'), model,
  env: { PATH: process.env.PATH, HOME: output, TMPDIR: process.env.TMPDIR,
    LOFIBOT_WORKSPACE_SOURCE_REPO: repo, LOFIBOT_BASH_ALLOW_NETWORK: '0',
    LOFIBOT_SANDBOX_READ_ISOLATION: 'strict', LOFIBOT_ALLOW_MOCK_FIXTURE: '0' },
  mcpServers: [{ name: 'public', command: process.execPath,
    args: ['--import', loader, sourceServer], env: { LOFIBOT_CASE_SOURCES: path.join(output, 'sources'),
      LOFIBOT_TRENDING_SNAPSHOT: snapshotPath } }],
})
const tracing = createAgentTracing({ LOFIBOT_TRACE_ENABLED: '1' }, String, undefined, { rawDir: path.join(output, 'traces') })!
let report: { text: string; deliver: boolean } | undefined
const native = runtime['tools']
const allowed = new Set(['mcp__public__fetch_sources', 'write_file', 'read_file', 'bash', 'report_to_router'])
const tools = { memoryIndex: () => undefined,
  specsFor: async () => (await native.specsFor('worker', 'worker_trending-replay')).filter(spec => allowed.has(spec.name)),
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
    session: { id: 'worker_trending-replay', role: 'worker', ticketId: 'trending-replay' }, maxSteps: 30,
    prompt: '历史任务：每天早上 9 点抓 GitHub Trending 前十，比较后提出一个更强的项目 idea 并实现代码。这次是一次有实际当前来源的隔离执行，不声称已安排每天 9 点。先调用 mcp__public__fetch_sources，ids 只传 github_trending_daily。若来源不可用，准确报告原因并停止，绝不编造榜单。若可用，列出抓取时间、前十仓库及比较，提出一个可用最小实现验证的 Agent Infra 项目 idea。控制范围：只做一个很小的单文件 CLI 原型和 README，不要扩展成多个模块或创建大量文件。用 write_file 在自己的工作区写 README.md 和至少一个可运行代码文件，再用 bash 执行有意义的功能检查；失败就修复并重测。最后用 report_to_router 总结来源、比较、文件路径和实际检查结果。不得发布到 GitHub。' })
  await tracing.flush()
  const reader = new LocalTraceReader(path.join(output, 'traces'))
  const detail = reader.detail(reader.list().traces.find(item => item.spanCount > 1)!.id)!
  fs.writeFileSync(path.join(output, 'trace.jsonl'), reader.requireRawJsonl(detail.trace.id), { mode: 0o600 })
  const toolNames = detail.spans.filter(span => span.name === 'tool.invoke' && span.status !== 'UNSET')
    .map(span => span.attributes['tool.name'])
  const result = { model: model.modelId ?? model.name, toolNames, report,
    traceId: detail.trace.id, spans: detail.spans.length, errors: detail.trace.errorCount,
    accepted: detail.trace.errorCount === 0 && toolNames.includes('mcp__public__fetch_sources')
      && toolNames.includes('write_file') && toolNames.includes('bash')
      && toolNames.includes('report_to_router') && report?.deliver === true }
  fs.writeFileSync(path.join(output, 'result.json'), JSON.stringify(result, null, 2), { mode: 0o600 })
  console.log(JSON.stringify({ output, ...result }))
  if (!result.accepted) throw new Error('Trending build replay did not complete required tool chain without trace errors')
} finally { await tracing.shutdown(); await runtime.finish() }
