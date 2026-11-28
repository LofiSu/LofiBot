import type { Ticket } from '../shared/types.ts'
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
const PROFILE_ALIAS = /^[a-z][a-z0-9_-]{0,39}$/
const MAX_PROFILE_OPTIONS = 8
const TEXT_EVENT_KINDS = ['accepted', 'progress', 'needs_input', 'completed', 'failed', 'cancelled'] as const
const ARTIFACT_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,95}$/
const MEDIA_TYPE = /^[a-z0-9][a-z0-9!#$&^_.+-]{0,63}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,63}$/
const CONTENT_DIGEST = /^[a-f0-9]{64}$/
const MAX_ARTIFACT_LABEL_BYTES = 180

type Direction = 'incoming' | 'outgoing'
type AgentTextEventKind = typeof TEXT_EVENT_KINDS[number]
type AgentEventKind = AgentTextEventKind | 'artifact'

interface AgentMessageIdentity {
  attemptId: string
  generation: number
  messageId: string
}

export interface AgentExecutionProfile {
  harness: string
  model: string
}

export interface AgentTaskMessage extends AgentMessageIdentity {
  objective: string
  allowedProfiles?: AgentExecutionProfile[]
}

interface AgentTextEventMessage extends AgentMessageIdentity {
  kind: AgentTextEventKind
  message: string
  profile?: AgentExecutionProfile
}

export interface AgentArtifactMetadata {
  id: string
  label: string
  mediaType: string
  sizeBytes: number
  sha256: string
}

export interface AgentArtifactMessage extends AgentMessageIdentity {
  kind: 'artifact'
  artifact: AgentArtifactMetadata
}

export type AgentEventMessage = AgentTextEventMessage | AgentArtifactMessage

export interface AgentCollaborationArtifact extends AgentMessageIdentity {
  artifact: AgentArtifactMetadata
  reportedBy: string
  assurance: 'peer_declared' | 'local_declared'
  profile?: AgentExecutionProfile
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
  lastEvent?: AgentTextEventMessage
  pendingQuestionId?: string | null
  lastAnswer?: AgentAnswerMessage
  artifacts?: AgentCollaborationArtifact[]
  selectedProfile?: AgentExecutionProfile & { assurance: 'peer_declared' }
}

interface ConfiguredPeer {
  inboundSecret?: A2ASecret
  transport?: A2AHttpTransport
  acceptTaskMessages: boolean
  allowGenericA2A: boolean
}

export function listAgentCollaborationAttempts(
  store: Store,
  instanceId: string,
  allowsPeer: (peerId: string) => boolean,
): AgentCollaborationAttempt[] {
  return store.listDocs<AgentCollaborationAttempt>(ATTEMPT_KIND)
    .filter(attempt => attempt.instanceId === instanceId && allowsPeer(attempt.peerId))
}

/** Bind one recorded outbound generation to the owner's existing Ticket. */
export function linkAgentCollaborationToTicket(
  store: Store,
  instanceId: string,
  peerId: string,
  attemptId: string,
  generation: number,
  ticketId: string,
): void {
  if (![instanceId, peerId, attemptId, ticketId].every(id => IDENTIFIER.test(id))
    || !Number.isSafeInteger(generation) || generation < 1 || generation > MAX_GENERATION) {
    throw new Error('invalid Agent collaboration association')
  }
  const attemptKey = JSON.stringify([instanceId, 'outgoing', peerId, attemptId])
  const key = JSON.stringify([instanceId, peerId, attemptId, generation])
  store.atomic(() => {
    store.nextId('agent_collaboration_transaction')
    const link = store.getDoc<{ ticketId: string }>('agent_collaboration_ticket', key)
    if (link) {
      if (link.ticketId !== ticketId) throw new Error('Agent collaboration is already attached to another Ticket')
      return
    }
    const attempt = store.getDoc<AgentCollaborationAttempt>(ATTEMPT_KIND, attemptKey)
    if (attempt?.instanceId !== instanceId || attempt.direction !== 'outgoing'
      || attempt.peerId !== peerId || attempt.attemptId !== attemptId || attempt.generation !== generation) {
      throw new Error('matching outbound Agent collaboration is unavailable')
    }
    if (!store.getReceiptTicket(ticketId)) throw new Error('exact Ticket ID is unavailable')
    store.putDoc('agent_collaboration_ticket', key, { instanceId, peerId, attemptId, generation, ticketId, attemptKey })
  })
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
    return listAgentCollaborationAttempts(this.store, this.instanceId, peer => this.peers.has(peer))
  }

  async submit(peerId: string, task: AgentTaskMessage): Promise<A2ADelivery> {
    return this.prepareSubmission(peerId, task)()
  }

  /** Record the exact task before returning a function that performs network I/O. */
  prepareSubmission(peerId: string, task: AgentTaskMessage, ticketId?: string): () => Promise<A2ADelivery> {
    const transport = this.transportFor(peerId)
    const body = parseWire({ ...task, version: 1, protocol: PROTOCOL, kind: 'task' }, this.redact)
    if (body.kind !== 'task') throw new Error('invalid Agent task message')
    this.store.atomic(() => {
      this.recordTask('outgoing', peerId, body)
      if (ticketId !== undefined) {
        const ticket = this.store.getDoc<Ticket>('ticket', ticketId)
        if (!ticket || ticket.ended || ticket.speculative || ticket.collab?.paused
          || ticket.collab?.approvals?.some(approval => approval.status === 'pending')) {
          throw new Error('Agent delegation requires a live Ticket without a pause or pending approval')
        }
        linkAgentCollaborationToTicket(this.store, this.instanceId, peerId, body.attemptId, body.generation, ticketId)
      }
    })
    return () => this.sendWire(transport, peerId, body)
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
      envelope: { from: envelope.from, to: envelope.to, body: { kind: 'agent-receipt', message: body } },
      status: 'delivered',
      delivered: 1,
      persisted: true,
    }
  }

  private recordTask(direction: Direction, peerId: string, task: AgentTaskMessage): void {
    const { attemptId, generation, messageId, objective, allowedProfiles } = task
    const key = JSON.stringify([this.instanceId, direction, peerId, attemptId])
    this.store.atomic(() => {
      // Write before looking at the current generation to avoid SQLite's
      // deferred read snapshot upgrading after a different store commits.
      this.store.nextId('agent_collaboration_transaction')
      const current = this.store.getDoc<AgentCollaborationAttempt>(ATTEMPT_KIND, key)
      if (current && generation <= current.generation) {
        if (generation === current.generation && messageId === current.messageId
          && objective === current.objective && sameProfileList(allowedProfiles, current.allowedProfiles)) return
        throw new Error('Agent collaboration task is stale or conflicts with a recorded task')
      }
      if (current?.allowedProfiles && !allowedProfiles) throw new Error('Agent task cannot drop its allowed profiles')
      if (!current && this.store.countDocsByPrefix(
        ATTEMPT_KIND, tuplePrefix([this.instanceId, direction, peerId]), MAX_ATTEMPTS_PER_DIRECTION,
      ) >= MAX_ATTEMPTS_PER_DIRECTION) {
        throw new Error('Agent collaboration task capacity reached for this peer and direction')
      }
      this.store.putDoc(ATTEMPT_KIND, key, {
        instanceId: this.instanceId, direction, peerId, attemptId, generation, messageId, objective, eventCount: 0,
        ...(allowedProfiles ? { allowedProfiles } : {}),
        ...(current?.artifacts ? { artifacts: current.artifacts } : {}),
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
      if (isTerminal(attempt.lastEvent?.kind)) throw new Error('Agent collaboration answer does not match a pending input request')
      if (attempt.lastAnswer?.inReplyTo === inReplyTo) {
        throw new Error('Agent collaboration input request has already been answered')
      }
      let pendingQuestionId = attempt.pendingQuestionId
      if (pendingQuestionId === undefined && !isTerminal(attempt.lastEvent?.kind)) {
        // Older records only stored the latest event, which may be progress.
        const question = this.store.listDocsByPrefix<AgentEventMessage>(
          EVENT_KIND, tuplePrefix([this.instanceId, direction, peerId, attemptId, generation]), MAX_EVENTS_PER_GENERATION,
        ).find(event => event.kind === 'needs_input')
        pendingQuestionId = question?.messageId
      }
      if (pendingQuestionId !== inReplyTo) {
        throw new Error('Agent collaboration answer does not match a pending input request')
      }
      // A request has one answer. Only a fresh bounded needs_input event can
      // open another request, and answers do not spend the event budget.
      const cleanAnswer = { attemptId, generation, messageId, inReplyTo, message }
      this.store.putDoc(ANSWER_KIND, answerKey, cleanAnswer)
      this.store.putDoc(ATTEMPT_KIND, key, { ...attempt, lastAnswer: cleanAnswer, pendingQuestionId: null })
    })
  }

  private recordEvent(direction: Direction, peerId: string, event: AgentEventMessage): void {
    const { attemptId, generation, messageId, kind } = event
    const profile = kind === 'accepted' ? event.profile : undefined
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
        if (sameEvent(previous, event)) return
        throw new Error('Agent collaboration event id conflicts with a recorded event')
      }
      if (isTerminal(attempt.lastEvent?.kind)) throw new Error('Agent collaboration attempt no longer accepts events')
      if (kind === 'accepted' && (attempt.allowedProfiles || profile)) {
        if (attempt.selectedProfile) throw new Error('Agent execution profile has already been selected')
        if (!profile || !attempt.allowedProfiles?.some(option => sameProfile(option, profile))) {
          throw new Error('Agent accepted event needs a profile offered by this task')
        }
      }
      if (attempt.allowedProfiles && !attempt.selectedProfile
        && (kind === 'progress' || kind === 'needs_input' || kind === 'artifact' || kind === 'completed')) {
        throw new Error('Agent execution requires an accepted profile before reporting work')
      }
      const generationLimit = isTerminal(kind) ? MAX_EVENTS_PER_GENERATION : MAX_EVENTS_PER_GENERATION - 1
      if (attempt.eventCount >= generationLimit || this.store.countDocsByPrefix(
        EVENT_KIND, tuplePrefix([this.instanceId, direction, peerId, attemptId]), MAX_EVENTS_PER_ATTEMPT,
      ) >= MAX_EVENTS_PER_ATTEMPT) {
        throw new Error('Agent collaboration event capacity reached for this attempt')
      }
      const profileSelection = attempt.selectedProfile
      const artifacts = attempt.artifacts ?? []
      if (kind === 'artifact') {
        if (artifacts.some(item => item.generation === generation && item.artifact.id === event.artifact.id)) {
          throw new Error('Agent collaboration artifact id conflicts with a recorded artifact')
        }
        const declared: AgentCollaborationArtifact = {
          attemptId, generation, messageId, artifact: event.artifact,
          reportedBy: direction === 'outgoing' ? peerId : this.instanceId,
          assurance: direction === 'outgoing' ? 'peer_declared' : 'local_declared',
          ...(profileSelection ? { profile: { harness: profileSelection.harness, model: profileSelection.model } } : {}),
        }
        this.store.putDoc(EVENT_KIND, eventKey, { attemptId, generation, messageId, kind, artifact: event.artifact })
        this.store.putDoc(ATTEMPT_KIND, key, {
          ...attempt, eventCount: attempt.eventCount + 1, artifacts: [...artifacts, declared],
        })
        return
      }
      const cleanEvent = { attemptId, generation, messageId, kind, message: event.message, ...(profile ? { profile } : {}) }
      this.store.putDoc(EVENT_KIND, eventKey, cleanEvent)
      this.store.putDoc(ATTEMPT_KIND, key, {
        ...attempt,
        eventCount: attempt.eventCount + 1,
        lastEvent: cleanEvent,
        ...(kind === 'needs_input' ? { pendingQuestionId: messageId }
          : isTerminal(kind) ? { pendingQuestionId: null } : {}),
        ...(profile ? { selectedProfile: { ...profile, assurance: 'peer_declared' } } : {}),
      })
    })
  }
}

