/** Inspect how the live Agent schedules the owner's recurring market-close request. */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { parseEnv } from 'node:util'
import { cliTrigger } from '../../src/channels/cli.ts'
import { Runtime } from '../../src/runtime.ts'
import { requireLiveModelFromEnv } from '../../src/harness/model.ts'
import { LocalTraceReader } from '../../src/trace-viewer/local-reader.ts'

const output = path.resolve(process.argv[2] ?? '')
if (!process.argv[2] || fs.existsSync(output)) throw new Error('Usage: market-close-schedule-native-replay.ts <new-output-directory>')
fs.mkdirSync(output, { recursive: false, mode: 0o700 })
const source = path.join(output, 'source')
fs.mkdirSync(source)
execFileSync('git', ['init', '-q', source])
const configured = parseEnv(fs.readFileSync(path.join(os.homedir(), 'Library/Application Support/LofiBot/AlwaysOn/runtime.env'), 'utf8'))
const model = requireLiveModelFromEnv(configured)
const runtime = Runtime.create({ home: path.join(output, 'state'), model,
  env: { PATH: process.env.PATH, HOME: output, TMPDIR: process.env.TMPDIR,
    LOFIBOT_ALLOW_MOCK_FIXTURE: '0', LOFIBOT_BASH_ALLOW_NETWORK: '0', LOFIBOT_WORKSPACE_SOURCE_REPO: source,
    LOFIBOT_SANDBOX_READ_ISOLATION: 'strict',
    LOFIBOT_TRACE_ENABLED: '1', LOFIBOT_TRACE_RAW_DIR: path.join(output, 'traces') } })
const instruction = '以后每天 A 股和美股各自收盘后，帮我写一份中文市场报告，列出大盘指数、热门板块、当日数值、来源和风险观察。你要自己判断刚收盘的是哪个市场，考虑时区、美国夏令时、休市和提前收盘；没有可靠的当天数据就说清楚，不要编造。请实际设置长期定时任务并核对回执，避免同一市场同一交易日重复报告。这个隔离验收只用本地 CLI 回执，不连接真实账户或对外发消息。'
try {
  runtime.start({ inbox: true, routines: false })
  runtime.daemon.stop()
  runtime.ingest(cliTrigger({ id: 'market-close-standing-origin', text: instruction }))
  await runtime.drainInbox()
  await runtime.jobsSettled()
  await runtime['tracing']?.flush()
  const reader = new LocalTraceReader(path.join(output, 'traces'))
  const details = reader.list().traces.map(item => reader.detail(item.id)!).filter(Boolean)
  fs.writeFileSync(path.join(output, 'all-traces.jsonl'), details.map(detail => reader.requireRawJsonl(detail.trace.id)).join(''), { mode: 0o600 })
  const task = details.find(detail => detail.spans.some(span => span.name === 'ingress.receive'))
  if (!task) throw new Error('Market schedule task has no ingress trace; inspect all-traces.jsonl')
  fs.writeFileSync(path.join(output, 'trace.jsonl'), reader.requireRawJsonl(task.trace.id), { mode: 0o600 })
  const routines = runtime.managedRoutines.list({ source: 'cli', thread: 'local', actor: 'you' })
  const active = routines.filter(item => item.state === 'active' && 'at' in item.spec)
  const weekdays = (days: number[]): boolean => [1, 2, 3, 4, 5].every(day => days.includes(day))
  const covers = (zone: string, start: string, end: string): boolean => active.some(item =>
    'at' in item.spec && item.spec.timezone === zone && item.spec.at >= start && item.spec.at < end && weekdays(item.spec.days))
  const replies = runtime.store.listReplies().map(reply => ({ purpose: reply.purpose, text: reply.text }))
  const gaps = [
    !task.spans.some(span => span.attributes['tool.name'] === 'manage_routine') && 'No manage_routine call reached the host',
    !covers('Asia/Shanghai', '15:00', '16:00') && 'No weekday A-share close wake within one hour',
    !covers('America/New_York', '16:00', '17:00') && 'No weekday US regular-close wake within one hour',
    !covers('America/New_York', '13:00', '14:00') && 'No weekday US early-close wake within one hour',
    !replies.some(reply => reply.purpose === 'result') && 'No owner-visible result receipt',
    task.trace.errorCount !== 0 && (task.trace.errorReason ?? `${task.trace.errorCount} steps marked ERROR in task trace`),
  ].filter((gap): gap is string => typeof gap === 'string')
  const result = { model: model.modelId ?? model.name, traceId: task.trace.id, traceIds: details.map(item => item.trace.id),
    spans: task.spans.length,
    errors: details.reduce((sum, item) => sum + item.trace.errorCount, 0),
    routines, replies, scheduleSetupAccepted: gaps.length === 0, gaps }
  fs.writeFileSync(path.join(output, 'result.json'), JSON.stringify(result, null, 2), { mode: 0o600 })
  console.log(JSON.stringify({ output, model: result.model, traceId: result.traceId, spans: result.spans,
    errors: result.errors, routines: routines.map(item => ({ id: item.id, state: item.state, revision: item.revision,
      at: 'at' in item.spec ? item.spec.at : undefined, timezone: 'timezone' in item.spec ? item.spec.timezone : undefined,
      days: 'days' in item.spec ? item.spec.days : undefined })), replies: result.replies.length,
    scheduleSetupAccepted: result.scheduleSetupAccepted, gaps }))
  if (!result.scheduleSetupAccepted) process.exitCode = 1
} finally { await runtime.finish() }
