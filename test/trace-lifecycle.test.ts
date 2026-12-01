import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { expect, it } from 'vitest'
import { InMemorySpanExporter } from '@opentelemetry/sdk-trace'
import { createAgentTracing } from '../src/harness/tracing.ts'
import { Store } from '../src/store/sqlite.ts'
import { Outbox, IndeterminateDeliveryError, PermanentDeliveryError } from '../src/channels/outbox-adapter.ts'
import type { OutboxRow } from '../src/shared/types.ts'

it('exports only committed inbox/timer transitions, including duplicate/conflict and held/fire decisions', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'lofibot-trace-ledger-'))
  const exporter = new InMemorySpanExporter()
  const tracing = createAgentTracing({ LOFIBOT_TRACE_ENABLED: '1' }, value => value.replaceAll('private-sentinel', '[redacted]'), exporter)!
  const store = new Store(home, { tracing })
  try {
    expect(() => store.atomic(() => { store.scheduleFollowUp({ id: 'rollback', ticketId: 't1', dueAt: 100, instruction: 'rollback' }); throw new Error('rollback') })).toThrow('rollback')
    store.scheduleFollowUp({ id: 'timer1', ticketId: 't1', dueAt: 100, instruction: 'private-sentinel' })
    expect(store.fireDueFollowUps(100, () => 'held')).toBe(0)
    expect(store.fireDueFollowUps(15100, () => true)).toBe(1)
    const input = { inboxId: 'owner', source: 'cli', sourceEventId: 'one', payload: 'one', readyAt: 0 }
    expect(store.appendInboxEvent(input)).toBe('accepted')
    expect(store.appendInboxEvent(input)).toBe('duplicate')
    expect(store.appendInboxEvent({ ...input, payload: 'two' })).toBe('conflict')
    const run = store.claimInboxRun('owner', 20000, 1)!
    expect(store.finishInboxRun(run.id, 20001)).toBe(true)
    await tracing.flush()
    const spans = exporter.getFinishedSpans()
    expect(spans.some(span => span.name === 'timer.schedule' && String(span.attributes['input.value']).includes('rollback'))).toBe(false)
    for (const name of ['timer.schedule', 'timer.held', 'timer.fire', 'inbox.accept', 'inbox.duplicate', 'inbox.conflict', 'inbox.claim', 'inbox.run.end']) expect(spans.some(span => span.name === name), name).toBe(true)
    expect(spans.find(span => span.name === 'inbox.conflict')?.status.code).toBe(2)
    expect(JSON.stringify(spans.map(span => span.attributes))).not.toContain('private-sentinel')
  } finally { store.close(); await tracing.shutdown(); fs.rmSync(home, { recursive: true, force: true }) }
})

it.each(['receipt', 'failed', 'unknown_outcome'] as const)('records actual local outbox %s outcome without relabeling handled errors OK', async outcome => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'lofibot-trace-outbox-'))
  const exporter = new InMemorySpanExporter()
  const tracing = createAgentTracing({ LOFIBOT_TRACE_ENABLED: '1' }, String, exporter)!
  const store = new Store(home, { tracing })
  const row: OutboxRow = { id: 'outbox1', replyId: 'reply1', ticketId: 'ticket1', channel: 'im', thread: 'private', target: {}, text: 'result', status: 'pending', createdAt: new Date().toISOString() }
  const outbox = new Outbox(store, [{ channel: 'im', send: async () => {
    if (outcome === 'failed') throw new PermanentDeliveryError('private-provider-message')
    if (outcome === 'unknown_outcome') throw new IndeterminateDeliveryError('private-provider-message')
    return { externalId: 'local-receipt' }
  } }])
  try {
    store.enqueueOutbox(row)
    await outbox.flush()
    await tracing.flush()
    expect(store.listOutbox()[0]?.status).toBe(outcome === 'receipt' ? 'sent' : outcome)
    const spans = exporter.getFinishedSpans()
    expect(spans.some(span => span.name === 'outbox.enqueue')).toBe(true)
    expect(spans.some(span => span.name === 'outbox.' + outcome)).toBe(true)
    expect(spans.find(span => span.name === 'outbox.flush')?.status.code).toBe(outcome === 'receipt' ? 1 : 2)
    expect(JSON.stringify(spans.map(span => span.attributes))).not.toContain('private-provider-message')
  } finally { store.close(); await tracing.shutdown(); fs.rmSync(home, { recursive: true, force: true }) }
})

it('does not roll back committed business state when lifecycle observation throws', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'lofibot-trace-fault-'))
  const tracing = createAgentTracing({ LOFIBOT_TRACE_ENABLED: '1' }, String, new InMemorySpanExporter())!
  const store = new Store(home, { tracing: { ...tracing, event() { throw new Error('observer failed') } } })
  try {
    expect(store.scheduleFollowUp({ id: 'one', ticketId: 't1', dueAt: 100, instruction: 'check' })).toBe(true)
    expect(store.fireDueFollowUps(100, () => true)).toBe(1)
    expect(store.claimInboxRun('owner', 100, 1)?.events).toHaveLength(1)
  } finally { store.close(); await tracing.shutdown(); fs.rmSync(home, { recursive: true, force: true }) }
})

it('does not attribute an unclaimed channel outcome to this dispatcher flush', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'lofibot-trace-owned-'))
  const exporter = new InMemorySpanExporter()
  const tracing = createAgentTracing({ LOFIBOT_TRACE_ENABLED: '1' }, String, exporter)!
  const store = new Store(home, { tracing })
  const row: OutboxRow = { id: 'mine', replyId: 'r1', ticketId: 't1', channel: 'im', thread: 'test', target: {}, text: 'result', status: 'pending', createdAt: new Date().toISOString() }
  const outbox = new Outbox(store, [{ channel: 'im', send: async () => {
    store.claimOutbox('other')
    store.markOwnedOutboxUnknownOutcome('other')
    return { externalId: 'local-receipt' }
  } }], { channels: ['im'] })
  try {
    store.enqueueOutbox(row)
    store.enqueueOutbox({ ...row, id: 'other', channel: 'email', replyId: 'r2' })
    expect(await outbox.flush()).toMatchObject({ sent: 1, failed: 0 })
    await tracing.flush()
    const span = exporter.getFinishedSpans().find(span => span.name === 'outbox.flush')!
    expect(span.status.code).toBe(1)
    expect(span.attributes['lofibot.outcome']).toBe('delivered')
  } finally { store.close(); await tracing.shutdown(); fs.rmSync(home, { recursive: true, force: true }) }
})

it('does not export empty polling spans', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'lofibot-trace-idle-'))
  const exporter = new InMemorySpanExporter()
  const tracing = createAgentTracing({ LOFIBOT_TRACE_ENABLED: '1' }, String, exporter)!
  const store = new Store(home, { tracing })
  try {
    const outbox = new Outbox(store, [])
    await outbox.flush()
    await outbox.flush()
    await tracing.flush()
    expect(exporter.getFinishedSpans()).toHaveLength(0)
  } finally { store.close(); await tracing.shutdown(); fs.rmSync(home, { recursive: true, force: true }) }
})
