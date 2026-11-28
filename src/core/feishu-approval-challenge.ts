import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { feishuConfigFromEnv } from '../channels/feishu.ts'
import type { ApprovalRequest, Ticket } from '../shared/types.ts'
import type { Store } from '../store/sqlite.ts'
import { approvalActionId } from './collab.ts'

const kind = 'feishu_approval_challenge'
const ttlMs = 15 * 60_000
const maxOutstanding = 64
const identifier = /^[a-zA-Z0-9_-]{1,128}$/

export class FeishuApprovalChallengeRejected extends Error {}

export interface FeishuApprovalOwner {
  appId: string
  tenantKey: string
  senderIdType: 'open_id'
  senderId: string
  chatId: string
}

interface FeishuApprovalPolicy {
  instance: string
  owner: FeishuApprovalOwner
  binding: string
}

export function loadFeishuApprovalPolicy(
  home: string,
  env: NodeJS.ProcessEnv = process.env,
): FeishuApprovalPolicy | undefined {
  let raw: string
  try {
    raw = readFileSync(join(home, 'feishu-approvals.json'), 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw new Error('Cannot read Feishu approval policy.')
  }

  const ownerKeys = ['appId', 'tenantKey', 'senderIdType', 'senderId', 'chatId'] as const
  let policy: Record<string, unknown>
  try {
    policy = JSON.parse(raw)
  } catch {
    throw new Error('Invalid Feishu approval policy.')
  }
  const keys = ['version', 'enabled', 'epoch', ...ownerKeys]
  if (!policy || typeof policy !== 'object' || Array.isArray(policy) ||
      Object.keys(policy).length !== keys.length || keys.some(key => !Object.hasOwn(policy, key)) ||
      policy.version !== 1 || typeof policy.enabled !== 'boolean' ||
      policy.senderIdType !== 'open_id' ||
      ['epoch', ...ownerKeys].some(key => typeof policy[key] !== 'string' || !identifier.test(policy[key]))) {
    throw new Error('Invalid Feishu approval policy.')
  }
  if (!policy.enabled) return undefined

  const config = feishuConfigFromEnv(env)
  if (!config?.chatId || config.appId !== policy.appId || config.chatId !== policy.chatId ||
      config.baseUrl !== 'https://open.feishu.cn') {
    throw new Error('Feishu approval policy must match the configured Feishu app and chat.')
  }
  const instance = env.LOFIBOT_INSTANCE_ID?.trim() || 'local'
  const owner: FeishuApprovalOwner = {
    appId: config.appId,
    tenantKey: policy.tenantKey as string,
    senderIdType: 'open_id',
    senderId: policy.senderId as string,
    chatId: config.chatId,
  }
  const binding = createHmac('sha256', config.appSecret)
    .update(JSON.stringify([kind, 1, instance, policy.epoch, owner]))
    .digest('hex')
  return { instance, owner, binding }
}

interface ApprovalTuple {
  ticketId: string
  approvalId: string
  actionId: string
}

interface Challenge extends ApprovalTuple {
  id: string
  binding: string
  tokenHash: string
  approvalHash: string
  expiresAt: number
}

function challengeId(instance: string, ticketId: string, approvalId: string): string {
  return JSON.stringify([instance, ticketId, approvalId])
}

function checkPending(store: Store, tuple: ApprovalTuple): ApprovalRequest {
  if (!identifier.test(tuple.ticketId) || !identifier.test(tuple.approvalId) ||
      !/^act_[a-f0-9]{16}$/.test(tuple.actionId)) {
    throw new FeishuApprovalChallengeRejected('Invalid approval tuple.')
  }
  const ticket = store.getDoc<Ticket>('ticket', tuple.ticketId)
  const approval = ticket?.collab?.approvals?.find(item => item.id === tuple.approvalId)
  if (!ticket || ticket.ended || ticket.collab?.paused || approval?.status !== 'pending' ||
      (approval.actionId && approval.actionId !== tuple.actionId) ||
      approvalActionId(approval.action) !== tuple.actionId) {
    throw new FeishuApprovalChallengeRejected('Approval tuple does not match a current pending action.')
  }
  return approval
}

function digest(value: string): Buffer {
  return createHash('sha256').update(value).digest()
}

export function mintFeishuApprovalChallenge(
  store: Store,
  policy: FeishuApprovalPolicy,
  tuple: ApprovalTuple,
): { approval: ApprovalRequest; token: string; expiresAt: number } {
  return store.atomic(() => {
    // Acquire the SQLite writer before reading the pending action and challenges.
    store.nextId('feishu_approval_transaction')
    const approval = checkPending(store, tuple)
    const now = Date.now()
    const id = challengeId(policy.instance, tuple.ticketId, tuple.approvalId)
    let outstanding = 0
    for (const existing of store.listDocs<Challenge>(kind)) {
      if (existing.expiresAt <= now) store.deleteDoc(kind, existing.id)
      else if (existing.id !== id) outstanding += 1
    }
    if (outstanding >= maxOutstanding) throw new Error('Too many outstanding Feishu approval challenges.')
    const token = randomBytes(24).toString('base64url')
    const expiresAt = now + ttlMs
    const challenge: Challenge = {
      ...tuple, id, expiresAt, binding: policy.binding, tokenHash: digest(token).toString('hex'),
      approvalHash: digest(JSON.stringify(approval)).toString('hex'),
    }
    store.putDoc(kind, id, challenge)
    return { approval, token, expiresAt }
  })
}

export function revokeFeishuApprovalChallenge(
  store: Store,
  instance: string,
  ticketId: string,
  approvalId: string,
): void {
  store.deleteDoc(kind, challengeId(instance, ticketId, approvalId))
}

/**
 * Call from the trusted ingress boundary with fresh policy and authenticated sender
 * evidence. The synchronous decision callback may write to the same Store and must
 * let failures propagate so the token and the decision roll back together.
 */
export function consumeFeishuApprovalChallenge(
  store: Store,
  loadPolicy: () => FeishuApprovalPolicy | undefined,
  owner: FeishuApprovalOwner,
  tuple: ApprovalTuple,
  token: string,
  decide: () => undefined,
): void {
  if (!/^[a-zA-Z0-9_-]{32}$/.test(token)) {
    throw new FeishuApprovalChallengeRejected('Feishu approval challenge rejected.')
  }
  store.atomic(() => {
    store.nextId('feishu_approval_transaction')
    const policy = loadPolicy()
    if (!policy || !Object.entries(policy.owner).every(([key, value]) => owner[key as keyof FeishuApprovalOwner] === value)) {
      throw new FeishuApprovalChallengeRejected('Feishu approval challenge rejected.')
    }
    const id = challengeId(policy.instance, tuple.ticketId, tuple.approvalId)
    const challenge = store.getDoc<Challenge>(kind, id)
    if (!challenge || challenge.binding !== policy.binding || challenge.expiresAt <= Date.now() ||
        challenge.actionId !== tuple.actionId ||
        !/^[a-f0-9]{64}$/.test(challenge.tokenHash) ||
        !timingSafeEqual(Buffer.from(challenge.tokenHash, 'hex'), digest(token))) {
      throw new FeishuApprovalChallengeRejected('Feishu approval challenge rejected.')
    }
    const approval = checkPending(store, tuple)
    if (challenge.approvalHash !== digest(JSON.stringify(approval)).toString('hex')) {
      throw new FeishuApprovalChallengeRejected('Approval changed since the Feishu card was issued.')
    }
    store.deleteDoc(kind, id)
    if (decide() !== undefined) throw new Error('Feishu approval decisions must be synchronous.')
  })
}
