import { spawnSync } from 'node:child_process'
import { afterEach, expect, it, vi } from 'vitest'
import { InMemorySpanExporter } from '@opentelemetry/sdk-trace'
import { createAgentTracing } from '../src/harness/tracing.ts'

const traces: ReturnType<typeof createAgentTracing>[] = []
afterEach(async () => { for (const trace of traces.splice(0)) await trace?.shutdown(); vi.unstubAllEnvs() })
function setup() {
  const exporter = new InMemorySpanExporter()
  const tracing = createAgentTracing({ LOFIBOT_TRACE_ENABLED: '1' }, text => text.replaceAll('known-secret', '[redacted]'), exporter)!
  traces.push(tracing)
  return { exporter, tracing }
}

it('exports nested OpenInference spans with redacted bounded payloads and original results', async () => {
  const { exporter, tracing } = setup()
  const result = await tracing.run('agent.turn', 'CHAIN', { 'session.id': 's1', 'lofibot.ticket_id': 't1' }, undefined, async () => {
    return tracing.run('model.complete', 'LLM', { 'llm.model_name': 'fixture' }, {
      messages: [{ content: 'known-secret' }], password: 'short', nested: { apiKey: 'other-secret' },
      toolImage: { data: 'raw-image-bytes' }, long: 'x'.repeat(100_000),
    }, async () => ({ text: 'known-secret', authorization: 'credential' }))
  })
  expect(result.text).toBe('known-secret')
  await tracing.flush()
  const spans = exporter.getFinishedSpans()
  const root = spans.find(span => span.name === 'agent.turn')!
  const model = spans.find(span => span.name === 'model.complete')!
  expect(model.spanContext().traceId).toBe(root.spanContext().traceId)
  expect(model.parentSpanContext?.spanId).toBe(root.spanContext().spanId)
  expect(model.attributes['openinference.span.kind']).toBe('LLM')
  const attrs = JSON.stringify(spans.map(span => span.attributes))
  for (const secret of ['known-secret', 'other-secret', 'short', 'raw-image-bytes', 'credential']) expect(attrs).not.toContain(secret)
  expect(String(model.attributes['input.value']).length).toBeLessThanOrEqual(16_384)
})

it('isolates overlapping turn parents and preserves thrown error identity and exports actionable exception details', async () => {
  const { exporter, tracing } = setup()
  const error = new Error('unknown-private-value')
  await Promise.all(['a', 'b'].map(id => tracing.run(id, 'CHAIN', {}, undefined, async () => {
    await Promise.resolve()
    await expect(tracing.run('tool.invoke', 'TOOL', {}, { password: 'xyz' }, async () => { throw error })).rejects.toBe(error)
  })))
  await tracing.flush()
  const spans = exporter.getFinishedSpans()
  for (const child of spans.filter(span => span.name === 'tool.invoke')) {
    expect(spans.some(root => ['a', 'b'].includes(root.name) && root.spanContext().spanId === child.parentSpanContext?.spanId && root.spanContext().traceId === child.spanContext().traceId)).toBe(true)
    expect(child.status.code).toBe(2)
    expect(child.status.message).toBe('unknown-private-value')
    expect(child.attributes['error.type']).toBe('Error')
    expect(child.attributes['error.message']).toBe('unknown-private-value')
    expect(child.attributes['error.stack']).toContain('unknown-private-value')
  }

})

it('does not initialize tracing by default or for unsafe endpoints', () => {
  expect(createAgentTracing({}, String)).toBeUndefined()
  expect(createAgentTracing({ LOFIBOT_TRACE_ENABLED: '0' }, String)).toBeUndefined()
  for (const endpoint of ['https://example.com/v1/traces', 'http://user:pass@localhost:6006/v1/traces', 'not-url']) {
    expect(createAgentTracing({ LOFIBOT_TRACE_ENABLED: '1', LOFIBOT_TRACE_ENDPOINT: endpoint }, String)).toBeUndefined()
  }
})

it('keeps operations independent of collector refusal and bounds shutdown', async () => {
  const tracing = createAgentTracing({ LOFIBOT_TRACE_ENABLED: '1', LOFIBOT_TRACE_ENDPOINT: 'http://127.0.0.1:1/v1/traces' }, String)!
  traces.push(tracing)
  const start = performance.now()
  expect(await tracing.run('model.complete', 'LLM', {}, {}, async () => 42)).toBe(42)
  expect(performance.now() - start).toBeLessThan(200)
  await expect(tracing.flush()).resolves.toBeUndefined()
  await expect(tracing.shutdown()).resolves.toBeUndefined()
  expect(performance.now() - start).toBeLessThan(2500)
})


it('omits oversized embedded JSON, data URLs, binary and error fields', async () => {
  const { exporter, tracing } = setup()
  await tracing.run('model.complete', 'LLM', {}, {
    messages: [{ content: JSON.stringify({ password: 'oversize-secret', padding: 'x'.repeat(20_000) }) }],
    other: 'data:image/png;base64,PRIVATE_IMAGE', error: 'private-exception-body',
    result: JSON.stringify({ error: 'private-next-round-error' }), binary: Buffer.from('secret-buffer'),
  }, async () => 'ok')
  await tracing.flush()
  const input = String(exporter.getFinishedSpans()[0]!.attributes['input.value'])
  expect(() => JSON.parse(input)).not.toThrow()
  for (const text of ['oversize-secret', 'PRIVATE_IMAGE', 'private-exception-body', 'private-next-round-error', 'secret-buffer']) expect(input).not.toContain(text)
})

