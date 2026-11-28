import { createHash } from 'node:crypto'
import fs from 'node:fs'
import { createServer, type ServerResponse } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { Readable, Writable } from 'node:stream'
import { afterEach, expect, it, vi } from 'vitest'
import { importAgentArtifactBody, readAgentArtifactBody } from '../src/channels/agent-artifact-bodies.ts'
import { AGENT_ARTIFACT_PATH, createAgentArtifactHandler } from '../src/channels/agent-artifact-transport.ts'
import { AGENT_LIVE_GMAIL_CONTEXT_HTTP_PATH, createAgentContextHandler } from '../src/channels/agent-context-http.ts'
import type { A2AHttpHandler } from '../src/channels/a2a-http.ts'
import { AgentCollaboration } from '../src/channels/agent-collaboration.ts'
import { A2ARouter } from '../src/channels/a2a.ts'
import { runAgentCollaborationCommand } from '../src/cli/agent-collaboration.ts'
import { runPersonalContextCommand } from '../src/cli/personal-context.ts'
import { googleCredentialBinding } from '../src/connectors/config.ts'
import { HttpGoogleWorkspaceApi } from '../src/connectors/google.ts'
import { ConnectorIndex } from '../src/connectors/index-store.ts'
import { GOOGLE_TOKEN_URL, type FetchLike } from '../src/connectors/oauth.ts'
import { MockModel, type CompletionRequest } from '../src/harness/model.ts'
import { Runtime } from '../src/runtime.ts'
import type { Ticket, Trigger } from '../src/shared/types.ts'
import { Store } from '../src/store/sqlite.ts'

const SIGNING = 'public-delegation-test-key-0000000001'
const NEIGHBOR_INBOUND = 'ungranted-inbound-credential-00000001'
const NEIGHBOR_OUTBOUND = 'ungranted-outbound-credential-00000001'
const cleanups: Array<() => void | Promise<void>> = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

