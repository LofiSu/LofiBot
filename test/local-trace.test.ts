import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { InMemorySpanExporter } from '@opentelemetry/sdk-trace'
import { createAgentTracing, type AgentTracing } from '../src/harness/tracing.ts'
import { LocalTraceReader } from '../src/trace-viewer/local-reader.ts'

const homes: string[] = []
const tracers: AgentTracing[] = []
afterEach(async () => {
  for (const tracer of tracers.splice(0)) await tracer.shutdown()
  for (const home of homes.splice(0)) fs.rmSync(home, { recursive: true, force: true })
  vi.restoreAllMocks()
})
function fixture() {
  const rawDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lofibot-raw-trace-'))
  homes.push(rawDir)
  const exporter = new InMemorySpanExporter()
  const tracer = createAgentTracing({ LOFIBOT_TRACE_ENABLED: '1' }, () => '[filtered]', exporter, { rawDir, project: 'Local acceptance' })!
  tracers.push(tracer)
  return { rawDir, exporter, tracer }
}

it('reads the complete original owner request from a JSON-encoded inbox envelope', async () => {
  const { rawDir, tracer } = fixture()
  const text = '完整任务原文，保留换行和所有更正\n'.repeat(800)
  let id = ''
  await tracer.run('personal.case', 'CHAIN', {}, { case: 'reminders' }, async () => {
    id = tracer.carrier()!.traceId
    tracer.event('inbox.accept', {}, { payload: JSON.stringify({ version: 1, trigger: { text } }) })
  })
  await tracer.flush()
  const reader = new LocalTraceReader(rawDir)
  expect(reader.detail(id)!.trace.request).toBe(text)
  expect(reader.list().traces[0]!.request).toBe(text)
})

it('retains full long nested model input, output, raw attributes and actual usage without display redaction', async () => {
  const { rawDir, exporter, tracer } = fixture()
  const content = 'private original '.repeat(20_000)
  const input = { messages: Array.from({ length: 90 }, (_, i) => ({ role: 'user', content: `${i}:${content}` })), apiKey: 'test-owned-value' }
  let id = ''
  await tracer.run('agent.turn', 'CHAIN', { 'session.id': 'private-session' }, { text: content }, async () => {
    id = tracer.carrier()!.traceId
    return tracer.run('model.complete', 'LLM', { 'llm.model_name': 'actual-test-model' }, input,
      async () => ({ text: content, usage: { inputTokens: 123, outputTokens: 45, totalTokens: 168 } }))
  })
  await tracer.flush()
  const reader = new LocalTraceReader(rawDir)
  const detail = reader.detail(id)!
  expect(detail.truncated).toBe(false)
  expect(detail.spans).toHaveLength(2)
  const model = detail.spans.find(span => span.name === 'model.complete')!
  expect(model.input).toEqual(input)
  expect(model.output).toEqual({ text: content, usage: { inputTokens: 123, outputTokens: 45, totalTokens: 168 } })
  expect(model.attributes['llm.token_count.total']).toBe(168)
  expect(model.model).toBe('actual-test-model')
  expect(reader.list().traces[0]?.request).toBe(content)
  // Collector payloads remain independently bounded; the local record is authoritative.
  expect(JSON.stringify(exporter.getFinishedSpans().map(span => span.attributes))).not.toContain('test-owned-value')
  const lines = fs.readdirSync(rawDir).flatMap(name => fs.readFileSync(path.join(rawDir, name), 'utf8').trim().split('\n'))
  expect(lines.every(line => JSON.parse(line).trace_id === id)).toBe(true)
})

it('merges parent and child journals across independent tracing instances and preserves full failure reasons', async () => {
  const { rawDir, tracer } = fixture()
  let id = ''
  const failure = new Error('unabridged failure '.repeat(2000))
  await tracer.run('personal.case', 'CHAIN', {}, { case: 'reminders' }, async () => {
    const parent = tracer.carrier()!
    id = parent.traceId
    const child = createAgentTracing({ LOFIBOT_TRACE_ENABLED: '1' }, String, new InMemorySpanExporter(), { rawDir, parent })!
    tracers.push(child)
    await expect(child.run('tool.invoke', 'TOOL', { 'tool.name': 'real-tool' }, {}, async () => { throw failure })).rejects.toBe(failure)
    await child.shutdown()
  })
  await tracer.flush()
  const detail = new LocalTraceReader(rawDir).detail(id)!
  expect(detail.truncated).toBe(false)
  const root = detail.spans.find(span => !span.parentId)!
  const tool = detail.spans.find(span => span.name === 'tool.invoke')!
  expect(tool.parentId).toBe(root.id)
  expect(tool.status).toBe('ERROR')
  expect(tool.attributes['error.message']).toBe(failure.message)
  expect(tool.attributes['error.stack']).toBe(failure.stack)
  expect(detail.trace.executionStatus).toBe('finished')
  expect(detail.trace.errorCount).toBe(1)
})

