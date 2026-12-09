import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { expect, test } from 'vitest'
import { InMemorySpanExporter } from '@opentelemetry/sdk-trace'
import { createAgentTracing } from '../src/harness/tracing.ts'
import { Store } from '../src/store/sqlite.ts'
import { Outbox, IndeterminateDeliveryError } from '../src/channels/outbox-adapter.ts'
import { LocalTraceReader } from '../src/trace-viewer/local-reader.ts'
import type { OutboxRow } from '../src/shared/types.ts'

const row = (id: string): OutboxRow => ({ id, replyId: 'reply_' + id, ticketId: 'ticket_' + id, channel: 'im', thread: 'local', target: { provider: 'fixture' }, text: 'Original full report ' + id, status: 'pending', createdAt: new Date().toISOString() })

test('reopened sender attaches each claim, send and receipt to its own persisted report parent', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'lofibot-native-outbox-'))
  const rawDir = path.join(home, 'originals')
  const first = createAgentTracing({ LOFIBOT_TRACE_ENABLED: '1' }, String, new InMemorySpanExporter(), { rawDir })!
  const second = createAgentTracing({ LOFIBOT_TRACE_ENABLED: '1' }, String, new InMemorySpanExporter(), { rawDir })!
  let store = new Store(home, { tracing: first })
  const roots: string[] = []
  try {
    for (const id of ['one', 'two']) first.runSync('approved.report', 'CHAIN', {}, row(id).text, () => {
      roots.push(first.carrier()!.traceId)
      store.enqueueOutbox(row(id))
    })
    store.close()
    await first.shutdown()
    store = new Store(home, { tracing: second })
    const sends: string[] = []
    const outbox = new Outbox(store, [{ channel: 'im', async send(item) { sends.push(item.id); return { externalId: 'local-' + item.id } } }])
    expect(await outbox.flush()).toMatchObject({ sent: 2, failed: 0 })
    expect(await outbox.flush()).toMatchObject({ sent: 0 })
    expect(sends).toEqual(['one', 'two'])
    await second.flush()
    for (const [index, traceId] of roots.entries()) {
      const detail = new LocalTraceReader(rawDir).detail(traceId)!
      for (const name of ['outbox.dispatch', 'outbox.claim', 'outbox.send', 'outbox.receipt']) expect(detail.spans.map(span => span.name)).toContain(name)
      const ids = new Set(detail.spans.map(span => span.id))
      expect(detail.spans.every(span => !span.parentId || ids.has(span.parentId))).toBe(true)
      expect(detail.spans.filter(span => span.name === 'outbox.send').map(span => span.attributes['lofibot.outbox_id'])).toEqual([index === 0 ? 'one' : 'two'])
    }
  } finally {
    if (store.isOpen) store.close()
    await first.shutdown(); await second.shutdown()
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test('outbox row and trusted trace receipt roll back together', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'lofibot-native-outbox-'))
  const tracing = createAgentTracing({ LOFIBOT_TRACE_ENABLED: '1' }, String, new InMemorySpanExporter())!
  const store = new Store(home, { tracing })
  try {
    tracing.runSync('report', 'CHAIN', {}, undefined, () => {
      expect(() => store.atomic(() => { store.enqueueOutbox(row('rolled-back')); throw new Error('rollback') })).toThrow('rollback')
      expect(store.getDoc('outbox_trace_parent', 'rolled-back')).toBeUndefined()
      store.enqueueOutbox(row('kept'))
      expect(store.getDoc('outbox_trace_parent', 'kept')).toEqual(tracing.carrier())
    })
    expect(store.listOutbox().map(item => item.id)).toEqual(['kept'])
  } finally { store.close(); await tracing.shutdown(); fs.rmSync(home, { recursive: true, force: true }) }
})


test('retry and uncertain delivery after reopen retain the original task ancestry', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'lofibot-native-outbox-'))
  const rawDir = path.join(home, 'originals')
  const first = createAgentTracing({ LOFIBOT_TRACE_ENABLED: '1' }, String, new InMemorySpanExporter(), { rawDir })!
  const second = createAgentTracing({ LOFIBOT_TRACE_ENABLED: '1' }, String, new InMemorySpanExporter(), { rawDir })!
  let store = new Store(home, { tracing: first })
  const roots: string[] = []
  try {
    for (const id of ['retry', 'uncertain']) first.runSync('report', 'CHAIN', {}, undefined, () => {
      roots.push(first.carrier()!.traceId); store.enqueueOutbox(row(id))
    })
    store.close(); await first.shutdown()
    store = new Store(home, { tracing: second })
    const outbox = new Outbox(store, [{ channel: 'im', async send(item) {
      if (item.id === 'uncertain') throw new IndeterminateDeliveryError('Provider accepted but returned no receipt')
      throw new Error('Temporary provider connection failure')
    } }])
    await outbox.flush(); await second.flush()
    for (const [index, traceId] of roots.entries()) {
      const detail = new LocalTraceReader(rawDir).detail(traceId)!
      expect(detail.spans.map(span => span.name)).toContain(index === 0 ? 'outbox.retry' : 'outbox.unknown_outcome')
      expect(detail.spans.find(span => span.name === 'outbox.send')?.status).toBe('ERROR')
      const ids = new Set(detail.spans.map(span => span.id))
      expect(detail.spans.every(span => !span.parentId || ids.has(span.parentId))).toBe(true)
    }
  } finally { if (store.isOpen) store.close(); await first.shutdown(); await second.shutdown(); fs.rmSync(home, { recursive: true, force: true }) }
})