function createHome(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lofibot-main-delegation-'))
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

async function listen(server: ReturnType<typeof createServer>): Promise<string> {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  cleanups.push(() => new Promise<void>(resolve => {
    server.close(() => resolve())
    server.closeAllConnections()
  }))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('missing listener address')
  return `http://127.0.0.1:${address.port}/a2a`
}

class DelegationModel extends MockModel {
  sawTool = false
  sawFetch = false
  fetchArgs?: { peerId: string; attemptId: string; artifactId: string }
  results: string[] = []
  private requestNumber = 0

  override async complete(request: CompletionRequest) {
    this.sawTool = request.tools.some(tool => tool.name === 'delegate_public_task')
    this.sawFetch = request.tools.some(tool => tool.name === 'fetch_agent_artifact')
    if (!this.sawTool) return { text: 'No configured delegation' }
    const events = request.messages.filter(message => message.role === 'tool')
    this.results = events.map(message => message.content)
    if (request.messages.at(-1)?.role === 'tool') return { text: 'Done' }
    const id = ++this.requestNumber
    if (this.fetchArgs) return { toolCalls: [
      { id: `forge-fetch-${id}`, name: 'fetch_agent_artifact', args: { ...this.fetchArgs, ticketId: 'ticket_public' } },
      { id: `wrong-fetch-${id}`, name: 'fetch_agent_artifact', args: { ...this.fetchArgs, attemptId: 'another-attempt' } },
      { id: `fetch-${id}`, name: 'fetch_agent_artifact', args: this.fetchArgs },
    ] }
    return { toolCalls: [
      { id: `forged-${id}`, name: 'delegate_public_task', args: { peerId: 'peer', objective: 'private model draft' } },
      { id: `target-${id}`, name: 'delegate_public_task', args: { peerId: 'other' } },
      { id: `approved-${id}`, name: 'delegate_public_task', args: { peerId: 'peer' } },
      { id: `retry-${id}`, name: 'delegate_public_task', args: { peerId: 'peer' } },
    ] }
  }
}

it('does not expose Main Agent delegation without an explicit owner grant file', async () => {
  const model = new DelegationModel()
  const runtime = Runtime.create({ home: createHome(), model })
  cleanups.push(() => runtime.finish())
  await runtime.harness.routerTurn('Check optional tools')
  expect(model.sawTool).toBe(false)
  expect(model.sawFetch).toBe(false)
})

it('sends only the fixed owner-approved public objective from an exact Main Agent Ticket turn', async () => {
  const home = createHome()
  const peerStore = new Store(createHome())
  cleanups.push(() => peerStore.close())
  let ownerChannel: AgentCollaboration
  const ownerUrl = await listen(createServer((req, res) => { void ownerChannel.handler(req, res) }))
  const recipient = {
    id: 'owner', url: ownerUrl, inboundSecret: SIGNING, outboundSecret: SIGNING,
    acceptTaskMessages: true, serveArtifacts: true,
  }
  const peer = new AgentCollaboration(peerStore, 'peer', new A2ARouter(), [recipient], text => text)
  const artifactHandler = createAgentArtifactHandler(peerStore, 'peer', () => [recipient])
  let runtime: Runtime
  let artifactRequests = 0
  let holdTaskResponse: ((res: ServerResponse) => void) | undefined
  let beforeArtifactResponse: (() => void) | undefined
  const linksBeforeRequests: unknown[][] = []
  const endpoint = await listen(createServer((req, res) => {
    if (req.url === AGENT_ARTIFACT_PATH) {
      artifactRequests++
      beforeArtifactResponse?.()
      void artifactHandler(req, res)
      return
    }
    linksBeforeRequests.push(runtime.store.listDocs('agent_collaboration_ticket'))
    holdTaskResponse?.(res)
    void peer.handler(req, res)
  }))
  const taskId = 'ticket_public'
  const profile = { harness: 'codex', model: 'analysis' }
  const writePeer = (url: string, allowMainArtifactFetch = true, inboundSecretEnv = 'COLLAB_TEST_AUTH', duplicate = false): void => {
    fs.writeFileSync(path.join(home, 'agent-peers.json'), JSON.stringify({ peers: [{
      id: 'peer', url, outboundSecretEnv: 'COLLAB_TEST_AUTH', inboundSecretEnv, allowMainArtifactFetch,
    }, {
      id: 'ungranted-peer', url, inboundSecretEnv: 'UNRELATED_A',
      outboundSecretEnv: duplicate ? 'COLLAB_TEST_AUTH' : 'UNRELATED_B',
    }] }))
  }
  writePeer(endpoint)
  fs.writeFileSync(path.join(home, 'agent-delegations.json'), JSON.stringify({ grants: [{
    ticketId: taskId, peerId: 'peer', expectedEndpoint: endpoint,
    objective: `Compare public reports ${SIGNING}`, allowedProfiles: [profile],
  }] }))
  const model = new DelegationModel()
  const opts = { home, instanceId: 'owner', model, env: { ...process.env, COLLAB_TEST_AUTH: SIGNING, COLLAB_ROTATED_AUTH: 'public-delegation-rotated-key-00000001',
    UNRELATED_A: NEIGHBOR_INBOUND, UNRELATED_B: NEIGHBOR_OUTBOUND,
  } }
  const otherEndpoint = endpoint.replace('127.0.0.1', 'localhost')
  writePeer(otherEndpoint)
  expect(() => Runtime.create(opts)).toThrow(/expected endpoint/)
  writePeer(endpoint)
  runtime = Runtime.create(opts)
  ownerChannel = runtime.agentCollaboration([{ id: 'peer', inboundSecret: SIGNING, outboundSecret: SIGNING, url: endpoint }])
  cleanups.push(() => runtime.finish())
  const at = '2026-11-29T00:00:00.000Z'
  const trigger: Trigger = {
    id: 'trigger_public', source: 'cli', threads: [{ source: 'cli', id: 'local' }],
    actor: { source: 'cli', id: 'owner' }, human: true, addressed: 'direct',
    at, text: 'Private owner context, never include this', meta: {},
  }
  const ticket: Ticket = {
    id: taskId, conversation: true, title: 'Private Ticket title', brief: 'Private Ticket brief',
    mandate: { strength: 'explicit', policyVersion: 'fixture', scope: 'test', actor: trigger.actor, basis: 'addressed' },
    threadKeys: [], channels: [], inputs: [], assignments: [], speculative: false, originTriggerId: trigger.id, createdAt: at,
  }
  runtime.store.putDoc('ticket', ticket.id, ticket)
  runtime.store.putDoc('disposition', trigger.id, { fanout: [], at })

  await runtime.harness.routerTurn(`ticketId=${ticket.id}\nA prompt is not a trusted Ticket binding`)
  await runtime.harness.conversationTurn(ticket, { ...trigger, human: false })
  expect(linksBeforeRequests).toEqual([])
  const putDoc = runtime.store.putDoc.bind(runtime.store)
  runtime.store.putDoc = (kind, id, value) => {
    if (kind === 'main_agent_delegation') throw new Error('simulated claim write failure')
    putDoc(kind, id, value)
  }
  await runtime.harness.conversationTurn(ticket, trigger)
  expect(runtime.store.listDocs('agent_collaboration_ticket')).toEqual([])
  expect(runtime.store.listDocs('agent_collaboration_attempt')).toEqual([])
  expect(linksBeforeRequests).toEqual([])
  runtime.store.putDoc = putDoc
  let releaseAcknowledgment!: () => void
  const acknowledge = new Promise<void>(resolve => { releaseAcknowledgment = resolve })
  let taskReceived!: () => void
  const atAcknowledgment = new Promise<void>(resolve => { taskReceived = resolve })
  holdTaskResponse = res => {
    const end = res.end
    res.end = ((...args: unknown[]) => {
      taskReceived()
      void acknowledge.then(() => Reflect.apply(end, res, args))
      return res
    }) as typeof res.end
  }
  const delegation = runtime.harness.conversationTurn(ticket, trigger)
  let earlyQuestionKey: { source: string; sourceEventId: string }
  try {
    await atAcknowledgment
    const [attempt] = peer.listAttempts()
    if (!attempt) throw new Error('missing early question attempt')
    const identity = { attemptId: attempt.attemptId, generation: 1 }
    expect((await peer.sendEvent('owner', { ...identity, kind: 'accepted', messageId: 'early-accept', message: 'Ready', profile })).status).toBe('delivered')
    expect((await peer.sendEvent('owner', { ...identity, kind: 'needs_input', messageId: 'early-question', message: 'Which report should I read?' })).status).toBe('delivered')
    earlyQuestionKey = { source: 'agent-peer-question', sourceEventId: JSON.stringify(['owner', 'peer', attempt.attemptId, 1, 'early-question']) }
    expect(runtime.store.inboxEventState('owner', earlyQuestionKey)).toBeUndefined()
  } finally {
    holdTaskResponse = undefined
    releaseAcknowledgment()
    await delegation
  }
  expect(runtime.store.inboxEventState('owner', earlyQuestionKey!)).toBe('queued')
  const early = runtime.store.claimInboxRun('owner', Date.now(), 8, process.pid, earlyQuestionKey!)
  expect(early?.events).toHaveLength(1)
  if (!early) throw new Error('missing reconciled question')
  expect(runtime.store.finishInboxRun(early.id, Date.now())).toBe(true)
  expect(model.sawFetch).toBe(true)
  expect(model.results.join('\n')).toMatch(/only the configured peer ID/)
  expect(model.results.join('\n')).toMatch(/no owner-approved public Agent grant/)
  expect(peer.listAttempts()).toMatchObject([{
    objective: 'Compare public reports [redacted]', allowedProfiles: [profile], generation: 1,
  }])
  expect(JSON.stringify(peer.listAttempts())).not.toMatch(/private|ticket_public|public-delegation-test-key/i)
  const [link] = runtime.store.listDocs<{ ticketId: string; attemptId: string }>('agent_collaboration_ticket')
  expect(link).toMatchObject({ ticketId: ticket.id, attemptId: peer.listAttempts()[0]?.attemptId })
  expect(linksBeforeRequests).toEqual([[link]])
  if (!link) throw new Error('missing linked attempt')
  const body = Buffer.from('artifact plaintext must stay outside model output')
  const artifact = {
    id: 'report-1', label: 'Report', mediaType: 'text/plain',
    sizeBytes: body.length, sha256: createHash('sha256').update(body).digest('hex'),
  }
  const identity = { attemptId: link.attemptId, generation: 1 }
  model.fetchArgs = { peerId: 'peer', attemptId: link.attemptId, artifactId: artifact.id }
  await runtime.harness.routerTurn('Fetch from an unbound prompt')
  await runtime.harness.conversationTurn(ticket, trigger)
  expect(model.results.join('\n')).toMatch(/signed Agent artifact declaration is unavailable/)
  expect(artifactRequests).toBe(0)
  expect((await peer.sendEvent('owner', { ...identity, messageId: 'artifact', kind: 'artifact', artifact })).status).toBe('delivered')
  await importAgentArtifactBody(peerStore, { ...identity, instanceId: 'peer', peerId: 'owner', artifactId: artifact.id }, Readable.from([body]))
  await runtime.harness.routerTurn('Fetch from an unbound prompt')
  expect(model.results.join('\n')).toMatch(/active authorized Ticket turn/)
  expect(artifactRequests).toBe(0)
  writePeer(endpoint, false)
  await runtime.harness.conversationTurn(ticket, trigger)
  expect(model.results.join('\n')).toMatch(/artifact grant or destination changed/)
  expect(artifactRequests).toBe(0)
  writePeer(endpoint)
  beforeArtifactResponse = () => writePeer(endpoint, false)
  await runtime.harness.conversationTurn(ticket, trigger)
  expect(model.results.join('\n')).toMatch(/Agent artifact transfer failed/)
  expect(runtime.store.listDocs('agent_artifact_body')).toEqual([])
  expect(artifactRequests).toBe(1)
  beforeArtifactResponse = undefined
  writePeer(endpoint)
  await runtime.harness.conversationTurn(ticket, trigger)
  expect(model.results.join('\n')).toMatch(/only peerId, attemptId and artifactId/)
  expect(model.results.join('\n')).toMatch(/requires the delivered attempt for this Ticket/)
  expect(model.results.join('\n')).toContain(artifact.sha256)
  expect(model.results.join('\n')).not.toContain(body.toString())
  expect(artifactRequests).toBe(2)
  const question = { ...identity, messageId: 'question-1', kind: 'needs_input' as const, message: 'Question content must not enter Inbox or owner output' }
  writePeer(endpoint, true, 'COLLAB_TEST_AUTH', true)
  expect((await peer.sendEvent('owner', { ...question, messageId: 'duplicate-owner-key' })).status).toBe('failed')
  expect(runtime.store.listDocs('agent_peer_question')).toHaveLength(1)
  writePeer(endpoint)
  const saveQuestion = runtime.store.putDoc.bind(runtime.store)
  runtime.store.putDoc = (kind, id, value) => {
    if (kind === 'agent_peer_question') throw new Error('injected question persistence failure')
    saveQuestion(kind, id, value)
  }
  expect((await peer.sendEvent('owner', question)).status).toBe('failed')
  expect(runtime.store.listDocs('agent_peer_question')).toHaveLength(1)
  expect(runtime.store.getDoc('agent_collaboration_event',
    JSON.stringify(['owner', 'outgoing', 'peer', link.attemptId, 1, question.messageId]))).toBeUndefined()
  runtime.store.putDoc = saveQuestion
  expect((await peer.sendEvent('owner', question)).status).toBe('delivered')
  expect((await peer.sendEvent('owner', question)).status).toBe('delivered')
  await expect(peer.sendEvent('owner', { ...question, message: 'Same ID, different text' })).rejects.toThrow(/conflicts/)
  const questionKey = {
    source: 'agent-peer-question',
    sourceEventId: JSON.stringify(['owner', 'peer', link.attemptId, 1, question.messageId]),
  }
  const args = ['question', ticket.id, 'peer', link.attemptId, '1', question.messageId]
  const inspect = async (fields = args) => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    try {
      await runAgentCollaborationCommand(home, fields, { ...opts.env, LOFIBOT_INSTANCE_ID: 'owner' })
      const response = String(log.mock.calls[0]?.[0])
      expect(response).not.toContain(question.message)
      return JSON.parse(response)
    } finally { log.mockRestore() }
  }
  expect(await inspect()).toMatchObject({ status: 'queued', ticketId: ticket.id, messageId: question.messageId })
  writePeer(endpoint, true, 'COLLAB_TEST_AUTH', true)
  expect(await inspect()).toEqual({ status: 'stale' })
  writePeer(endpoint, true, 'COLLAB_ROTATED_AUTH')
  for (const kind of ['needs_input', 'progress'] as const) {
    const messageId = `outdated-listener-key-${kind}`
    expect((await peer.sendEvent('owner', { ...question, kind, messageId })).status).toBe('failed')
    expect(runtime.store.getDoc('agent_collaboration_event',
      JSON.stringify(['owner', 'outgoing', 'peer', link.attemptId, 1, messageId]))).toBeUndefined()
  }
  writePeer(endpoint)
  expect(await inspect()).toMatchObject({ status: 'queued', messageId: question.messageId })
  expect(await inspect(['question', 'other-ticket', ...args.slice(2)])).toEqual({ status: 'unavailable' })
  const readTriggers = () => runtime.store.listDocs('trigger')
  const beforeTriggers = readTriggers()
  const active = runtime.store.claimInboxRun('owner', Date.now(), 16)
  expect(active?.events).toHaveLength(1)
  expect(active?.events[0]).toMatchObject(questionKey)
  expect(active?.events[0]?.payload).not.toContain(question.message)
  if (!active) throw new Error('missing question Inbox run')
  expect(runtime.store.retryInboxRun(active.id, Date.now(), Date.now())).toBe(true)
  const complete = vi.spyOn(model, 'complete')
  try {
    runtime.start({ inbox: true, assessPending: false })
    await runtime.drainInbox()
    expect(complete).not.toHaveBeenCalled()
  } finally { complete.mockRestore() }
  expect(await inspect()).toMatchObject({ status: 'pending' })
  expect(readTriggers()).toEqual(beforeTriggers)
  model.fetchArgs = undefined
  writePeer(otherEndpoint)
  await runtime.harness.conversationTurn(ticket, trigger)
  expect(model.results.at(-1)).toMatch(/expected endpoint/)
  expect(linksBeforeRequests).toEqual([[link]])
  writePeer(endpoint)
  const grantPath = path.join(home, 'agent-delegations.json')
  const grantFile = fs.readFileSync(grantPath)
  fs.rmSync(grantPath)
  expect(await inspect()).toEqual({ status: 'stale' })
  await runtime.harness.conversationTurn(ticket, trigger)
  expect(model.results.at(-1)).toMatch(/grant or destination changed/)
  expect(linksBeforeRequests).toEqual([[link]])
  expect(peerStore.listDocs('ticket')).toEqual([])

  fs.writeFileSync(grantPath, grantFile)
  const replyQuestion = { ...question, messageId: 'question-for-owner-reply' }
  const replyArgs = [...args.slice(0, -1), replyQuestion.messageId]
  expect((await peer.sendEvent('owner', replyQuestion)).status).toBe('delivered')
  await runtime.drainInbox()
  expect(await inspect(replyArgs)).toMatchObject({ status: 'pending' })
  const reply = async (fields: string[], input: Readable) => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    try {
      await runAgentCollaborationCommand(home, ['reply-question', ...fields.slice(1)],
        { ...opts.env, LOFIBOT_INSTANCE_ID: 'owner' }, input)
      const output = String(log.mock.calls[0]?.[0])
      expect(output).not.toContain('owner reply')
      expect(output).not.toContain(SIGNING)
      expect(output).not.toContain(NEIGHBOR_INBOUND)
      expect(output).not.toContain(NEIGHBOR_OUTBOUND)
      return JSON.parse(output)
    } finally { log.mockRestore() }
  }
  const ownerNote = () => Readable.from([Buffer.from(`owner reply ${SIGNING} ${NEIGHBOR_INBOUND} ${NEIGHBOR_OUTBOUND}`)])
  const outboundBeforeReply = linksBeforeRequests.length
  await expect(reply(['question', 'wrong-ticket', ...args.slice(2)], ownerNote())).rejects.toThrow(/pending Agent question/)
  await expect(reply([...args.slice(0, -1), 'unknown-message'], ownerNote())).rejects.toThrow(/pending Agent question/)
  await expect(reply(replyArgs, Readable.from([Buffer.alloc(4001, 65)]))).rejects.toThrow(/4000 bytes/)
  async function* revokedWhileReading() {
    yield Buffer.from('owner reply ')
    writePeer(endpoint, true, 'COLLAB_ROTATED_AUTH')
    yield Buffer.from('never send')
  }
  await expect(reply(replyArgs, Readable.from(revokedWhileReading()))).rejects.toThrow(/authorization changed/)
  expect(runtime.store.listDocs('agent_owner_answer')).toEqual([])
  expect(linksBeforeRequests).toHaveLength(outboundBeforeReply)

  writePeer(endpoint)
  holdTaskResponse = res => {
    res.end = (() => { res.destroy(); return res }) as typeof res.end
  }
  const unknown = await reply(replyArgs, ownerNote())
  holdTaskResponse = undefined
  expect(unknown).toMatchObject({ status: 'delivery_unknown', answerId: /^owner-answer-/ })
  expect(await reply(replyArgs, ownerNote())).toEqual(unknown)
  expect(await inspect(replyArgs)).toMatchObject(unknown)
  expect(linksBeforeRequests).toHaveLength(outboundBeforeReply + 1)
  expect(peer.listAttempts()[0]?.lastAnswer).toMatchObject({
    inReplyTo: replyQuestion.messageId, messageId: unknown.answerId, message: 'owner reply [redacted] [redacted] [redacted]',
  })

  const nextQuestion = { ...question, messageId: 'question-2' }
  const nextArgs = [...args.slice(0, -1), nextQuestion.messageId]
  expect((await peer.sendEvent('owner', nextQuestion)).status).toBe('delivered')
  await runtime.drainInbox()
  expect(await inspect(nextArgs)).toMatchObject({ status: 'pending' })
  const confirmed = await reply(nextArgs, ownerNote())
  expect(confirmed).toMatchObject({ status: 'delivery_confirmed', answerId: /^owner-answer-/ })
  expect(await reply(nextArgs, ownerNote())).toEqual(confirmed)
  expect(await inspect(nextArgs)).toMatchObject(confirmed)
  expect(linksBeforeRequests).toHaveLength(outboundBeforeReply + 2)
  expect(peer.listAttempts()[0]?.lastAnswer).toMatchObject({
    inReplyTo: nextQuestion.messageId, messageId: confirmed.answerId,
  })
  const later = { attemptId: link.attemptId, generation: 2 }
  const sendLater = ownerChannel.prepareSubmission('peer', {
    ...later, messageId: 'owner-task-2', objective: 'A different owner task', allowedProfiles: [profile],
  }, ticket.id)
  expect((await sendLater()).status).toBe('delivered')
  expect(await inspect()).toEqual({ status: 'stale' })
  expect((await peer.sendEvent('owner', { ...later, messageId: 'accept2', kind: 'accepted', message: 'Ready', profile })).status).toBe('delivered')
  const laterArtifact = { ...artifact, id: 'report-2' }
  expect((await peer.sendEvent('owner', { ...later, messageId: 'artifact2', kind: 'artifact', artifact: laterArtifact })).status).toBe('delivered')
  await importAgentArtifactBody(peerStore, { ...later, instanceId: 'peer', peerId: 'owner', artifactId: laterArtifact.id }, Readable.from([body]))
  expect(runtime.store.listReceiptAgentCollaborations(ticket.id, 'owner')).toMatchObject([
    { generation: 1, state: 'superseded' }, { generation: 2, state: 'accepted' },
  ])
  model.fetchArgs = { peerId: 'peer', attemptId: link.attemptId, artifactId: laterArtifact.id }
  const savedBodies = runtime.store.listDocs('agent_artifact_body')
  const claimKey = JSON.stringify(['owner', ticket.id, 'peer'])
  const persisted = runtime.store.getDoc<Record<string, unknown>>('main_agent_delegation', claimKey)
  expect(persisted).toMatchObject({ attemptId: link.attemptId, generation: 1, status: 'delivered' })
  if (!persisted) throw new Error('missing Main Agent claim')
  const { generation: _generation, ...legacy } = persisted
  for (const record of [persisted, legacy]) {
    runtime.store.putDoc('main_agent_delegation', claimKey, record)
    await runtime.harness.conversationTurn(ticket, trigger)
    expect(model.results.at(-1)).toMatch(/current Agent artifact attempt generation is unavailable/)
  }
  expect(artifactRequests).toBe(2)
  expect(runtime.store.listDocs('agent_artifact_body')).toEqual(savedBodies)

  const tlsHome = createHome()
  const tlsEndpoint = endpoint.replace('http:', 'https:')
  const tlsTicket = { ...ticket, id: 'tls-ticket' }
  fs.writeFileSync(path.join(tlsHome, 'agent-peers.json'), JSON.stringify({ peers: [{
    id: 'peer', url: tlsEndpoint, inboundSecretEnv: 'COLLAB_TEST_AUTH', outboundSecretEnv: 'COLLAB_TEST_AUTH',
  }] }))
  fs.writeFileSync(path.join(tlsHome, 'agent-delegations.json'), JSON.stringify({ grants: [{
    ticketId: tlsTicket.id, peerId: 'peer', expectedEndpoint: tlsEndpoint,
    objective: 'Compare public reports', allowedProfiles: [profile],
  }] }))
  // Route only the TLS test's nominal HTTPS target to the offline signed
  // loopback fixture. An actual request attempted during denial is counted.
  const realFetch = globalThis.fetch
  const targetRequests = vi.fn()
  const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
    if (String(input) !== tlsEndpoint) return realFetch(input, init)
    targetRequests()
    return realFetch(endpoint, init)
  })
  const tlsRuntime = Runtime.create({ ...opts, home: tlsHome })
  cleanups.push(() => tlsRuntime.finish())
  try {
    ownerChannel = tlsRuntime.agentCollaboration([{ id: 'peer', inboundSecret: SIGNING }])
    tlsRuntime.store.putDoc('ticket', tlsTicket.id, tlsTicket)
    tlsRuntime.store.putDoc('disposition', trigger.id, { fanout: [], at })
    model.fetchArgs = undefined
    await tlsRuntime.harness.conversationTurn(tlsTicket, trigger)
    expect(targetRequests).toHaveBeenCalledTimes(1)
    const [tlsLink] = tlsRuntime.store.listDocs<{ attemptId: string }>('agent_collaboration_ticket')
    if (!tlsLink) throw new Error('missing TLS test Ticket link')
    const tlsIdentity = { attemptId: tlsLink.attemptId, generation: 1 }
    expect((await peer.sendEvent('owner', { ...tlsIdentity, kind: 'accepted', messageId: 'tls-accept', message: 'Ready', profile })).status).toBe('delivered')
    expect((await peer.sendEvent('owner', { ...tlsIdentity, kind: 'needs_input', messageId: 'tls-question', message: 'Which report?' })).status).toBe('delivered')
    tlsRuntime.start({ inbox: true, assessPending: false })
    await tlsRuntime.drainInbox()
    vi.stubEnv('NODE_TLS_REJECT_UNAUTHORIZED', '0')
    await expect(runAgentCollaborationCommand(tlsHome,
      ['reply-question', tlsTicket.id, 'peer', tlsIdentity.attemptId, '1', 'tls-question'],
      { ...opts.env, LOFIBOT_INSTANCE_ID: 'owner' }, ownerNote())).rejects.toThrow(/HTTPS requires certificate verification/)
    expect(targetRequests).toHaveBeenCalledTimes(1)
    expect(tlsRuntime.store.listDocs('agent_owner_answer')).toEqual([])
    expect(tlsRuntime.store.listDocs('agent_collaboration_answer')).toEqual([])
  } finally {
    vi.unstubAllEnvs()
    fetchSpy.mockRestore()
  }

})



