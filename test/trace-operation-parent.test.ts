import { expect, test } from 'vitest'
import { InMemorySpanExporter } from '@opentelemetry/sdk-trace'
import { createAgentTracing } from '../src/harness/tracing.ts'

// Two independent resumed tasks must not share a provider-wide parent.
test('uses an explicit host parent per operation and preserves concurrent async child context', async () => {
  const exporter = new InMemorySpanExporter()
  const tracing = createAgentTracing({ LOFIBOT_TRACE_ENABLED: '1' }, String, exporter)!
  const a = { traceId: 'a'.repeat(32), spanId: '1'.repeat(16), traceFlags: 1 }
  const b = { traceId: 'b'.repeat(32), spanId: '2'.repeat(16), traceFlags: 1 }
  try {
    await Promise.all([a, b].map(parent => tracing.run('resume', 'CHAIN', {}, undefined, async () => {
      await Promise.resolve()
      expect(tracing.carrier()?.traceId).toBe(parent.traceId)
      tracing.runSync('child', 'TOOL', {}, undefined, () => 42)
    }, parent)))
    await tracing.flush()
    const spans = exporter.getFinishedSpans()
    for (const parent of [a, b]) {
      const resume = spans.find(span => span.name === 'resume' && span.spanContext().traceId === parent.traceId)!
      expect(resume.parentSpanContext?.spanId).toBe(parent.spanId)
      expect(spans.find(span => span.name === 'child' && span.spanContext().traceId === parent.traceId)?.parentSpanContext?.spanId).toBe(resume.spanContext().spanId)
    }
    expect(tracing.carrier()).toBeUndefined()
  } finally { await tracing.shutdown() }
})

test('invalid operation carrier falls back to current context without disrupting work', async () => {
  const exporter = new InMemorySpanExporter()
  const tracing = createAgentTracing({ LOFIBOT_TRACE_ENABLED: '1' }, String, exporter)!
  try {
    tracing.runSync('root', 'CHAIN', {}, undefined, () => {
      const parent = tracing.carrier()!
      expect(tracing.runSync('invalid-parent', 'CHAIN', {}, undefined, () => tracing.carrier()?.traceId, { traceId: 'invalid', spanId: 'bad', traceFlags: 1 })).toBe(parent.traceId)
    })
    await tracing.flush()
    const spans = exporter.getFinishedSpans()
    expect(spans.find(span => span.name === 'invalid-parent')?.parentSpanContext?.spanId).toBe(spans.find(span => span.name === 'root')?.spanContext().spanId)
  } finally { await tracing.shutdown() }
})

test('records all contributing parents as standard span links for coalesced work', async () => {
  const exporter = new InMemorySpanExporter()
  const tracing = createAgentTracing({ LOFIBOT_TRACE_ENABLED: '1' }, String, exporter)!
  const a = { traceId: 'a'.repeat(32), spanId: '1'.repeat(16), traceFlags: 1 }
  const b = { traceId: 'b'.repeat(32), spanId: '2'.repeat(16), traceFlags: 1 }
  try {
    tracing.runSync('coalesced', 'CHAIN', {}, undefined, () => 42, a, [a, b])
    await tracing.flush()
    expect(exporter.getFinishedSpans()[0]?.links.map(link => link.context.traceId).sort()).toEqual([a.traceId, b.traceId])
  } finally { await tracing.shutdown() }
})
