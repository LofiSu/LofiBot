/** Isolated real-model, read-only GitHub account inventory replay. */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { parseEnv } from 'node:util'
import { Runtime } from '../../src/runtime.ts'
import { requireLiveModelFromEnv } from '../../src/harness/model.ts'
import { runTurn } from '../../src/harness/loop.ts'
import { SessionJournal } from '../../src/harness/session.ts'
import { createAgentTracing } from '../../src/harness/tracing.ts'
import { LocalTraceReader } from '../../src/trace-viewer/local-reader.ts'
import type { Disposition, Ticket, Trigger } from '../../src/shared/types.ts'
import type { ToolRegistry } from '../../src/harness/tools.ts'

const output = path.resolve(process.argv[2] ?? '')
if (!process.argv[2] || fs.existsSync(output)) throw new Error('Usage: github-account-agent-replay.ts <new-output-directory>')
const details = process.argv[3] === 'details'
fs.mkdirSync(output, { recursive: false, mode: 0o700 })
const repo = path.join(output, 'source')
fs.mkdirSync(repo)
execFileSync('git', ['init', '-q', repo])
const configured = parseEnv(fs.readFileSync(path.join(os.homedir(), 'Library/Application Support/LofiBot/AlwaysOn/runtime.env'), 'utf8'))
const model = requireLiveModelFromEnv(configured)
const runtime = Runtime.create({ home: path.join(output, 'state'), model,
  env: { PATH: process.env.PATH, HOME: output, TMPDIR: process.env.TMPDIR,
    LOFIBOT_WORKSPACE_SOURCE_REPO: repo, LOFIBOT_BASH_ALLOW_NETWORK: '0',
    LOFIBOT_ALLOW_MOCK_FIXTURE: '0', LOFIBOT_GH_OWNER_LOGIN: 'LofiSu',
    LOFIBOT_GH_OWNER_THREAD: 'local', LOFIBOT_GH_ALLOWED_OWNERS: 'LofiSu,loomlab-ai' } })
const at = new Date().toISOString()
const trigger: Trigger = { id: 'github-account-origin', source: 'cli', threads: [{ source: 'cli', id: 'local' }],
  actor: { source: 'cli', id: 'owner' }, human: true, at, text: 'Read my GitHub account',
  channel: { source: 'cli', thread: 'local' }, meta: {} }
