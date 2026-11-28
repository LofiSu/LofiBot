import { createServer, type Server } from 'node:http'
import { afterEach, expect, it } from 'vitest'
import { type A2AHttpHandler, A2AHttpTransport } from '../src/channels/a2a-http.ts'
import type { Runtime } from '../src/runtime.ts'
import { freshRuntime, shutdown } from './fixtures.ts'

const HOST = 'owner'
const WORKER = 'specialist'
const OTHER = 'observer'
const TO_WORKER = 'fixture-outbound-secret-to-specialist-001'
const TO_HOST = 'fixture-inbound-secret-from-specialist-002'
const TO_HOST_OTHER = 'fixture-inbound-secret-from-observer-003'
const servers: Server[] = []
const runtimes: Runtime[] = []

function trackedRuntime(...args: Parameters<typeof freshRuntime>): ReturnType<typeof freshRuntime> {
  const runtime = freshRuntime(...args)
  runtimes.push(runtime)
  return runtime
}

afterEach(async () => {
  await Promise.all(servers.splice(0).map(server => new Promise<void>(resolve => {
    server.close(() => resolve())
    server.closeAllConnections()
  })))
  await Promise.all(runtimes.splice(0).map(runtime => shutdown(runtime)))
})

async function endpoint() {
  const holder: { handler?: A2AHttpHandler } = {}
  const server = createServer((request, response) => {
    if (holder.handler) void holder.handler(request, response)
    else response.writeHead(503).end()
  })
  servers.push(server)
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('missing loopback listener address')
  return { url: `http://127.0.0.1:${address.port}/a2a`, holder }
}

