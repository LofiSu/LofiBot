import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { expect, test } from 'vitest'
import { InMemorySpanExporter } from '@opentelemetry/sdk-trace'
import { Runtime } from '../src/runtime.ts'
import { createAgentTracing } from '../src/harness/tracing.ts'
import { LocalTraceReader } from '../src/trace-viewer/local-reader.ts'
import { ScriptedModel } from './scripted-model.ts'

test('continues a persisted standing task after Runtime reopen without a second caller-supplied parent', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'lofibot-native-parent-'))
  const rawDir = path.join(home, 'originals')
  const host = createAgentTracing({ LOFIBOT_TRACE_ENABLED: '1' }, String, new InMemorySpanExporter(), { rawDir })!
  const env = { LOFIBOT_TRACE_ENABLED: '1', LOFIBOT_TRACE_RAW_DIR: rawDir, LOFIBOT_TRACE_ENDPOINT: 'http://127.0.0.1:9/v1/traces', LOFIBOT_AUTO_DREAM: '0' }
  let clock = Date.now()
  let traceId = ''
  let first: Runtime | undefined
  let second: Runtime | undefined
  try {
    await host.run('owner.request', 'CHAIN', {}, 'Every five minutes inspect a public source.', async () => {
      traceId = host.carrier()!.traceId
      first = Runtime.create({ home, env, model: new ScriptedModel(() => ({ text: 'Done' })), tracingParent: host.carrier(), now: () => new Date(clock).toISOString() })
      first.managedRoutines.create({ source: 'cli', thread: 'local', actor: 'you' }, { id: 'brief', prompt: 'Inspect public source', everyMinutes: 5 }, clock)
    })
    await first!.finish()
    await host.shutdown()
    clock += 300000
    second = Runtime.create({ home, env, model: new ScriptedModel(() => ({ text: 'Done' })), now: () => new Date(clock).toISOString(), jobDelayMs: 0 })
    second.start({ inbox: true, routines: false })
    second.daemon.stop()
    expect(second.routines!.tick(clock)).toEqual(['brief'])
    await second.drainInbox()
    await second.finish()
    const detail = new LocalTraceReader(rawDir).detail(traceId)!
    const names = detail.spans.map(span => span.name)
    expect(names).toContain('routine.fire')
    expect(names).toContain('inbox.event')
    expect(names).toContain('domain.trigger.received')
    const ids = new Set(detail.spans.map(span => span.id))
    expect(detail.spans.every(span => !span.parentId || ids.has(span.parentId))).toBe(true)
    expect(detail.spans.filter(span => !span.parentId)).toHaveLength(1)
  } finally {
    if (first?.store.isOpen) await first.finish()
    if (second?.store.isOpen) await second.finish()
    await host.shutdown()
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test.each([false, true])('mixed recovered Inbox events keep their own native parents and ignore forged or duplicate metadata (same thread=%s)', async sameThread => {
  const { cliTrigger } = await import('../src/channels/cli.ts')
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'lofibot-native-inbox-'))
  const rawDir = path.join(home, 'originals')
  const env = { LOFIBOT_TRACE_ENABLED: '1', LOFIBOT_TRACE_RAW_DIR: rawDir, LOFIBOT_TRACE_ENDPOINT: 'http://127.0.0.1:9/v1/traces', LOFIBOT_AUTO_DREAM: '0' }
  const model = () => new ScriptedModel(() => ({ text: JSON.stringify({ kind: 'ignore', reason: 'fixture' }) }))
  let runtime = Runtime.create({ home, env, model: model(), jobDelayMs: 0 })
  const forged = { traceId: 'f'.repeat(32), spanId: 'e'.repeat(16), traceFlags: 1 }
  const parents: Array<{ traceId: string; spanId: string }> = []
  try {
    for (const id of ['one', 'two']) {
      const trigger = { ...cliTrigger({ id, text: 'Inspect public notes for ' + id }), threads: [{ source: 'cli', id: sameThread ? 'shared' : id }], channel: { source: 'cli', thread: sameThread ? 'shared' : id }, meta: { tracingParent: forged } }
      expect(runtime.acceptInboxTrigger(trigger, 'cli', true)).toBe('accepted')
      const parent = runtime.store.getDoc<{ traceId: string; spanId: string }>('inbox_trace_parent', JSON.stringify(['cli', id]))!
      expect(parent.traceId).not.toBe(forged.traceId)
      expect(runtime.acceptInboxTrigger(trigger, 'cli', true)).toBe('duplicate')
      expect(runtime.store.getDoc('inbox_trace_parent', JSON.stringify(['cli', id]))).toEqual(parent)
      parents.push(parent)
    }
    expect(parents[0]!.traceId).not.toBe(parents[1]!.traceId)
    await runtime.finish()
    runtime = Runtime.create({ home, env, model: model(), jobDelayMs: 0 })
    runtime.start({ inbox: true })
    runtime.daemon.stop()
    await runtime.drainInbox()
    await runtime.finish()
    for (const parent of parents) {
      const detail = new LocalTraceReader(rawDir).detail(parent.traceId)!
      const event = detail.spans.find(span => span.name === 'inbox.event')!
      expect(event.parentId).toBe(parent.spanId)
      expect(detail.spans.some(span => span.name === 'domain.trigger.received')).toBe(true)
      expect(detail.spans.some(span => span.name === 'inbox.evaluate' || span.name === 'inbox.coalesced')).toBe(true)
      const ids = new Set(detail.spans.map(span => span.id))
      expect(detail.spans.every(span => !span.parentId || ids.has(span.parentId))).toBe(true)
    }
    if (sameThread) {
      const details = parents.map(parent => new LocalTraceReader(rawDir).detail(parent.traceId)!)
      const evaluation = details.flatMap(detail => detail.spans).find(span => span.name === 'inbox.evaluate')!
      expect(evaluation.links?.map(link => link.traceId).sort()).toEqual(parents.map(parent => parent.traceId).sort())
      const reference = details.flatMap(detail => detail.spans).find(span => span.name === 'inbox.coalesced')!
      expect(reference.links).toContainEqual(expect.objectContaining({ spanId: evaluation.id }))
    }
  } finally {
    if (runtime.store.isOpen) await runtime.finish()
    fs.rmSync(home, { recursive: true, force: true })
  }
})