it('completes one confirmed Ticket through live context, an owner reply, and verified artifact retrieval', async () => {
  const home = createHome()
  const peerHome = createHome()
  const peerStore = new Store(peerHome)
  cleanups.push(() => peerStore.close())
  const toPeer = SIGNING
  const toOwner = 'acceptance-return-credential-000001'
  const env = { COLLAB_TO_PEER: toPeer, COLLAB_TO_OWNER: toOwner }
  const write = (dir: string, name: string, value: unknown) => fs.writeFileSync(path.join(dir, name), JSON.stringify(value))

  let ownerChannel: AgentCollaboration
  let liveGmail: A2AHttpHandler
  const ownerEndpoint = await listen(createServer((req, res) => {
    const handle = req.url === AGENT_LIVE_GMAIL_CONTEXT_HTTP_PATH ? liveGmail : ownerChannel.handler
    void handle(req, res)
  }))
  const recipient = {
    id: 'owner', url: ownerEndpoint, inboundSecret: toPeer, outboundSecret: toOwner,
    acceptTaskMessages: true, serveArtifacts: true,
  }
  const peer = new AgentCollaboration(peerStore, 'peer', new A2ARouter(), [recipient], text => text)
  const artifacts = createAgentArtifactHandler(peerStore, 'peer', () => [recipient])
  const peerEndpoint = await listen(createServer((req, res) => {
    void (req.url === AGENT_ARTIFACT_PATH ? artifacts : peer.handler)(req, res)
  }))
  write(home, 'agent-peers.json', { peers: [{
    id: 'peer', url: peerEndpoint, inboundSecretEnv: 'COLLAB_TO_OWNER', outboundSecretEnv: 'COLLAB_TO_PEER',
    allowMainArtifactFetch: true,
  }] })
  write(peerHome, 'agent-peers.json', { peers: [{
    id: 'owner', url: ownerEndpoint, inboundSecretEnv: 'COLLAB_TO_PEER', outboundSecretEnv: 'COLLAB_TO_OWNER',
    acceptTaskMessages: true, serveArtifacts: true,
  }] })
  const ticketId = 'ticket_flow_acceptance'
  const profile = { harness: 'codex', model: 'analysis' }
  write(home, 'agent-delegations.json', { grants: [{
    ticketId, peerId: 'peer', expectedEndpoint: peerEndpoint,
    objective: 'Compare the public launch reports', allowedProfiles: [profile],
  }] })
  const credentials = { clientId: 'fixture-client', clientSecret: 'fixture-secret', refreshToken: 'fixture-refresh' }
  write(home, 'connector-test-credentials.json', credentials)
  write(home, 'connectors.json', { enabled: true, google: {
    services: ['gmail'], credentialsFile: 'connector-test-credentials.json',
  } })

  const gmail = {
    id: 'launch-report-1', labelIds: ['INBOX'], snippet: 'Internal milestone is green', internalDate: '1795910400000',
    payload: { headers: [{ name: 'Subject', value: 'Launch status' }, { name: 'From', value: 'sender@example.test' }] },
  }
  const tokenExchanges = vi.fn()
  const metadataReads = vi.fn()
  const googleFetch: FetchLike = async (input, init) => {
    const url = new URL(String(input))
    if (url.href === GOOGLE_TOKEN_URL) {
      tokenExchanges()
      return Response.json({ access_token: 'fixture-token', expires_in: 3600 })
    }
    expect(url.origin).toBe('https://www.googleapis.com')
    expect(new Headers(init?.headers).get('authorization')).toBe('Bearer fixture-token')
    if (url.pathname === '/gmail/v1/users/me/messages') return Response.json({ messages: [{ id: gmail.id }] })
    expect(url.pathname).toBe(`/gmail/v1/users/me/messages/${gmail.id}`)
    expect(url.searchParams.get('format')).toBe('metadata')
    metadataReads()
    return Response.json(gmail)
  }
  const model = new DelegationModel()
  const runtime = Runtime.create({ home, instanceId: 'owner', model, env })
  cleanups.push(() => runtime.finish())
  ownerChannel = runtime.agentCollaboration([{ id: 'peer', inboundSecret: toOwner }])
  liveGmail = createAgentContextHandler({ store: runtime.store, home, ownerId: 'owner', env, redact: text => text, googleFetch }, 'live-gmail')

  const at = '2026-11-29T00:00:00.000Z'
  const trigger: Trigger = {
    id: 'trigger_flow_acceptance', source: 'cli', threads: [{ source: 'cli', id: 'local' }],
    actor: { source: 'cli', id: 'owner' }, human: true, addressed: 'direct', at, text: 'Review the launch reports', meta: {},
  }
  const ticket: Ticket = {
    id: ticketId, conversation: true, title: 'Launch review', brief: 'Review the launch reports',
    mandate: { strength: 'explicit', policyVersion: 'fixture', scope: 'test', actor: trigger.actor, basis: 'addressed' },
    threadKeys: [], channels: [], inputs: [], assignments: [], speculative: false, originTriggerId: trigger.id, createdAt: at,
  }
  runtime.store.putDoc('ticket', ticket.id, ticket)
  runtime.store.putDoc('disposition', trigger.id, { fanout: [], at })
  await runtime.harness.conversationTurn(ticket, trigger)
  const [attempt] = peer.listAttempts()
  if (!attempt) throw new Error('Main Agent did not submit the launch review')
  const { attemptId, generation } = attempt
  const identity = { attemptId, generation }
  expect(attempt).toMatchObject({ generation: 1, objective: 'Compare the public launch reports', allowedProfiles: [profile] })
  expect((await peer.sendEvent('owner', { ...identity, messageId: 'accepted', kind: 'accepted', message: 'Ready', profile })).status).toBe('delivered')
  expect(ownerChannel.listAttempts()).toMatchObject([{ ...identity, selectedProfile: { ...profile, assurance: 'peer_declared' } }])

  const connector = new HttpGoogleWorkspaceApi({
    accessToken: async () => 'fixture-token', invalidate: () => undefined,
  }, { fetch: googleFetch })
  const [draft] = await connector.fetch('gmail', { since: '2026-11-28T00:00:00.000Z', until: at, lookaheadMinutes: 60, limit: 1 })
  if (!draft) throw new Error('missing fake Gmail draft')
  const index = new ConnectorIndex(runtime.store, {
    redact: text => text, credentialBinding: googleCredentialBinding(credentials),
  })
  const [indexed] = index.upsert([draft]).records
  if (!indexed) throw new Error('fake Gmail draft was not indexed')
  const context = (...args: string[]) => runPersonalContextCommand(home, 'owner', text => text, args, env)
  const { itemId, revision } = context('import', indexed.id) as { itemId: string; revision: number }
  const ref = `${itemId}@${revision}`
  const { grantId } = context('grant-agent', ticketId, 'peer', attemptId, String(generation), ref, '--require-live-gmail') as { grantId: string }

  async function agents(instanceId: string, fields: string[], input?: Readable): Promise<Record<string, unknown>> {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    try {
      await runAgentCollaborationCommand(instanceId === 'owner' ? home : peerHome, fields, {
        ...env, LOFIBOT_INSTANCE_ID: instanceId,
      }, input)
      return JSON.parse(String(log.mock.calls[0]?.[0]))
    } finally { log.mockRestore() }
  }

  const approved = await agents('peer', ['pull-context', 'owner', ticketId, attemptId, String(generation), grantId, ref, '--require-live-gmail'])
  expect(approved).toEqual({ text: `Launch status\nfrom=sender@example.test ${gmail.snippet}`, truncated: false })
  expect(tokenExchanges).toHaveBeenCalledTimes(1)
  expect(metadataReads).toHaveBeenCalledTimes(2)

  const messageId = 'report-question'
  expect((await peer.sendEvent('owner', { ...identity, messageId, kind: 'needs_input', message: 'Which format should I use?' })).status).toBe('delivered')
  runtime.start({ inbox: true, assessPending: false })
  await runtime.drainInbox()
  const questionScope = [ticketId, 'peer', attemptId, String(generation), messageId]
  expect(await agents('owner', ['question', ...questionScope])).toMatchObject({ status: 'pending', ...identity, ticketId })
  const guidance = 'Return a one-line report.'
  const receipt = await agents('owner', ['reply-question', ...questionScope], Readable.from([Buffer.from(guidance)]))
  expect(receipt).toMatchObject({ status: 'delivery_confirmed' })
  const answer = peer.listAttempts()[0]?.lastAnswer
  expect(answer).toMatchObject({ ...identity, messageId: receipt.answerId, inReplyTo: messageId, message: guidance })

  const bytes = Buffer.from(`${approved.text} | ${answer?.message}`)
  const artifactId = 'launch-report'
  const digest = createHash('sha256').update(bytes).digest('hex')
  const artifact = { id: artifactId, label: 'Launch report', mediaType: 'text/plain', sizeBytes: bytes.length, sha256: digest }
  expect((await peer.sendEvent('owner', { ...identity, messageId: 'report-artifact', kind: 'artifact', artifact })).status).toBe('delivered')
  await importAgentArtifactBody(peerStore, { ...identity, instanceId: 'peer', peerId: 'owner', artifactId }, Readable.from([bytes]))
  expect((await peer.sendEvent('owner', { ...identity, messageId: 'report-complete', kind: 'completed', message: 'Report ready' })).status).toBe('delivered')
  model.fetchArgs = { peerId: 'peer', attemptId, artifactId }
  await runtime.harness.conversationTurn(ticket, trigger)
  expect(JSON.parse(model.results.at(-1)!)).toEqual({ status: 'stored', sizeBytes: bytes.length, sha256: digest })
  expect(model.results.join(' ')).not.toContain(gmail.snippet)
  expect(model.results.join(' ')).not.toContain(guidance)
  const retrieved: Buffer[] = []
  await readAgentArtifactBody(runtime.store, { ...identity, instanceId: 'owner', peerId: 'peer', ticketId, artifactId },
    new Writable({ write(chunk, _encoding, callback) { retrieved.push(Buffer.from(chunk)); callback() } }))
  expect(Buffer.concat(retrieved)).toEqual(bytes)
  expect(runtime.store.listReceiptAgentCollaborations(ticketId, 'owner')).toEqual([{
    peerId: 'peer', ...identity, state: 'completed',
  }])
})

