import type { Store } from '../store/sqlite.ts'
import { isA2ASecret, type A2ASecret } from './a2a-auth.ts'
import { A2A_HTTP_PATH, A2AHttpTransport, createA2AHttpHandler, type A2AHttpHandler } from './a2a-http.ts'
import type { A2ADelivery, A2AEnvelope, A2ARouter } from './a2a.ts'

const PROTOCOL = 'lofibot.agent'
const ATTEMPT_KIND = 'agent_collaboration_attempt'
const EVENT_KIND = 'agent_collaboration_event'
const ANSWER_KIND = 'agent_collaboration_answer'
const MAX_TEXT_BYTES = 4_000
const MAX_ATTEMPTS_PER_DIRECTION = 32
const MAX_GENERATION = 4
const MAX_EVENTS_PER_GENERATION = 16
const MAX_EVENTS_PER_ATTEMPT = MAX_GENERATION * MAX_EVENTS_PER_GENERATION
const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,99}$/
const EVENT_KINDS = ['accepted', 'progress', 'needs_input', 'completed', 'failed', 'cancelled'] as const

type Direction = 'incoming' | 'outgoing'
type AgentEventKind = typeof EVENT_KINDS[number]

interface AgentMessageIdentity {
  attemptId: string
  generation: number
  messageId: string
}

export interface AgentTaskMessage extends AgentMessageIdentity {
  objective: string
}

export interface AgentEventMessage extends AgentMessageIdentity {
  kind: AgentEventKind
  message: string
}

export interface AgentAnswerMessage extends AgentMessageIdentity {
  inReplyTo: string
  message: string
}

type AgentWire = { protocol: typeof PROTOCOL; version: 1 }
  & ((AgentTaskMessage & { kind: 'task' }) | (AgentAnswerMessage & { kind: 'answer' }) | AgentEventMessage)

export interface AgentCollaborationPeer {
  id: string
  inboundSecret?: A2ASecret
  url?: string
  outboundSecret?: A2ASecret
  /** Permit this peer to leave task messages for the local operator. */
  acceptTaskMessages?: boolean
  /** Opt into existing generic A2A ingress for this peer. */
  allowGenericA2A?: boolean
}

export interface AgentCollaborationAttempt extends AgentTaskMessage {
  instanceId: string
  peerId: string
  direction: Direction
  eventCount: number
  lastEvent?: AgentEventMessage
  lastAnswer?: AgentAnswerMessage
}

interface ConfiguredPeer {
  inboundSecret?: A2ASecret
  transport?: A2AHttpTransport
  acceptTaskMessages: boolean
  allowGenericA2A: boolean
}

export function isAgentCollaborationBody(body: unknown): boolean {
  return !!body && typeof body === 'object' && (body as Record<string, unknown>).protocol === PROTOCOL
}

/**
 * The process owner supplies peer credentials and mounts the handler explicitly.
 * A task is durable correspondence for the operator. It never enters Agent ingress
 * or creates a Ticket, Assignment, worktree, or remote execution.
 */
export class AgentCollaboration {
  readonly handler: A2AHttpHandler
  private readonly peers = new Map<string, ConfiguredPeer>()

