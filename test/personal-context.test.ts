import fs from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { AGENT_CONTEXT_HTTP_PATH, createAgentContextHandler, pullAgentCachedContext } from '../src/channels/agent-context-http.ts'
import { runAgentCollaborationCommand } from '../src/cli/agent-collaboration.ts'
import { AgentCollaboration } from '../src/channels/agent-collaboration.ts'
import { signA2ARequest } from '../src/channels/a2a-auth.ts'
import { AGENT_CACHED_CONTEXT_PROTOCOL, resolveAgentCachedContext, type AgentContextRequest } from '../src/harness/agent-context.ts'
import { A2ARouter } from '../src/channels/a2a.ts'
import { MainAgentDelegation, loadAgentDelegations } from '../src/harness/agent-delegation.ts'
import type { Ticket } from '../src/shared/types.ts'
import { runPersonalContextCommand } from '../src/cli/personal-context.ts'
import { googleCredentialBinding } from '../src/connectors/config.ts'
import { ConnectorIndex } from '../src/connectors/index-store.ts'
import { PersonalContext } from '../src/memory/personal-context.ts'
import { Store } from '../src/store/sqlite.ts'

const homes: string[] = []
const redact = (text: string) => text.replaceAll('private-secret', '[redacted]')
const scope = (ownerId: string) => ({ ownerId, principalId: ownerId })

const firstCredentials = { clientId: 'fixture-client', clientSecret: 'fixture-secret', refreshToken: 'fixture-refresh' }

function configureConnectors(home: string, services: string[], credentials = firstCredentials): void {
  fs.writeFileSync(path.join(home, 'connector-test-credentials.json'), JSON.stringify(credentials))
  fs.writeFileSync(path.join(home, 'connectors.json'), JSON.stringify({
    enabled: true, google: { services, credentialsFile: 'connector-test-credentials.json' },
  }))
}

function tempHome(): string {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'lofibot-personal-context-'))
  homes.push(home)
  return home
}

afterEach(() => {
  for (const home of homes.splice(0)) fs.rmSync(home, { force: true, recursive: true })
})

it('uses the existing connector index for two source imports and preserves revisions and provenance across store opens', () => {
  const home = tempHome()
  configureConnectors(home, ['gmail', 'calendar'])
  const store = new Store(home)
  const binding = googleCredentialBinding(firstCredentials)
  const connectors = new ConnectorIndex(store, { redact, credentialBinding: binding })
  const initial = {
    service: 'gmail',
    kind: 'message',
    externalId: 'same-id',
    title: 'Contest',
    text: 'Deadline private-secret',
    occurredAt: '2026-11-21T00:00:00Z',
    updatedAt: '2026-11-21T00:00:00Z',
    url: 'https://example.com/deadline',
  } as const
  const { records: [mail, calendar] } = connectors.upsert([
    initial,
    { ...initial, service: 'calendar', kind: 'event', title: 'Contest final' },
  ])
  store.close()
  const cli = (...args: string[]) => runPersonalContextCommand(home, 'owner', redact, args)
  const mailRef = cli('import', mail!.id, 'contest')
  const calendarRef = cli('import', calendar!.id, 'contest')
  expect(mailRef).not.toEqual(calendarRef)
  expect(cli('import', mail!.id, 'contest')).toEqual(mailRef)
  expect(cli('search', 'contest')).toHaveLength(2)
  expect(cli('search', 'private-secret')).toEqual([])
  const updateStore = new Store(home)
  new ConnectorIndex(updateStore, { redact, credentialBinding: binding }).upsert([
    { ...initial, text: 'Deadline moved', updatedAt: '2026-11-22T00:00:00Z' },
  ])
  updateStore.close()
  const updated = cli('import', mail!.id, 'contest')
  const { itemId } = mailRef as { itemId: string }
  expect(updated).toEqual({ itemId, revision: 2 })
  expect(cli('show', itemId, '1')).toMatchObject({
    sourceId: 'google:gmail',
    originUri: 'https://example.com/deadline',
    text: 'Contest\nDeadline [redacted]',
    isCurrent: false,
  })
  expect(cli('show', itemId)).toMatchObject({ text: 'Contest\nDeadline moved', isCurrent: true })
  configureConnectors(home, ['calendar'])
  expect(() => cli('import', mail!.id, 'contest')).toThrow(/not authorized/)
  expect(() => cli('show', itemId)).toThrow(/unavailable/)
  expect(cli('search', 'contest')).toHaveLength(1)
  configureConnectors(home, ['gmail', 'calendar'])
  cli('revoke-source', 'google:gmail')
  expect(cli('search', 'contest')).toHaveLength(1)
  expect(() => cli('show', itemId, '1')).toThrow(/unavailable/)
  expect(() => cli('import', mail!.id, 'contest')).toThrow(/revoked/)
})

