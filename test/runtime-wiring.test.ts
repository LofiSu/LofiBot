import { afterEach, describe, expect, it, vi } from 'vitest'
import { cliTrigger } from '../src/channels/cli.ts'
import { githubTrigger } from '../src/channels/github.ts'
import { imTrigger } from '../src/channels/im.ts'
import { normalizeConnectorConfig } from '../src/connectors/config.ts'
import { MockModel } from '../src/harness/model.ts'
import type { Runtime } from '../src/runtime.ts'
import type { Ticket } from '../src/shared/types.ts'
import { freshRuntime, settleWithDeadline, shutdown } from './fixtures.ts'

let runtime: Runtime | undefined

afterEach(async () => {
  if (runtime) await shutdown(runtime)
  runtime = undefined
})

describe('Runtime services', () => {
  it('redacts embedding-only peer credentials before persisting or sending Agent tasks', async () => {
    const credential = 'embedding-peer-credential-fixture'
    const overlapping = `outer-${credential}-tail`
    runtime = freshRuntime({ env: { ...process.env, LOFIBOT_TEST_TOKEN: overlapping } })
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('', { status: 503 }))
    try {
      const service = runtime.agentCollaboration([{
        id: 'peer', url: 'http://127.0.0.1:1/a2a', outboundSecret: credential,
      }])
      for (const ids of [{ attemptId: credential, messageId: 'task' }, { attemptId: 'attempt', messageId: credential }]) {
        await expect(service.submit('peer', { ...ids, generation: 1, objective: 'Review' }))
          .rejects.toThrow('invalid Agent collaboration message')
      }
      await expect(service.submit('peer', {
        attemptId: 'attempt', generation: 1, messageId: 'task', objective: 'Review',
        allowedProfiles: [{ harness: 'codex', model: credential }],
      })).rejects.toThrow('invalid Agent execution profile aliases')
      expect(service.listAttempts()).toEqual([])
      expect(fetch).not.toHaveBeenCalled()
      await service.submit('peer', {
        attemptId: 'attempt', generation: 1, messageId: 'task', objective: `Review ${credential} and ${overlapping}`,
      })
      expect(service.listAttempts()[0]?.objective).toBe('Review [redacted] and [redacted]')
      expect(String(fetch.mock.calls[0]?.[1]?.body)).toContain('Review [redacted] and [redacted]')
    } finally {
      fetch.mockRestore()
    }
  })

  it('builds routing, mesh, memory, lifecycle, and A2A services on the default path', () => {
    runtime = freshRuntime()
    expect(runtime.log.text()).toContain('[runtime] instance=local')
    expect(runtime.routerShards).toBeDefined()
    expect(runtime.workerMesh).toBeDefined()
    expect(runtime.longTermMemory).toBeDefined()
    expect(runtime.lifecycle).toBeDefined()
    expect(runtime.a2aRouter).toBeDefined()
    expect(runtime.routerShards.route(imTrigger({ thread: 'topic/chat', text: 'hello' })))
      .toEqual(['default'])
  })

  it('ingests and runs a ticket with the default service wiring', async () => {
    runtime = freshRuntime()
    expect(runtime.ingest(imTrigger({
      id: 'trg_login',
      thread: 'topic/bug-login',
      text: '@lofibot please fix the login timeout on checkout',
    }))).toBe('stored')
    await settleWithDeadline(runtime, 90_000)
    expect(runtime.store.listDocs<Ticket>('ticket').length).toBeGreaterThan(0)
    expect(runtime.log.text()).toContain('Tickets.create')
    expect(runtime.log.text()).toContain('[routing] shards=default')
  })

  it('accepts programmatic shards, instance id, and mesh capacity', () => {
    runtime = freshRuntime({
      instanceId: 'alpha',
      meshCapacity: 2,
      routerShards: [{ id: 'github', filter: 'source:github', priority: 10 }],
    })
    expect(runtime.log.text()).toContain('instance=alpha meshCapacity=2')
    expect(runtime.routerShards.route(githubTrigger({ pr: 42, text: 'CI failed' }))).toEqual(['github'])
    expect(runtime.workerMesh.list()).toEqual([{ id: 'alpha', capacity: 2, online: true }])
    expect(runtime.workerMesh.pickNode('ticket_1')?.id).toBe('alpha')
    expect(runtime.workerMesh.pickNode('ticket_2')?.id).toBe('alpha')
    expect(runtime.workerMesh.pickNode('ticket_3')).toBeUndefined()
  })

  it('accepts multiple filters from LOFIBOT_SHARDS and RuntimeOptions.routerShards', () => {
    const previous = process.env.LOFIBOT_SHARDS
    process.env.LOFIBOT_SHARDS = JSON.stringify([
      { id: 'env-multi', filters: ['source:github', 'thread:pr/9'], priority: 4 },
    ])
    try {
      runtime = freshRuntime({
        routerShards: [{ id: 'opt-multi', filters: ['source:im', 'thread:topic/x'], priority: 5 }],
      })
    } finally {
      if (previous === undefined) delete process.env.LOFIBOT_SHARDS
      else process.env.LOFIBOT_SHARDS = previous
    }

    expect(runtime.log.text()).toContain('[routing] shards configured count=1')
    expect(runtime.routerShards.route(githubTrigger({ pr: 9, text: 'CI failed' }))).toEqual(['env-multi'])
    expect(runtime.routerShards.route(imTrigger({ thread: 'topic/x', text: 'hello' }))).toEqual(['opt-multi'])
    expect(runtime.routerShards.route(cliTrigger({ text: 'hello' }))).toEqual(['default'])
  })

  it('publishes lifecycle events and routes local envelopes', () => {
    runtime = freshRuntime({ instanceId: 'alpha' })
    const received: unknown[] = []
    runtime.lifecycle.subscribe('notice', event => received.push(event))
    const event = { kind: 'notice', payload: { text: 'hi' } }
    expect(runtime.lifecycle.publish(event)).toBe(event)
    expect(received).toEqual([event])

    const envelopes: unknown[] = []
    runtime.a2aRouter.register('worker-1', envelope => envelopes.push(envelope))
    const envelope = { from: 'router', to: 'worker-1', body: 'work' }
    expect(runtime.a2aRouter.route(envelope)).toBe(envelope)
    expect(envelopes).toEqual([envelope])

    const saved = runtime.longTermMemory.put('ticket_1', 'auth token expired on login')
    expect(runtime.longTermMemory.query({ ticketId: 'ticket_2', text: 'token expired' }))
      .toEqual([saved])
  })

  it('wires the connector index and wake scheduler without touching long-term memory', async () => {
    runtime = freshRuntime({
      model: new MockModel(),
      allowMockModel: true,
      connectors: normalizeConnectorConfig({
        enabled: true,
        google: { services: ['gmail'] },
        wake: { enabled: true, services: ['gmail'] },
      }),
      connectorApi: { fetch: async () => [] },
    })
    expect(runtime.connectorConfig.enabled).toBe(true)
    expect(runtime.connectorConfig.google.services).toEqual(['gmail'])
    expect(runtime.connectorIndex.stats().count).toBe(0)
    expect(runtime.log.text()).toContain('[connector] enabled=true')
    const result = await runtime.connectorWake.poll(Date.now())
    expect(result.action).toBe('backfill')
    expect(runtime.connectorIndex.stats().count).toBe(0)
    expect(runtime.store.listDocs('ltm')).toEqual([])
  })
})
