import fs from 'node:fs'
import { createServer } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { AgentCollaboration } from '../src/channels/agent-collaboration.ts'
import { A2ARouter } from '../src/channels/a2a.ts'
import { MockModel, type CompletionRequest } from '../src/harness/model.ts'
import { Runtime } from '../src/runtime.ts'
import type { Ticket, Trigger } from '../src/shared/types.ts'
import { Store } from '../src/store/sqlite.ts'

const SIGNING = 'public-delegation-test-key-0000000001'
const cleanups: Array<() => void | Promise<void>> = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

function createHome(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lofibot-main-delegation-'))
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

class DelegationModel extends MockModel {
  sawTool = false
  results: string[] = []
  private requestNumber = 0

  override async complete(request: CompletionRequest) {
    this.sawTool = request.tools.some(tool => tool.name === 'delegate_public_task')
    if (!this.sawTool) return { text: 'No configured delegation' }
    const events = request.messages.filter(message => message.role === 'tool')
    this.results = events.map(message => message.content)
    if (request.messages.at(-1)?.role === 'tool') return { text: 'Done' }
    const id = ++this.requestNumber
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
})

it('sends only the fixed owner-approved public objective from an exact Main Agent Ticket turn', async () => {
  const home = createHome()
  const peerStore = new Store(createHome())
  cleanups.push(() => peerStore.close())
  const peer = new AgentCollaboration(peerStore, 'peer', new A2ARouter(), [
    { id: 'owner', inboundSecret: SIGNING, acceptTaskMessages: true },
  ], text => text)
  let runtime: Runtime
  const linksBeforeRequests: unknown[][] = []
  const server = createServer((req, res) => {
    linksBeforeRequests.push(runtime.store.listDocs('agent_collaboration_ticket'))
    void peer.handler(req, res)
  })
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
  const taskId = 'ticket_public'
  const profile = { harness: 'codex', model: 'analysis' }
  const endpoint = `http://127.0.0.1:${address.port}/a2a`
  const writePeer = (url: string): void => {
    fs.writeFileSync(path.join(home, 'agent-peers.json'), JSON.stringify({ peers: [{
      id: 'peer', url, outboundSecretEnv: 'COLLAB_TEST_AUTH',
    }] }))
  }
  writePeer(endpoint)
  fs.writeFileSync(path.join(home, 'agent-delegations.json'), JSON.stringify({ grants: [{
    ticketId: taskId, peerId: 'peer', expectedEndpoint: endpoint,
    objective: `Compare public reports ${SIGNING}`, allowedProfiles: [profile],
  }] }))
  const model = new DelegationModel()
  const opts = { home, instanceId: 'owner', model, env: { ...process.env, COLLAB_TEST_AUTH: SIGNING } }
  const otherEndpoint = `http://localhost:${address.port}/a2a`
  writePeer(otherEndpoint)
  expect(() => Runtime.create(opts)).toThrow(/expected endpoint/)
  writePeer(endpoint)
  runtime = Runtime.create(opts)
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
  await runtime.harness.conversationTurn(ticket, trigger)
  expect(model.results.join('\n')).toMatch(/only the configured peer ID/)
  expect(model.results.join('\n')).toMatch(/no owner-approved public Agent grant/)
  expect(peer.listAttempts()).toMatchObject([{
    objective: 'Compare public reports [redacted]', allowedProfiles: [profile], generation: 1,
  }])
  expect(JSON.stringify(peer.listAttempts())).not.toMatch(/private|ticket_public|public-delegation-test-key/i)
  const [link] = runtime.store.listDocs<{ ticketId: string; attemptId: string }>('agent_collaboration_ticket')
  expect(link).toMatchObject({ ticketId: ticket.id, attemptId: peer.listAttempts()[0]?.attemptId })
  expect(linksBeforeRequests).toEqual([[link]])
  writePeer(otherEndpoint)
  await runtime.harness.conversationTurn(ticket, trigger)
  expect(model.results.at(-1)).toMatch(/expected endpoint/)
  expect(linksBeforeRequests).toEqual([[link]])
  writePeer(endpoint)
  fs.rmSync(path.join(home, 'agent-delegations.json'))
  await runtime.harness.conversationTurn(ticket, trigger)
  expect(model.results.at(-1)).toMatch(/grant or destination changed/)
  expect(linksBeforeRequests).toEqual([[link]])
  expect(peerStore.listDocs('ticket')).toEqual([])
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