it('marks a closed trace with an unfinished ticket as incomplete', async () => {
  const { rawDir, tracer } = fixture()
  let id = ''
  await tracer.run('routine.fire', 'CHAIN', {}, { text: 'market close' }, async () => {
    id = tracer.carrier()!.traceId
    tracer.event('domain.ticket.created', {}, { ticketId: 'ticket_1' })
    await expect(tracer.run('model.complete', 'LLM', {}, {}, async () => {
      throw new Error('HttpOpenAI 429: quota exhausted')
    })).rejects.toThrow('429')
  })
  await tracer.flush()
  const detail = new LocalTraceReader(rawDir).detail(id)!
  expect(detail.trace.executionStatus).toBe('incomplete')
  expect(detail.trace.errorCount).toBe(1)
  expect(detail.trace.errorReason).toContain('quota exhausted')
  expect(detail.spans.find(span => span.name === 'model.complete')?.attributes['error.message']).toContain('quota exhausted')
})

it('does not execute getters or toJSON and snapshots inputs before the operation mutates them', async () => {
  const { rawDir, tracer } = fixture()
  let executed = 0
  const input = { text: 'before', get unsafe() { executed++; throw Error('getter') }, toJSON() { executed++; throw Error('toJSON') } }
  let id = ''
  await tracer.run('agent.turn', 'CHAIN', {}, input, async () => { id = tracer.carrier()!.traceId; input.text = 'after' })
  await tracer.flush()
  expect(executed).toBe(0)
  const saved = new LocalTraceReader(rawDir).detail(id)!.spans[0]!.input as Record<string, unknown>
  expect(saved.text).toBe('before')
  expect(saved.unsafe).toEqual({ $trace: 'accessor', captured: false })
})

it('retains an unfinished span after flush and marks a crash-torn journal incomplete', async () => {
  const { rawDir, tracer } = fixture()
  let unblock!: () => void
  let id = ''
  const work = tracer.run('agent.turn', 'CHAIN', {}, { text: 'in progress' }, async () => {
    id = tracer.carrier()!.traceId
    await new Promise<void>(resolve => { unblock = resolve })
  })
  await tracer.flush()
  const reader = new LocalTraceReader(rawDir)
  expect(reader.detail(id)!.trace.executionStatus).toBe('running')
  fs.appendFileSync(path.join(rawDir, fs.readdirSync(rawDir)[0]!), '{"torn":')
  expect(reader.detail(id)!.truncated).toBe(true)
  // Restore the intentionally corrupted tail before allowing the queued end record.
  const file = path.join(rawDir, fs.readdirSync(rawDir)[0]!)
  const text = fs.readFileSync(file, 'utf8')
  fs.writeFileSync(file, text.slice(0, text.lastIndexOf('\n') + 1))
  unblock()
  await work
})

it('keeps actual work and local capture independent of an unavailable collector', async () => {
  const { rawDir } = fixture()
  const tracer = createAgentTracing({ LOFIBOT_TRACE_ENABLED: '1', LOFIBOT_TRACE_ENDPOINT: 'http://127.0.0.1:1/v1/traces' }, String, undefined, { rawDir })!
  tracers.push(tracer)
  let id = ''
  const started = performance.now()
  expect(await tracer.run('agent.turn', 'CHAIN', {}, { text: 'collector offline' }, async () => { id = tracer.carrier()!.traceId; return 42 })).toBe(42)
  expect(performance.now() - started).toBeLessThan(200)
  await tracer.flush()
  expect(new LocalTraceReader(rawDir).detail(id)!.spans[0]!.output).toBe(42)
})

it('reports local write failure without failing work or leaking original payloads to stderr', async () => {
  const { rawDir } = fixture()
  const blocked = path.join(rawDir, 'not-a-directory')
  fs.writeFileSync(blocked, '')
  const warning = vi.spyOn(process.stderr, 'write').mockReturnValue(true)
  const tracer = createAgentTracing({ LOFIBOT_TRACE_ENABLED: '1' }, String, new InMemorySpanExporter(), { rawDir: blocked })!
  tracers.push(tracer)
  expect(await tracer.run('agent.turn', 'CHAIN', {}, { text: 'original-owned-private-data' }, async () => 'actual result')).toBe('actual result')
  await tracer.flush()
  expect(warning).toHaveBeenCalledTimes(1)
  expect(String(warning.mock.calls[0]![0])).toContain('Local JSONL capture failed')
  expect(String(warning.mock.calls[0]![0])).not.toContain('original-owned-private-data')
})

