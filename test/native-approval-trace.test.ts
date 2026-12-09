import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { expect, test } from 'vitest'
import { MockModel } from '../src/harness/model.ts'
import { approvalInboxEventKey } from '../src/store/sqlite.ts'
import { Runtime } from '../src/runtime.ts'
import type { Ticket } from '../src/shared/types.ts'
import { LocalTraceReader } from '../src/trace-viewer/local-reader.ts'
import { ScriptedModel } from './scripted-model.ts'

test('approval continuation keeps the requesting Worker trace after a Runtime reopen', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'lofibot-native-approval-'))
  const rawDir = path.join(home, 'originals')
  const env = { LOFIBOT_TRACE_ENABLED: '1', LOFIBOT_TRACE_RAW_DIR: rawDir, LOFIBOT_TRACE_ENDPOINT: 'http://127.0.0.1:9/v1/traces', LOFIBOT_AUTO_DREAM: '0' }
  let runtime: Runtime | undefined
  let traceId = ''
  let resumed = false
  try {
    runtime = Runtime.create({ home, env, model: new MockModel(), jobDelayMs: 0 })
    const ticket: Ticket = {
      id: 'ticket_approval', title: 'Fixture approval', brief: 'Ask for approval',
      mandate: { strength: 'explicit', policyVersion: 'policy-v1', scope: 'Ask for approval', actor: { source: 'cli', id: 'you' }, basis: 'addressed' },
      threadKeys: ['cli:local'], channels: [{ source: 'cli', thread: 'local' }], inputs: [],
      assignments: [{ id: 'assignment_approval', state: 'running', speculative: false, startedAt: new Date().toISOString() }],
      speculative: false, originTriggerId: 'trigger_approval', createdAt: new Date().toISOString(),
    }
    runtime.store.putDoc('ticket', ticket.id, ticket)
    runtime.store.putDoc('disposition', ticket.originTriggerId, { fanout: [ticket.id], shards: ['default'], at: new Date().toISOString() })
    let approvalId = ''
    runtime.store.tracing!.runSync('worker.request', 'CHAIN', {}, undefined, () => {
      traceId = runtime!.store.tracing!.carrier()!.traceId
      approvalId = runtime!.engine.requestApproval(ticket.id, { action: 'Approve fixture', requestedBy: 'worker' }).approval.id
    })
    await runtime.finish()
    runtime = Runtime.create({ home, env, model: new ScriptedModel(request => {
      if (request.role === 'worker') resumed = true
      return { text: 'Done' }
    }), jobDelayMs: 0 })
    runtime.start({ inbox: true })
    await runtime.decideApproval(ticket.id, approvalId, 'denied')
    await runtime.drainInbox()
    expect(resumed).toBe(true)
    const key = approvalInboxEventKey(ticket.id, approvalId)
    const parent = runtime.store.getDoc<{ traceId: string; spanId: string }>('inbox_trace_parent', JSON.stringify([key.source, key.sourceEventId]))
    expect(parent?.traceId).toBe(traceId)
    await expect(runtime.decideApproval(ticket.id, approvalId, 'denied')).rejects.toThrow('already decided')
    expect(runtime.store.getDoc('inbox_trace_parent', JSON.stringify([key.source, key.sourceEventId]))).toEqual(parent)
    await runtime.finish()
    const spans = new LocalTraceReader(rawDir).detail(traceId)?.spans ?? []
    for (const name of ['approval.decision', 'inbox.event', 'agent.turn', 'model.complete']) {
      expect(spans.map(span => span.name)).toContain(name)
    }
    const ids = new Set(spans.map(span => span.id))
    expect(spans.every(span => !span.parentId || ids.has(span.parentId))).toBe(true)
  } finally {
    if (runtime?.store.isOpen) await runtime.finish()
    fs.rmSync(home, { recursive: true, force: true })
  }
})
