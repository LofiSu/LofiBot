import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { expect, it, vi } from 'vitest'
import { InMemorySpanExporter } from '@opentelemetry/sdk-trace'
import { runTurn } from '../src/harness/loop.ts'
import type { Model } from '../src/harness/model.ts'
import { SessionJournal } from '../src/harness/session.ts'
import { ToolRegistry } from '../src/harness/tools.ts'
import { createAgentTracing } from '../src/harness/tracing.ts'
import { SessionMemory } from '../src/memory/tools.ts'
import { Metrics } from '../src/metrics/metrics.ts'
import type { RolePorts } from '../src/shared/ports.ts'
import { Store } from '../src/store/sqlite.ts'

it.each([false, true])('traces actual model/tool steps and omits next-round tool exceptions (failure=%s)', async failedTool => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'lofibot-otel-'))
  const store = new Store(home)
  const exporter = new InMemorySpanExporter()
  const redact = (text: string) => text.replaceAll('known-secret', '[redacted]')
  const tracing = createAgentTracing({ LOFIBOT_TRACE_ENABLED: '1' }, redact, exporter)!
  const metrics = new Metrics(home)
  const tools = new ToolRegistry({ store, memory: new SessionMemory(store, redact), metrics, redact, log: () => {}, ports: {} as RolePorts, env: {} as never, scheduleJob: () => {}, routerTurn: async () => {} })
  if (failedTool) vi.spyOn(tools, 'invoke').mockRejectedValueOnce(new Error('private-exception-url-and-body'))
  let count = 0
  const model: Model = {
    name: 'fixture', classify: () => ({ pass: true, strength: 'explicit', reason: 'fixture' }),
    complete: async () => count++ === 0
      ? { toolCalls: [{ id: 'call1', name: 'memory', args: { command: 'create', path: '/memories/MEMORY.md', file_text: 'known-secret' } }] }
      : { text: 'done' },
  }
  try {
    await runTurn({ model, tools, tracing, metrics, redact, journal: new SessionJournal(path.join(home, 'sessions'), store, () => {}), log: () => {}, session: { id: 'router:thread:test', role: 'router', ticketId: 'ticket1', assignmentId: 'assignment1' }, prompt: 'remember known-secret' })
    await tracing.flush()
    const spans = exporter.getFinishedSpans()
    const root = spans.find(span => span.name === 'agent.turn')!
    expect(root).toBeDefined()
    expect(root.attributes['lofibot.assignment_id']).toBe('assignment1')
    expect(spans.filter(span => span.name === 'model.complete')).toHaveLength(2)
    expect(spans.filter(span => span.name === 'tool.invoke')).toHaveLength(1)
    for (const child of spans.filter(span => span !== root)) expect(child.parentSpanContext?.spanId).toBe(root.spanContext().spanId)
    const captured = JSON.stringify(spans.map(span => span.attributes))
    expect(captured).toContain('file_text')
    expect(captured).not.toContain('known-secret')
    expect(captured).not.toContain('private-exception-url-and-body')
    if (failedTool) expect(spans.find(span => span.name === 'tool.invoke')!.status.code).toBe(2)
    expect(count).toBe(2)
  } finally { await tracing.shutdown(); store.close(); fs.rmSync(home, { recursive: true, force: true }) }
})
