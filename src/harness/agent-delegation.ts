import { createHmac, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import {
  AgentCollaboration,
  parseAgentExecutionProfiles,
  type AgentCollaborationPeer,
  type AgentCollaborationAttempt,
  type AgentExecutionProfile,
} from '../channels/agent-collaboration.ts'
import { assertCurrentArtifactPeer, fetchAgentArtifactBody } from '../channels/agent-artifact-transport.ts'
import { exactAgentObject, isAgentPeerUrl, readAgentJson, readAgentPeers, resolveAgentPeers } from '../channels/agent-peer-config.ts'
import type { A2ARouter } from '../channels/a2a.ts'
import { UserError } from '../shared/errors.ts'
import type { Store } from '../store/sqlite.ts'

const FILE = 'agent-delegations.json'
const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,99}$/
const MAX_GRANTS = 32
const MAX_OBJECTIVE_BYTES = 4_000

interface AgentDelegationGrant {
  ticketId: string
  peerId: string
  expectedEndpoint: string
  objective: string
  allowedProfiles: AgentExecutionProfile[]
}

interface AgentDelegationConfig {
  grants: AgentDelegationGrant[]
  peers: AgentCollaborationPeer[]
  secrets: string[]
}

export function loadAgentDelegations(home: string, env: NodeJS.ProcessEnv): AgentDelegationConfig | undefined {
  const file = path.join(home, FILE)
  if (!fs.existsSync(file)) return undefined
  const invalid = 'invalid public Agent delegation configuration'
  const value = exactAgentObject(readAgentJson(file, FILE), ['grants'], invalid)
  if (!Array.isArray(value.grants) || value.grants.length > MAX_GRANTS) throw new UserError(invalid)
  if (value.grants.length === 0) return undefined
  const known = new Set<string>()
  const grants = value.grants.map(entry => {
    const record = exactAgentObject(entry, ['ticketId', 'peerId', 'expectedEndpoint', 'objective', 'allowedProfiles'], invalid)
    const { ticketId, peerId, expectedEndpoint, objective, allowedProfiles } = record
    if (typeof ticketId !== 'string' || !IDENTIFIER.test(ticketId)
      || typeof peerId !== 'string' || !IDENTIFIER.test(peerId)
      || !isAgentPeerUrl(expectedEndpoint)
      || typeof objective !== 'string' || !objective.trim() || Buffer.byteLength(objective) > MAX_OBJECTIVE_BYTES) {
      throw new UserError(invalid)
    }
    const key = JSON.stringify([ticketId, peerId])
    if (known.has(key)) throw new UserError('duplicate public Agent delegation grant')
    known.add(key)
    return { ticketId, peerId, expectedEndpoint: new URL(expectedEndpoint).href, objective, allowedProfiles: parseAgentExecutionProfiles(allowedProfiles) }
  })
  const references = readAgentPeers(home)
  const peerIds = new Set(grants.map(grant => grant.peerId))
  const selected = references.filter(peer => peerIds.has(peer.id) && peer.outboundSecretEnv)
  if (selected.length !== peerIds.size) throw new UserError('public Agent delegation requires configured outbound peers')
  for (const grant of grants) {
    const url = selected.find(peer => peer.id === grant.peerId)?.url
    if (!url || new URL(url).href !== grant.expectedEndpoint) {
      throw new UserError('public Agent delegation expected endpoint must match the configured peer')
    }
  }
  const peers = resolveAgentPeers(selected, env)
  const secrets = peers.flatMap(peer => [peer.outboundSecret, peer.inboundSecret])
    .filter((secret): secret is string => typeof secret === 'string')
  return { grants, peers, secrets }
}

function grantBinding(grant: AgentDelegationGrant, peer: AgentCollaborationPeer): string | undefined {
  if (!peer.url || !peer.outboundSecret) return undefined
  return createHmac('sha256', peer.outboundSecret).update(JSON.stringify([
    'lofibot.public-agent-delegation.v1',
    grant.expectedEndpoint, new URL(peer.url).href,
    grant.ticketId, grant.peerId, grant.objective, grant.allowedProfiles,
  ])).digest('hex')
}

type DispatchStatus = 'delivery_unconfirmed' | 'delivered'

interface DispatchClaim {
  attemptId: string
  binding: string
  status: DispatchStatus
}

export class MainAgentDelegation {
  private readonly service: AgentCollaboration

  constructor(
    private readonly config: AgentDelegationConfig,
    private readonly store: Store,
    private readonly instanceId: string,
    router: A2ARouter,
    private readonly redact: (text: string) => string,
    private readonly readConfig: () => AgentDelegationConfig | undefined,
  ) {
    this.service = new AgentCollaboration(store, instanceId, router, config.peers, redact)
  }