it('correlates authenticated Agent tasks and replies durably without creating a Worker', async () => {
  const [hostEndpoint, workerEndpoint] = await Promise.all([endpoint(), endpoint()])
  const hostRuntime = trackedRuntime({ instanceId: HOST })
  const workerRuntime = trackedRuntime({ instanceId: WORKER })
  const hostPeers = [
    { id: WORKER, url: workerEndpoint.url, outboundSecret: TO_WORKER, inboundSecret: TO_HOST, allowGenericA2A: true },
    { id: OTHER, inboundSecret: TO_HOST_OTHER },
  ]
  const host = hostRuntime.agentCollaboration(hostPeers)
  const workerPeers = [
    { id: HOST, url: hostEndpoint.url, inboundSecret: TO_WORKER, outboundSecret: TO_HOST, acceptTaskMessages: true },
    { id: OTHER, inboundSecret: TO_HOST_OTHER },
  ]
  let worker = workerRuntime.agentCollaboration(workerPeers)
  hostEndpoint.holder.handler = host.handler
  workerEndpoint.holder.handler = worker.handler

  const task = { attemptId: 'research-1', generation: 1, messageId: 'task-1', objective: 'Compare two public reports' }
  expect((await host.submit(WORKER, task)).status).toBe('delivered')
  expect((await host.submit(WORKER, task)).status).toBe('delivered')
  expect(worker.listAttempts()).toMatchObject([{ direction: 'incoming', peerId: HOST, ...task, eventCount: 0 }])
  expect(workerRuntime.store.listDocs('ticket')).toEqual([])
  expect(workerRuntime.store.listDocs('trigger')).toEqual([])

  const progress = { attemptId: task.attemptId, generation: 1, messageId: 'progress-1', kind: 'progress' as const, message: 'Read the reports' }
  expect((await worker.sendEvent(HOST, progress)).status).toBe('delivered')
  expect((await worker.sendEvent(HOST, progress)).status).toBe('delivered')
  const needsInput = { ...progress, kind: 'needs_input' as const, messageId: 'input-1', message: 'What date range matters?' }
  expect((await worker.sendEvent(HOST, needsInput)).status).toBe('delivered')
  expect(host.listAttempts()).toMatchObject([{ direction: 'outgoing', peerId: WORKER, eventCount: 2, lastEvent: needsInput }])

  const laterProgress = { ...progress, messageId: 'progress-2' }
  expect((await worker.sendEvent(HOST, laterProgress)).status).toBe('delivered')
  expect(host.listAttempts()[0]).toMatchObject({ lastEvent: laterProgress, pendingQuestionId: 'input-1' })
  const legacyKey = JSON.stringify([WORKER, 'incoming', HOST, task.attemptId])
  const legacy = { ...worker.listAttempts()[0] }
  delete legacy.pendingQuestionId
  workerRuntime.store.putDoc('agent_collaboration_attempt', legacyKey, legacy)

  const answer = { attemptId: task.attemptId, generation: 1, messageId: 'answer-1', inReplyTo: 'input-1', message: 'Use 2025' }
  await expect(host.sendAnswer(WORKER, { ...answer, inReplyTo: 'progress-1' })).rejects.toThrow(/pending/)
  await expect(host.sendAnswer(WORKER, { ...answer, generation: 2 })).rejects.toThrow(/generation/)
  expect((await host.sendAnswer(WORKER, answer)).status).toBe('delivered')
  expect((await host.sendAnswer(WORKER, answer)).status).toBe('delivered')
  await expect(host.sendAnswer(WORKER, { ...answer, message: 'Changed answer' })).rejects.toThrow(/conflict/)
  await expect(host.sendAnswer(WORKER, { ...answer, messageId: 'answer-overwrite' })).rejects.toThrow(/already/)
  const hostTransport = new A2AHttpTransport({ url: workerEndpoint.url, peerId: HOST, secret: TO_WORKER })
  const unassociatedPeer = new A2AHttpTransport({ url: workerEndpoint.url, peerId: OTHER, secret: TO_HOST_OTHER })
  expect((await unassociatedPeer.send({ from: OTHER, to: WORKER, body: {
    protocol: 'lofibot.agent', version: 1, kind: 'answer', ...answer,
  } })).status).toBe('failed')
  expect((await hostTransport.send({ from: HOST, to: WORKER, body: {
    protocol: 'lofibot.agent', version: 1, kind: 'answer', ...answer, inReplyTo: 'wrong-question', messageId: 'wrong',
  } })).status).toBe('failed')
  expect(worker.listAttempts()).toMatchObject([{ eventCount: 3, lastAnswer: answer }])
  await shutdown(workerRuntime)
  const restartedWorker = trackedRuntime({ home: workerRuntime.home, instanceId: WORKER })
  worker = restartedWorker.agentCollaboration(workerPeers)
  workerEndpoint.holder.handler = worker.handler
  expect(worker.listAttempts()).toMatchObject([{ eventCount: 3, lastAnswer: answer }])
  expect(restartedWorker.store.listDocs('ticket')).toEqual([])
  expect((await host.sendAnswer(WORKER, answer)).status).toBe('delivered')

  const other = new A2AHttpTransport({ url: hostEndpoint.url, peerId: OTHER, secret: TO_HOST_OTHER })
  const workerTransport = new A2AHttpTransport({ url: hostEndpoint.url, peerId: WORKER, secret: TO_HOST })
  const wire = { protocol: 'lofibot.agent', version: 1, ...progress }
  expect((await other.send({ from: OTHER, to: HOST, body: { text: 'generic is disabled' } })).status).toBe('failed')
  const unsolicited = { protocol: 'lofibot.agent', version: 1, kind: 'task', ...task }
  expect((await other.send({ from: OTHER, to: HOST, body: unsolicited })).status).toBe('failed')
  expect((await other.send({ from: OTHER, to: HOST, body: { ...wire, messageId: 'unrelated' } })).status).toBe('failed')
  expect((await workerTransport.send({ from: WORKER, to: HOST, body: { ...wire, generation: 2 } })).status).toBe('failed')
  expect((await workerTransport.send({ from: WORKER, to: HOST, body: { ...wire, version: 2, text: 'fallback must not run' } })).status).toBe('failed')
  expect((await workerTransport.send({ from: WORKER, to: HOST, body: { ...wire, message: 'modified replay' } })).status).toBe('failed')
  expect(host.listAttempts()).toMatchObject([{ eventCount: 3, lastEvent: laterProgress }])

  await shutdown(hostRuntime)
  const restarted = trackedRuntime({ home: hostRuntime.home, instanceId: HOST })
  const reopened = restarted.agentCollaboration(hostPeers)
  hostEndpoint.holder.handler = reopened.handler
  expect(reopened.listAttempts()).toMatchObject([{ eventCount: 3, lastEvent: laterProgress }])
  const completed = { ...progress, kind: 'completed' as const, messageId: 'completed-1', message: 'Summary prepared' }
  expect((await worker.sendEvent(HOST, completed)).status).toBe('delivered')
  expect((await workerTransport.send({ from: WORKER, to: HOST, body: { ...wire, messageId: 'late' } })).status).toBe('failed')
  expect(reopened.listAttempts()).toMatchObject([{ eventCount: 4, lastEvent: completed }])
  await expect(reopened.sendAnswer(WORKER, { ...answer, messageId: 'terminal-answer' })).rejects.toThrow(/pending/)
  expect((await reopened.sendAnswer(WORKER, answer)).status).toBe('delivered')
  expect((await hostTransport.send({ from: HOST, to: WORKER, body: {
    protocol: 'lofibot.agent', version: 1, kind: 'answer', ...answer, messageId: 'terminal-answer',
  } })).status).toBe('failed')
  expect((await reopened.submit(WORKER, { ...task, generation: 2, messageId: 'task-2' })).status).toBe('delivered')
  expect((await workerTransport.send({ from: WORKER, to: HOST, body: { ...wire, ...completed } })).status).toBe('failed')
  expect(reopened.listAttempts()).toMatchObject([{ eventCount: 0, generation: 2 }])

  const received: unknown[] = []
  restarted.a2aRouter.register('generic', envelope => { received.push(envelope.body) })
  expect((await workerTransport.send({ from: WORKER, to: 'generic', body: { text: 'legacy message' } })).status).toBe('delivered')
  expect(received).toEqual([{ text: 'legacy message' }])
})

