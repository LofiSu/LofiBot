import { gmailProjectionDigest } from '../connectors/google.ts'
import { createHash } from 'node:crypto'
import { googleCredentialBinding, loadConnectorConfig, resolveGoogleCredentials } from '../connectors/config.ts'
import { ConnectorIndex } from '../connectors/index-store.ts'
import { PersonalContext, type ContextRef } from '../memory/personal-context.ts'
import { confirmedAgentContextPeer, loadAgentDelegations } from '../harness/agent-delegation.ts'
import { requireLiveAgentContextLink } from '../harness/agent-context.ts'
import { UserError } from '../shared/errors.ts'
import { Store } from '../store/sqlite.ts'

export function runPersonalContextCommand(
  home: string,
  ownerId: string,
  redact: (text: string) => string,
  args: string[],
  env: NodeJS.ProcessEnv = process.env,
): unknown {
  const [command, ...parameters] = args
  const store = new Store(home, { readOnly: command === 'search' || command === 'show' })
  try {
    const config = command === 'revoke-source' || command === 'revoke-grant' ? undefined : loadConnectorConfig(home, env)
    const credentials = config?.enabled ? resolveGoogleCredentials(config, home, env) : undefined
    const allowedSources = new Set(credentials ? config?.google.services.map(service => `google:${service}`) : [])
    const binding = credentials && googleCredentialBinding(credentials)
    const context = new PersonalContext(store, redact,
      (sourceOwnerId, sourceId, sourceBinding) => sourceOwnerId === ownerId
        && allowedSources.has(sourceId) && binding !== undefined && sourceBinding === binding)
    const scope = { ownerId, principalId: ownerId }
    if (command === 'import' && parameters.length >= 1 && parameters.length <= 2) {
      const [recordId, project] = parameters as [string, string?]
      const index = new ConnectorIndex(store)
      const record = binding ? index.getBound(recordId, binding) : undefined
      if (!record || !binding) {
        const indexed = index.get(recordId)
        if (!indexed) throw new UserError('connector record is unavailable')
        if (!allowedSources.has(`google:${indexed.service}`)) {
          throw new UserError('connector source is not authorized')
        }
        throw new UserError('connector record requires a sync with the current credentials')
      }
      if (!allowedSources.has(`google:${record.service}`)) throw new UserError('connector source is not authorized')
      const gmailProof = record.service === 'gmail' && record.kind === 'message'
        && record.gmailResourceProof === 'exact-metadata-v1'
        ? { version: 'exact-metadata-v1' as const, projectionDigest: gmailProjectionDigest(record) }
        : undefined
      const text = [record.title, record.text].filter(Boolean).join('\n')
      // The existing connector index already normalizes and redacts records.
      // Include the selected project in the projection version. Explicitly
      // reimporting into a different project therefore creates a new revision.
      const version = createHash('sha256')
        .update(JSON.stringify([record.updatedAt, record.kind, record.url, text, project, ...(gmailProof ? [gmailProof] : [])]))
        .digest('hex')
      const ref = context.index(ownerId, {
        sourceId: `google:${record.service}`,
        sourceBinding: binding,
        externalKey: record.externalId,
        sourceVersion: version,
        observedAt: record.updatedAt,
        kind: record.kind,
        ...(record.url ? { originUri: record.url } : {}),
        ...(project ? { projectRefs: [project] } : {}),
        text,
        ...(gmailProof ? { gmailProof } : {}),
      })
      if (!ref) throw new UserError('context source has been revoked')
      return ref
    }
    if (command === 'search') {
      return context.search(scope, parameters.join(' ')).map(ref => context.read(scope, ref))
    }
    if (command === 'show' && parameters.length >= 1 && parameters.length <= 2) {
      const [itemId, rawRevision] = parameters as [string, string?]
      if (rawRevision === undefined) return context.readCurrent(scope, itemId)
      const revision = Number(rawRevision)
      if (!Number.isSafeInteger(revision) || revision < 1) throw new UserError('context revision must be a positive integer')
      return context.read(scope, { itemId, revision })
    }
    if (command === 'grant-agent') {
      return grantAgentContext({ store, context, home, ownerId, env, parameters })
    }
    if (command === 'revoke-grant' && parameters.length === 1) {
      const grantId = parameters[0]!
      if (!/^context_grant_[0-9a-z]+$/.test(grantId) || !context.revokeGrant(ownerId, grantId)) {
        throw new UserError('context grant is unavailable')
      }
      return { grantId, revoked: true }
    }
    if (command === 'revoke-source' && parameters.length === 1) {
      const sourceId = parameters[0]!
      context.revokeSource(ownerId, sourceId)
      return { sourceId, revoked: true }
    }
    throw new UserError('usage: lofibot context import <connector-id> [project] | search [query] | show <item-id> [revision] | revoke-source <source-id> | grant-agent <ticket> <peer> <attempt> <generation> <item>@<revision> [...] [--allow-cached-export|--require-live-gmail] | revoke-grant <grant-id>')
  } finally {
    store.close()
  }
}

function grantAgentContext(input: {
  store: Store
  context: PersonalContext
  home: string
  ownerId: string
  env: NodeJS.ProcessEnv
  parameters: string[]
}): unknown {
  const { store, context, home, ownerId, env, parameters } = input
  const cachedExport = parameters.at(-1) === '--allow-cached-export'
  const liveGmailExport = parameters.at(-1) === '--require-live-gmail'
  const [ticketId, peerId, attemptId, generationText, ...values] =
    cachedExport || liveGmailExport ? parameters.slice(0, -1) : parameters
  const permissions = {
    ...(cachedExport ? { cachedExport: 'owner-approved-v1' as const } : {}),
    ...(liveGmailExport ? { liveGmailExport: 'owner-approved-v1' as const } : {}),
  }
  const identity = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,99}$/
  if (!ticketId || !peerId || !attemptId || ![ownerId, ticketId, peerId, attemptId].every(id => identity.test(id))
    || !generationText || !/^[1-4]$/.test(generationText) || values.length < 1 || values.length > 8
    || new Set(values).size !== values.length) {
    throw new UserError('grant-agent needs an exact Ticket, peer, attempt, generation, and 1 to 8 distinct context revisions')
  }
  const generation = Number(generationText)
  const allowedRefs: ContextRef[] = values.map(value => {
    const match = /^([a-f0-9]{64})@([1-9]\d*)$/.exec(value)
    const revision = Number(match?.[2])
    if (!match || !Number.isSafeInteger(revision)) throw new UserError('context grant refs must be exact item@revision values')
    return { itemId: match[1]!, revision }
  })
  const config = loadAgentDelegations(home, env)
  const expiresAt = new Date(Date.now() + 15 * 60_000).toISOString()
  return store.atomic(() => {
    // Serialize the correlated reads with Ticket and attempt state writes.
    store.nextId('agent_collaboration_transaction')
    requireLiveAgentContextLink(store, ownerId, { ticketId, peerId, attemptId, generation })
    const peer = confirmedAgentContextPeer(store, ownerId, ticketId, peerId, attemptId, generation, config)
    if (!peer) throw new UserError('context grant requires confirmed delivery under the current Agent policy')
    const grantId = context.grantAgent(ownerId, { ticketId, attemptId, expiresAt, allowedRefs },
      { version: 1, peerId, generation, ...peer, ...permissions })
    return { grantId, ticketId, peerId, attemptId, generation, endpoint: peer.endpoint, expiresAt, allowedRefs, ...permissions }
  })
}