  get artifactFetchEnabled(): boolean {
    return this.config.peers.some(peer => peer.allowMainArtifactFetch)
  }

  async fetchArtifact(
    ticketId: string, peerId: string, attemptId: string, artifactId: string, authorizeTicket: () => void,
  ) {
    const matches = (grant: AgentDelegationGrant) => grant.ticketId === ticketId && grant.peerId === peerId
    const grant = this.config.grants.find(matches)
    const peer = this.config.peers.find(candidate => candidate.id === peerId)
    if (!grant || !peer?.allowMainArtifactFetch) {
      throw new UserError('no owner-approved Agent artifact fetch for this Ticket and peer')
    }
    const binding = grantBinding(grant, peer)
    const lookup = () => {
      authorizeTicket()
      const current = this.readConfig()
      const activeGrant = current?.grants.find(matches)
      const activePeer = current?.peers.find(candidate => candidate.id === peerId)
      if (!binding || !activeGrant || !activePeer?.allowMainArtifactFetch || grantBinding(activeGrant, activePeer) !== binding) {
        throw new UserError('owner Agent artifact grant or destination changed')
      }
      const claim = this.store.getDoc<DispatchClaim>('main_agent_delegation', JSON.stringify([this.instanceId, ticketId, peerId]))
      if (!claim || claim.attemptId !== attemptId || claim.binding !== binding || claim.status !== 'delivered') {
        throw new UserError('Agent artifact fetch requires the delivered attempt for this Ticket')
      }
      return [activePeer]
    }
    assertCurrentArtifactPeer(peer, lookup)
    const attemptKey = JSON.stringify([this.instanceId, 'outgoing', peerId, attemptId])
    const attempt = this.store.getDoc<AgentCollaborationAttempt>('agent_collaboration_attempt', attemptKey)
    if (!attempt) throw new UserError('Agent artifact attempt is unavailable')
    const { status, sizeBytes, sha256 } = await fetchAgentArtifactBody(this.store, {
      instanceId: this.instanceId, peerId, ticketId, attemptId, generation: attempt.generation, artifactId,
    }, peer, lookup)
    return { status, sizeBytes, sha256 }
  }

  async submit(ticketId: string, peerId: string) {
    const matching = (item: AgentDelegationGrant): boolean => item.ticketId === ticketId && item.peerId === peerId
    const grant = this.config.grants.find(matching)
    const peer = this.config.peers.find(item => item.id === peerId)
    if (!grant || !peer) throw new UserError('no owner-approved public Agent grant for this Ticket and peer')
    const labels = [this.instanceId, peerId, ...grant.allowedProfiles.flatMap(profile => [profile.harness, profile.model])]
    if (labels.some(label => this.redact(label) !== label)) {
      throw new UserError('public Agent delegation uses a credential-like identity or profile alias')
    }

    const binding = grantBinding(grant, peer)
    const current = this.readConfig()
    const currentGrant = current?.grants.find(matching)
    const currentPeer = current?.peers.find(item => item.id === peerId)
    if (!binding || !currentGrant || !currentPeer || grantBinding(currentGrant, currentPeer) !== binding) {
      throw new UserError('owner public Agent grant or destination changed')
    }

    const key = JSON.stringify([this.instanceId, ticketId, peerId])
    const { claim, dispatch } = this.store.atomic(() => {
      this.store.nextId('agent_collaboration_transaction')
      const prior = this.store.getDoc<DispatchClaim>('main_agent_delegation', key)
      if (prior) {
        if (prior.binding !== binding) throw new UserError('owner public Agent grant or destination changed for this attempt')
        return { claim: prior }
      }
      const claim: DispatchClaim = { attemptId: randomUUID(), binding, status: 'delivery_unconfirmed' }
      const dispatch = this.service.prepareSubmission(peerId, {
        attemptId: claim.attemptId,
        generation: 1,
        messageId: 'task',
        objective: grant.objective,
        allowedProfiles: grant.allowedProfiles,
      }, ticketId)
      this.store.putDoc('main_agent_delegation', key, claim)
      return { claim, dispatch }
    })
    const receipt = { ticketId, peerId, attemptId: claim.attemptId, generation: 1 }
    if (!dispatch) return { ...receipt, status: claim.status }
    const delivery = await dispatch()
    if (delivery.status !== 'delivered') return { ...receipt, status: claim.status }
    this.store.putDoc('main_agent_delegation', key, { ...claim, status: 'delivered' } satisfies DispatchClaim)
    return { ...receipt, status: 'delivered' }
  }
}