it('requires a fresh source sync after credential rotation and isolates context histories', () => {
  const home = tempHome()
  configureConnectors(home, ['gmail'])
  const draft = {
    service: 'gmail', kind: 'message', externalId: 'same-provider-id', title: 'Results',
    text: 'First account evidence',
    occurredAt: '2026-11-21T00:00:00Z', updatedAt: '2026-11-21T00:00:00Z',
  } as const
  const cli = (...args: string[]) => runPersonalContextCommand(home, 'owner', redact, args)
  const synced = (text: string, credentialBinding?: string) => {
    const store = new Store(home)
    try {
      const index = new ConnectorIndex(store, { redact, ...(credentialBinding ? { credentialBinding } : {}) })
      const result = index.upsert([{ ...draft, text }])
      expect(index.query({ service: 'gmail' })).toHaveLength(1)
      expect(index.query({ service: 'gmail' })[0]).not.toHaveProperty('credentialBinding')
      return result.records[0]!.id
    } finally {
      store.close()
    }
  }
  const legacyStore = new Store(home)
  const legacyContext = new PersonalContext(legacyStore, redact, () => true)
  const legacy = legacyContext.index('owner', {
    sourceId: 'google:gmail', externalKey: draft.externalId, sourceVersion: 'legacy',
    observedAt: draft.updatedAt, kind: draft.kind, text: 'Results from an unbound context',
  })!
  legacyStore.close()
  const legacyId = synced(draft.text)
  expect(() => cli('show', legacy.itemId)).toThrow(/unavailable/)
  expect(() => cli('import', legacyId)).toThrow(/requires a sync/)
  expect(cli('search', 'Results')).toEqual([])
  const firstId = synced(draft.text, googleCredentialBinding(firstCredentials))
  expect(firstId).toBe(legacyId)
  const first = cli('import', firstId) as { itemId: string }
  expect(cli('show', first.itemId)).toMatchObject({ text: 'Results\nFirst account evidence' })

  const nextCredentials = { ...firstCredentials, refreshToken: 'fixture-rotated-refresh' }
  configureConnectors(home, ['gmail'], nextCredentials)
  expect(() => cli('import', firstId)).toThrow(/requires a sync/)
  expect(() => cli('show', first.itemId)).toThrow(/unavailable/)
  expect(cli('search', 'Results')).toEqual([])
  expect(synced('Second account evidence', googleCredentialBinding(nextCredentials))).toBe(firstId)
  const second = cli('import', firstId) as { itemId: string; revision: number }
  expect(second.itemId).not.toBe(first.itemId)
  expect(second.revision).toBe(1)
  expect(cli('show', second.itemId)).toMatchObject({ text: 'Results\nSecond account evidence' })
  expect(cli('search', 'First')).toEqual([])
  expect(() => cli('show', first.itemId, '1')).toThrow(/unavailable/)
  expect(JSON.stringify(cli('show', second.itemId))).not.toContain(googleCredentialBinding(nextCredentials))
})