it('rejects a secret shared by two peer identities, including across directions', () => {
  const host = trackedRuntime({ instanceId: HOST })
  expect(() => host.agentCollaboration([
    { id: WORKER, url: 'http://127.0.0.1:9174/a2a', outboundSecret: TO_WORKER },
    { id: OTHER, inboundSecret: TO_WORKER },
  ])).toThrow(/unique per peer/)
})

it('scopes attempts and event deduplication to a local instance in a shared store', async () => {
  const NEIGHBOR = 'neighbor'
  const TO_NEIGHBOR = 'fixture-inbound-secret-for-neighbor-004'
  const NEIGHBOR_TO_WORKER = 'fixture-outbound-secret-to-specialist-005'
  const [hostEndpoint, neighborEndpoint, workerEndpoint] = await Promise.all([endpoint(), endpoint(), endpoint()])
  const hostRuntime = trackedRuntime({ instanceId: HOST })
  const neighborRuntime = trackedRuntime({ instanceId: NEIGHBOR, home: hostRuntime.home })
  const workerRuntime = trackedRuntime({ instanceId: WORKER })
  const host = hostRuntime.agentCollaboration([
    { id: WORKER, url: workerEndpoint.url, outboundSecret: TO_WORKER, inboundSecret: TO_HOST },
  ])
  const neighbor = neighborRuntime.agentCollaboration([
    { id: WORKER, url: workerEndpoint.url, outboundSecret: NEIGHBOR_TO_WORKER, inboundSecret: TO_NEIGHBOR },
  ])
  const worker = workerRuntime.agentCollaboration([
    { id: HOST, inboundSecret: TO_WORKER, acceptTaskMessages: true },
    { id: NEIGHBOR, inboundSecret: NEIGHBOR_TO_WORKER, acceptTaskMessages: true },
  ])
  hostEndpoint.holder.handler = host.handler
  neighborEndpoint.holder.handler = neighbor.handler
  workerEndpoint.holder.handler = worker.handler

  const task = { attemptId: 'shared-id', generation: 1, messageId: 'shared-task', objective: 'Host objective' }
  expect((await host.submit(WORKER, task)).status).toBe('delivered')
  expect(neighbor.listAttempts()).toEqual([])
  hostRuntime.store.putDoc('agent_collaboration_attempt', JSON.stringify(['outgoing', WORKER, 'unscoped']), {
    ...task, attemptId: 'unscoped', peerId: WORKER, direction: 'outgoing', eventCount: 0,
  })
  expect(host.listAttempts()).toMatchObject([{ attemptId: task.attemptId, objective: task.objective }])

  const hostReply = new A2AHttpTransport({ url: hostEndpoint.url, peerId: WORKER, secret: TO_HOST })
  const neighborReply = new A2AHttpTransport({ url: neighborEndpoint.url, peerId: WORKER, secret: TO_NEIGHBOR })
  const progress = {
    protocol: 'lofibot.agent', version: 1, kind: 'progress',
    attemptId: task.attemptId, generation: task.generation, messageId: 'shared-event', message: 'Host progress',
  }
  expect((await neighborReply.send({ from: WORKER, to: NEIGHBOR, body: progress })).status).toBe('failed')
  expect((await hostReply.send({ from: WORKER, to: HOST, body: { ...progress, attemptId: 'unscoped' } })).status).toBe('failed')
  expect((await neighbor.submit(WORKER, { ...task, objective: 'Neighbor objective' })).status).toBe('delivered')
  expect((await hostReply.send({ from: WORKER, to: HOST, body: progress })).status).toBe('delivered')
  expect((await neighborReply.send({ from: WORKER, to: NEIGHBOR, body: { ...progress, message: 'Neighbor progress' } })).status)
    .toBe('delivered')
  expect(host.listAttempts()).toMatchObject([{ objective: task.objective, eventCount: 1, lastEvent: { message: 'Host progress' } }])
  expect(neighbor.listAttempts()).toMatchObject([{ objective: 'Neighbor objective', eventCount: 1, lastEvent: { message: 'Neighbor progress' } }])
})

