import { createHmac, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import {
  AgentCollaboration,
  parseAgentExecutionProfiles,
  type AgentCollaborationPeer,
  type AgentExecutionProfile,
} from '../channels/agent-collaboration.ts'
import { assertCurrentArtifactPeer, fetchAgentArtifactBody } from '../channels/agent-artifact-transport.ts'
import { assertUniqueAgentPeerSecrets, exactAgentObject, isAgentPeerUrl, readAgentJson, readAgentPeers, resolveAgentPeers } from '../channels/agent-peer-config.ts'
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

export function loadAgentDelegations(home: string, env: NodeJS.ProcessEnv, options?: { verifyAllPeerSecrets: boolean },
): AgentDelegationConfig | undefined {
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
  const allPeers = options?.verifyAllPeerSecrets ? resolveAgentPeers(references, env) : undefined
  if (allPeers) assertUniqueAgentPeerSecrets(allPeers)
  const peers = allPeers?.filter(peer => peerIds.has(peer.id)) ?? resolveAgentPeers(selected, env)
  const secrets = (allPeers ?? peers).flatMap(peer => [peer.outboundSecret, peer.inboundSecret])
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

const CLAIM_GENERATION = 1

type DispatchStatus = 'delivery_unconfirmed' | 'delivered'

interface DispatchClaim {
  attemptId: string
  /** Claims from before artifact fetch always dispatched generation one. */
  generation?: typeof CLAIM_GENERATION
  binding: string
  status: DispatchStatus
  /** Proof pinned when a new dispatch is prepared. */
  contextCredentialBinding?: string
}

function contextCredentialBinding(
  ownerId: string,
  ticketId: string,
  attemptId: string,
  generation: number,
  peer: AgentCollaborationPeer,
  publicBinding: string,
): string | undefined {
  if (!peer.url || !peer.outboundSecret || !peer.inboundSecret) return undefined
  return createHmac('sha256', peer.outboundSecret).update(JSON.stringify([
    'lofibot.agent-context-grant.v1', ownerId, ticketId, peer.id, attemptId, generation,
    new URL(peer.url).href, Buffer.from(peer.inboundSecret).toString('hex'), publicBinding,
  ])).digest('hex')
}

export function pinnedAgentDispatch(
  store: Store, ownerId: string, ticketId: string, peerId: string, attemptId: string, generation: number,
): DispatchClaim | undefined {
  const claim = store.getDoc<DispatchClaim>('main_agent_delegation', JSON.stringify([ownerId, ticketId, peerId]))
  if (generation !== CLAIM_GENERATION || !claim?.contextCredentialBinding || claim.attemptId !== attemptId
    || (claim.generation !== undefined && claim.generation !== generation)) return undefined
  return claim
}

/**
 * Require delivery evidence under the current owner policy. Merely attaching
 * an attempt to a Ticket does not identify the credential generation that
 * delivered it.
 */
export function confirmedAgentContextPeer(
  store: Store,
  ownerId: string,
  ticketId: string,
  peerId: string,
  attemptId: string,
  generation: number,
  config: ReturnType<typeof loadAgentDelegations>,
): { endpoint: string; credentialBinding: string } | undefined {
  const proof = verifiedAgentDispatchPeer(store, ownerId, ticketId, peerId, attemptId, generation, config)
  if (proof?.delivered) return { endpoint: proof.endpoint, credentialBinding: proof.credentialBinding }
}

export function verifiedAgentDispatchPeer(
  store: Store, ownerId: string, ticketId: string, peerId: string, attemptId: string, generation: number,
  config: ReturnType<typeof loadAgentDelegations>,
) {
  const grant = config?.grants.find(item => item.ticketId === ticketId && item.peerId === peerId)
  const peer = config?.peers.find(item => item.id === peerId)
  if (generation !== CLAIM_GENERATION || !grant || !peer?.url || !peer.outboundSecret || !peer.inboundSecret) return undefined
  const claim = pinnedAgentDispatch(store, ownerId, ticketId, peerId, attemptId, generation)
  if (!claim || claim.binding !== grantBinding(grant, peer)) {
    return undefined
  }
  const credentialBinding = contextCredentialBinding(ownerId, ticketId, attemptId, generation, peer, claim.binding)
  if (!credentialBinding || claim.contextCredentialBinding !== credentialBinding) return undefined
  return { endpoint: new URL(peer.url).href, credentialBinding, delivered: claim.status === 'delivered' }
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
    private readonly reconcileDeliveredQuestion?: (scope: {
      instanceId: string; ticketId: string; peerId: string; attemptId: string; generation: number
    }) => void,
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
      if (!claim || claim.attemptId !== attemptId || claim.binding !== binding || claim.status !== 'delivered'
        || (claim.generation !== undefined && claim.generation !== CLAIM_GENERATION)) {
        throw new UserError('Agent artifact fetch requires the delivered attempt for this Ticket')
      }
      return [activePeer]
    }
    assertCurrentArtifactPeer(peer, lookup)
    const { status, sizeBytes, sha256 } = await fetchAgentArtifactBody(this.store, {
      instanceId: this.instanceId, peerId, ticketId, attemptId, generation: CLAIM_GENERATION, artifactId,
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
      const attemptId = randomUUID()
      const pinned = contextCredentialBinding(this.instanceId, ticketId, attemptId, CLAIM_GENERATION, peer, binding)
      const currentPin = contextCredentialBinding(this.instanceId, ticketId, attemptId, CLAIM_GENERATION, currentPeer, binding)
      const claim: DispatchClaim = {
        attemptId, generation: CLAIM_GENERATION, binding, status: 'delivery_unconfirmed',
        ...(pinned && pinned === currentPin ? { contextCredentialBinding: pinned } : {}),
      }
      const dispatch = this.service.prepareSubmission(peerId, {
        attemptId: claim.attemptId,
        generation: CLAIM_GENERATION,
        messageId: 'task',
        objective: grant.objective,
        allowedProfiles: grant.allowedProfiles,
      }, ticketId)
      this.store.putDoc('main_agent_delegation', key, claim)
      return { claim, dispatch }
    })
    const receipt = { ticketId, peerId, attemptId: claim.attemptId, generation: CLAIM_GENERATION }
    if (!dispatch) return { ...receipt, status: claim.status }
    const delivery = await dispatch()
    if (delivery.status !== 'delivered') return { ...receipt, status: claim.status }
    return this.store.atomic(() => {
      this.store.nextId('agent_collaboration_transaction')
      const current = this.store.getDoc<DispatchClaim>('main_agent_delegation', key)
      if (!current || current.attemptId !== claim.attemptId || current.binding !== claim.binding
        || current.generation !== claim.generation || current.contextCredentialBinding !== claim.contextCredentialBinding) {
        return { ...receipt, status: 'delivery_unconfirmed' }
      }
      this.store.putDoc('main_agent_delegation', key, { ...current, status: 'delivered' } satisfies DispatchClaim)
      this.reconcileDeliveredQuestion?.({ instanceId: this.instanceId, ...receipt })
      return { ...receipt, status: 'delivered' }
    })
  }
}