  constructor(
    private readonly store: Store,
    private readonly instanceId: string,
    genericRouter: Pick<A2ARouter, 'send'>,
    peers: readonly AgentCollaborationPeer[],
    private readonly redact: (text: string) => string,
  ) {
    if (!IDENTIFIER.test(instanceId)) throw new Error('invalid Agent collaboration instance id')
    const secretOwners = new Map<string, string>()
    for (const peer of peers) {
      if (!IDENTIFIER.test(peer.id) || peer.id === instanceId || this.peers.has(peer.id)) {
        throw new Error('invalid or duplicate Agent collaboration peer id')
      }
      if ((peer.inboundSecret !== undefined && !isA2ASecret(peer.inboundSecret))
        || (peer.acceptTaskMessages && peer.inboundSecret === undefined)
        || (peer.url !== undefined || peer.outboundSecret !== undefined)
          && (!peer.url || !isA2ASecret(peer.outboundSecret))) {
        throw new Error('invalid Agent collaboration peer credentials')
      }
      const transport = peer.url && peer.outboundSecret
        ? new A2AHttpTransport({
          url: allowedUrl(peer.url), peerId: instanceId, secret: copySecret(peer.outboundSecret),
        })
        : undefined
      if (peer.inboundSecret === undefined && !transport) {
        throw new Error('Agent collaboration peer needs an inbound or outbound credential')
      }
      for (const secret of [peer.inboundSecret, peer.outboundSecret]) {
        if (secret === undefined) continue
        const key = Buffer.from(secret).toString('hex')
        const owner = secretOwners.get(key)
        if (owner && owner !== peer.id) throw new Error('Agent collaboration secrets must be unique per peer')
        secretOwners.set(key, peer.id)
      }
      this.peers.set(peer.id, {
        allowGenericA2A: peer.allowGenericA2A === true,
        acceptTaskMessages: peer.acceptTaskMessages === true,
        ...(peer.inboundSecret !== undefined ? { inboundSecret: copySecret(peer.inboundSecret) } : {}),
        ...(transport ? { transport } : {}),
      })
    }
    this.handler = createA2AHttpHandler({
      resolveSecret: id => this.peers.get(id)?.inboundSecret,
      router: { send: envelope => {
        if (isAgentCollaborationBody(envelope.body)) return this.receiveSigned(envelope)
        if (!this.peers.get(envelope.from)?.allowGenericA2A) {
          throw new Error('Agent collaboration peer cannot use generic A2A')
        }
        return genericRouter.send(envelope)
      } },
    })
  }

  listAttempts(): AgentCollaborationAttempt[] {
    return this.store.listDocs<AgentCollaborationAttempt>(ATTEMPT_KIND)
      .filter(attempt => attempt.instanceId === this.instanceId && this.peers.has(attempt.peerId))
  }

  async submit(peerId: string, task: AgentTaskMessage): Promise<A2ADelivery> {
    const transport = this.transportFor(peerId)
    const body = parseWire({ ...task, version: 1, protocol: PROTOCOL, kind: 'task' }, this.redact)
    if (body.kind !== 'task') throw new Error('invalid Agent task message')
    this.recordTask('outgoing', peerId, body)
    return this.sendWire(transport, peerId, body)
  }

  async sendEvent(peerId: string, event: AgentEventMessage): Promise<A2ADelivery> {
    const transport = this.transportFor(peerId)
    const body = parseWire({ ...event, version: 1, protocol: PROTOCOL }, this.redact)
    if (body.kind === 'task' || body.kind === 'answer') throw new Error('invalid Agent event message')
    this.recordEvent('incoming', peerId, body)
    return this.sendWire(transport, peerId, body)
  }

  async sendAnswer(peerId: string, answer: AgentAnswerMessage): Promise<A2ADelivery> {
    const transport = this.transportFor(peerId)
    const body = parseWire({ ...answer, version: 1, protocol: PROTOCOL, kind: 'answer' }, this.redact)
    if (body.kind !== 'answer') throw new Error('invalid Agent answer message')
    this.recordAnswer('outgoing', peerId, body)
    return this.sendWire(transport, peerId, body)
  }

  private async sendWire(transport: A2AHttpTransport, peerId: string, body: AgentWire): Promise<A2ADelivery> {
    const envelope = { from: this.instanceId, to: peerId, body }
    const delivery = await transport.send(envelope)
    if (delivery.status === 'delivered' && delivery.delivered === 1 && delivery.persisted
      && matchesReceipt(body, delivery.envelope.body)) {
      return { envelope, status: 'delivered', delivered: 1, persisted: true }
    }
    return {
      envelope,
      status: 'failed',
      delivered: 0,
      persisted: false,
      error: 'Agent collaboration delivery was not confirmed',
    }
  }

  private transportFor(peerId: string): A2AHttpTransport {
    const transport = this.peers.get(peerId)?.transport
    if (!transport) throw new Error('Agent collaboration peer has no outbound transport')
    return transport
  }

  /** Only createA2AHttpHandler calls this function with an authenticated sender. */
  private receiveSigned(envelope: A2AEnvelope): A2ADelivery {
    const peer = this.peers.get(envelope.from)
    if (envelope.to !== this.instanceId || peer?.inboundSecret === undefined) {
      throw new Error('Agent collaboration identity does not match')
    }
    const body = parseWire(envelope.body, this.redact)
    if (body.kind === 'task') {
      if (!peer.acceptTaskMessages) throw new Error('Agent collaboration peer cannot submit task messages')
      this.recordTask('incoming', envelope.from, body)
    } else if (body.kind === 'answer') {
      this.recordAnswer('incoming', envelope.from, body)
    } else {
      this.recordEvent('outgoing', envelope.from, body)
    }
    return {
      envelope: { from: envelope.from, to: envelope.to, body },
      status: 'delivered',
      delivered: 1,
      persisted: true,
    }
  }