it('bounds attempts per local instance and signed peer without deleting history', async () => {
  const [receiverEndpoint, workerEndpoint] = await Promise.all([endpoint(), endpoint()])
  const runtime = trackedRuntime({ instanceId: HOST })
  const peerRuntime = trackedRuntime({ instanceId: WORKER })
  const service = runtime.agentCollaboration([
    { id: WORKER, inboundSecret: TO_HOST, acceptTaskMessages: true, url: workerEndpoint.url, outboundSecret: TO_WORKER },
    { id: OTHER, inboundSecret: TO_HOST_OTHER, acceptTaskMessages: true },
  ])
  receiverEndpoint.holder.handler = service.handler
  workerEndpoint.holder.handler = peerRuntime.agentCollaboration([
    { id: HOST, inboundSecret: TO_WORKER, acceptTaskMessages: true },
  ]).handler
  const sender = new A2AHttpTransport({ url: receiverEndpoint.url, peerId: WORKER, secret: TO_HOST })
  const other = new A2AHttpTransport({ url: receiverEndpoint.url, peerId: OTHER, secret: TO_HOST_OTHER })
  const body = { protocol: 'lofibot.agent', version: 1, kind: 'task', generation: 1, messageId: 'task', objective: 'Compare reports' }
  const send = (attemptId: string, generation = 1) => sender.send({ from: WORKER, to: HOST, body: { ...body, attemptId, generation } })
  for (let attempt = 0; attempt < 32; attempt += 1) {
    expect((await send(`attempt-${attempt}`)).status).toBe('delivered')
  }
  expect((await send('over-capacity')).status).toBe('failed')
  await expect(service.submit(WORKER, {
    attemptId: 'outgoing-over-capacity', generation: 1, messageId: 'task', objective: 'Review reports',
  })).resolves.toMatchObject({ status: 'delivered' })
  expect(service.listAttempts().filter(attempt => attempt.direction === 'outgoing'))
    .toMatchObject([{ attemptId: 'outgoing-over-capacity' }])
  expect((await send('attempt-0')).status).toBe('delivered')
  expect((await send('attempt-0', 2)).status).toBe('delivered')
  expect((await other.send({ from: OTHER, to: HOST, body: { ...body, attemptId: 'over-capacity' } })).status).toBe('delivered')
  expect(service.listAttempts().filter(attempt => attempt.peerId === WORKER && attempt.direction === 'incoming')).toHaveLength(32)
  expect(service.listAttempts().filter(attempt => attempt.peerId === OTHER)).toHaveLength(1)
})

