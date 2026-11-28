import { A2AAuthError, verifyA2ARequest, type A2ABodyBytes, type A2AHeaderBag, type A2AReplayCache } from '../channels/a2a-auth.ts'
import { assertUniqueAgentPeerSecrets, exactAgentObject, readAgentPeers, resolveAgentPeers } from '../channels/agent-peer-config.ts'
import { googleCredentialBinding, loadConnectorConfig, resolveGoogleCredentials } from '../connectors/config.ts'
import { redactKnownSecrets } from '../env/sanitize.ts'
import { PersonalContext, type ContextRef } from '../memory/personal-context.ts'
import { UserError } from '../shared/errors.ts'
import type { Ticket } from '../shared/types.ts'
import type { Store } from '../store/sqlite.ts'
import { confirmedAgentContextPeer, loadAgentDelegations } from './agent-delegation.ts'

export interface AgentContextRequest {
  ticketId: string
  peerId: string
  attemptId: string
  generation: number
  grantId: string
  ref: ContextRef
}

const maxExcerptBytes = 4_096
export const AGENT_CONTEXT_MAX_REQUEST_BYTES = 2_048
const identity = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,99}$/
export const AGENT_CACHED_CONTEXT_PROTOCOL = 'lofibot.agent-cached-context.v1'

export function parseAgentCachedContextRequest(body: A2ABodyBytes): AgentContextRequest | undefined {
  const error = 'invalid Agent cached context request'
  try {
    const value: unknown = JSON.parse(typeof body === 'string' ? body : new TextDecoder('utf-8', { fatal: true }).decode(body))
    const { protocol, ticketId, peerId, attemptId, generation, grantId, ref } = exactAgentObject(value,
      ['protocol', 'ticketId', 'peerId', 'attemptId', 'generation', 'grantId', 'ref'], error)
    const { itemId, revision } = exactAgentObject(ref, ['itemId', 'revision'], error)
    if (protocol !== AGENT_CACHED_CONTEXT_PROTOCOL || typeof ticketId !== 'string' || !identity.test(ticketId)
      || typeof peerId !== 'string' || !identity.test(peerId) || typeof attemptId !== 'string' || !identity.test(attemptId)
      || typeof generation !== 'number' || !Number.isInteger(generation) || generation < 1 || generation > 4
      || typeof grantId !== 'string' || !/^context_grant_[0-9a-z]+$/.test(grantId)
      || typeof itemId !== 'string' || !/^[a-f0-9]{64}$/.test(itemId)
      || typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 1) return undefined
    return { ticketId, peerId, attemptId, generation, grantId, ref: { itemId, revision } }
  } catch {
    return undefined
  }
}

export function requireLiveAgentContextLink(
  store: Store,
  ownerId: string,
  request: Omit<AgentContextRequest, 'ref' | 'grantId'>,
): void {
  const { ticketId, peerId, attemptId, generation } = request
  const ticket = store.getDoc<Ticket>('ticket', ticketId)
  if (!ticket || ticket.ended || ticket.speculative || ticket.collab?.paused
    || ticket.collab?.approvals?.some(approval => approval.status === 'pending')) {
    throw new UserError('context grant requires a live authorized Ticket')
  }
  const linked = store.listReceiptAgentCollaborations(ticketId, ownerId).find(row =>
    row.peerId === peerId && row.attemptId === attemptId && row.generation === generation)
  if (!linked || !['recorded', 'accepted', 'progress', 'needs_input'].includes(linked.state)) {
    throw new UserError('current linked outbound Agent attempt is unavailable')
  }
}

/**
 * Verify the signed request bytes using current policy. Any transport caller
 * must keep the returned excerpt out of logs, transcripts, journals and caches.
 * No network operation occurs here.
 */
export function resolveAgentCachedContext(input: {
  store: Store
  home: string
  ownerId: string
  body: A2ABodyBytes
  headers: A2AHeaderBag
  replayCache?: A2AReplayCache
  redact: (text: string) => string
  env?: NodeJS.ProcessEnv
  now?: () => string
}): { ref: ContextRef; text: string; truncated: boolean } | undefined {
  const { store, home, ownerId, headers, replayCache, env = process.env, now, redact } = input
  const submitted = input.body
  if ((typeof submitted === 'string' ? Buffer.byteLength(submitted) : submitted.byteLength) > AGENT_CONTEXT_MAX_REQUEST_BYTES) return undefined
  const body = typeof submitted === 'string' ? submitted : Buffer.from(submitted)
  const request = parseAgentCachedContextRequest(body)
  if (!request) return undefined
  const { ticketId, peerId, attemptId, generation, ref } = request
  return store.readSnapshot(() => {
    try {
      const policy = loadAgentDelegations(home, env)
      if (!policy) return undefined
      let allPeers: ReturnType<typeof resolveAgentPeers>
      try {
        allPeers = resolveAgentPeers(readAgentPeers(home), env)
        assertUniqueAgentPeerSecrets(allPeers)
      } catch {
        return undefined
      }
      const current = allPeers.find(peer => peer.id === peerId)
      const selected = policy.peers.find(peer => peer.id === peerId)
      const currentSecret = current?.inboundSecret
      if (!currentSecret || currentSecret !== selected?.inboundSecret
        || current.url !== selected.url || current.outboundSecret !== selected.outboundSecret) return undefined
      const verified = verifyA2ARequest({
        headers, body, replayCache,
        resolveSecret: id => id === peerId ? currentSecret : undefined,
      })
      if (verified.peerId !== peerId) return undefined
      requireLiveAgentContextLink(store, ownerId, request)
      const binding = confirmedAgentContextPeer(store, ownerId, ticketId, peerId, attemptId, generation, policy)
      if (!binding) return undefined
      const config = loadConnectorConfig(home, env)
      const credentials = config?.enabled ? resolveGoogleCredentials(config, home, env) : undefined
      if (!credentials || !config) return undefined
      const connectorBinding = googleCredentialBinding(credentials)
      const allowedSources = new Set(config.google.services.map(service => `google:${service}`))
      const context = new PersonalContext(store, redact, (owner, source, sourceBinding) =>
        owner === ownerId && allowedSources.has(source) && sourceBinding === connectorBinding, now)
      const excerpt = context.readAgentCachedExport(ownerId, request, binding)
      const authSecrets = allPeers.flatMap(peer => [peer.inboundSecret, peer.outboundSecret])
        .filter((secret): secret is string => typeof secret === 'string')
      const safe = redactKnownSecrets(redact(excerpt.text),
        [...authSecrets, credentials.clientSecret, credentials.refreshToken], [])
      let text = ''
      let bytes = 0
      for (const character of safe) {
        bytes += Buffer.byteLength(character)
        if (bytes > maxExcerptBytes) break
        text += character
      }
      return { ref: { itemId: ref.itemId, revision: ref.revision }, text, truncated: bytes > maxExcerptBytes }
    } catch (error) {
      if (error instanceof UserError || error instanceof A2AAuthError) return undefined
      throw error
    }
  })
}
