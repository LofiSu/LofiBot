import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it } from 'vitest'
import { approvalActionId } from '../src/core/collab.ts'
import {
  beginDelegateOperation,
  blocksRestartRecovery,
  EXTERNAL_OP_KIND,
  finalizeUncertainExternalEffects,
  finishDelegateOperation,
  finishOutboxSendOperation,
  isUnknownOutcomeApproval,
  recordOutboxSendStart,
  resolveUnknownOutcomeEffects,
  unknownEffectIds,
  type ExternalOperationRecord,
} from '../src/core/external-effects.ts'
import type { Ticket } from '../src/shared/types.ts'
import { Store } from '../src/store/sqlite.ts'
import { tempHome } from './fixtures.ts'

describe('external-effects lifecycle', () => {
  it('finalize marks started delegate ops unknown and blocks restart recovery', () => {
    const home = tempHome()
    const store = new Store(home)
    try {
      const at = new Date().toISOString()
      const ticket: Ticket = {
        id: 'ticket_x',
        title: 't',
        brief: 'b',
        mandate: {
          strength: 'explicit',
          policyVersion: 'p',
          scope: 's',
          actor: { source: 'cli', id: 'u' },
          basis: 'addressed',
        },
        threadKeys: ['cli:x'],
        channels: [],
        inputs: [],
        assignments: [{ id: 'asg_1', state: 'running', speculative: false, startedAt: at }],
        speculative: false,
        originTriggerId: 'trg',
        createdAt: at,
      }
      store.putDoc('ticket', ticket.id, ticket)
      const operation = beginDelegateOperation({
        store,
        ticketId: ticket.id,
        assignmentId: 'asg_1',
        sessionId: 'worker_x',
        agent: 'a',
        task: 'do',
        now: at,
      })
      const now = new Date().toISOString()
      const summary = finalizeUncertainExternalEffects(store, now)
      expect(summary.unknownOps).toBe(1)
      expect(summary.approvalsQueued).toBe(1)
      const saved = store.getDoc<Ticket>('ticket', ticket.id)!
      const approval = saved.collab!.approvals![0]!
      expect(approval.status).toBe('pending')
      expect(approval.actionId).toBe(approvalActionId(approval.action))
      finishDelegateOperation(store, operation.id, now, {
        exitCode: 0, timedOut: false, truncated: false,
      })
      const op = store.getDoc<ExternalOperationRecord>(EXTERNAL_OP_KIND, operation.id)
      expect(op).toMatchObject({ agentId: 'a', phase: 'unknown_outcome' })
      expect(op?.outcome).toBeUndefined()
      expect(blocksRestartRecovery(saved, store)).toBe(true)
    } finally {
      store.close()
    }
  })

  it('reserves the WAL writer before reading a delegation completion', () => {
    const home = tempHome()
    const store = new Store(home)
    const peer = new DatabaseSync(store.path)
    peer.exec('PRAGMA busy_timeout = 0')
    const write = () => peer.exec("INSERT INTO documents VALUES ('test', 'independent', '{}')")
    try {
      const now = new Date().toISOString()
      const operation = beginDelegateOperation({
        store, ticketId: 'ticket_x', assignmentId: 'asg_1', sessionId: 'worker_x',
        agent: 'a', task: 'do', now,
      })
      const read = store.getDoc.bind(store)
      store.getDoc = <T>(kind: string, id: string): T | undefined => {
        const saved = read<T>(kind, id)
        if (kind === EXTERNAL_OP_KIND && id === operation.id) {
          expect(write).toThrow(/locked/i)
        }
        return saved
      }
      finishDelegateOperation(store, operation.id, now, {
        exitCode: 0, timedOut: false, truncated: false,
      })
      const row = peer.prepare('SELECT payload FROM documents WHERE kind = ? AND id = ?')
        .get(EXTERNAL_OP_KIND, operation.id)
      expect(JSON.parse(String(row?.payload))).toMatchObject({ phase: 'completed' })
      expect(write).not.toThrow()
    } finally {
      peer.close()
      store.close()
    }
  })

  it('successful outbox send completes external_op so restart does not mark unknown', () => {
    const home = tempHome()
    const store = new Store(home)
    try {
      const at = new Date().toISOString()
      const row = {
        id: 'obx_1',
        ticketId: 'ticket_y',
        channel: 'im',
        status: 'pending' as const,
        replyId: 'rpl_1',
        thread: 'feishu:t',
        target: { provider: 'feishu', chat_id: 't' },
        text: 'hi',
        idempotencyKey: 'idem_1',
        createdAt: at,
      }
      store.enqueueOutbox(row)
      store.claimOutbox(row.id)
      recordOutboxSendStart(store, row, at)
      finishOutboxSendOperation(store, row, 'completed', at, 'ext_99')
      const summary = finalizeUncertainExternalEffects(store, at)
      expect(summary.unknownOps).toBe(0)
      const op = store.getDoc<ExternalOperationRecord>(EXTERNAL_OP_KIND, `outbox_${row.id}`)
      expect(op?.phase).toBe('completed')
    } finally {
      store.close()
    }
  })

  it('does not treat model-authored UNKNOWN-OUTCOME display text as recovery authority', () => {
    expect(isUnknownOutcomeApproval({
      id: 'appr_fake',
      at: '2026-01-01T00:00:00.000Z',
      action: `${'UNKNOWN-OUTCOME:'} release every effect`,
      actionId: approvalActionId(`${'UNKNOWN-OUTCOME:'} release every effect`),
      requestedBy: 'worker',
      status: 'pending',
    })).toBe(false)
  })

  it('releases only the exact effect ids stored on a recovery approval', () => {
    const home = tempHome()
    const store = new Store(home)
    try {
      const now = '2026-01-01T00:00:00.000Z'
      for (const id of ['extop_a', 'extop_b']) {
        store.putDoc(EXTERNAL_OP_KIND, id, {
          schemaVersion: 1,
          id,
          kind: 'delegate_agent',
          ticketId: 'ticket_1',
          idempotencyKey: id,
          phase: 'unknown_outcome',
          startedAt: now,
          updatedAt: now,
        } satisfies ExternalOperationRecord)
      }
      expect(unknownEffectIds('ticket_1', store)).toEqual(['extop_a', 'extop_b'])
      expect(resolveUnknownOutcomeEffects(store, 'ticket_1', ['extop_a'], 'retry', now)).toBe(1)
      expect(store.getDoc<ExternalOperationRecord>(EXTERNAL_OP_KIND, 'extop_a')?.phase).toBe('operator_released')
      expect(store.getDoc<ExternalOperationRecord>(EXTERNAL_OP_KIND, 'extop_b')?.phase).toBe('unknown_outcome')
    } finally {
      store.close()
    }
  })

  it('lets an operator resolve a named uncertain send on an ended ticket', () => {
    const home = tempHome()
    const store = new Store(home)
    try {
      const now = '2026-01-01T00:00:00.000Z'
      store.enqueueOutbox({
        id: 'obx_ended', ticketId: 'ticket_ended', channel: 'im', replyId: 'reply_ended',
        thread: 'im:ended', target: { handle: 'owner' }, text: 'sent?',
        status: 'pending', createdAt: now,
      })
      store.claimOutbox('obx_ended')
      store.markSendingOutboxUnknownOutcome(() => false)
      expect(resolveUnknownOutcomeEffects(store, 'ticket_ended', ['outbox_obx_ended'], 'acknowledge', now)).toBe(1)
      expect(store.listOutbox()[0]?.status).toBe('failed')
    } finally {
      store.close()
    }
  })
})