it('checks owner, attempt, audience, project, exact revisions and revocation before search or read', () => {
  const store = new Store(tempHome())
  let now = '2026-11-20T00:00:00Z'
  try {
    let ownerAuthorized = true
    const context = new PersonalContext(store, redact,
      (ownerId, sourceId) => sourceId === 'notes' && (ownerId !== 'owner' || ownerAuthorized), () => now)
    const draft = {
      sourceId: 'notes', externalKey: 'same-id', sourceVersion: '1',
      observedAt: now, kind: 'note', projectRefs: ['contest'], text: 'Contest rules',
    }
    const first = context.index('owner', draft)!
    const other = context.index('other', draft)!
    const outsideProject = context.index('owner', { ...draft, externalKey: 'other', projectRefs: ['travel'] })!
    expect(other).not.toEqual(first)
    expect(context.search(scope('owner'), 'contest', 10, 'contest')).toEqual([first])
    expect(() => context.read(scope('owner'), other)).toThrow(/unavailable/)
    expect(context.search({ ...scope('owner'), ticketId: 'ticket' }, 'contest')).toEqual([])
    const grantId = context.grant('owner', {
      principalId: 'executor', ticketId: 'ticket', attemptId: 'attempt',
      expiresAt: '2026-11-21T00:00:00Z', allowedRefs: [first],
    })
    const reader = { ownerId: 'owner', principalId: 'executor', ticketId: 'ticket', attemptId: 'attempt', grantId }
    expect(context.search(reader, 'contest')).toEqual([first])
    ownerAuthorized = false
    expect(context.search(reader, 'contest')).toEqual([])
    expect(() => context.read(reader, first)).toThrow(/unavailable/)
    expect(context.index('owner', draft)).toBeUndefined()
    expect(context.search(scope('other'), 'contest')).toEqual([other])
    ownerAuthorized = true
    expect(() => context.read(reader, outsideProject)).toThrow(/unavailable/)
    expect(() => context.read({ ...reader, attemptId: 'wrong' }, first)).toThrow(/unavailable/)
    const newer = context.index('owner', { ...draft, sourceVersion: '2', observedAt: '2026-11-21T00:00:00Z' })!
    context.index('owner', { ...draft, sourceVersion: 'late', observedAt: '2026-11-18T00:00:00Z' })
    expect(context.readCurrent(scope('owner'), first.itemId).revision).toBe(newer.revision)
    expect(context.search(reader, 'contest')).toEqual([])
    expect(context.read(reader, first).text).toBe('Contest rules')
    expect(() => context.read(reader, newer)).toThrow(/unavailable/)
    const revokedGrant = context.grant('owner', {
      principalId: 'executor', ticketId: 'ticket', attemptId: 'attempt',
      expiresAt: '2026-11-21T00:00:00Z', allowedRefs: [newer],
    })
    context.revokeGrant('other', revokedGrant)
    expect(context.search({ ...reader, grantId: revokedGrant }, 'contest')).toEqual([newer])
    context.revokeGrant('owner', revokedGrant)
    expect(context.search({ ...reader, grantId: revokedGrant }, 'contest')).toEqual([])
    now = '2026-11-21T00:00:00Z'
    expect(() => context.read(reader, first)).toThrow(/unavailable/)
    context.revokeSource('owner', 'notes')
    expect(context.search(scope('owner'), 'contest')).toEqual([])
    expect(context.search(scope('other'), 'contest')).toEqual([other])
    expect(context.index('owner', draft)).toBeUndefined()
  } finally {
    store.close()
  }
})

it('refuses HTTPS context pulls before sending when ambient certificate verification is disabled', async () => {
  const fetch = vi.fn<typeof globalThis.fetch>()
  vi.stubEnv('NODE_TLS_REJECT_UNAUTHORIZED', '0')
  try {
    await expect(pullAgentCachedContext({
      configuredUrl: 'https://peer.example/a2a', secret: 'offline-fixture-credential-000001', fetch,
      request: { ticketId: 'ticket', peerId: 'peer', attemptId: 'attempt', generation: 1,
        grantId: 'context_grant_1', ref: { itemId: 'a'.repeat(64), revision: 1 } },
    })).rejects.toThrow('cached context HTTPS requires certificate verification')
    expect(fetch).not.toHaveBeenCalled()
  } finally {
    vi.unstubAllEnvs()
  }
})