it.each([
  { peerIds: ['owner'], expected: /invalid or duplicate Agent collaboration peer id/ },
  { peerIds: ['peer-one', 'peer-two'], expected: /secrets must be unique per peer/ },
])('closes SQLite when delegation initialization rejects $peerIds', ({ peerIds, expected }) => {
  const home = createHome()
  const endpoint = 'http://127.0.0.1:9174/a2a'
  fs.writeFileSync(path.join(home, 'agent-peers.json'), JSON.stringify({ peers: peerIds.map(id => ({
    id, url: endpoint, outboundSecretEnv: 'COLLAB_TEST_AUTH',
  })) }))
  fs.writeFileSync(path.join(home, 'agent-delegations.json'), JSON.stringify({ grants: peerIds.map(peerId => ({
    ticketId: 'exact-ticket', peerId, expectedEndpoint: endpoint,
    objective: 'Compare public documents', allowedProfiles: [{ harness: 'codex', model: 'analysis' }],
  })) }))

  const close = vi.spyOn(Store.prototype, 'close')
  try {
    expect(() => Runtime.create({
      home, instanceId: 'owner', model: new MockModel(), env: { ...process.env, COLLAB_TEST_AUTH: SIGNING },
    })).toThrow(expected)
    expect(close).toHaveBeenCalledTimes(1)
    expect((close.mock.contexts[0] as Store | undefined)?.isOpen).toBe(false)
  } finally {
    close.mockRestore()
  }
})