it('does not let a broken collector filter hide a committed local failure outcome', async () => {
  const { rawDir } = fixture()
  const tracer = createAgentTracing({ LOFIBOT_TRACE_ENABLED: '1' }, () => { throw Error('filter failed') }, new InMemorySpanExporter(), { rawDir })!
  tracers.push(tracer)
  let id = ''
  await tracer.run('agent.turn', 'CHAIN', {}, {}, async () => { id = tracer.carrier()!.traceId; tracer.outcome('actual failure', true) })
  await tracer.flush()
  const detail = new LocalTraceReader(rawDir).detail(id)!
  expect(detail.spans[0]!.status).toBe('ERROR')
  expect(detail.spans[0]!.outcome).toBe('actual failure')
})

it('skips malformed saved records with an explicit incomplete flag instead of losing valid steps', async () => {
  const { rawDir, tracer } = fixture()
  let id = ''
  await tracer.run('agent.turn', 'CHAIN', {}, { text: 'valid step' }, async () => { id = tracer.carrier()!.traceId })
  await tracer.flush()
  const file = path.join(rawDir, fs.readdirSync(rawDir)[0]!)
  fs.appendFileSync(file, JSON.stringify({ schema_version: 1, trace_id: id, span_id: 'a'.repeat(16), phase: 'start', attributes: {}, start_time: 123 }) + '\n')
  const detail = new LocalTraceReader(rawDir).detail(id)!
  expect(detail.truncated).toBe(true)
  expect(detail.spans).toHaveLength(1)
  expect(detail.spans[0]!.input).toEqual({ text: 'valid step' })
})

it('preserves nested Error causes, provider response fields and thrown JSON objects', async () => {
  const { rawDir, tracer } = fixture()
  const original = Object.assign(new Error('upstream failed', { cause: new Error('connection reset') }), { code: 'LIMIT', status: 429, response: { retry_after: 17, body: 'full response '.repeat(2000) } })
  const plain = { code: 'CUSTOM', details: { scope: ['tools', 'models'], retry: false } }
  let id = ''
  await tracer.run('agent.turn', 'CHAIN', {}, {}, async () => {
    id = tracer.carrier()!.traceId
    await expect(tracer.run('error.with-cause', 'TOOL', {}, {}, async () => { throw original })).rejects.toBe(original)
    await expect(tracer.run('error.plain-object', 'TOOL', {}, {}, async () => { throw plain })).rejects.toBe(plain)
  })
  await tracer.flush()
  const detail = new LocalTraceReader(rawDir).detail(id)!
  const saved = detail.spans.find(span => span.name === 'error.with-cause')!.attributes['error.original'] as Record<string, unknown>
  expect(saved).toMatchObject({ message: original.message, code: 'LIMIT', status: 429, response: original.response, cause: { message: 'connection reset' } })
  expect(detail.spans.find(span => span.name === 'error.plain-object')!.attributes['error.original']).toEqual(plain)
})

it('shows a native timeout reason in the JSONL error span', async () => {
  const { rawDir, tracer } = fixture()
  const timeout = new DOMException('The operation was aborted due to timeout', 'TimeoutError')
  let id = ''
  await tracer.run('agent.turn', 'CHAIN', {}, {}, async () => {
    id = tracer.carrier()!.traceId
    await expect(tracer.run('model.complete', 'LLM', {}, {}, async () => { throw timeout })).rejects.toBe(timeout)
  })
  await tracer.flush()
  const span = new LocalTraceReader(rawDir).detail(id)!.spans.find(row => row.name === 'model.complete')!
  expect(span.attributes['error.type']).toBe('TimeoutError')
  expect(span.attributes['error.message']).toBe('The operation was aborted due to timeout')
  expect(span.attributes['error.original']).toMatchObject({ name: 'TimeoutError', message: timeout.message })
})

it('never invokes custom thrown-error getters, including collector error capture', async () => {
  const { rawDir, tracer } = fixture()
  let executed = 0
  const original = new Error('initial')
  for (const key of ['name', 'message', 'stack']) Object.defineProperty(original, key, { configurable: true, get() { executed++; throw Error('accessor invoked') } })
  let id = ''
  await tracer.run('agent.turn', 'CHAIN', {}, {}, async () => {
    id = tracer.carrier()!.traceId
    let caught: unknown
    try { await tracer.run('error.accessors', 'TOOL', {}, {}, async () => { throw original }) } catch (error) { caught = error }
    expect(caught === original).toBe(true)
  })
  await tracer.flush()
  expect(executed).toBe(0)
  const span = new LocalTraceReader(rawDir).detail(id)!.spans.find(span => span.name === 'error.accessors')!
  expect(span.status).toBe('ERROR')
  expect((span.attributes['error.original'] as Record<string, unknown>).message).toEqual({ $trace: 'accessor', captured: false })
})