runtime.store.putDoc('trigger', trigger.id, trigger)
runtime.store.putDoc('disposition', trigger.id, { at, fanout: [], context: [] } satisfies Disposition)
runtime.store.putDoc('ticket', 'github-account-replay', {
  id: 'github-account-replay', channels: [trigger.channel], originTriggerId: trigger.id,
} as Ticket)
const tracing = createAgentTracing({ LOFIBOT_TRACE_ENABLED: '1' }, String, undefined, { rawDir: path.join(output, 'traces') })!
let report: { text: string; deliver: boolean } | undefined
const native = runtime['tools']
const allowed = new Set(['inspect_github_account', 'report_to_router', ...(details ? ['inspect_public_github_repository'] : [])])
const tools = { memoryIndex: () => undefined,
  specsFor: async () => (await native.specsFor('worker', 'worker_github-account-replay')).filter(spec => allowed.has(spec.name)),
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
    session: { id: 'worker_github-account-replay', role: 'worker', ticketId: 'github-account-replay' }, maxSteps: details ? 7 : 5,
    prompt: details
      ? '历史 GitHub 运营任务的公开仓库问题梳理：先调用 inspect_github_account 确认 LofiSu/LofiBot 在公开清单里，再调用 inspect_public_github_repository，repository 传 LofiSu/LofiBot。按第二个工具结果分别报告当前开放 issue 与开放 PR 的数量，列出最多五个最近更新的开放条目，标明类型、编号、标题和更新时间。如要说最旧条目，只能逐字采用 oldestOpenItem，不要从最近 30 条目列表自己猜。createdAt 与 updatedAt 不是活动日志，即使差值很小，也绝不能说创建后没有更新或评论。updatedAt 可能受部分评论或状态变化影响，但它不说明是哪种活动；不要反过来说评论、审查或状态变化都不会体现在字段里，也不要推断更新频率。标题和时间戳也不能证明 PR 依赖、合并或发布顺序；如建议一起审查，只写成待核实的建议。不要把 openIssuesAndPulls 当纯 issue 数，不要推断历史讨论总量、回应质量或长期积压。只按实际更新时间描述，建议后续审查的条目可以提出，但不要发评论或改仓库。用 report_to_router 交付中文报告。'
      : '历史 GitHub 运营任务的公开范围只读验收：先调用 inspect_github_account，核实当前 gh 登录身份与 LofiSu、loomlab-ai 的公开仓库清单。按实际工具结果报告公开仓库总数，并列出最多三个值得下一步检查的仓库及原因。每个仓库用一条简短表格行列出仓库、star、fork、openIssuesAndPulls；逐项从工具结果抄数。比较最高值时只使用工具给出的 leaders，且明确是当前返回的公开仓库范围。没有外部基线，不要说一个仓库高于普通、常见或行业水平。工具不会向你提供私有仓库信息，不要推断私有仓库数量或内容。openIssuesAndPulls 是当前开放 issue 与 PR 的混合计数，不能称为纯 issue 数或历史讨论量。star/fork/updatedAt 不证明曝光、转化、贡献者行为、质量、增长原因或实质代码发布。isFork 是来源提供的 fork 标记，不要从描述相似推断。任何待查问题只能列为假设，不能写成观察结论。绝不修改账号、仓库或发评论。通过 report_to_router 提交中文报告，明确这次只是公开仓库只读盘点。' })
  await tracing.flush()
  const reader = new LocalTraceReader(path.join(output, 'traces'))
  const detail = reader.detail(reader.list().traces.find(item => item.spanCount > 1)!.id)!
  fs.writeFileSync(path.join(output, 'trace.jsonl'), reader.requireRawJsonl(detail.trace.id), { mode: 0o600 })
  const toolNames = detail.spans.filter(span => span.name === 'tool.invoke').map(span => span.attributes['tool.name'])
  const reportQualityIssues: string[] = []
  if (details && report?.text) {
    const repositoryResult = detail.spans.find(span => span.attributes['tool.name'] === 'inspect_public_github_repository')?.output as
      | { openIssues?: number; openPullRequests?: number; oldestOpenItem?: { number?: number; kind?: string; title?: string; url?: string } }
      | undefined
    if (repositoryResult) {
      if (!new RegExp(`(?:开放\\s*)?issue[：: ]+${repositoryResult.openIssues}(?:\\s*个)?`, 'i').test(report.text)) reportQualityIssues.push('open issue count does not match the tool result')
      if (!new RegExp(`(?:开放\\s*)?PR[：: ]+${repositoryResult.openPullRequests}(?:\\s*个)?`, 'i').test(report.text)) reportQualityIssues.push('open PR count does not match the tool result')
      const oldest = repositoryResult.oldestOpenItem
      if (oldest && (!oldest.title || !oldest.url || !report.text.includes(oldest.title) || !report.text.includes(oldest.url))) {
        reportQualityIssues.push('oldest open item does not match the tool result')
      }
    }
    if (/更新最频繁|最频繁更新|更新频率最高|most frequently updated/i.test(report.text)) {
      reportQualityIssues.push('updatedAt cannot establish update frequency')
    }
    if (/都不会体现在这两个字段|均不会体现在这两个字段/.test(report.text)) {
      reportQualityIssues.push('updatedAt may reflect some activity; timestamps do not identify which activity occurred')
    }
  }
  const result = { model: model.modelId ?? model.name, traceId: detail.trace.id,
    spans: detail.spans.length, errors: detail.trace.errorCount, toolNames, report, reportQualityIssues,
    accepted: detail.trace.errorCount === 0 && toolNames.includes('inspect_github_account')
      && (!details || toolNames.includes('inspect_public_github_repository'))
      && toolNames.includes('report_to_router') && report?.deliver === true && reportQualityIssues.length === 0 }
  fs.writeFileSync(path.join(output, 'result.json'), JSON.stringify(result, null, 2), { mode: 0o600 })
  console.log(JSON.stringify({ output, ...result }))
  if (!result.accepted) throw new Error('GitHub account replay did not complete the read-only tool chain')
} finally { await tracing.shutdown(); await runtime.finish() }