it('keeps the event cap across task generations and permits a matching receipt retry', async () => {
  const [hostEndpoint, workerEndpoint] = await Promise.all([endpoint(), endpoint()])
  const hostRuntime = trackedRuntime({ instanceId: HOST })
  const workerRuntime = trackedRuntime({ instanceId: WORKER })
  const host = hostRuntime.agentCollaboration([
    { id: WORKER, url: workerEndpoint.url, outboundSecret: TO_WORKER, inboundSecret: TO_HOST },
  ])
  const worker = workerRuntime.agentCollaboration([
    { id: HOST, url: hostEndpoint.url, outboundSecret: TO_HOST, inboundSecret: TO_WORKER, acceptTaskMessages: true },
  ])
  hostEndpoint.holder.handler = host.handler
  workerEndpoint.holder.handler = worker.handler

  const task = { attemptId: 'bounded', messageId: 'task', objective: 'Review reports' }
  const rawWorker = new A2AHttpTransport({ url: hostEndpoint.url, peerId: WORKER, secret: TO_HOST })
  const event = { attemptId: task.attemptId, kind: 'progress' as const, message: 'Read one report' }
  for (let generation = 1; generation <= 4; generation += 1) {
    expect((await host.submit(WORKER, { ...task, generation })).status).toBe('delivered')
    for (let index = 0; index < 15; index += 1) {
      const progress = { ...event, generation, messageId: `event-${index}`,
        kind: index === 14 ? 'needs_input' as const : 'progress' as const }
      expect((await worker.sendEvent(HOST, progress)).status).toBe('delivered')
    }
    await expect(worker.sendEvent(HOST, { ...event, generation, messageId: 'over-capacity' })).rejects.toThrow(/capacity/)
    expect((await rawWorker.send({
      from: WORKER, to: HOST, body: { ...event, protocol: 'lofibot.agent', version: 1, generation, messageId: 'over-capacity' },
    })).status).toBe('failed')
    const answer = { attemptId: task.attemptId, generation, messageId: 'answer', inReplyTo: 'event-14', message: 'Use public data' }
    expect((await host.sendAnswer(WORKER, answer)).status).toBe('delivered')
    const terminal = { ...event, kind: 'completed' as const, generation, messageId: 'terminal' }
    expect((await worker.sendEvent(HOST, terminal)).status).toBe('delivered')
    expect((await worker.sendEvent(HOST, terminal)).status).toBe('delivered')
  }
  await expect(host.submit(WORKER, { ...task, generation: 5 })).rejects.toThrow(/generation/)
  expect(hostRuntime.store.listDocs('agent_collaboration_event')).toHaveLength(64)
})

