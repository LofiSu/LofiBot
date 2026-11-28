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
  const hostRuntime = freshRuntime({ instanceId: HOST })
  const workerRuntime = freshRuntime({ instanceId: WORKER })
  runtimes.push(hostRuntime, workerRuntime)
  const hostPeers = [
    { id: WORKER, url: workerEndpoint.url, outboundSecret: TO_WORKER, inboundSecret: TO_HOST, allowGenericA2A: true },
    { id: OTHER, inboundSecret: TO_HOST_OTHER },
  ]
  const host = hostRuntime.agentCollaboration(hostPeers)
  const worker = workerRuntime.agentCollaboration([
    { id: HOST, url: hostEndpoint.url, inboundSecret: TO_WORKER, outboundSecret: TO_HOST, acceptTaskMessages: true },
  ])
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
  expect(host.listAttempts()).toMatchObject([{ eventCount: 2, lastEvent: needsInput }])

  await shutdown(hostRuntime)
  const restarted = freshRuntime({ home: hostRuntime.home, instanceId: HOST })
  runtimes.push(restarted)
  const reopened = restarted.agentCollaboration(hostPeers)
  hostEndpoint.holder.handler = reopened.handler
  expect(reopened.listAttempts()).toMatchObject([{ eventCount: 2, lastEvent: needsInput }])
  const completed = { ...progress, kind: 'completed' as const, messageId: 'completed-1', message: 'Summary prepared' }
  expect((await worker.sendEvent(HOST, completed)).status).toBe('delivered')
  expect((await workerTransport.send({ from: WORKER, to: HOST, body: { ...wire, messageId: 'late' } })).status).toBe('failed')
  expect(reopened.listAttempts()).toMatchObject([{ eventCount: 3, lastEvent: completed }])
  expect((await reopened.submit(WORKER, { ...task, generation: 2, messageId: 'task-2' })).status).toBe('delivered')
  expect((await workerTransport.send({ from: WORKER, to: HOST, body: { ...wire, ...completed } })).status).toBe('failed')
  expect(reopened.listAttempts()).toMatchObject([{ eventCount: 0, generation: 2 }])

  const received: unknown[] = []
  restarted.a2aRouter.register('generic', envelope => { received.push(envelope.body) })
  expect((await workerTransport.send({ from: WORKER, to: 'generic', body: { text: 'legacy message' } })).status).toBe('delivered')
  expect(received).toEqual([{ text: 'legacy message' }])
})

it('rejects a secret shared by two peer identities, including across directions', () => {
  const host = freshRuntime({ instanceId: HOST })
  runtimes.push(host)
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
  const hostRuntime = freshRuntime({ instanceId: HOST })
  const neighborRuntime = freshRuntime({ instanceId: NEIGHBOR, home: hostRuntime.home })
  const workerRuntime = freshRuntime({ instanceId: WORKER })
  runtimes.push(hostRuntime, neighborRuntime, workerRuntime)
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