it('does not propagate synchronous exporter failures or serialization failures', async () => {
  const tracing = createAgentTracing({ LOFIBOT_TRACE_ENABLED: '1' }, () => { throw new Error('redactor failed') }, {
    export() { throw new Error('export failed') }, shutdown: async () => {},
  })!
  traces.push(tracing)
  let calls = 0
  const unsafe = { get value() { throw new Error('getter executed') } }
  expect(await tracing.run('model.complete', 'LLM', { model: 'test' }, unsafe, async () => ++calls)).toBe(1)
  await expect(tracing.flush()).resolves.toBeUndefined()
  expect(calls).toBe(1)
})

it('bounds shutdown with an exporter that never completes', async () => {
  const tracing = createAgentTracing({ LOFIBOT_TRACE_ENABLED: '1' }, String, {
    export() {}, shutdown: async () => {},
  })!
  traces.push(tracing)
  await tracing.run('tool.invoke', 'TOOL', {}, {}, async () => 'done')
  const start = performance.now()
  await tracing.shutdown()
  expect(performance.now() - start).toBeLessThan(1500)
})

it('rejects snapshotted ambient OTLP authorization before creating the exporter', () => {
  vi.stubEnv('OTEL_EXPORTER_OTLP_HEADERS', 'authorization=Bearer%20private-ambient')
  expect(createAgentTracing({ LOFIBOT_TRACE_ENABLED: '1' }, String)).toBeUndefined()
  vi.stubEnv('OTEL_EXPORTER_OTLP_HEADERS', '')
  vi.stubEnv('OTEL_EXPORTER_OTLP_TRACES_HEADERS', 'cookie=private-cookie')
  expect(createAgentTracing({ LOFIBOT_TRACE_ENABLED: '1' }, String)).toBeUndefined()
})


it('does not load any OpenTelemetry SDK or exporter when tracing is disabled', () => {
  const source = `
    import { createRequire } from 'node:module';
    import { createAgentTracing } from './src/harness/tracing.ts';
    const require = createRequire(import.meta.url);
    if (createAgentTracing({}, String) !== undefined) process.exit(2);
    if (Object.keys(require.cache).some(file => file.includes('@opentelemetry'))) process.exit(3);
  `
  const result = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', source], {
    cwd: new URL('..', import.meta.url), encoding: 'utf8',
  })
  expect(result.status, result.stderr).toBe(0)
})

it('redacts known numeric credentials while retaining benign numeric values', async () => {
  const exporter = new InMemorySpanExporter()
  const tracing = createAgentTracing({ LOFIBOT_TRACE_ENABLED: '1' }, text => text.replaceAll('8391', '[redacted]'), exporter)!
  traces.push(tracing)
  await tracing.run('tool.invoke', 'TOOL', {}, { otp: 8391, text: '8391', benign: 42, zero: 0, enabled: true }, async () => ({ value: 8391, ordinary: 3.14 }))
  await tracing.flush()
  const attributes = exporter.getFinishedSpans()[0]!.attributes
  expect(JSON.parse(String(attributes['input.value']))).toEqual({ otp: '[redacted]', text: '[redacted]', benign: 42, zero: 0, enabled: true })
  expect(JSON.parse(String(attributes['output.value']))).toEqual({ value: '[redacted]', ordinary: 3.14 })
  expect(JSON.stringify(attributes)).not.toContain('8391')
})

it('reads at most 64 own property descriptors without invoking accessors', async () => {
  const { exporter, tracing } = setup()
  const target: Record<string, unknown> = {}
  let getterCalls = 0
  Object.defineProperty(target, 'getter', { enumerable: true, get() { getterCalls++; return 'private-getter-value' } })
  for (let index = 0; index < 1000; index++) target[`field${index}`] = index
  let descriptorReads = 0
  const input = new Proxy(target, {
    getOwnPropertyDescriptor(object, key) { descriptorReads++; return Reflect.getOwnPropertyDescriptor(object, key) },
  })
  await tracing.run('tool.invoke', 'TOOL', {}, input, async () => 'done')
  await tracing.flush()
  expect(descriptorReads).toBe(64)
  expect(getterCalls).toBe(0)
  const captured = JSON.parse(String(exporter.getFinishedSpans()[0]!.attributes['input.value']))
  expect(Object.keys(captured)).toHaveLength(64)
  expect(captured.getter).toBe('[accessor omitted]')
  expect(captured).not.toHaveProperty('field63')
})

it('redacts known boolean credentials while retaining benign primitive types', async () => {
  const exporter = new InMemorySpanExporter()
  const tracing = createAgentTracing({ LOFIBOT_TRACE_ENABLED: '1' }, text => text.replaceAll('false', '[redacted]'), exporter)!
  traces.push(tracing)
  await tracing.run('tool.invoke', 'TOOL', {}, { flag: false, text: 'false', benign: true, ordinary: 42 }, async () => false)
  await tracing.flush()
  const attributes = exporter.getFinishedSpans()[0]!.attributes
  expect(JSON.parse(String(attributes['input.value']))).toEqual({ flag: '[redacted]', text: '[redacted]', benign: true, ordinary: 42 })
  expect(JSON.parse(String(attributes['output.value']))).toBe('[redacted]')
})

it('exports measured model usage as OpenInference counters without guessing missing usage', async () => {
  const { tracing, exporter } = setup()
  await tracing.run('model.complete', 'LLM', {}, {}, async () => ({ text: 'done', usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 } }))
  await tracing.run('model.complete', 'LLM', {}, {}, async () => ({ text: 'unknown' }))
  await tracing.flush()
  const [measured, unknown] = exporter.getFinishedSpans()
  expect(measured?.attributes).toMatchObject({ 'llm.token_count.prompt': 100, 'llm.token_count.completion': 20, 'llm.token_count.total': 120 })
  expect(unknown?.attributes).not.toHaveProperty('llm.token_count.total')
})