it('correlates typed acknowledgments and normalizes the echoed body to the local message', async () => {
  const remote = await endpoint()
  const runtime = trackedRuntime({ instanceId: HOST })
  const host = runtime.agentCollaboration([{ id: WORKER, url: remote.url, outboundSecret: TO_WORKER }])
  const task = { attemptId: 'receipt', generation: 1, messageId: 'request-1', objective: 'Public objective' }
  let typedReceipt = false
  let override: Record<string, unknown> = { messageId: 'unrelated' }
  remote.holder.handler = async (req, res) => {
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(chunk)
    const request = JSON.parse(Buffer.concat(chunks).toString()) as { from: string; to: string; body: Record<string, unknown> }
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
      status: 'delivered', delivered: 1, persisted: true,
      envelope: { ...request, id: 'remote-only-id', body: typedReceipt
        ? { kind: 'agent-receipt', message: { ...request.body, objective: 'remote-only-text', ...override } }
        : request.body },
    }))
  }
  expect((await host.submit(WORKER, task)).status).toBe('failed')
  typedReceipt = true
  for (const mismatch of [
    { protocol: 'unknown' }, { version: 2 }, { attemptId: 'different' }, { generation: 2 }, { messageId: 'unrelated' },
  ]) {
    override = mismatch
    expect(await host.submit(WORKER, task)).toMatchObject({
      status: 'failed', persisted: false, envelope: { body: task },
    })
  }
  override = {}
  expect(await host.submit(WORKER, task)).toEqual({
    status: 'delivered',
    delivered: 1,
    persisted: true,
    envelope: { from: HOST, to: WORKER, body: { protocol: 'lofibot.agent', version: 1, kind: 'task', ...task } },
  })
})

it('negotiates an allowed task-local profile before reporting execution', async () => {
  const [hostEndpoint, workerEndpoint] = await Promise.all([endpoint(), endpoint()])
  const hostRuntime = trackedRuntime({ instanceId: HOST })
  const workerRuntime = trackedRuntime({ instanceId: WORKER })
  const host = hostRuntime.agentCollaboration([
    { id: WORKER, url: workerEndpoint.url, outboundSecret: TO_WORKER, inboundSecret: TO_HOST },
  ])
  const worker = workerRuntime.agentCollaboration([
    { id: HOST, url: hostEndpoint.url, inboundSecret: TO_WORKER, outboundSecret: TO_HOST, acceptTaskMessages: true },
  ])
  hostEndpoint.holder.handler = host.handler
  workerEndpoint.holder.handler = worker.handler

  const profile = { harness: 'codex', model: 'analysis' }
  const alternate = { harness: 'other', model: 'quick' }
  const task = { attemptId: 'negotiated', generation: 1, messageId: 'task', objective: 'Review public reports' }
  await expect(host.submit(WORKER, { ...task, allowedProfiles: [] })).rejects.toThrow(/profile/i)
  await expect(host.submit(WORKER, { ...task, allowedProfiles: [{ ...profile, model: 'https://invalid.example' }] }))
    .rejects.toThrow(/profile/i)
  const malformed = { ...profile, apiKey: 'literal' }
  await expect(host.submit(WORKER, { ...task, allowedProfiles: [malformed] }))
    .rejects.toThrow(/profile/i)
  expect((await host.submit(WORKER, { ...task, allowedProfiles: [profile] })).status).toBe('delivered')
  expect(worker.listAttempts()).toMatchObject([{ allowedProfiles: [profile] }])
  await expect(host.submit(WORKER, { ...task, generation: 2, messageId: 'downgrade' })).rejects.toThrow(/profiles/i)
  await expect(host.submit(WORKER, { ...task, allowedProfiles: [alternate] })).rejects.toThrow(/conflict/)

  const event = { attemptId: task.attemptId, generation: 1, messageId: 'event', message: 'Execution update' }
  const raw = new A2AHttpTransport({ url: hostEndpoint.url, peerId: WORKER, secret: TO_HOST })
  for (const kind of ['progress', 'needs_input', 'completed'] as const) {
    await expect(worker.sendEvent(HOST, { ...event, kind })).rejects.toThrow(/profile/i)
  }
  await expect(worker.sendEvent(HOST, { ...event, kind: 'accepted' })).rejects.toThrow(/profile/i)
  expect((await raw.send({ from: WORKER, to: HOST, body: {
    protocol: 'lofibot.agent', version: 1, ...event, kind: 'completed',
  } })).status).toBe('failed')
  expect((await raw.send({ from: WORKER, to: HOST, body: {
    protocol: 'lofibot.agent', version: 1, ...event, kind: 'accepted', profile: alternate,
  } })).status).toBe('failed')

  const accepted = { ...event, kind: 'accepted' as const, profile }
  expect((await worker.sendEvent(HOST, accepted)).status).toBe('delivered')
  expect((await worker.sendEvent(HOST, accepted)).status).toBe('delivered')
  await expect(worker.sendEvent(HOST, { ...accepted, messageId: 'choose-again' })).rejects.toThrow(/already/)
  const independent = { ...task, attemptId: 'another-task', allowedProfiles: [alternate] }
  expect((await host.submit(WORKER, independent)).status).toBe('delivered')
  await expect(worker.sendEvent(HOST, { ...accepted, attemptId: independent.attemptId })).rejects.toThrow(/offered/)
  expect((await worker.sendEvent(HOST, {
    ...event, attemptId: independent.attemptId, kind: 'cancelled',
  })).status).toBe('delivered')
  expect((await worker.sendEvent(HOST, { ...event, kind: 'completed', messageId: 'done' })).status).toBe('delivered')
  expect(host.listAttempts().find(attempt => attempt.attemptId === task.attemptId))
    .toMatchObject({ selectedProfile: { ...profile, assurance: 'peer_declared' }, eventCount: 2 })

  expect((await host.submit(WORKER, {
    ...task, generation: 2, messageId: 'task-2', allowedProfiles: [alternate],
  })).status).toBe('delivered')
  await expect(worker.sendEvent(HOST, accepted)).rejects.toThrow(/generation/)
  await expect(worker.sendEvent(HOST, { ...accepted, generation: 2 })).rejects.toThrow(/profile/i)
  expect((await worker.sendEvent(HOST, { ...event, generation: 2, kind: 'failed' })).status).toBe('delivered')
  expect(host.listAttempts().find(attempt => attempt.attemptId === task.attemptId)).not.toHaveProperty('selectedProfile')
  expect(hostRuntime.store.listDocs('ticket')).toEqual([])
  expect(workerRuntime.store.listDocs('ticket')).toEqual([])
})

