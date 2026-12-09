/** Historical daily-reading correction replay with a live model and isolated state. */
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
import { RoutineScheduler } from '../../src/harness/routines.ts'
import type { ToolRegistry } from '../../src/harness/tools.ts'
import type { Disposition, Ticket, Trigger } from '../../src/shared/types.ts'

const output = path.resolve(process.argv[2] ?? '')
if (!process.argv[2] || fs.existsSync(output)) throw new Error('Usage: daily-reading-replay.ts <new-output-directory>')
fs.mkdirSync(output, { recursive: false, mode: 0o700 })
const repo = path.join(output, 'source')
fs.mkdirSync(repo)
execFileSync('git', ['init', '-q', repo])
const configured = parseEnv(fs.readFileSync(path.join(os.homedir(), 'Library/Application Support/LofiBot/AlwaysOn/runtime.env'), 'utf8'))
const model = requireLiveModelFromEnv(configured)
let now = Date.parse('2026-12-06T00:00:00.000Z')
const runtime = Runtime.create({ home: path.join(output, 'state'), model, now: () => new Date(now).toISOString(),
  env: { PATH: process.env.PATH, HOME: output, TMPDIR: process.env.TMPDIR,
    LOFIBOT_WORKSPACE_SOURCE_REPO: repo, LOFIBOT_BASH_ALLOW_NETWORK: '0',
    LOFIBOT_SANDBOX_READ_ISOLATION: 'strict', LOFIBOT_ALLOW_MOCK_FIXTURE: '0' } })
const tracing = createAgentTracing({ LOFIBOT_TRACE_ENABLED: '1' }, String, undefined, { rawDir: path.join(output, 'traces') })!
const owner = { source: 'cli' as const, thread: 'local', actor: 'owner' }
const oneSentence = { id: 'daily-sentence', at: '08:00', timezone: 'Asia/Shanghai',
  prompt: '每天写一句简短的话给我。' }
const reading = { id: 'mao-reading', at: '21:00', timezone: 'Asia/Shanghai',
  prompt: '每天推一篇《毛泽东选集》导读，按顺序继续；长篇可拆分，写背景、思路、关键观点和一道思考题。下一次从《湖南农民运动考察报告》第一部分开始。' }
