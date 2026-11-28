import { createHash } from 'node:crypto'
import { A2ARouter } from '../channels/a2a.ts'
import { UserError } from '../shared/errors.ts'
import { AgentCollaboration, type AgentCollaborationAttempt, type AgentPeerEvent, type AgentPeerEventObserver } from '../channels/agent-collaboration.ts'
import { pinnedAgentDispatch, verifiedAgentDispatchPeer, type loadAgentDelegations } from './agent-delegation.ts'
import type { Ticket } from '../shared/types.ts'
import { OWNER_INBOX_ID, type Store } from '../store/sqlite.ts'

export const PEER_QUESTION_SOURCE = 'agent-peer-question'
type ReadPolicy = () => ReturnType<typeof loadAgentDelegations>
type Input = Omit<AgentPeerEvent, 'authenticatedSecret' | 'kind'>
type DispatchScope = Omit<Input, 'messageId'> & { ticketId: string }
interface Question extends Input {
  version: 1
  ticketId: string
  credentialBinding: string
}

interface QuestionStatus {
  ticketId: string
  credentialBinding: string
  status: 'observed' | 'queued' | 'pending' | 'stale'
}

interface AnswerReceipt {
  answerId: string
  status: 'delivery_unknown' | 'delivery_confirmed'
}

const ANSWER_KIND = 'agent_owner_answer'
const STATUS_KIND = 'agent_peer_question'
const ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,99}$/

function questionKey(scope: Input) {
  return {
    source: PEER_QUESTION_SOURCE,
    sourceEventId: JSON.stringify([scope.instanceId, scope.peerId, scope.attemptId, scope.generation, scope.messageId]),
  }
}

function findTicket(store: Store, scope: Input): string | undefined {
  const { instanceId, peerId, attemptId, generation, messageId } = scope
  if (![instanceId, peerId, attemptId, messageId].every(id => typeof id === 'string' && ID.test(id))
    || !Number.isInteger(generation) || generation < 1 || generation > 4) return undefined
  const key = JSON.stringify([instanceId, peerId, attemptId, generation])
  const attemptKey = JSON.stringify([instanceId, 'outgoing', peerId, attemptId])
  const link = store.getDoc<Input & { attemptKey: string; ticketId: string }>('agent_collaboration_ticket', key)
  if (!link || link.instanceId !== instanceId || link.peerId !== peerId || link.attemptId !== attemptId
    || link.generation !== generation || link.attemptKey !== attemptKey || !ID.test(link.ticketId)) return undefined
  return link.ticketId
}

function currentAttempt(store: Store, scope: Input): AgentCollaborationAttempt | undefined {
  const { instanceId, peerId, attemptId, generation } = scope
  const attempt = store.getDoc<AgentCollaborationAttempt>('agent_collaboration_attempt',
    JSON.stringify([instanceId, 'outgoing', peerId, attemptId]))
  if (attempt?.generation === generation && attempt.instanceId === instanceId && attempt.peerId === peerId
    && attempt.attemptId === attemptId && attempt.direction === 'outgoing') return attempt
}

function isPendingQuestion(store: Store, scope: Input, ticketId: string, preparedAnswerId?: string): boolean {
  const { instanceId, peerId, attemptId, generation, messageId } = scope
  const ticket = store.getDoc<Ticket>('ticket', ticketId)
  if (!ticket || ticket.ended || ticket.speculative) return false
  const attempt = currentAttempt(store, scope)
  const recorded = store.getDoc<{ kind: string; generation: number; attemptId: string; messageId: string }>('agent_collaboration_event',
    JSON.stringify([instanceId, 'outgoing', peerId, attemptId, generation, messageId]))
  if (attempt?.lastEvent?.kind !== 'needs_input' || attempt.lastEvent.messageId !== messageId
    || (preparedAnswerId === undefined
      ? attempt.lastAnswer?.inReplyTo === messageId
      : attempt.lastAnswer?.inReplyTo !== messageId || attempt.lastAnswer.messageId !== preparedAnswerId)
    || recorded?.kind !== 'needs_input'
    || recorded.generation !== generation || recorded.attemptId !== attemptId || recorded.messageId !== messageId) return false
  return true
}

function currentProof(store: Store, scope: Input, ticketId: string, readPolicy: ReadPolicy, secret?: AgentPeerEvent['authenticatedSecret']) {
  const { instanceId, peerId, attemptId, generation } = scope
  let config: ReturnType<ReadPolicy>
  try { config = readPolicy() } catch { return undefined }
  if (secret !== undefined) {
    const current = config?.peers.find(peer => peer.id === peerId)?.inboundSecret
    if (!current || !Buffer.from(current).equals(Buffer.from(secret))) return undefined
  }
  return verifiedAgentDispatchPeer(store, instanceId, ticketId, peerId, attemptId, generation, config)
}