  private recordTask(direction: Direction, peerId: string, task: AgentTaskMessage): void {
    const { attemptId, generation, messageId, objective } = task
    const key = JSON.stringify([this.instanceId, direction, peerId, attemptId])
    this.store.atomic(() => {
      // Write before looking at the current generation to avoid SQLite's
      // deferred read snapshot upgrading after a different store commits.
      this.store.nextId('agent_collaboration_transaction')
      const current = this.store.getDoc<AgentCollaborationAttempt>(ATTEMPT_KIND, key)
      if (current && generation <= current.generation) {
        if (generation === current.generation && messageId === current.messageId
          && objective === current.objective) return
        throw new Error('Agent collaboration task is stale or conflicts with a recorded task')
      }
      if (!current && this.store.countDocsByPrefix(
        ATTEMPT_KIND, tuplePrefix([this.instanceId, direction, peerId]), MAX_ATTEMPTS_PER_DIRECTION,
      ) >= MAX_ATTEMPTS_PER_DIRECTION) {
        throw new Error('Agent collaboration task capacity reached for this peer and direction')
      }
      this.store.putDoc(ATTEMPT_KIND, key, {
        instanceId: this.instanceId, direction, peerId, attemptId, generation, messageId, objective, eventCount: 0,
      } satisfies AgentCollaborationAttempt)
    })
  }

  private recordAnswer(direction: Direction, peerId: string, answer: AgentAnswerMessage): void {
    const { attemptId, generation, messageId, inReplyTo, message } = answer
    const key = JSON.stringify([this.instanceId, direction, peerId, attemptId])
    const answerKey = JSON.stringify([this.instanceId, direction, peerId, attemptId, generation, messageId])
    this.store.atomic(() => {
      this.store.nextId('agent_collaboration_transaction')
      const attempt = this.store.getDoc<AgentCollaborationAttempt>(ATTEMPT_KIND, key)
      if (!attempt || generation !== attempt.generation) {
        throw new Error('Agent collaboration answer has no matching peer and attempt generation')
      }
      const previous = this.store.getDoc<AgentAnswerMessage>(ANSWER_KIND, answerKey)
      if (previous) {
        if (previous.inReplyTo === inReplyTo && previous.message === message) return
        throw new Error('Agent collaboration answer id conflicts with a recorded answer')
      }
      if (attempt.lastEvent?.kind !== 'needs_input' || attempt.lastEvent.messageId !== inReplyTo) {
        throw new Error('Agent collaboration answer does not match a pending input request')
      }
      if (attempt.lastAnswer?.inReplyTo === inReplyTo) {
        throw new Error('Agent collaboration input request has already been answered')
      }
      // A request has one answer. Only a fresh bounded needs_input event can
      // open another request, and answers do not spend the event budget.
      const cleanAnswer = { attemptId, generation, messageId, inReplyTo, message }
      this.store.putDoc(ANSWER_KIND, answerKey, cleanAnswer)
      this.store.putDoc(ATTEMPT_KIND, key, { ...attempt, lastAnswer: cleanAnswer })
    })
  }