function tuplePrefix(fields: readonly (string | number)[]): string {
  return JSON.stringify(fields).slice(0, -1) + ','
}

function matchesReceipt(sent: AgentWire, value: unknown): boolean {
  try {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false
    const receipt = value as Record<string, unknown>
    if (receipt.kind !== 'agent-receipt' || Object.keys(receipt).length !== 2) return false
    const response = parseWire(receipt.message, text => text)
    return response.protocol === sent.protocol && response.version === sent.version
      && response.kind === sent.kind && response.attemptId === sent.attemptId
      && response.generation === sent.generation && response.messageId === sent.messageId
      && (sent.kind !== 'answer' || (response.kind === 'answer' && response.inReplyTo === sent.inReplyTo))
      && (sent.kind !== 'task' || (response.kind === 'task' && sameProfileList(response.allowedProfiles, sent.allowedProfiles)))
      && (sent.kind !== 'accepted' || (response.kind === 'accepted' && sameProfile(response.profile, sent.profile)))
      // Peers can independently redact display labels. Receipt correlation
      // checks the opaque ID and immutable content descriptor.
      && (sent.kind !== 'artifact' || (response.kind === 'artifact' && sameArtifactIdentity(response.artifact, sent.artifact)))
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
  const keys = ['protocol', 'version', 'kind', 'attemptId', 'generation', 'messageId', kind === 'artifact' ? 'artifact' : textKey]
  if (kind === 'answer') keys.push('inReplyTo')
  if (kind === 'task') keys.push('allowedProfiles')
  if (kind === 'accepted') keys.push('profile')
  if (typeof generation !== 'number' || !Number.isSafeInteger(generation) || generation < 1 || generation > MAX_GENERATION) {
    throw new Error('invalid Agent collaboration generation')
  }
  if (record.version !== 1 || typeof attemptId !== 'string' || !IDENTIFIER.test(attemptId) || redact(attemptId) !== attemptId
    || typeof messageId !== 'string' || !IDENTIFIER.test(messageId) || redact(messageId) !== messageId
    || Object.keys(record).some(key => !keys.includes(key))) {
    throw new Error('invalid Agent collaboration message')
  }
  const base = { protocol: PROTOCOL, version: 1, attemptId, generation, messageId } as const
  if (kind === 'artifact') return { ...base, kind, artifact: parseArtifact(record.artifact, redact) }
  const source = record[textKey]
  if (typeof source !== 'string' || Buffer.byteLength(source) > MAX_TEXT_BYTES) {
    throw new Error('invalid Agent collaboration message text')
  }
  const text = redact(source).trim()
  if (!text || Buffer.byteLength(text) > MAX_TEXT_BYTES) throw new Error('invalid Agent collaboration message text')
  if (kind === 'task') {
    const { allowedProfiles } = record
    return {
      ...base, kind, objective: text,
      ...(allowedProfiles !== undefined ? { allowedProfiles: parseAgentExecutionProfiles(allowedProfiles, redact) } : {}),
    }
  }
  if (kind === 'answer') {
    const { inReplyTo } = record
    if (typeof inReplyTo !== 'string' || !IDENTIFIER.test(inReplyTo) || redact(inReplyTo) !== inReplyTo) {
      throw new Error('invalid Agent answer input request id')
    }
    return { ...base, kind, inReplyTo, message: text }
  }
  if (isTextEventKind(kind)) return {
    ...base, kind, message: text,
    ...(kind === 'accepted' && record.profile !== undefined ? { profile: parseProfile(record.profile, redact) } : {}),
  }
  throw new Error('invalid Agent collaboration event kind')
}

function parseArtifact(value: unknown, redact: (text: string) => string): AgentArtifactMetadata {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid Agent artifact metadata')
  const { id, label, mediaType, sizeBytes, sha256 } = value as Record<string, unknown>
  const keys = ['id', 'label', 'mediaType', 'sizeBytes', 'sha256']
  if (Object.keys(value).length !== keys.length || !keys.every(key => Object.hasOwn(value, key))
    || typeof id !== 'string' || !ARTIFACT_ID.test(id) || redact(id) !== id
    || typeof label !== 'string' || Buffer.byteLength(label) > MAX_ARTIFACT_LABEL_BYTES
    || typeof mediaType !== 'string' || !MEDIA_TYPE.test(mediaType)
    || typeof sizeBytes !== 'number' || !Number.isSafeInteger(sizeBytes) || sizeBytes < 0
    || typeof sha256 !== 'string' || !CONTENT_DIGEST.test(sha256)) {
    throw new Error('invalid Agent artifact metadata')
  }
  const display = redact(label).trim()
  if (!display || Buffer.byteLength(display) > MAX_ARTIFACT_LABEL_BYTES
    || /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/u.test(display)) {
    throw new Error('invalid Agent artifact label')
  }
  return { id, label: display, mediaType, sizeBytes, sha256 }
}

function sameArtifactIdentity(left: AgentArtifactMetadata, right: AgentArtifactMetadata): boolean {
  return left.id === right.id && left.mediaType === right.mediaType
    && left.sizeBytes === right.sizeBytes && left.sha256 === right.sha256
}

function sameEvent(left: AgentEventMessage, right: AgentEventMessage): boolean {
  if (left.kind === 'artifact' || right.kind === 'artifact') {
    return left.kind === 'artifact' && right.kind === 'artifact'
      && sameArtifactIdentity(left.artifact, right.artifact) && left.artifact.label === right.artifact.label
  }
  return left.kind === right.kind && left.message === right.message && sameProfile(left.profile, right.profile)
}

function parseProfile(value: unknown, redact: (text: string) => string): AgentExecutionProfile {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid Agent execution profile')
  const profile = value as Record<string, unknown>
  const { harness, model } = profile
  if (Object.keys(profile).length !== 2 || !Object.hasOwn(profile, 'harness') || !Object.hasOwn(profile, 'model')
    || typeof harness !== 'string' || !PROFILE_ALIAS.test(harness) || redact(harness) !== harness
    || typeof model !== 'string' || !PROFILE_ALIAS.test(model) || redact(model) !== model) {
    throw new Error('invalid Agent execution profile aliases')
  }
  return { harness, model }
}

export function parseAgentExecutionProfiles(value: unknown, redact: (text: string) => string = text => text): AgentExecutionProfile[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_PROFILE_OPTIONS) {
    throw new Error('invalid Agent allowed profile options')
  }
  const profiles = Array.from(value, profile => parseProfile(profile, redact))
  if (new Set(profiles.map(profile => JSON.stringify(profile))).size !== profiles.length) {
    throw new Error('duplicate Agent allowed profile option')
  }
  return profiles
}

function sameProfile(left?: AgentExecutionProfile, right?: AgentExecutionProfile): boolean {
  return left?.harness === right?.harness && left?.model === right?.model
}

function sameProfileList(left?: AgentExecutionProfile[], right?: AgentExecutionProfile[]): boolean {
  return left?.length === right?.length && (left?.every((option, index) => sameProfile(option, right?.[index])) ?? true)
}

function isTextEventKind(value: unknown): value is AgentTextEventKind {
  return TEXT_EVENT_KINDS.some(kind => kind === value)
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
