import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { approvalActionId } from '../src/core/collab.ts'
import {
  consumeFeishuApprovalChallenge, loadFeishuApprovalPolicy,
  mintFeishuApprovalChallenge, revokeFeishuApprovalChallenge,
} from '../src/core/feishu-approval-challenge.ts'
import type { ApprovalRequest } from '../src/shared/types.ts'
import { Store } from '../src/store/sqlite.ts'

const owner = {
  appId: 'cli_app',
  tenantKey: 'tenant',
  senderIdType: 'open_id' as const,
  senderId: 'ou_owner',
  chatId: 'oc_direct',
}
const env = { FEISHU_APP_ID: owner.appId, FEISHU_APP_SECRET: 'secret', FEISHU_CHAT_ID: owner.chatId }
const approval: ApprovalRequest = {
  id: 'appr_1',
  action: 'Send the reviewed proposal',
  actionId: approvalActionId('Send the reviewed proposal'),
  requestedBy: 'worker',
  status: 'pending',
  at: '2026-11-29T10:00:00.000Z',
}
const tuple = { ticketId: 'ticket_1', approvalId: approval.id, actionId: approval.actionId }

let home: string
let store: Store
let peer: Store

function policyFile(changes = {}): void {
  writeFileSync(join(home, 'feishu-approvals.json'), JSON.stringify({
    version: 1, enabled: true, epoch: 'first', ...owner, ...changes,
  }))
}

function policy(overrides = {}) {
  const current = loadFeishuApprovalPolicy(home, { ...env, ...overrides })
  if (!current) throw new Error('missing test policy')
  return current
}

function putApproval(request: ApprovalRequest): void {
  store.putDoc('ticket', tuple.ticketId, { id: tuple.ticketId, collab: { approvals: [request] } })
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'feishu-approval-challenge-'))
  store = new Store(home)
  peer = new Store(home)
  putApproval(approval)
})

afterEach(() => {
  vi.restoreAllMocks()
  peer.close()
  store.close()
  rmSync(home, { recursive: true, force: true })
})

describe('Feishu approval challenges', () => {
  it('denies missing, disabled, malformed or mismatched owner policy', () => {
    expect(loadFeishuApprovalPolicy(home, env)).toBeUndefined()
    policyFile({ enabled: false })
    expect(loadFeishuApprovalPolicy(home, env)).toBeUndefined()
    policyFile({ senderIdType: 'user_id' })
    expect(() => loadFeishuApprovalPolicy(home, env)).toThrow('Invalid Feishu approval policy')
    policyFile({ wildcard: '*' })
    expect(() => loadFeishuApprovalPolicy(home, env)).toThrow('Invalid Feishu approval policy')
    policyFile()
    expect(() => policy({ FEISHU_CHAT_ID: 'oc_other' })).toThrow('must match')
    expect(() => policy({ FEISHU_BASE_URL: 'https://example.org' })).toThrow('must match')
  })

  it('binds the exact current tuple, request and authenticated owner', () => {
    policyFile()
    const current = policy()
    const bad = { ...tuple, actionId: approvalActionId('something else') }
    expect(() => mintFeishuApprovalChallenge(store, current, bad)).toThrow('current pending action')
    const { token } = mintFeishuApprovalChallenge(store, current, tuple)
    const decide = vi.fn(() => undefined)
    expect(() => consumeFeishuApprovalChallenge(peer, () => current, owner, bad, token, decide)).toThrow('rejected')
    expect(() => consumeFeishuApprovalChallenge(peer, () => current, { ...owner, senderId: 'ou_other' }, tuple, token, decide)).toThrow('rejected')
    putApproval({ ...approval, requestedBy: 'different-worker' })
    expect(() => consumeFeishuApprovalChallenge(peer, () => current, owner, tuple, token, decide)).toThrow('changed')
    expect(decide).not.toHaveBeenCalled()
  })

  it('rejects revoked, replaced, expired and rotated tokens', () => {
    policyFile()
    const current = policy()
    const decide = vi.fn(() => undefined)
    const first = mintFeishuApprovalChallenge(store, current, tuple)
    const second = mintFeishuApprovalChallenge(store, current, tuple)
    expect(() => consumeFeishuApprovalChallenge(peer, () => current, owner, tuple, first.token, decide)).toThrow('rejected')
    expect(() => consumeFeishuApprovalChallenge(peer, () => policy({ FEISHU_APP_SECRET: 'rotated' }), owner, tuple, second.token, decide)).toThrow('rejected')
    policyFile({ epoch: 'new-epoch' })
    expect(() => consumeFeishuApprovalChallenge(peer, () => policy(), owner, tuple, second.token, decide)).toThrow('rejected')
    const third = mintFeishuApprovalChallenge(store, policy(), tuple)
    revokeFeishuApprovalChallenge(store, 'local', tuple.ticketId, tuple.approvalId)
    expect(() => consumeFeishuApprovalChallenge(peer, () => policy(), owner, tuple, third.token, decide)).toThrow('rejected')
    const fourth = mintFeishuApprovalChallenge(store, policy(), tuple)
    vi.spyOn(Date, 'now').mockReturnValue(fourth.expiresAt)
    expect(() => consumeFeishuApprovalChallenge(peer, () => policy(), owner, tuple, fourth.token, decide)).toThrow('rejected')
    expect(decide).not.toHaveBeenCalled()
  })

  it('stores only a digest and rolls back the token and decision together', () => {
    policyFile()
    const current = policy()
    const { token } = mintFeishuApprovalChallenge(store, current, tuple)
    expect(JSON.stringify(peer.listDocs('feishu_approval_challenge'))).not.toContain(token)
    expect(() => consumeFeishuApprovalChallenge(store, () => current, owner, tuple, token, () => {
      store.putDoc('fixture', 'decision', 'approve')
      expect(() => consumeFeishuApprovalChallenge(peer, () => current, owner, tuple, token, () => {
        throw new Error('another writer entered the protected decision')
      })).toThrow(/locked|busy/i)
      throw new Error('aborted decision')
    })).toThrow('aborted decision')
    expect(peer.getDoc('fixture', 'decision')).toBeUndefined()
    consumeFeishuApprovalChallenge(peer, () => current, owner, tuple, token, () => {
      peer.putDoc('fixture', 'decision', 'deny')
    })
    expect(store.getDoc('fixture', 'decision')).toBe('deny')
    expect(() => consumeFeishuApprovalChallenge(store, () => current, owner, tuple, token, () => undefined)).toThrow('rejected')
  })
})