  private recordEvent(direction: Direction, peerId: string, event: AgentEventMessage): void {
    const { attemptId, generation, messageId, kind, message } = event
    const key = JSON.stringify([this.instanceId, direction, peerId, attemptId])
    const eventKey = JSON.stringify([this.instanceId, direction, peerId, attemptId, generation, messageId])
    this.store.atomic(() => {
      this.store.nextId('agent_collaboration_transaction')
      const attempt = this.store.getDoc<AgentCollaborationAttempt>(ATTEMPT_KIND, key)
      if (!attempt || generation !== attempt.generation) {
        throw new Error('Agent collaboration reply has no matching peer and attempt generation')
      }
      const previous = this.store.getDoc<AgentEventMessage>(EVENT_KIND, eventKey)
      if (previous) {
        if (previous.kind === kind && previous.message === message) return
        throw new Error('Agent collaboration event id conflicts with a recorded event')
      }
      if (isTerminal(attempt.lastEvent?.kind)) throw new Error('Agent collaboration attempt no longer accepts events')
      const generationLimit = isTerminal(kind) ? MAX_EVENTS_PER_GENERATION : MAX_EVENTS_PER_GENERATION - 1
      if (attempt.eventCount >= generationLimit || this.store.countDocsByPrefix(
        EVENT_KIND, tuplePrefix([this.instanceId, direction, peerId, attemptId]), MAX_EVENTS_PER_ATTEMPT,
      ) >= MAX_EVENTS_PER_ATTEMPT) {
        throw new Error('Agent collaboration event capacity reached for this attempt')
      }
      const cleanEvent = { attemptId, generation, messageId, kind, message }
      this.store.putDoc(EVENT_KIND, eventKey, cleanEvent)
      this.store.putDoc(ATTEMPT_KIND, key, { ...attempt, eventCount: attempt.eventCount + 1, lastEvent: cleanEvent })
    })
  }
}

function tuplePrefix(fields: readonly string[]): string {
  return JSON.stringify(fields).slice(0, -1) + ','
}

function matchesReceipt(sent: AgentWire, value: unknown): boolean {
  try {
    const response = parseWire(value, text => text)
    return response.protocol === sent.protocol && response.version === sent.version
      && response.kind === sent.kind && response.attemptId === sent.attemptId
      && response.generation === sent.generation && response.messageId === sent.messageId
      && (sent.kind !== 'answer' || (response.kind === 'answer' && response.inReplyTo === sent.inReplyTo))
  } catch {
    return false
  }
}

function isTerminal(kind: AgentEventKind | undefined): boolean {
  return kind === 'completed' || kind === 'failed' || kind === 'cancelled'
}

function parseWire(value: unknown, redact: (text: string) => string): AgentWire {
  if (!isAgentCollaborationBody(value) || Array.isArray(value)) throw new Error('invalid Agent collaboration message')
  const record = value as Record<string, unknown>
  const { kind, attemptId, generation, messageId } = record
  const textKey = kind === 'task' ? 'objective' : 'message'
  const keys = ['protocol', 'version', 'kind', 'attemptId', 'generation', 'messageId', textKey]
  if (kind === 'answer') keys.push('inReplyTo')
  if (typeof generation !== 'number' || !Number.isSafeInteger(generation) || generation < 1 || generation > MAX_GENERATION) {
    throw new Error('invalid Agent collaboration generation')
  }
  if (record.version !== 1 || typeof attemptId !== 'string' || !IDENTIFIER.test(attemptId)
    || typeof messageId !== 'string' || !IDENTIFIER.test(messageId)
    || Object.keys(record).some(key => !keys.includes(key))) {
    throw new Error('invalid Agent collaboration message')
  }
  const source = record[textKey]
  if (typeof source !== 'string' || Buffer.byteLength(source) > MAX_TEXT_BYTES) {
    throw new Error('invalid Agent collaboration message text')
  }
  const text = redact(source).trim()
  if (!text || Buffer.byteLength(text) > MAX_TEXT_BYTES) throw new Error('invalid Agent collaboration message text')
  const base = { protocol: PROTOCOL, version: 1, attemptId, generation, messageId } as const
  if (kind === 'task') return { ...base, kind, objective: text }
  if (kind === 'answer') {
    const { inReplyTo } = record
    if (typeof inReplyTo !== 'string' || !IDENTIFIER.test(inReplyTo)) {
      throw new Error('invalid Agent answer input request id')
    }
    return { ...base, kind, inReplyTo, message: text }
  }
  if (isEventKind(kind)) return { ...base, kind, message: text }
  throw new Error('invalid Agent collaboration event kind')
}

function isEventKind(value: unknown): value is AgentEventKind {
  return EVENT_KINDS.some(kind => kind === value)
}

function allowedUrl(raw: string): string {
  const url = new URL(raw)
  if (url.username || url.password || url.hash || url.search || url.pathname !== A2A_HTTP_PATH) {
    throw new Error('Agent collaboration peer requires a bare /a2a endpoint URL')
  }
  return url.href
}

function copySecret(secret: A2ASecret): A2ASecret {
  return typeof secret === 'string' ? secret : Uint8Array.from(secret)
}
