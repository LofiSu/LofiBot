import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { consumeLocalInboxOnce, localInboxHandoff, localInboxId } from '../src/harness/inbox-ingress.ts'
import { acquireInboxOwnership } from '../src/harness/inbox-ownership.ts'
import { MockModel } from '../src/harness/model.ts'
import { Runtime } from '../src/runtime.ts'
import type { Thread, Ticket } from '../src/shared/types.ts'
import { Store } from '../src/store/sqlite.ts'

it('separates Inbox delivery from exact linked execution and avoids guessing across missing or mixed links', async () => {
  const home = mkdtempSync(join(tmpdir(), 'lofibot-inbox-status-'))
  const env = { ...process.env, LOFIBOT_HOME: home, LOFIBOT_INSTANCE_ID: 'local', NODE_NO_WARNINGS: '1' }
  function cli(args: string[], input?: string): string {
    const child = spawnSync(process.execPath, ['--import', 'tsx', 'src/cli/main.ts', 'inbox', ...args], {
      env, input, encoding: 'utf8', timeout: 10_000,
    })
    expect(child.status, child.stderr).toBe(0)
    return child.stdout
  }
  const store = new Store(home)
  const owner = acquireInboxOwnership(home, 'local')
  const runtime = Runtime.create({ home: owner.home, inboxOwnership: owner, instanceId: 'local', model: new MockModel() })
  try {
    const { eventId } = JSON.parse(cli(['submit', 'ticket-state'], 'Prepare a local summary')) as { eventId: string }
    function show() { return JSON.parse(cli(['show', eventId])) }
    expect(show()).toMatchObject({ state: 'queued', ingressState: 'queued', execution: { state: 'pending' } })
    runtime.startInboxConsumer()
    vi.spyOn(runtime.harness, 'launch').mockResolvedValue(undefined)
    expect(await consumeLocalInboxOnce(store, runtime, owner, localInboxId('local'), Date.now())).toBe(true)
    expect(show()).toMatchObject({ state: 'active', ingressState: 'completed', execution: { state: 'active' } })

    const ticket = runtime.store.listDocs<Ticket>('ticket')[0]!
    const handoff = localInboxHandoff(store, eventId)!
    const thread = runtime.store.getDoc<Thread>('thread', `cli:inbox/${eventId}`)!
    store.putDoc('inbox_handoff', eventId, { ...handoff, ticketIds: [] })
    runtime.store.putDoc('thread', thread.key, { ...thread, subscriptions: [] })
    expect(show()).toMatchObject({ state: 'pending', ingressState: 'completed', execution: { state: 'pending' } })
    store.putDoc('inbox_handoff', eventId, handoff)
    runtime.store.putDoc('thread', thread.key, thread)

    runtime.engine.requestApproval(ticket.id, { action: 'Review the draft' })
    expect(show()).toMatchObject({
      state: 'approval', ingressState: 'completed', execution: { state: 'approval' },
      ticketStages: [{ ticketId: ticket.id, stage: 'person/approval' }],
    })

    const unrelated = { ...ticket, id: 'ticket_unrelated', originTriggerId: 'other-trigger', inputs: [] }
    runtime.store.putDoc('ticket', unrelated.id, unrelated)
    runtime.store.putDoc('thread', thread.key, { ...thread, subscriptions: [...thread.subscriptions, unrelated.id] })
    for (const outcome of ['ready', 'failed', 'stopped']) {
      runtime.store.putDoc('ticket', ticket.id, { ...ticket, ended: { at: ticket.createdAt, by: 'executor', outcome } })
      const status = show()
      expect(status).toMatchObject({
        state: outcome, ingressState: 'completed', execution: { state: outcome },
        ticketStages: [{ ticketId: ticket.id, stage: `ended/${outcome}` }],
      })
      expect(JSON.stringify(status)).not.toContain(unrelated.id)
    }
    const second = { ...ticket, id: 'ticket_second' }
    runtime.store.putDoc('ticket', second.id, second)
    runtime.store.putDoc('thread', thread.key, { ...thread, subscriptions: [...thread.subscriptions, second.id] })
    expect(show()).toMatchObject({
      state: 'unknown', ingressState: 'completed', execution: { state: 'unknown', reason: 'multiple-linked-tickets' },
    })
    runtime.store.putDoc('thread', thread.key, { ...thread, subscriptions: [second.id] })
    runtime.store.deleteDoc('ticket', ticket.id)
    expect(show()).toMatchObject({
      state: 'unknown', ingressState: 'completed', execution: { state: 'unknown', reason: 'unresolved-ticket-link' },
    })
    store.putDoc('inbox_handoff', eventId, { ...handoff, triggerId: 'another-trigger' })
    const unverified = show()
    expect(unverified).toMatchObject({ execution: { state: 'unknown', reason: 'unverified-handoff' } })
    expect(unverified.handoff).toBeUndefined()

  } finally {
    await runtime.finish()
    owner.close()
    store.close()
    rmSync(home, { recursive: true, force: true })
  }
}, 25_000)
