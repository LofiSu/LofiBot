import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { expect, test } from 'vitest'
import { InMemorySpanExporter } from '@opentelemetry/sdk-trace'
import { createAgentTracing } from '../src/harness/tracing.ts'
import { Store } from '../src/store/sqlite.ts'
import { LocalTraceReader } from '../src/trace-viewer/local-reader.ts'

// The scheduler's caller does not restore a global trace parent.
test('a reopened timer scheduler preserves per-task ancestry through committed due and inbox events', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'lofibot-native-followup-'))
  const rawDir = path.join(home, 'originals')
  const first = createAgentTracing({ LOFIBOT_TRACE_ENABLED: '1' }, String, new InMemorySpanExporter(), { rawDir })!
  const second = createAgentTracing({ LOFIBOT_TRACE_ENABLED: '1' }, String, new InMemorySpanExporter(), { rawDir })!
  let store = new Store(home, { tracing: first })
  const roots: string[] = []
  try {
    for (const id of ['one', 'two']) first.runSync('schedule.request', 'CHAIN', {}, undefined, () => {
      roots.push(first.carrier()!.traceId)
      expect(store.scheduleFollowUp({ id, ticketId: 'ticket_' + id, dueAt: 100, instruction: 'Check once' })).toBe(true)
    })
    store.close(); await first.shutdown()
    store = new Store(home, { tracing: second })
    expect(store.fireDueFollowUps(100, () => true)).toBe(2)
    await second.flush()
    for (const [index, traceId] of roots.entries()) {
      const id = index === 0 ? 'one' : 'two'
      const detail = new LocalTraceReader(rawDir).detail(traceId)!
      const names = detail.spans.map(span => span.name)
      expect(names).toContain('timer.dispatch')
      expect(names).toContain('timer.fire')
      expect(names).toContain('inbox.accept')
      const parent = store.getDoc<{ traceId: string; spanId: string }>('inbox_trace_parent', JSON.stringify(['follow-up', JSON.stringify(['ticket_' + id, id, 100])]))!
      expect(parent.traceId).toBe(traceId)
      const ids = new Set(detail.spans.map(span => span.id))
      expect(ids.has(parent.spanId)).toBe(true)
      expect(detail.spans.every(span => !span.parentId || ids.has(span.parentId))).toBe(true)
    }
  } finally { if (store.isOpen) store.close(); await first.shutdown(); await second.shutdown(); fs.rmSync(home, { recursive: true, force: true }) }
})

test('duplicate schedule does not replace ancestry and rollback leaves no phantom timer parent', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'lofibot-native-followup-'))
  const tracing = createAgentTracing({ LOFIBOT_TRACE_ENABLED: '1' }, String, new InMemorySpanExporter())!
  const store = new Store(home, { tracing })
  const timer = { id: 'one', ticketId: 'task', dueAt: 100, instruction: 'Check once' }
  let original: unknown
  try {
    tracing.runSync('first', 'CHAIN', {}, undefined, () => {
      store.scheduleFollowUp(timer)
      original = store.getDoc('follow_up_trace_parent', JSON.stringify(['task', 'one']))
      expect(original).toEqual(tracing.carrier())
    })
    tracing.runSync('other', 'CHAIN', {}, undefined, () => {
      expect(store.scheduleFollowUp(timer)).toBe(false)
      expect(store.getDoc('follow_up_trace_parent', JSON.stringify(['task', 'one']))).toEqual(original)
      expect(() => store.atomic(() => { store.scheduleFollowUp({ ...timer, id: 'rollback' }); throw new Error('rollback') })).toThrow('rollback')
      expect(store.getDoc('follow_up_trace_parent', JSON.stringify(['task', 'rollback']))).toBeUndefined()
    })
  } finally { store.close(); await tracing.shutdown(); fs.rmSync(home, { recursive: true, force: true }) }
})