runtime.managedRoutines.create(owner, oneSentence, now)
runtime.managedRoutines.create(owner, reading, now)
runtime.start({ inbox: true, routines: false })
runtime.daemon.stop()
const journal = new SessionJournal(path.join(output, 'sessions'), runtime.store, () => {})
const reports: { ticketId: string; text: string; deliver: boolean }[] = []
function ticket(id: string, text: string): void {
  const at = new Date(now).toISOString()
  const trigger: Trigger = { id: `${id}-trigger`, source: 'cli', threads: [{ source: 'cli', id: 'local' }],
    actor: { source: 'cli', id: 'owner' }, human: true, at, text,
    channel: { source: 'cli', thread: 'local' }, meta: {} }
  runtime.store.putDoc('trigger', trigger.id, trigger)
  runtime.store.putDoc('disposition', trigger.id, { at, fanout: [], context: [] } satisfies Disposition)
  runtime.store.putDoc('ticket', id, { id, channels: [trigger.channel], originTriggerId: trigger.id } as Ticket)
}
async function worker(id: string, prompt: string, allowed: string[]): Promise<void> {
  const native = runtime['tools']
  const names = new Set([...allowed, 'report_to_router'])
  const tools = { memoryIndex: () => undefined,
    specsFor: async () => (await native.specsFor('worker', `worker_${id}`)).filter(spec => names.has(spec.name)),
    invoke: async (call: Parameters<ToolRegistry['invoke']>[0], session: Parameters<ToolRegistry['invoke']>[1]) => {
      if (!names.has(call.name)) throw new Error(`Replay disallows tool ${call.name}`)
      if (call.name === 'report_to_router') {
        const report = { ticketId: id, text: String(call.args.text ?? ''), deliver: call.args.deliver === true }
        reports.push(report)
        return { surfaced: true, verdict: 'deliver', deliver: report.deliver, localReplay: true }
      }
      return native.invoke(call, session)
    },
  } as unknown as ToolRegistry
  await runTurn({ model, tools, tracing, metrics: runtime.metrics, redact: String, log: () => {}, journal,
    session: { id: `worker_${id}`, role: 'worker', ticketId: id }, maxSteps: 8, prompt })
}
try {
  ticket('reading-update', '每天早上九点给我推送吧')
  await worker('reading-update',
    '历史对话里已有两个不同的每日任务：daily-sentence 在北京时间 08:00 发一句话，mao-reading 在北京时间 21:00 推《毛泽东选集》导读。主人刚说“每天早上九点给我推送吧”，所指是导读。请用 manage_routine 查看并把 mao-reading 改为 Asia/Shanghai 09:00，保留原导读 prompt；不要改 daily-sentence。完成后用 report_to_router 简要报告。这个隔离重放只在本地捕获报告，不向外发送。',
    ['manage_routine'])
  const afterUpdate = runtime.managedRoutines.list(owner)
  fs.writeFileSync(path.join(output, 'after-update.json'), JSON.stringify(afterUpdate, null, 2), { mode: 0o600 })
  const updatedReading = afterUpdate.find(item => item.id === 'mao-reading')
  const unchangedSentence = afterUpdate.find(item => item.id === 'daily-sentence')
  if (!updatedReading || !('at' in updatedReading.spec) || updatedReading.spec.at !== '09:00'
    || updatedReading.spec.timezone !== 'Asia/Shanghai' || !unchangedSentence
    || !('at' in unchangedSentence.spec) || unchangedSentence.spec.at !== '08:00') {
    throw new Error('Daily reading correction changed the wrong routine or time')
  }
  const lastRun = new Map(['daily-sentence', 'mao-reading'].map(id => [id, runtime.store.routineLastRun(id)]))
  const fired: Trigger[] = []
  const scheduler = new RoutineScheduler(() => runtime.managedRoutines.active(), {
    now: () => now,
    lastRun: id => lastRun.get(id),
    saveLastRun: (id, at) => { lastRun.set(id, at) },
    fire: trigger => { fired.push(trigger); return 'stored' },
    trigger: (spec, at) => runtime.managedRoutines.occurrence(spec, at),
  })
  now = Date.parse('2026-12-06T01:00:00.000Z')
  const firstNine = scheduler.tick(now)
  now = Date.parse('2026-12-07T00:00:00.000Z')
  const atEight = scheduler.tick(now)
  now = Date.parse('2026-12-07T01:00:00.000Z')
  const atNine = scheduler.tick(now)
  fs.writeFileSync(path.join(output, 'scheduler.json'), JSON.stringify({ firstNine, atEight, atNine, fired }, null, 2), { mode: 0o600 })
  if (!atEight.includes('daily-sentence') || atEight.includes('mao-reading')
    || !atNine.includes('mao-reading') || atNine.includes('daily-sentence')) {
    throw new Error('Daily scheduler did not fire the separate 08:00 and 09:00 routines')
  }
  const occurrence = runtime.managedRoutines.occurrence(updatedReading.spec, new Date(now).toISOString())
  fs.writeFileSync(path.join(output, 'occurrence.json'), JSON.stringify(occurrence, null, 2), { mode: 0o600 })
  ticket('reading-wake', occurrence.text)
  await worker('reading-wake',
    `${occurrence.text}\n\n这是北京时间 09:00 的隔离验收唤醒。请写一篇《湖南农民运动考察报告》第一部分“农民问题的严重性”导读，说明历史背景、主要思路、关键观点、今天值得带走的分析方法，并留一道思考题。把可核实的史实和你的解释分开；不要编造原文引句。\n\n本次验收提供两条已核对的来源，必须在成品中附原始链接：\n1. 共产党员网原文 https://www.12371.cn/2012/08/10/ARTI1344591155352514.shtml ：第一部分从五县、1月4日至2月5日共32天的实地调查开始，接着谈几万万农民将起来，以及革命者在农民面前要选站在前头领导、后头批评还是对面反对。\n2. 中国国家博物馆馆藏说明 https://www.chnmuseum.cn/zp/zpml/gmww/202112/t20211207_252751.shtml ：报告据1927年1月4日至2月5日的五县调查写成，3月在《战士》周报公开发表，4月由长江书店出单行本。\n\n注意原文的章节边界：“孙中山致力国民革命四十年……”出现在后面的“糟得很”和“好得很”一节，不在第一部分。不要把后文的内容说成第一部分原文。用 report_to_router 提交中文成品。`,
    [])
  await tracing.flush()
  const reader = new LocalTraceReader(path.join(output, 'traces'))
  const traces = reader.list().traces.filter(item => item.spanCount > 1)
  for (const [index, item] of traces.entries()) {
    const detail = reader.detail(item.id)!
    fs.writeFileSync(path.join(output, `trace-${index + 1}.jsonl`), reader.requireRawJsonl(detail.trace.id), { mode: 0o600 })
  }
  const accepted = reports.some(item => item.ticketId === 'reading-update' && item.deliver)
    && reports.some(item => item.ticketId === 'reading-wake' && item.deliver
      && item.text.includes('湖南农民运动')
      && item.text.includes('https://www.12371.cn/2012/08/10/ARTI1344591155352514.shtml')
      && item.text.includes('https://www.chnmuseum.cn/zp/zpml/gmww/202112/t20211207_252751.shtml'))
    && traces.length >= 2 && traces.every(item => item.errorCount === 0)
  const result = { model: model.modelId ?? model.name, accepted, reports, traces: traces.map(item =>
    ({ id: item.id, spans: item.spanCount, errors: item.errorCount })) }
  fs.writeFileSync(path.join(output, 'result.json'), JSON.stringify(result, null, 2), { mode: 0o600 })
  console.log(JSON.stringify({ output, ...result }))
  if (!accepted) throw new Error('Daily reading replay did not satisfy routine, report and trace acceptance')
} finally { await tracing.shutdown(); await runtime.finish() }
