import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { expect, it, vi } from 'vitest'
import { InMemorySpanExporter } from '@opentelemetry/sdk-trace'
import { runTurn } from '../src/harness/loop.ts'
import { HttpOpenAI, HttpAnthropic, type Model } from '../src/harness/model.ts'
import { SessionJournal } from '../src/harness/session.ts'
import { ToolRegistry } from '../src/harness/tools.ts'
import { createAgentTracing } from '../src/harness/tracing.ts'
import { SessionMemory } from '../src/memory/tools.ts'
import { Metrics } from '../src/metrics/metrics.ts'
import type { RolePorts } from '../src/shared/ports.ts'
import { Store } from '../src/store/sqlite.ts'

it.each([
  { failedTool: false, modelId: 'configured-provider-model' },
  { failedTool: true, modelId: 'configured-provider-model' },
  { failedTool: false, modelId: undefined },
])('traces actual model/tool steps with model metadata (%j)', async ({ failedTool, modelId }) => {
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
    name: 'fixture', ...(modelId ? { modelId } : {}), classify: () => ({ pass: true, strength: 'explicit', reason: 'fixture' }),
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
    const modelSpans = spans.filter(span => span.name === 'model.complete')
    expect(modelSpans).toHaveLength(2)
    for (const span of modelSpans) expect(span.attributes['llm.model_name']).toBe(modelId ?? model.name)
    expect(spans.filter(span => span.name === 'tool.invoke')).toHaveLength(1)
    for (const child of spans.filter(span => span !== root)) expect(child.parentSpanContext?.spanId).toBe(root.spanContext().spanId)
    const captured = JSON.stringify(spans.map(span => span.attributes))
    expect(captured).toContain('file_text')
    expect(captured).not.toContain('known-secret')
    if (failedTool) expect(spans.find(span => span.name === 'tool.invoke')?.attributes['error.message']).toBe('private-exception-url-and-body')
    if (failedTool) expect(spans.find(span => span.name === 'tool.invoke')!.status.code).toBe(2)
    expect(count).toBe(2)
  } finally { await tracing.shutdown(); store.close(); fs.rmSync(home, { recursive: true, force: true }) }
})

it('marks a nonzero shell exit as a failed tool step while preserving its result', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'lofibot-shell-trace-'))
  const store = new Store(home)
  const exporter = new InMemorySpanExporter()
  const tracing = createAgentTracing({ LOFIBOT_TRACE_ENABLED: '1' }, String, exporter)!
  const metrics = new Metrics(home)
  const tools = new ToolRegistry({ store, memory: new SessionMemory(store, String), metrics,
    redact: String, log: () => {}, ports: {} as RolePorts, env: {} as never,
    scheduleJob: () => {}, routerTurn: async () => {} })
  vi.spyOn(tools, 'invoke').mockResolvedValueOnce({ code: 7, stdout: '', stderr: 'compiler failed' })
  let count = 0
  const model: Model = { name: 'fixture', classify: () => ({ pass: true, strength: 'explicit', reason: 'fixture' }),
    complete: async () => count++ === 0
      ? { toolCalls: [{ id: 'shell-1', name: 'bash', args: { command: 'compile' } }] }
      : { text: 'I saw the failure' } }
  try {
    await runTurn({ model, tools, tracing, metrics, redact: String,
      journal: new SessionJournal(path.join(home, 'sessions'), store, () => {}), log: () => {},
      session: { id: 'worker_shell-trace', role: 'worker', ticketId: 'shell-trace' }, prompt: 'compile' })
    await tracing.flush()
    const tool = exporter.getFinishedSpans().find(span => span.name === 'tool.invoke')!
    expect(tool.status.code).toBe(2)
    expect(tool.attributes['error.message']).toBe('Shell command exited with code 7')
    expect(tool.attributes['output.value']).toContain('compiler failed')
  } finally { await tracing.shutdown(); store.close(); fs.rmSync(home, { recursive: true, force: true }) }
})

it.each([
  { name: 'HttpOpenAI', model: new HttpOpenAI('http://127.0.0.1:1/v1', 'fixture-key', 'openai-provider-id') },
  { name: 'HttpAnthropic', model: new HttpAnthropic('http://127.0.0.1:1', 'fixture-key', 'anthropic-provider-id') },
])('exposes the configured provider model ID without changing adapter identity ($name)', ({ name, model }) => {
  expect(model.name).toBe(name)
  expect(model.modelId).toBe(name === 'HttpOpenAI' ? 'openai-provider-id' : 'anthropic-provider-id')
})
