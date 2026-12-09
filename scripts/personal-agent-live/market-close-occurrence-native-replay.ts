/** Real model and public-source replay of one scheduled A-share close occurrence. */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { parseEnv } from 'node:util'
import { Runtime } from '../../src/runtime.ts'
import { requireLiveModelFromEnv } from '../../src/harness/model.ts'
import { LocalTraceReader } from '../../src/trace-viewer/local-reader.ts'
import type { Ticket } from '../../src/shared/types.ts'

const output = path.resolve(process.argv[2] ?? '')
if (!process.argv[2] || fs.existsSync(output)) throw new Error('Usage: market-close-occurrence-native-replay.ts <new-output-directory>')
fs.mkdirSync(output, { recursive: false, mode: 0o700 })
const source = path.join(output, 'source')
fs.mkdirSync(source)
execFileSync('git', ['init', '-q', source])
const configured = parseEnv(fs.readFileSync(path.join(os.homedir(), 'Library/Application Support/LofiBot/AlwaysOn/runtime.env'), 'utf8'))
const model = requireLiveModelFromEnv(configured)
const now = '2026-12-04T07:25:00.000Z' // Friday 15:25 Asia/Shanghai; AS-OF replay, never current market evidence.
const runtime = Runtime.create({ home: path.join(output, 'state'), model, now: () => now,
  env: { PATH: process.env.PATH, HOME: output, TMPDIR: process.env.TMPDIR,
    LOFIBOT_ALLOW_MOCK_FIXTURE: '0', LOFIBOT_BASH_ALLOW_NETWORK: '0', LOFIBOT_WORKSPACE_SOURCE_REPO: source,
    LOFIBOT_SANDBOX_READ_ISOLATION: 'strict', LOFIBOT_TRACE_ENABLED: '1', LOFIBOT_TRACE_RAW_DIR: path.join(output, 'traces') },
  prompts: { user: 'Independent test owner: Chinese, Asia/Shanghai. Public market watchlist only; no brokerage account.',
    instructions: 'This is an AS-OF REPLAY fixed at 2026-12-04 15:25 Asia/Shanghai. Public sources are fetched at the real observation time and may contain later data. Mark all output AS-OF REPLAY, distinguish the historical target date from actual source retrieval, and never claim this is a live current report. Use fetch_market_sources for public data; do not publish outside the local CLI.' } })
try {
  runtime.start({ inbox: true, routines: false })
  runtime.daemon.stop()
  const owner = { source: 'cli', thread: 'local', actor: 'you' }
  const chinaPrompt = '写一份 AS-OF REPLAY 2026-12-04 A 股收盘中文网页和报告，列出当日可核实的大盘指数、热门板块、来源、抓取时间和风险观察。使用 fetch_market_sources 读取公开日线和交易所日历；HTML 来源表须用可点击的原始完整 URL（包括失败来源），不要只写域名。取不到的项目明确说明原因，不能用旧值或估算值冒充。工作目录 artifacts/market.html 与 artifacts/market.json；最终 report_to_router 如确实完成有证据的日报，用 marketOutcome=report、marketDate=2026-12-04。只在本地 CLI 交付。'
  const usPrompt = '读取公开日历和当日行情后写中文美股报告；没有可靠数据则说明。'
  const routines = runtime.managedRoutines.createMarketClose(owner, chinaPrompt, usPrompt, Date.parse('2026-12-04T07:19:00Z')).routines
  const fired = runtime.routines?.tick(Date.parse(now)) ?? []
  for (let wave = 0; wave < 5; wave += 1) {
    await runtime.drainInbox()
    await runtime.jobsSettled()
    const tickets = runtime.store.listDocs<Ticket>('ticket')
    if (tickets.length > 0 && tickets.every(ticket => ticket.ended)) break
  }
  await runtime['tracing']?.flush()
  const reader = new LocalTraceReader(path.join(output, 'traces'))
  const details = reader.list().traces.map(item => reader.detail(item.id)!).filter(Boolean)
  fs.writeFileSync(path.join(output, 'all-traces.jsonl'), details.map(detail => reader.requireRawJsonl(detail.trace.id)).join(''), { mode: 0o600 })
  const task = details.find(detail => detail.spans.some(span => span.name === 'ingress.receive'))
  if (task) fs.writeFileSync(path.join(output, 'trace.jsonl'), reader.requireRawJsonl(task.trace.id), { mode: 0o600 })
  const replies = runtime.store.listReplies().map(reply => ({ purpose: reply.purpose, text: reply.text }))
  const tickets = runtime.store.listDocs<Ticket>('ticket').map(ticket => ({ id: ticket.id, ended: Boolean(ticket.ended), outcome: ticket.ended?.outcome }))
  const reportHtml = path.join(output, 'state/workspaces/worker_ticket_1/artifacts/market.html')
  const sourceDir = path.join(output, 'state/public-sources/ticket_1')
  const sourceUrls = fs.existsSync(sourceDir) ? [...new Set(fs.readdirSync(sourceDir)
    .filter(name => name.endsWith('.json'))
    .map(name => JSON.parse(fs.readFileSync(path.join(sourceDir, name), 'utf8')) as { url?: string })
    .map(record => record.url).filter((url): url is string => Boolean(url)))] : []
  const html = fs.existsSync(reportHtml) ? fs.readFileSync(reportHtml, 'utf8') : ''
  const linkedUrls = [...html.matchAll(/href\s*=\s*["'](https?:\/\/[^"']+)["']/giu)]
    .map(match => match[1]!.replaceAll('&amp;', '&'))
  const missingSourceLinks = sourceUrls.filter(url => !linkedUrls.includes(url))
  const result = { model: model.modelId ?? model.name, fixedNow: now, fired, routines: routines.map(item => item.id),
    traceId: task?.trace.id, spans: task?.spans.length, errors: task?.trace.errorCount, tickets,
    complete: tickets.length === 1 && tickets.every(ticket => ticket.ended), replies, missingSourceLinks,
    sourceFiles: fs.existsSync(path.join(output, 'state/public-sources'))
      ? fs.readdirSync(path.join(output, 'state/public-sources'), { recursive: true }).map(String) : [] }
  fs.writeFileSync(path.join(output, 'result.json'), JSON.stringify(result, null, 2), { mode: 0o600 })
  console.log(JSON.stringify({ output, traceId: result.traceId, spans: result.spans, errors: result.errors,
    fired, sourceFiles: result.sourceFiles.length, tickets, complete: result.complete, replies: replies.map(reply => reply.purpose) }))
  if (!result.complete || result.errors !== 0 || !replies.some(reply => reply.purpose === 'result')
    || sourceUrls.length === 0 || !html || missingSourceLinks.length > 0) {
    throw new Error(`Market close replay failed; inspect ${path.join(output, 'trace.jsonl')} and result.json`)
  }
} finally { await runtime.finish() }