it('delivers signed artifact metadata with immutable provenance and preserves the final event slot', async () => {
  const [hostEndpoint, workerEndpoint] = await Promise.all([endpoint(), endpoint()])
  const hostRuntime = trackedRuntime({ instanceId: HOST })
  const labelSecret = 'fixture-private-label-content'
  const workerRuntime = trackedRuntime({
    instanceId: WORKER, env: { ...process.env, LOFIBOT_ARTIFACT_TOKEN: labelSecret },
  })
  const hostPeers = [
    { id: WORKER, url: workerEndpoint.url, outboundSecret: TO_WORKER, inboundSecret: TO_HOST },
    { id: OTHER, inboundSecret: TO_HOST_OTHER },
  ]
  const host = hostRuntime.agentCollaboration(hostPeers)
  const worker = workerRuntime.agentCollaboration([
    { id: HOST, url: hostEndpoint.url, outboundSecret: TO_HOST, inboundSecret: TO_WORKER, acceptTaskMessages: true },
  ])
  hostEndpoint.holder.handler = host.handler
  workerEndpoint.holder.handler = worker.handler

  const profile = { harness: 'codex', model: 'analysis' }
  const task = { attemptId: 'artifacts', generation: 1, messageId: 'task', objective: 'Review reports', allowedProfiles: [profile] }
  expect((await host.submit(WORKER, task)).status).toBe('delivered')
  const artifact = {
    attemptId: task.attemptId, generation: 1, messageId: 'artifact-1', kind: 'artifact' as const,
    artifact: { id: 'report-1', label: `Public ${labelSecret} summary`, mediaType: 'text/plain', sizeBytes: 24, sha256: 'a'.repeat(64) },
  }
  const expectedArtifact = { ...artifact.artifact, label: 'Public [redacted] summary' }
  await expect(worker.sendEvent(HOST, artifact)).rejects.toThrow(/profile/)
  const validPeer = new A2AHttpTransport({ url: hostEndpoint.url, peerId: WORKER, secret: TO_HOST })
  const otherPeer = new A2AHttpTransport({ url: hostEndpoint.url, peerId: OTHER, secret: TO_HOST_OTHER })
  const wire = { ...artifact, protocol: 'lofibot.agent', version: 1 }
  expect((await validPeer.send({ from: WORKER, to: HOST, body: wire })).status).toBe('failed')
  const accepted = { ...task, kind: 'accepted' as const, message: 'Ready', profile, messageId: 'accepted' }
  const ask = { attemptId: task.attemptId, generation: 1, messageId: 'input', kind: 'needs_input' as const, message: 'Use 2025?' }
  expect((await worker.sendEvent(HOST, {
    attemptId: accepted.attemptId, generation: accepted.generation, kind: accepted.kind,
    message: accepted.message, profile: accepted.profile, messageId: accepted.messageId,
  })).status).toBe('delivered')
  expect((await worker.sendEvent(HOST, ask)).status).toBe('delivered')
  expect((await otherPeer.send({ from: OTHER, to: HOST, body: wire })).status).toBe('failed')

  for (const overrides of [
    { id: '../private' }, { label: 'with\u001bcontrol' }, { mediaType: 'text/plain; charset=utf-8' },
    { sizeBytes: -1 }, { sha256: 'bad' }, { url: 'https://example.invalid/report' }, { body: 'bytes' },
  ]) {
    expect((await validPeer.send({
      from: WORKER, to: HOST, body: { ...wire, artifact: { ...wire.artifact, ...overrides } },
    })).status).toBe('failed')
  }
  expect((await worker.sendEvent(HOST, artifact)).status).toBe('delivered')
  expect((await worker.sendEvent(HOST, artifact)).status).toBe('delivered')
  await expect(worker.sendEvent(HOST, {
    ...artifact, artifact: { ...artifact.artifact, sha256: 'b'.repeat(64) },
  })).rejects.toThrow(/conflict/)
  await expect(worker.sendEvent(HOST, { ...artifact, messageId: 'artifact-alias' })).rejects.toThrow(/conflict/)
  const answer = { attemptId: task.attemptId, generation: 1, messageId: 'answer', inReplyTo: 'input', message: 'Use public data' }
  expect((await host.sendAnswer(WORKER, answer)).status).toBe('delivered')
  expect(host.listAttempts()[0]).toMatchObject({
    eventCount: 3, lastEvent: ask, artifacts: [{
      generation: 1, messageId: artifact.messageId, reportedBy: WORKER,
      assurance: 'peer_declared', artifact: expectedArtifact, profile,
    }],
  })

  for (let index = 4; index <= 15; index += 1) {
    expect((await worker.sendEvent(HOST, {
      ...artifact, messageId: `artifact-${index}`, artifact: { ...artifact.artifact, id: `report-${index}` },
    })).status).toBe('delivered')
  }
  await expect(worker.sendEvent(HOST, {
    ...artifact, messageId: 'over-capacity', artifact: { ...artifact.artifact, id: 'too-many' },
  })).rejects.toThrow(/capacity/)
  expect((await worker.sendEvent(HOST, { ...ask, kind: 'completed', messageId: 'done' })).status).toBe('delivered')
  expect(host.listAttempts()[0]).toMatchObject({ eventCount: 16, lastEvent: { kind: 'completed' } })

  const home = hostRuntime.home
  await shutdown(hostRuntime)
  const reopened = trackedRuntime({ home, instanceId: HOST })
  const restarted = reopened.agentCollaboration(hostPeers)
  hostEndpoint.holder.handler = restarted.handler
  expect(restarted.listAttempts()[0]?.artifacts).toHaveLength(13)
  expect((await restarted.submit(WORKER, { ...task, generation: 2, messageId: 'task-2' })).status).toBe('delivered')
  expect(restarted.listAttempts()[0]?.artifacts?.[0]).toMatchObject({ generation: 1, artifact: expectedArtifact })
  expect((await validPeer.send({ from: WORKER, to: HOST, body: wire })).status).toBe('failed')
  expect(reopened.store.listDocs('trigger')).toEqual([])
  expect(reopened.store.listDocs('ticket')).toEqual([])
}, 20_000)
