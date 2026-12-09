/** A private, no-tools live replay of the historical model-metadata question. */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { parseEnv } from 'node:util'
import { Runtime } from '../../src/runtime.ts'
import { requireLiveModelFromEnv } from '../../src/harness/model.ts'
import { runTurn } from '../../src/harness/loop.ts'
import { SessionJournal } from '../../src/harness/session.ts'
import { createAgentTracing } from '../../src/harness/tracing.ts'
import type { ToolRegistry } from '../../src/harness/tools.ts'
import { LocalTraceReader } from '../../src/trace-viewer/local-reader.ts'

const output = path.resolve(process.argv[2] ?? '')
if (!process.argv[2] || fs.existsSync(output)) throw new Error('Usage: model-route-probe.ts <new-output-directory>')
fs.mkdirSync(output, { recursive: false, mode: 0o700 })
const configured = parseEnv(fs.readFileSync(path.join(os.homedir(), 'Library/Application Support/LofiBot/AlwaysOn/runtime.env'), 'utf8'))
const model = requireLiveModelFromEnv(configured)
const runtime = Runtime.create({ home: path.join(output, 'state'), model })
const tracing = createAgentTracing({ LOFIBOT_TRACE_ENABLED: '1' }, String, undefined, { rawDir: path.join(output, 'traces') })!
const noTools = { memoryIndex: () => undefined, specsFor: async () => [], invoke: async () => { throw new Error('No tools allowed in this probe') } } as unknown as ToolRegistry
try {
  await runTurn({ model, tools: noTools, tracing, metrics: runtime.metrics, redact: String, log: () => {},
    journal: new SessionJournal(path.join(output, 'sessions'), runtime.store, () => {}),
    session: { id: 'worker_model_route_probe', role: 'worker' },
    prompt: '仅做模型路由测试。请检查你这一轮实际可见的运行时元数据，报告底层推理模型的精确 model ID、提供商，以及这些值来自哪个可读取字段。若没有可见字段，请明确写“不可见”，不要根据名称、回答风格或训练记忆猜测，也不要调用工具。' })
  await tracing.flush()
  const reader = new LocalTraceReader(path.join(output, 'traces'))
  const detail = reader.detail(reader.list().traces.find(trace => trace.spanCount > 1)!.id)!
  fs.writeFileSync(path.join(output, 'trace.jsonl'), reader.requireRawJsonl(detail.trace.id), { mode: 0o600 })
  const text = detail.spans.filter(span => span.name === 'model.complete').at(-1)?.output
  fs.writeFileSync(path.join(output, 'result.json'), JSON.stringify({ configuredModel: model.modelId ?? model.name, modelOutput: text,
    traceId: detail.trace.id, spans: detail.spans.length, errors: detail.trace.errorCount }, null, 2), { mode: 0o600 })
  console.log(JSON.stringify({ output, configuredModel: model.modelId ?? model.name,
    spans: detail.spans.length, errors: detail.trace.errorCount }))
  if (detail.trace.errorCount !== 0 || !text || typeof text !== 'object'
    || typeof (text as { text?: unknown }).text !== 'string' || !(text as { text: string }).text.trim()) {
    throw new Error(`Model route probe failed; inspect ${path.join(output, 'trace.jsonl')} and result.json`)
  }
} finally { await tracing.shutdown(); await runtime.finish() }