it('issues bounded metadata only for the exact confirmed live outbound Agent attempt', async () => {
  const home = tempHome()
  const ownerId = 'owner'
  const peerId = 'peer'
  const ticketId = 'ticket_context'
  const outward = 'context-grant-owner-to-peer-fixture-000001'
  const inward = 'context-grant-peer-to-owner-fixture-000002'
  const contextText = 'Private project body must stay in the context database'
  const env = { CONTEXT_GRANT_OUTWARD: outward, CONTEXT_GRANT_INWARD: inward }
  configureConnectors(home, ['gmail'])
  const store = new Store(home)
  const receivingStore = new Store(tempHome())
  const receiving = new AgentCollaboration(receivingStore, peerId, new A2ARouter(), [
    { id: ownerId, inboundSecret: outward, acceptTaskMessages: true },
  ], redact)
  let verificationTime: string | undefined
  const contextHandler = createAgentContextHandler({
    store, home, ownerId, env, redact, now: () => verificationTime ?? new Date().toISOString(),
  })
  const server = createServer((request, response) => {
    const handler = request.url === AGENT_CONTEXT_HTTP_PATH ? contextHandler : receiving.handler
    void handler(request, response)
  })
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', resolve)
    })
    const address = server.address() as AddressInfo
    const endpoint = `http://127.0.0.1:${address.port}/a2a`
    const policy = (url: string): void => {
      fs.writeFileSync(path.join(home, 'agent-peers.json'), JSON.stringify({ peers: [{
        id: peerId, url, outboundSecretEnv: 'CONTEXT_GRANT_OUTWARD', inboundSecretEnv: 'CONTEXT_GRANT_INWARD',
      }] }))
      fs.writeFileSync(path.join(home, 'agent-delegations.json'), JSON.stringify({ grants: [{
        ticketId, peerId, expectedEndpoint: url, objective: 'Review public fixture',
        allowedProfiles: [{ harness: 'codex', model: 'analysis' }],
      }] }))
    }
    policy(endpoint)
    const ticket: Ticket = {
      id: ticketId, title: 'Fixture title', brief: 'Fixture brief',
      mandate: {
        strength: 'explicit', policyVersion: 'fixture', scope: 'test',
        actor: { source: 'cli', id: ownerId }, basis: 'addressed',
      },
      threadKeys: [], channels: [], inputs: [], assignments: [], speculative: false,
      originTriggerId: 'trigger_context', createdAt: '2026-11-29T00:00:00.000Z',
    }
    store.putDoc('ticket', ticketId, ticket)
    const source = new ConnectorIndex(store, {
      redact, credentialBinding: googleCredentialBinding(firstCredentials),
    }).upsert([{
      service: 'gmail', kind: 'message', externalId: 'record', title: 'Private context', text: contextText,
      occurredAt: '2026-11-29T00:00:00.000Z', updatedAt: '2026-11-29T00:00:00.000Z',
    }]).records[0]!
    const cli = (args: string[], owner = ownerId, currentEnv = env) =>
      runPersonalContextCommand(home, owner, redact, args, currentEnv)
    const ref = cli(['import', source.id]) as { itemId: string; revision: number }
    const refArg = `${ref.itemId}@${ref.revision}`

    const config = loadAgentDelegations(home, env)!
    const attempts = new AgentCollaboration(store, ownerId, new A2ARouter(), config.peers, redact)
    attempts.prepareSubmission(peerId, {
      attemptId: 'manual', generation: 1, messageId: 'task', objective: 'Public fixture',
    }, ticketId)
    expect(() => cli(['grant-agent', ticketId, peerId, 'manual', '1', refArg])).toThrow(/confirmed delivery/)
    const delegation = new MainAgentDelegation(config, store, ownerId, new A2ARouter(), redact,
      () => loadAgentDelegations(home, env))
    const sent = await delegation.submit(ticketId, peerId)
    expect(sent.status).toBe('delivered')
    const args = ['grant-agent', ticketId, peerId, sent.attemptId, '1', refArg]
    expect(() => cli(['grant-agent', ticketId, 'other', sent.attemptId, '1', refArg])).toThrow(/linked outbound/)
    expect(() => cli(['grant-agent', ticketId, peerId, sent.attemptId, '2', refArg])).toThrow(/linked outbound/)
    expect(() => cli(['grant-agent', ticketId, peerId, sent.attemptId, '1', ref.itemId])).toThrow(/exact item@revision/)
    expect(() => cli(['grant-agent', ticketId, peerId, sent.attemptId, '1', refArg, refArg])).toThrow(/distinct context/)
    expect(() => cli(args, 'another-owner')).toThrow(/linked outbound/)
    expect(() => cli(args, ownerId, { ...env, CONTEXT_GRANT_OUTWARD: inward })).toThrow(/confirmed delivery/)
    expect(() => cli(args, ownerId, {
      ...env, CONTEXT_GRANT_INWARD: 'context-grant-inbound-only-rotation-000003',
    })).toThrow(/confirmed delivery/)

    const claimKey = JSON.stringify([ownerId, ticketId, peerId])
    const pinnedClaim = store.getDoc<Record<string, unknown>>('main_agent_delegation', claimKey)!
    const { contextCredentialBinding: _pin, ...legacyClaim } = pinnedClaim
    store.putDoc('main_agent_delegation', claimKey, legacyClaim)
    expect(() => cli(args)).toThrow(/confirmed delivery/)
    expect(await delegation.submit(ticketId, peerId)).toEqual(sent)
    expect(receiving.listAttempts()).toHaveLength(1)
    expect(store.getDoc('main_agent_delegation', claimKey)).toEqual(legacyClaim)
    store.putDoc('main_agent_delegation', claimKey, pinnedClaim)

    policy(endpoint.replace('127.0.0.1', 'localhost'))
    expect(() => cli(args)).toThrow(/confirmed delivery/)
    policy(endpoint)

    store.putDoc('ticket', ticketId, { ...ticket, collab: { paused: { at: ticket.createdAt } } })
    expect(() => cli(args)).toThrow(/live authorized Ticket/)
    store.putDoc('ticket', ticketId, { ...ticket, collab: { approvals: [{ status: 'pending' }] } })
    expect(() => cli(args)).toThrow(/live authorized Ticket/)
    store.putDoc('ticket', ticketId, ticket)

    const before = Date.now()
    const issued = cli(args) as { grantId: string; expiresAt: string }
    expect(issued).toMatchObject({
      ticketId, peerId, attemptId: sent.attemptId, generation: 1, endpoint, allowedRefs: [ref],
    })
    expect(Date.parse(issued.expiresAt)).toBeGreaterThanOrEqual(before + 15 * 60_000)
    expect(Date.parse(issued.expiresAt)).toBeLessThanOrEqual(Date.now() + 15 * 60_000)
    const data = store.getDoc('personal_context_grant', issued.grantId)
    expect(data).toMatchObject({
      ownerId, principalId: `agent:${peerId}`, ticketId, attemptId: sent.attemptId,
      expiresAt: issued.expiresAt, allowedRefs: [ref], agent: {
        version: 1, peerId, generation: 1, endpoint, credentialBinding: expect.stringMatching(/^[a-f0-9]{64}$/),
      },
    })
    for (const forbidden of [outward, inward, contextText]) {
      expect(JSON.stringify(data)).not.toContain(forbidden)
      expect(JSON.stringify(issued)).not.toContain(forbidden)
      expect(JSON.stringify(receiving.listAttempts())).not.toContain(forbidden)
    }
    expect(JSON.stringify(issued)).not.toContain('credentialBinding')
    const request: AgentContextRequest = {
      ticketId, peerId, attemptId: sent.attemptId, generation: 1, grantId: issued.grantId, ref,
    }
    const signPull = (requested: AgentContextRequest, signedBy = peerId) => {
      const body = JSON.stringify({ protocol: AGENT_CACHED_CONTEXT_PROTOCOL, ...requested })
      const { headers } = signA2ARequest({ peerId: signedBy, secret: inward, body })
      return { body, headers }
    }
    const pull = (requested: AgentContextRequest, currentEnv = env, signedBy = peerId, now?: () => string) =>
      resolveAgentCachedContext({ store, ownerId, home, env: currentEnv, redact, now, ...signPull(requested, signedBy) })
    expect(pull(request)).toBeUndefined()
    const cached = cli([...args, '--allow-cached-export']) as { grantId: string; expiresAt: string; cachedExport: string }
    expect(cached.cachedExport).toBe('owner-approved-v1')
    expect(JSON.stringify(cached)).not.toContain(contextText)
    const cachedRequest = { ...request, grantId: cached.grantId }
    expect(pull(cachedRequest)).toEqual({ ref, text: `Private context\n${contextText}`, truncated: false })
    const pullHttp = () => pullAgentCachedContext({ configuredUrl: endpoint, secret: inward, request: cachedRequest })
    expect(await pullHttp()).toEqual({ text: `Private context\n${contextText}`, truncated: false })
    verificationTime = cached.expiresAt
    await expect(pullHttp()).rejects.toThrow('cached context unavailable')
    verificationTime = undefined
    const signedHttp = signPull(cachedRequest)
    const requestHttp = (body: string, headers: Record<string, string>, path = AGENT_CONTEXT_HTTP_PATH) =>
      fetch(new URL(path, endpoint), { method: 'POST', body, headers: { ...headers, 'content-type': 'application/json' } })
    const http = await requestHttp(signedHttp.body, signedHttp.headers)
    expect(http.status).toBe(200)
    expect(http.headers.get('cache-control')).toBe('no-store')
    expect(http.headers.get('x-content-type-options')).toBe('nosniff')
    await http.body?.cancel()
    const replay = await requestHttp(signedHttp.body, signedHttp.headers)
    expect(replay.status).toBe(403)
    expect(await replay.text()).not.toContain(contextText)
    const query = await requestHttp(signedHttp.body, signedHttp.headers, AGENT_CONTEXT_HTTP_PATH + '?wrong=true')
    expect(query.status).toBe(404)
    await query.body?.cancel()
    const oversized = await requestHttp(' '.repeat(2_049), signPull(cachedRequest).headers)
    expect(oversized.status).toBe(413)
    await oversized.body?.cancel()

    const receiverHome = tempHome()
    fs.writeFileSync(path.join(receiverHome, 'agent-peers.json'), JSON.stringify({ peers: [{
      id: ownerId, url: endpoint, outboundSecretEnv: 'CONTEXT_GRANT_INWARD',
    }] }))
    const stdout = vi.spyOn(console, 'log').mockImplementation(() => undefined)
    try {
      await runAgentCollaborationCommand(receiverHome, [
        'pull-context', ownerId, ticketId, sent.attemptId, '1', cached.grantId, refArg,
      ], { ...env, LOFIBOT_INSTANCE_ID: peerId })
      expect(stdout).toHaveBeenCalledExactlyOnceWith(JSON.stringify({ text: `Private context\n${contextText}`, truncated: false }))
    } finally {
      stdout.mockRestore()
    }

    const configPath = path.join(home, 'agent-peers.json')
    const unambiguousPolicy = fs.readFileSync(configPath, 'utf8')
    const ambiguousPolicy = JSON.parse(unambiguousPolicy)
    ambiguousPolicy.peers.push({ id: 'ungranted-peer', inboundSecretEnv: 'CONTEXT_GRANT_INWARD' })
    fs.writeFileSync(configPath, JSON.stringify(ambiguousPolicy))
    expect(pull(cachedRequest)).toBeUndefined()
    await expect(pullHttp()).rejects.toThrow('cached context unavailable')
    fs.writeFileSync(configPath, unambiguousPolicy)
    for (const body of ['null', JSON.stringify({ protocol: AGENT_CACHED_CONTEXT_PROTOCOL, ...cachedRequest, extra: 'field' })]) {
      const { headers } = signA2ARequest({ peerId, secret: inward, body })
      expect(resolveAgentCachedContext({ store, ownerId, home, body, headers, env, redact })).toBeUndefined()
      const denied = await requestHttp(body, headers)
      expect(denied.status).toBe(403)
      await denied.body?.cancel()
    }
    const signed = signPull(cachedRequest)
    expect(resolveAgentCachedContext({ store, ownerId, home, env, redact, ...signed, body: signed.body + ' ' })).toBeUndefined()
    expect(resolveAgentCachedContext({ store, ownerId, home, env, redact, ...signed })?.ref).toEqual(ref)
    expect(resolveAgentCachedContext({ store, ownerId, home, env, redact, ...signed })).toBeUndefined()
    expect(pull({ ...cachedRequest, ref: { ...ref, revision: 2 } })).toBeUndefined()
    expect(pull({ ...cachedRequest, generation: 2 })).toBeUndefined()
    expect(pull(cachedRequest, env, 'different-peer')).toBeUndefined()
    expect(pull(cachedRequest, env, peerId, () => cached.expiresAt)).toBeUndefined()
    expect(pull(cachedRequest, { ...env, CONTEXT_GRANT_INWARD: 'context-grant-inbound-only-rotation-000003' })).toBeUndefined()
    policy(endpoint.replace('127.0.0.1', 'localhost'))
    expect(pull(cachedRequest)).toBeUndefined()
    policy(endpoint)
    configureConnectors(home, ['gmail'], { ...firstCredentials, refreshToken: 'rotated-fixture-token' })
    expect(pull(cachedRequest)).toBeUndefined()
    configureConnectors(home, ['drive'])
    expect(pull(cachedRequest)).toBeUndefined()
    configureConnectors(home, ['gmail'])
    store.putDoc('ticket', ticketId, { ...ticket, collab: { paused: { at: ticket.createdAt } } })
    expect(pull(cachedRequest)).toBeUndefined()
    store.putDoc('ticket', ticketId, ticket)
    cli(['revoke-grant', cached.grantId])
    expect(pull(cachedRequest)).toBeUndefined()
    await expect(pullHttp()).rejects.toThrow('cached context unavailable')

    const larger = new ConnectorIndex(store, { redact, credentialBinding: googleCredentialBinding(firstCredentials) })
      .upsert([{
        service: 'gmail', kind: 'message', externalId: 'record', title: 'Updated context',
        text: 'private-secret ' + '🚀'.repeat(1200),
        occurredAt: '2026-11-29T01:00:00.000Z', updatedAt: '2026-11-29T01:00:00.000Z',
      }]).records[0]!
    const nextRef = cli(['import', larger.id]) as { itemId: string; revision: number }
    expect(nextRef).toEqual({ itemId: ref.itemId, revision: 2 })
    const boundedGrant = cli([
      ...args, `${nextRef.itemId}@${nextRef.revision}`, '--allow-cached-export',
    ]) as { grantId: string }
    const boundedRequest = { ...cachedRequest, grantId: boundedGrant.grantId }
    expect(pull(boundedRequest)?.text).toBe(`Private context\n${contextText}`)
    const bounded = pull({ ...boundedRequest, ref: nextRef })
    expect(bounded).toMatchObject({ ref: nextRef, truncated: true })
    expect(bounded?.text).toContain('[redacted]')
    expect(bounded?.text).not.toContain('�')
    expect(Buffer.byteLength(bounded?.text ?? '')).toBeLessThanOrEqual(4_096)
    const memory = new PersonalContext(store, redact, () => true)
    expect(() => memory.read({
      ownerId, principalId: `agent:${peerId}`, ticketId, attemptId: sent.attemptId, grantId: issued.grantId,
    }, ref)).toThrow(/unavailable/)
    expect(() => cli(['revoke-grant', issued.grantId], 'another-owner')).toThrow(/unavailable/)
    expect(cli(['revoke-grant', issued.grantId])).toEqual({ grantId: issued.grantId, revoked: true })
    expect(store.getDoc('personal_context_grant', issued.grantId)).toBeUndefined()

    configureConnectors(home, ['gmail'], { ...firstCredentials, refreshToken: 'rotated-fixture-token' })
    expect(() => cli(args)).toThrow(/context reference is unavailable/)
    configureConnectors(home, ['gmail'])
    const attemptKey = JSON.stringify([ownerId, 'outgoing', peerId, sent.attemptId])
    const active = store.getDoc<Record<string, unknown>>('agent_collaboration_attempt', attemptKey)!
    store.putDoc('agent_collaboration_attempt', attemptKey, {
      ...active, lastEvent: { kind: 'completed' },
    })
    expect(() => cli(args)).toThrow(/linked outbound/)
    store.putDoc('agent_collaboration_attempt', attemptKey, active)
    const finalGrant = cli([...args, '--allow-cached-export']) as { grantId: string }
    const finalRequest = { ...request, grantId: finalGrant.grantId }
    expect(pull(finalRequest)?.text).toContain(contextText)
    attempts.prepareSubmission(peerId, {
      attemptId: sent.attemptId, generation: 2, messageId: 'task-2', objective: 'Public fixture',
      allowedProfiles: [{ harness: 'codex', model: 'analysis' }],
    })
    expect(() => cli(args)).toThrow(/linked outbound/)
    expect(pull(finalRequest)).toBeUndefined()
  } finally {
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
    receivingStore.close()
    store.close()
  }
})