function pendingProof(store: Store, scope: Input, ticketId: string, readPolicy: ReadPolicy): string | undefined {
  if (!isPendingQuestion(store, scope, ticketId)) return undefined
  const proof = currentProof(store, scope, ticketId, readPolicy)
  return proof?.delivered ? proof.credentialBinding : undefined
}

export function observeAgentPeerQuestions(store: Store, readPolicy: ReadPolicy, wake?: () => void): AgentPeerEventObserver {
  return ({ authenticatedSecret, kind, ...scope }) => {
    const ticketId = findTicket(store, scope)
    if (!ticketId) return
    const { instanceId, peerId, attemptId, generation } = scope
    if (!pinnedAgentDispatch(store, instanceId, ticketId, peerId, attemptId, generation)) return
    const proof = currentProof(store, scope, ticketId, readPolicy, authenticatedSecret)
    if (!proof) throw new Error('Agent question peer authorization changed')
    if (kind !== 'needs_input' || !isPendingQuestion(store, scope, ticketId)) return
    const { credentialBinding } = proof
    if (proof.delivered) enqueueQuestion(store, scope, ticketId, credentialBinding, wake)
    else {
      // Evidence that the mounted signed handler authenticated this question
      // against the pinned credentials before the task receipt arrived.
      const id = questionKey(scope).sourceEventId
      if (!store.getDoc(STATUS_KIND, id)) {
        store.putDoc(STATUS_KIND, id, { ticketId, credentialBinding, status: 'observed' } satisfies QuestionStatus)
      }
    }
  }
}

function enqueueQuestion(store: Store, scope: Input, ticketId: string, credentialBinding: string, wake?: () => void): void {
  const payload: Question = { version: 1, ...scope, ticketId, credentialBinding }
  const key = questionKey(scope)
  const state = store.appendInboxEvent({
    inboxId: OWNER_INBOX_ID, ...key, route: JSON.stringify(['ticket', ticketId]),
    payload: JSON.stringify(payload), readyAt: Date.now(),
  })
  if (state === 'conflict') throw new Error('Agent question Inbox identity conflict')
  if (state === 'accepted') {
    store.putDoc(STATUS_KIND, key.sourceEventId, { ticketId, credentialBinding, status: 'queued' } satisfies QuestionStatus)
    if (wake) store.afterCommit(wake)
  }
}

/** Called inside the transaction that commits the signed task's delivery receipt. */
export function reconcileAgentPeerQuestion(store: Store, dispatch: DispatchScope, readPolicy: ReadPolicy): void {
  const { ticketId, instanceId, peerId, attemptId, generation } = dispatch
  const attempt = store.getDoc<AgentCollaborationAttempt>('agent_collaboration_attempt',
    JSON.stringify([instanceId, 'outgoing', peerId, attemptId]))
  if (attempt?.generation !== generation || attempt.lastEvent?.kind !== 'needs_input') return
  const scope = { instanceId, peerId, attemptId, generation, messageId: attempt.lastEvent.messageId }
  if (findTicket(store, scope) !== ticketId) return
  const observed = store.getDoc<QuestionStatus>(STATUS_KIND, questionKey(scope).sourceEventId)
  if (observed?.status !== 'observed' || observed.ticketId !== ticketId
    || pendingProof(store, scope, ticketId, readPolicy) !== observed.credentialBinding) return
  enqueueQuestion(store, scope, ticketId, observed.credentialBinding)
}

export function deliverAgentPeerQuestion(
  store: Store, instanceId: string, readPolicy: ReadPolicy, event: { sourceEventId: string; route: string; payload: string },
): void {
  const scope = JSON.parse(event.payload) as Question
  if (scope.version !== 1 || scope.instanceId !== instanceId || event.sourceEventId !== questionKey(scope).sourceEventId
    || event.route !== JSON.stringify(['ticket', scope.ticketId])
    || !/^[a-f0-9]{64}$/.test(scope.credentialBinding)) throw new Error('invalid Agent question Inbox identity')
  store.atomic(() => {
    store.nextId('agent_collaboration_transaction')
    const sameTicket = findTicket(store, scope) === scope.ticketId
    const current = sameTicket && pendingProof(store, scope, scope.ticketId, readPolicy) === scope.credentialBinding
    const id = questionKey(scope).sourceEventId
    const observed = store.getDoc<QuestionStatus>(STATUS_KIND, id)
    if (!observed || observed.ticketId !== scope.ticketId || observed.credentialBinding !== scope.credentialBinding) {
      throw new Error('Agent question Inbox evidence is unavailable')
    }
    if (observed.status === 'queued') {
      store.putDoc(STATUS_KIND, id, { ...observed, status: current ? 'pending' : 'stale' })
    }
  })
}