test('Runtime reopen continues the follow-up worker and its locally delivered report under the saved schedule parent', async () => {
  const { Runtime } = await import('../src/runtime.ts')
  const { ScriptedModel } = await import('./scripted-model.ts')
  const { Outbox } = await import('../src/channels/outbox-adapter.ts')
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'lofibot-native-followup-runtime-'))
  const rawDir = path.join(home, 'originals')
  const first = createAgentTracing({ LOFIBOT_TRACE_ENABLED: '1' }, String, new InMemorySpanExporter(), { rawDir })!
  const env = { LOFIBOT_TRACE_ENABLED: '1', LOFIBOT_TRACE_RAW_DIR: rawDir, LOFIBOT_TRACE_ENDPOINT: 'http://127.0.0.1:9/v1/traces', LOFIBOT_AUTO_DREAM: '0' }
  let store = new Store(home, { tracing: first })
  let runtime: ReturnType<typeof Runtime.create> | undefined
  let traceId = ''
  let reported = false
  try {
    first.runSync('owner.reminder', 'CHAIN', {}, undefined, () => {
      traceId = first.carrier()!.traceId
      store.putDoc('trigger', 'initial', { id: 'initial', source: 'im', actor: { source: 'im', id: 'acceptance-owner' }, threads: [{ source: 'im', id: 'acceptance' }], human: true, addressed: 'direct', at: new Date().toISOString(), text: 'Check once then send me the complete result', channel: { source: 'im', thread: 'acceptance' }, meta: {} })
      store.putDoc('disposition', 'initial', { fanout: ['final-check'], shards: ['default'], at: new Date().toISOString() })
      store.putDoc('ticket', 'final-check', {
        id: 'final-check', title: 'Final check', brief: 'Check once',
        mandate: { strength: 'explicit', policyVersion: 'policy-v1', scope: 'Check once', actor: { source: 'im', id: 'acceptance-owner' }, basis: 'addressed' },
        threadKeys: ['im:acceptance'], channels: [{ source: 'im', thread: 'acceptance' }], inputs: [],
        assignments: [{ id: 'prior', state: 'ended', speculative: false, report: { kind: 'waiting', text: 'waiting' } }],
        speculative: false, originTriggerId: 'initial', createdAt: new Date().toISOString(),
      })
      store.scheduleFollowUp({ id: 'check', ticketId: 'final-check', dueAt: Date.now() - 1, instruction: 'Check once then deliver the complete result' })
    })
    store.close(); await first.shutdown()
    runtime = Runtime.create({ home, env, jobDelayMs: 0, model: new ScriptedModel(request => {
      if (request.role === 'worker' && !reported) {
        reported = true
        return { toolCalls: [{ id: 'finished', name: 'report_to_router', args: { kind: 'ready', deliver: true, text: 'One-shot check completed with an actual local receipt.' } }] }
      }
      return { text: 'Done' }
    }) })
    runtime.start({ inbox: true })
    runtime.daemon.stop()
    await runtime.drainInbox()
    expect(reported).toBe(true)
    expect(await new Outbox(runtime.store, [{ channel: 'im', async send(item) { return { externalId: 'local-' + item.id } } }]).flush()).toMatchObject({ sent: 1 })
    expect(runtime.store.listOutbox()[0]?.status).toBe('sent')
    await runtime.finish()
    const detail = new LocalTraceReader(rawDir).detail(traceId)!
    for (const name of ['timer.fire', 'inbox.event', 'agent.turn', 'model.complete', 'outbox.send', 'outbox.receipt']) {
      expect(detail.spans.map(span => span.name)).toContain(name)
    }
    const ids = new Set(detail.spans.map(span => span.id))
    expect(detail.spans.every(span => !span.parentId || ids.has(span.parentId))).toBe(true)
  } finally {
    if (store.isOpen) store.close()
    if (runtime?.store.isOpen) await runtime.finish()
    await first.shutdown(); fs.rmSync(home, { recursive: true, force: true })
  }
})
