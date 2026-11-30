import { expect, it } from 'vitest'
import { InMemorySpanExporter } from '@opentelemetry/sdk-trace'
import { createAgentTracing } from '../src/harness/tracing.ts'

it('joins two independent providers to a live host span and preserves failed domain outcomes', async () => {
  const firstExport = new InMemorySpanExporter()
  const secondExport = new InMemorySpanExporter()
  const host = createAgentTracing({ LOFIBOT_TRACE_ENABLED: '1' }, String, firstExport)!
  let child: ReturnType<typeof createAgentTracing>
  try {
    await host.run('acceptance.case', 'CHAIN', {}, undefined, async () => {
      const parent = host.carrier()!
      expect(parent.traceId).toMatch(/^[0-9a-f]{32}$/)
      child = createAgentTracing({ LOFIBOT_TRACE_ENABLED: '1' }, String, secondExport, { parent, project: 'personal-live' })!
      await child.run('inbox.run', 'CHAIN', {}, undefined, async () => {
        child!.event('timer.fire', { 'lofibot.ticket_id': 'ticket1' }, { state: 'fired' }, { status: 'committed' })
        child!.outcome('retry', true)
        return 'original-result'
      })
      const result = child.runSync('memory.index', 'CHAIN', {}, undefined, () => 'index')
      expect(result).toBe('index')
      await child.flush()
      const spans = secondExport.getFinishedSpans()
      const run = spans.find(span => span.name === 'inbox.run')!
      expect(run.spanContext().traceId).toBe(parent.traceId)
      expect(run.parentSpanContext?.spanId).toBe(parent.spanId)
      expect(run.status.code).toBe(2)
      expect(run.attributes['lofibot.outcome']).toBe('retry')
      const fired = spans.find(span => span.name === 'timer.fire')!
      expect(fired.parentSpanContext?.spanId).toBe(run.spanContext().spanId)
      expect(fired.attributes['lofibot.outcome']).toBe('committed')
      expect(run.resource.attributes['openinference.project.name']).toBe('personal-live')
    })
  } finally { await child?.shutdown(); await host.shutdown() }
})

it('validates host carriers before SDK initialization and does not capture baggage', () => {
  const good = { traceId: 'a'.repeat(32), spanId: 'b'.repeat(16), traceFlags: 1 }
  for (const parent of [
    { ...good, traceId: '0'.repeat(32) }, { ...good, spanId: '0'.repeat(16) },
    { ...good, traceId: 'not-hex' }, { ...good, traceFlags: -1 }, { ...good, traceFlags: 256 },
  ]) expect(createAgentTracing({ LOFIBOT_TRACE_ENABLED: '1' }, String, undefined, { parent })).toBeUndefined()
})

it('keeps synchronous application results/errors and sanitizes lifecycle payloads', async () => {
  const exporter = new InMemorySpanExporter()
  const tracing = createAgentTracing({ LOFIBOT_TRACE_ENABLED: '1' }, value => value.replaceAll('1234', '[redacted]'), exporter)!
  const failure = new Error('private-exception')
  try {
    let calls = 0
    expect(tracing.runSync('commit', 'CHAIN', {}, undefined, () => ++calls)).toBe(1)
    expect(() => tracing.runSync('failed', 'CHAIN', {}, undefined, () => { throw failure })).toThrow(failure)
    tracing.event('receipt', { number: 1234 }, { password: 'hidden' }, { status: 'failed', failed: true })
    await tracing.flush()
    const receipt = exporter.getFinishedSpans().find(span => span.name === 'receipt')!
    expect(receipt.status.code).toBe(2)
    expect(receipt.attributes.number).toBe('[redacted]')
    expect(JSON.stringify(receipt.attributes)).not.toContain('hidden')
    expect(calls).toBe(1)
  } finally { await tracing.shutdown() }
})

it('retains failed domain status even when the redactor fails before operation input capture', async () => {
  const exporter = new InMemorySpanExporter()
  const tracing = createAgentTracing({ LOFIBOT_TRACE_ENABLED: '1' }, () => { throw new Error('redaction unavailable') }, exporter)!
  try {
    const result = tracing.runSync('domain.failure', 'CHAIN', { label: 'private' }, {}, () => {
      tracing.outcome('unavailable', true)
      return 42
    })
    expect(result).toBe(42)
    await tracing.flush()
    expect(exporter.getFinishedSpans()[0]?.status.code).toBe(2)
  } finally { await tracing.shutdown() }
})
