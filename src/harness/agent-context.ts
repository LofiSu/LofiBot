import { A2AAuthError, verifyA2ARequest, type A2ABodyBytes, type A2AHeaderBag, type A2AReplayCache, type A2ASecret } from '../channels/a2a-auth.ts'
import { assertUniqueAgentPeerSecrets, exactAgentObject, readAgentPeers, resolveAgentPeers } from '../channels/agent-peer-config.ts'
import { googleCredentialBinding, loadConnectorConfig, resolveGoogleCredentials } from '../connectors/config.ts'
import { gmailContextTextDigest, HttpGoogleWorkspaceApi } from '../connectors/google.ts'
import { RefreshTokenProvider, type FetchLike } from '../connectors/oauth.ts'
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
export const AGENT_LIVE_GMAIL_CONTEXT_PROTOCOL = 'lofibot.agent-live-gmail-context.v1'
export type AgentContextReleaseMode = 'cached' | 'live-gmail'

export function agentContextProtocol(mode: AgentContextReleaseMode): string {
  return mode === 'cached' ? AGENT_CACHED_CONTEXT_PROTOCOL : AGENT_LIVE_GMAIL_CONTEXT_PROTOCOL
}

export function parseAgentCachedContextRequest(body: A2ABodyBytes, mode: AgentContextReleaseMode = 'cached'): (AgentContextRequest & { to?: string }) | undefined {
  const error = 'invalid Agent cached context request'
  try {
    const value: unknown = JSON.parse(typeof body === 'string' ? body : new TextDecoder('utf-8', { fatal: true }).decode(body))
    const fields = ['protocol', 'ticketId', 'peerId', 'attemptId', 'generation', 'grantId', 'ref']
    if (mode === 'live-gmail') fields.push('to')
    const { protocol, ticketId, peerId, attemptId, generation, grantId, ref, to } = exactAgentObject(value, fields, error)
    if (mode === 'live-gmail' && (typeof to !== 'string' || !identity.test(to))) return undefined
    const { itemId, revision } = exactAgentObject(ref, ['itemId', 'revision'], error)
    if (protocol !== agentContextProtocol(mode) || typeof ticketId !== 'string' || !identity.test(ticketId)
      || typeof peerId !== 'string' || !identity.test(peerId) || typeof attemptId !== 'string' || !identity.test(attemptId)
      || typeof generation !== 'number' || !Number.isInteger(generation) || generation < 1 || generation > 4
      || typeof grantId !== 'string' || !/^context_grant_[0-9a-z]+$/.test(grantId)
      || typeof itemId !== 'string' || !/^[a-f0-9]{64}$/.test(itemId)
      || typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 1) return undefined
    return { ticketId, peerId, attemptId, generation, grantId, ref: { itemId, revision }, ...(typeof to === 'string' ? { to } : {}) }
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

interface AgentContextResolverInput {
  store: Store
  home: string
  ownerId: string
  body: A2ABodyBytes
  headers: A2AHeaderBag
  replayCache?: A2AReplayCache
  redact: (text: string) => string
  env?: NodeJS.ProcessEnv
  now?: () => string
}

type AgentExcerpt = { ref: ContextRef; text: string; truncated: boolean }

function signedContextRequest(input: AgentContextResolverInput, mode: AgentContextReleaseMode) {
  const { headers, replayCache, body: submitted } = input
  if ((typeof submitted === 'string' ? Buffer.byteLength(submitted) : submitted.byteLength) > AGENT_CONTEXT_MAX_REQUEST_BYTES) return undefined
  const body = typeof submitted === 'string' ? submitted : Buffer.from(submitted)
  const request = parseAgentCachedContextRequest(body, mode)
  if (!request || (mode === 'live-gmail' && request.to !== input.ownerId)) return undefined
  const authenticate = (secret: A2ASecret) => verifyA2ARequest({
    headers, body, replayCache, resolveSecret: id => id === request.peerId ? secret : undefined,
  }).peerId === request.peerId
  return { request, authenticate }
}

function readAuthorizedContext(
  input: AgentContextResolverInput,
  request: AgentContextRequest,
  mode: AgentContextReleaseMode,
  confirmPeer: (secret: A2ASecret, binding: string) => boolean,
) {
  const { store, home, ownerId, env = process.env, now, redact } = input
  const { ticketId, peerId, attemptId, generation } = request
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
      const binding = confirmedAgentContextPeer(store, ownerId, ticketId, peerId, attemptId, generation, policy)
      if (!binding || !confirmPeer(currentSecret, binding.credentialBinding)) return undefined
      requireLiveAgentContextLink(store, ownerId, request)
      const config = loadConnectorConfig(home, env)
      const credentials = config?.enabled ? resolveGoogleCredentials(config, home, env) : undefined
      if (!credentials || !config) return undefined
      const connectorBinding = googleCredentialBinding(credentials)
      const allowedSources = new Set(config.google.services.map(service => `google:${service}`))
      const context = new PersonalContext(store, redact, (owner, source, sourceBinding) =>
        owner === ownerId && allowedSources.has(source) && sourceBinding === connectorBinding, now)
      const { excerpt, gmailProof } = context.readAgentExport(ownerId, request, binding, mode)
      const authSecrets = allPeers.flatMap(peer => [peer.inboundSecret, peer.outboundSecret])
        .filter((secret): secret is string => typeof secret === 'string')
      const safe = redactKnownSecrets(redact(excerpt.text),
        [...authSecrets, credentials.clientSecret, credentials.refreshToken], [])
      return {
        safe, externalKey: excerpt.externalKey, gmailProof,
        ...(gmailProof ? { contextDigest: gmailContextTextDigest(excerpt.text) } : {}),
        credentials, connectorBinding, peerBinding: binding.credentialBinding,
      }
    } catch (error) {
      if (error instanceof UserError || error instanceof A2AAuthError) return undefined
      throw error
    }
  })
}

