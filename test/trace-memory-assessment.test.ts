import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { expect, it, vi } from 'vitest'
import { AutoDream } from '../src/memory/auto-dream.ts'
import { InMemorySpanExporter } from '@opentelemetry/sdk-trace'
import { createAgentTracing } from '../src/harness/tracing.ts'
import { Store } from '../src/store/sqlite.ts'
import { SessionMemory } from '../src/memory/tools.ts'
import { assessWithMainAgent } from '../src/core/assessment.ts'
import { cliTrigger } from '../src/channels/cli.ts'
import type { Model } from '../src/harness/model.ts'

it('records scoped memory indexes and only committed writes, retaining closed-store read failure semantics', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'lofibot-trace-memory-'))
  const exporter = new InMemorySpanExporter()
  const tracing = createAgentTracing({ LOFIBOT_TRACE_ENABLED: '1' }, String, exporter)!
  const store = new Store(home, { tracing })
  const memory = new SessionMemory(store, String)
  const session = { sessionId: 'router:thread:test-owner', role: 'router' as const }
  try {
    expect(memory.index(session)).toBeUndefined()
    memory.execute(session, { command: 'create', path: '/memories/MEMORY.md', file_text: 'Current preference: concise Chinese.' })
    expect(memory.index(session)).toContain('concise Chinese')
    expect(() => store.atomic(() => { memory.execute(session, { command: 'create', path: '/memories/rollback.md', file_text: 'uncommitted' }); throw new Error('rollback') })).toThrow('rollback')
    store.close()
    expect(memory.index(session)).toBeUndefined()
    await tracing.flush()
    const spans = exporter.getFinishedSpans()
    expect(spans.filter(span => span.name === 'memory.index')).toHaveLength(3)
    expect(spans.find(span => span.name === 'memory.index' && span.status.code === 2)?.attributes['lofibot.outcome']).toBe('unavailable')
    const committed = spans.filter(span => span.name === 'memory.write.committed')
    expect(committed).toHaveLength(1)
    expect(JSON.stringify(committed.map(span => span.attributes))).not.toContain('uncommitted')
  } finally { if (store.isOpen) store.close(); await tracing.shutdown(); fs.rmSync(home, { recursive: true, force: true }) }
})

it('marks a handled invalid intake assessment unavailable, while recording the actual model request', async () => {
  const exporter = new InMemorySpanExporter()
  const tracing = createAgentTracing({ LOFIBOT_TRACE_ENABLED: '1' }, String, exporter)!
  const model: Model = { name: 'transport', modelId: 'provider-model', classify: () => ({ pass: true, reason: 'fixture', strength: 'explicit' }), complete: async () => ({ text: 'not valid assessment JSON' }) }
  try {
    const result = await assessWithMainAgent(model, [cliTrigger({ text: 'Please research a public filing' })], undefined, 'policy-v1', [], [], tracing)
    expect(result.kind).toBe('unavailable')
    await tracing.flush()
    const spans = exporter.getFinishedSpans()
    const assessment = spans.find(span => span.name === 'intake.assessment')!
    expect(assessment.status.code).toBe(2)
    expect(assessment.attributes['lofibot.outcome']).toBe('unavailable')
    const request = spans.find(span => span.name === 'intake.model.complete')!
    expect(request.parentSpanContext?.spanId).toBe(assessment.spanContext().spanId)
    expect(request.attributes['llm.model_name']).toBe('provider-model')
  } finally { await tracing.shutdown() }
})

it('marks swallowed background scheduling errors as failed maintenance', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'lofibot-trace-dream-'))
  const exporter = new InMemorySpanExporter()
  const tracing = createAgentTracing({ LOFIBOT_TRACE_ENABLED: '1' }, String, exporter)!
  const store = new Store(home, { tracing })
  const memory = new SessionMemory(store, String)
  const fault = vi.spyOn(store, 'listIdleMemorySessions').mockImplementation(() => { throw new Error('private scheduling fault') })
  try {
    await new AutoDream(store, memory, () => undefined, String, () => {}).tick(Date.now())
    await tracing.flush()
    const span = exporter.getFinishedSpans().find(span => span.name === 'memory.maintenance')!
    expect(span.status.code).toBe(2)
    expect(span.attributes['lofibot.outcome']).toBe('scheduling-failed')
    expect(JSON.stringify(span.attributes)).not.toContain('private scheduling fault')
  } finally { fault.mockRestore(); store.close(); await tracing.shutdown(); fs.rmSync(home, { recursive: true, force: true }) }
})
