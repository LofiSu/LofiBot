/** Read-only Worker replay against an exact locally downloaded historical video. */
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
import type { ToolRegistry } from '../../src/harness/tools.ts'
import { LocalTraceReader } from '../../src/trace-viewer/local-reader.ts'

const source = path.resolve(process.argv[2] ?? '')
const output = path.resolve(process.argv[3] ?? '')
if (!process.argv[2] || !process.argv[3] || !fs.statSync(source).isFile() || fs.existsSync(output)) {
  throw new Error('Usage: video-playback-replay.ts <local-video> <new-output-directory>')
}
fs.mkdirSync(output, { recursive: false, mode: 0o700 })
const repo = path.join(output, 'source')
fs.mkdirSync(repo)
fs.copyFileSync(source, path.join(repo, 'input.mp4'))
execFileSync('git', ['init', '-q', repo])
execFileSync('git', ['-C', repo, 'add', 'input.mp4'])
execFileSync('git', ['-C', repo, '-c', 'user.name=LofiBot Test', '-c', 'user.email=test@localhost', 'commit', '-qm', 'Add playback fixture'])
const configured = parseEnv(fs.readFileSync(path.join(os.homedir(), 'Library/Application Support/LofiBot/AlwaysOn/runtime.env'), 'utf8'))
const model = requireLiveModelFromEnv(configured)
const runtime = Runtime.create({ home: path.join(output, 'state'), model, env: {
  PATH: process.env.PATH, HOME: output, TMPDIR: process.env.TMPDIR,
  LOFIBOT_WORKSPACE_SOURCE_REPO: repo, LOFIBOT_BASH_ALLOW_NETWORK: '0',
  LOFIBOT_SANDBOX_READ_ISOLATION: 'strict', LOFIBOT_ALLOW_MOCK_FIXTURE: '0',
} })
const tracing = createAgentTracing({ LOFIBOT_TRACE_ENABLED: '1' }, String, undefined, { rawDir: path.join(output, 'traces') })!
const nativeTools = runtime['tools']
const allowed = new Set(['inspect_video'])
const tools = { memoryIndex: () => undefined,
  specsFor: async () => (await nativeTools.specsFor('worker', 'worker_video_replay')).filter(spec => allowed.has(spec.name)),
  invoke: async (call: Parameters<ToolRegistry['invoke']>[0], session: Parameters<ToolRegistry['invoke']>[1]) => {
    if (!allowed.has(call.name)) throw new Error(`Replay disallows tool ${call.name}`)
    return nativeTools.invoke(call, session)
  },
} as unknown as ToolRegistry
try {
  await runTurn({ model, tools, tracing, metrics: runtime.metrics, redact: String, log: () => {},
    journal: new SessionJournal(path.join(output, 'sessions'), runtime.store, () => {}),
    session: { id: 'worker_video_replay', role: 'worker' },
    maxSteps: 6,
    prompt: '历史用户说视频打不开，要求分析原因。请调用 inspect_video 检查当前工作区的 input.mp4，它会用固定的 ffprobe 参数读取封装、编码、B 帧和时长并用 ffmpeg 全片解码。区分这份 Drive 文件能否解码与当年聊天附件是否传输损坏；没有聊天附件原始字节就不要断言其根因。给出简短中文结论和复现命令。不要联网、修改文件、发布或发送消息。' })
  await tracing.flush()
  const reader = new LocalTraceReader(path.join(output, 'traces'))
  const detail = reader.detail(reader.list().traces.find(trace => trace.spanCount > 1)!.id)!
  fs.writeFileSync(path.join(output, 'trace.jsonl'), reader.requireRawJsonl(detail.trace.id), { mode: 0o600 })
  const final = detail.spans.filter(span => span.name === 'model.complete').at(-1)?.output
  fs.writeFileSync(path.join(output, 'result.json'), JSON.stringify({ model: model.modelId ?? model.name,
    final, traceId: detail.trace.id, spans: detail.spans.length, errors: detail.trace.errorCount }, null, 2), { mode: 0o600 })
  console.log(JSON.stringify({ output, spans: detail.spans.length, errors: detail.trace.errorCount }))
} finally { await tracing.shutdown(); await runtime.finish() }
