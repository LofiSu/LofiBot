import type { AgentCollaborationAttempt, AgentPeerEvent, AgentPeerEventObserver } from '../channels/agent-collaboration.ts'
import { pinnedAgentDispatch, verifiedAgentDispatchPeer, type loadAgentDelegations } from './agent-delegation.ts'
import type { Ticket } from '../shared/types.ts'
import { OWNER_INBOX_ID, type Store } from '../store/sqlite.ts'

export const PEER_QUESTION_SOURCE = 'agent-peer-question'
type ReadPolicy = () => ReturnType<typeof loadAgentDelegations>
type Input = Omit<AgentPeerEvent, 'authenticatedSecret' | 'kind'>
interface Question extends Input {
  version: 1
  ticketId: string
  credentialBinding: string
}

interface QuestionStatus {
  ticketId: string
  credentialBinding: string
  status: 'queued' | 'pending' | 'stale'
}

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

function isPendingQuestion(store: Store, scope: Input, ticketId: string): boolean {
  const { instanceId, peerId, attemptId, generation, messageId } = scope
  const ticket = store.getDoc<Ticket>('ticket', ticketId)
  if (!ticket || ticket.ended || ticket.speculative) return false
  const attempt = store.getDoc<AgentCollaborationAttempt>('agent_collaboration_attempt',
    JSON.stringify([instanceId, 'outgoing', peerId, attemptId]))
  const recorded = store.getDoc<{ kind: string; generation: number; attemptId: string; messageId: string }>('agent_collaboration_event',
    JSON.stringify([instanceId, 'outgoing', peerId, attemptId, generation, messageId]))
  if (attempt?.generation !== generation || attempt.instanceId !== instanceId || attempt.peerId !== peerId
    || attempt.attemptId !== attemptId || attempt.direction !== 'outgoing'
    || attempt.lastEvent?.kind !== 'needs_input' || attempt.lastEvent.messageId !== messageId
    || attempt.lastAnswer?.inReplyTo === messageId || recorded?.kind !== 'needs_input'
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
    if (kind !== 'needs_input' || !proof.delivered || !isPendingQuestion(store, scope, ticketId)) return
    const { credentialBinding } = proof
    const payload: Question = { version: 1, ...scope, ticketId, credentialBinding }
    const state = store.appendInboxEvent({
      inboxId: OWNER_INBOX_ID, ...questionKey(scope), route: JSON.stringify(['ticket', ticketId]),
      payload: JSON.stringify(payload), readyAt: Date.now(),
    })
    if (state === 'conflict') throw new Error('Agent question Inbox identity conflict')
    if (state === 'accepted') {
      store.putDoc(STATUS_KIND, questionKey(scope).sourceEventId, { ticketId, credentialBinding, status: 'queued' } satisfies QuestionStatus)
      if (wake) store.afterCommit(wake)
    }
  }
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
    if (!projection || projection.ticketId !== ticketId) return { status: 'unavailable' }
    if (projection.status === 'stale' || pendingProof(store, scope, ticketId, readPolicy) !== projection.credentialBinding) {
      return { status: 'stale' }
    }
    return { status: projection.status === 'queued' ? event : projection.status, ...scope, ticketId }
  })
}
