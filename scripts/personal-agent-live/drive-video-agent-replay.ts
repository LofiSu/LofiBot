/** Live model, local read-only Drive fixture, and native Worker tools. */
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
import { HttpGoogleWorkspaceApi } from '../../src/connectors/google.ts'
import { normalizeConnectorConfig } from '../../src/connectors/config.ts'
import type { Ticket, Trigger, Disposition } from '../../src/shared/types.ts'
import type { ToolRegistry } from '../../src/harness/tools.ts'

const source = path.resolve(process.argv[2] ?? '')
const output = path.resolve(process.argv[3] ?? '')
if (!process.argv[2] || !process.argv[3] || !fs.statSync(source).isFile() || fs.existsSync(output)) {
  throw new Error('Usage: drive-video-agent-replay.ts <local-video> <new-output-directory>')
}
const bytes = fs.readFileSync(source)
fs.mkdirSync(output, { recursive: false, mode: 0o700 })
const repo = path.join(output, 'source')
fs.mkdirSync(repo)
execFileSync('git', ['init', '-q', repo])
const configured = parseEnv(fs.readFileSync(path.join(os.homedir(), 'Library/Application Support/LofiBot/AlwaysOn/runtime.env'), 'utf8'))
const model = requireLiveModelFromEnv(configured)
const modifiedAt = '2020-01-01T00:00:00.000Z'
const fileName = 'VideoBot playback delivery 720p.mp4'
const fileId = 'historical-video-fixture'
const api = new HttpGoogleWorkspaceApi({ accessToken: async () => 'fixture-token', invalidate: () => undefined }, {
  apiBase: 'https://drive-fixture.invalid',
  fetch: async input => {
    const url = new URL(String(input))
    if (url.searchParams.get('alt') === 'media') {
      if (!url.pathname.endsWith(`/${fileId}`)) return new Response(null, { status: 404 })
      return new Response(bytes, { headers: { 'content-type': 'video/mp4', 'content-length': String(bytes.length) } })
    }
    if (!url.searchParams.get('q')?.includes('name contains')) return new Response(JSON.stringify({ files: [] }))
    return new Response(JSON.stringify({ files: [{ id: fileId, name: fileName,
      mimeType: 'video/mp4', modifiedTime: modifiedAt }] }))
  },
})
const config = normalizeConnectorConfig({ enabled: true, google: { services: ['drive'] },
  wake: { enabled: false, source: 'cli', thread: 'local', services: ['drive'] } })
const at = new Date().toISOString()
const runtime = Runtime.create({ home: path.join(output, 'state'), model, connectors: config, connectorApi: api,
  env: { PATH: process.env.PATH, HOME: output, TMPDIR: process.env.TMPDIR,
    LOFIBOT_WORKSPACE_SOURCE_REPO: repo, LOFIBOT_BASH_ALLOW_NETWORK: '0',
    LOFIBOT_SANDBOX_READ_ISOLATION: 'strict', LOFIBOT_ALLOW_MOCK_FIXTURE: '0' } })
const trigger: Trigger = { id: 'drive-replay-owner', source: 'cli', threads: [{ source: 'cli', id: 'local' }],
  actor: { source: 'cli', id: 'owner' }, human: true, at, text: 'Diagnose my VideoBot video',
  channel: { source: 'cli', thread: 'local' }, meta: {} }
runtime.store.putDoc('trigger', trigger.id, trigger)
runtime.store.putDoc('disposition', trigger.id, { at, fanout: [], context: [] } satisfies Disposition)
runtime.store.putDoc('ticket', 'drive-replay', { id: 'drive-replay', channels: [trigger.channel], originTriggerId: trigger.id } as Ticket)
const tracing = createAgentTracing({ LOFIBOT_TRACE_ENABLED: '1' }, String, undefined, { rawDir: path.join(output, 'traces') })!
const nativeTools = runtime['tools']
const allowed = new Set(['find_drive_files', 'read_drive_file', 'inspect_video', 'report_to_router'])
let capturedReport: { text: string; deliver: boolean } | undefined
const tools = { memoryIndex: () => undefined,
  specsFor: async () => (await nativeTools.specsFor('worker', 'worker_drive-replay')).filter(spec => allowed.has(spec.name)),
  invoke: async (call: Parameters<ToolRegistry['invoke']>[0], session: Parameters<ToolRegistry['invoke']>[1]) => {
    if (!allowed.has(call.name)) throw new Error(`Replay disallows tool ${call.name}`)
    if (call.name === 'report_to_router') {
      capturedReport = { text: String(call.args.text ?? ''), deliver: call.args.deliver === true }
      return { surfaced: true, verdict: 'deliver', deliver: capturedReport.deliver, localReplay: true }
    }
    return nativeTools.invoke(call, session)
  },
} as unknown as ToolRegistry
try {
  await runTurn({ model, tools, tracing, metrics: runtime.metrics, redact: String, log: () => {},
    journal: new SessionJournal(path.join(output, 'sessions'), runtime.store, () => {}),
    session: { id: 'worker_drive-replay', role: 'worker', ticketId: 'drive-replay' }, maxSteps: 8,
    prompt: `历史任务：用户说 VideoBot 给的视频打不开。已授权的 Drive 中有一个名为 ${fileName} 的旧文件，最近文件索引不包含它。请自行按名称查找，下载到工作区，调用 inspect_video 检查视频编码和完整解码，再用中文说明这份 Drive 文件是否能播放。没有原聊天附件字节时，不要断言当年的传输故障原因。不要联网、修改、发布或发送消息。` })
  await tracing.flush()
  const reader = new LocalTraceReader(path.join(output, 'traces'))
  const detail = reader.detail(reader.list().traces.find(item => item.spanCount > 1)!.id)!
  fs.writeFileSync(path.join(output, 'trace.jsonl'), reader.requireRawJsonl(detail.trace.id), { mode: 0o600 })
  const toolsUsed = detail.spans.filter(span => span.name === 'tool.invoke' && span.status !== 'UNSET')
  const sequence = toolsUsed.map(span => span.attributes['tool.name'])
  const final = detail.spans.filter(span => span.name === 'model.complete' && span.status !== 'UNSET').at(-1)?.output
  const accepted = detail.trace.errorCount === 0
    && ['find_drive_files', 'read_drive_file', 'inspect_video', 'report_to_router'].every((name, index) => sequence[index] === name)
    && sequence.length === 4 && capturedReport?.deliver === true && Boolean(capturedReport.text)
  const result = { model: model.modelId ?? model.name, toolsUsed: sequence, accepted,
    capturedReport,
    final, traceId: detail.trace.id, spans: detail.spans.length, errors: detail.trace.errorCount }
  fs.writeFileSync(path.join(output, 'result.json'), JSON.stringify(result, null, 2), { mode: 0o600 })
  console.log(JSON.stringify({ output, ...result }))
  if (!accepted) throw new Error('Drive video replay did not complete the required traced tool sequence and report')
} finally { await tracing.shutdown(); await runtime.finish() }