function boundedExcerpt(ref: ContextRef, safe: string): AgentExcerpt {
  let text = ''
  let bytes = 0
  for (const character of safe) {
    bytes += Buffer.byteLength(character)
    if (bytes > maxExcerptBytes) break
    text += character
  }
  return { ref: { itemId: ref.itemId, revision: ref.revision }, text, truncated: bytes > maxExcerptBytes }
}

/** Verify signed request bytes and obtain the explicitly authorized cached excerpt. */
export function resolveAgentCachedContext(input: AgentContextResolverInput): AgentExcerpt | undefined {
  const signed = signedContextRequest(input, 'cached')
  if (!signed) return undefined
  const candidate = readAuthorizedContext(input, signed.request, 'cached', signed.authenticate)
  return candidate && boundedExcerpt(signed.request.ref, candidate.safe)
}

/** A live grant requires current Google proof before its exact excerpt may be released. */
export async function resolveAgentLiveGmailContext(
  input: AgentContextResolverInput & { signal?: AbortSignal; googleFetch?: FetchLike },
): Promise<AgentExcerpt | undefined> {
  const { signal, googleFetch, redact } = input
  if (signal?.aborted) return undefined
  const signed = signedContextRequest(input, 'live-gmail')
  if (!signed) return undefined
  const first = readAuthorizedContext(input, signed.request, 'live-gmail', signed.authenticate)
  if (!first?.gmailProof || !first.contextDigest) return undefined
  const tokens = new RefreshTokenProvider(first.credentials, { fetch: googleFetch })
  const provider = new HttpGoogleWorkspaceApi(tokens, { fetch: googleFetch, requestTimeoutMs: 4_000 })
  const verified = await provider.reauthorizeGmailMessage(first.externalKey, {
    projectionDigest: first.gmailProof.projectionDigest, contextDigest: first.contextDigest,
  }, redact, signal)
  if (!verified || signal?.aborted) return undefined
  // Recheck all local policy after network I/O in a distinct SQLite snapshot.
  const final = readAuthorizedContext(input, signed.request, 'live-gmail', (_secret, binding) => binding === first.peerBinding)
  if (!final?.gmailProof || final.connectorBinding !== first.connectorBinding
    || final.externalKey !== first.externalKey
    || final.gmailProof.projectionDigest !== first.gmailProof.projectionDigest || final.contextDigest !== first.contextDigest
    || final.safe !== first.safe || signal?.aborted) return undefined
  return boundedExcerpt(signed.request.ref, final.safe)
}