export function inspectAgentPeerQuestion(store: Store, scope: Input, ticketId: string, readPolicy: ReadPolicy) {
  return store.readSnapshot(() => {
    if (findTicket(store, scope) !== ticketId) return { status: 'unavailable' }
    const key = questionKey(scope)
    const event = store.inboxEventState(OWNER_INBOX_ID, key)
    if (!event) return { status: 'unavailable' }
    const projection = store.getDoc<QuestionStatus>(STATUS_KIND, key.sourceEventId)
    if (!projection || projection.ticketId !== ticketId || projection.status === 'observed') return { status: 'unavailable' }
    const proof = currentProof(store, scope, ticketId, readPolicy)
    if (!currentAttempt(store, scope) || !proof?.delivered || proof.credentialBinding !== projection.credentialBinding) {
      return { status: 'stale' }
    }
    const answer = store.getDoc<AnswerReceipt>(ANSWER_KIND, key.sourceEventId)
    if (answer) return { ...scope, ticketId, ...answer }
    if (projection.status === 'stale' || !isPendingQuestion(store, scope, ticketId)) return { status: 'stale' }
    return { status: projection.status === 'queued' ? event : projection.status, ...scope, ticketId }
  })
}

function canReply(store: Store, scope: Input, ticketId: string, preparedAnswerId?: string): boolean {
  const ticket = store.getDoc<Ticket>('ticket', ticketId)
  return Boolean(ticket && !ticket.collab?.paused && !ticket.collab?.approvals?.some(item => item.status === 'pending')
    && isPendingQuestion(store, scope, ticketId, preparedAnswerId))
}

function allowsReplyTls(endpoint: string): boolean {
  return new URL(endpoint).protocol !== 'https:' || process.env.NODE_TLS_REJECT_UNAUTHORIZED !== '0'
}

/** This local owner action has at-most-one egress attempt. The signed answer and
 * unconfirmed receipt commit together before the transport is called. */
export async function replyToAgentPeerQuestion(
  store: Store, scope: Input, ticketId: string, message: string, readPolicy: ReadPolicy,
  redact: (text: string, additionalSecrets: string[]) => string,
): Promise<AnswerReceipt> {
  const id = questionKey(scope).sourceEventId
  const { answer, dispatch, boundCredential } = store.atomic(() => {
    store.nextId('agent_collaboration_transaction')
    const question = store.getDoc<QuestionStatus>(STATUS_KIND, id)
    if (findTicket(store, scope) !== ticketId || question?.ticketId !== ticketId
      || question.status !== 'pending' || !currentAttempt(store, scope)) {
      throw new UserError('authorized pending Agent question is unavailable')
    }
    let config: ReturnType<ReadPolicy>
    try { config = readPolicy() } catch { throw new UserError('Agent question peer authorization changed') }
    const proof = currentProof(store, scope, ticketId, () => config)
    if (!config || !proof?.delivered || proof.credentialBinding !== question.credentialBinding) {
      throw new UserError('Agent question peer authorization changed')
    }
    const prior = store.getDoc<AnswerReceipt>(ANSWER_KIND, id)
    if (prior) return { answer: prior }
    if (!allowsReplyTls(proof.endpoint)) throw new UserError('Agent reply HTTPS requires certificate verification')
    if (!canReply(store, scope, ticketId)) throw new UserError('authorized pending Agent question is unavailable')
    const answerId = 'owner-answer-' + createHash('sha256').update(JSON.stringify([ticketId, id])).digest('hex')
    const service = new AgentCollaboration(store, scope.instanceId, new A2ARouter(), config.peers,
      text => redact(text, config.secrets))
    const dispatch = service.prepareAnswer(scope.peerId, {
      attemptId: scope.attemptId, generation: scope.generation, messageId: answerId,
      inReplyTo: scope.messageId, message,
    })
    const answer: AnswerReceipt = { answerId, status: 'delivery_unknown' }
    store.putDoc(ANSWER_KIND, id, answer)
    return { answer, dispatch, boundCredential: proof.credentialBinding }
  })
  if (!dispatch) return answer
  const current = currentProof(store, scope, ticketId, readPolicy)
  if (!current?.delivered || current.credentialBinding !== boundCredential || !allowsReplyTls(current.endpoint)
    || findTicket(store, scope) !== ticketId || !canReply(store, scope, ticketId, answer.answerId)) return answer
  let delivered: boolean
  try { delivered = (await dispatch()).status === 'delivered' } catch { return answer }
  if (!delivered) return answer
  const confirmed: AnswerReceipt = { ...answer, status: 'delivery_confirmed' }
  store.putDoc(ANSWER_KIND, id, confirmed)
  return confirmed
}
