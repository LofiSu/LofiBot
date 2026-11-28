import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { MockModel } from '../src/harness/model.ts'
import { acquireInboxOwnership } from '../src/harness/inbox-ownership.ts'
import {
  consumeLocalInboxOnce, enqueueLocalInboxDecision, localInboxId, localInboxTextDigest, LOCAL_INBOX_NAMESPACE, LOCAL_INBOX_ROUTE,
} from '../src/harness/inbox-ingress.ts'
import { Runtime } from '../src/runtime.ts'
import type { Thread, Ticket } from '../src/shared/types.ts'
import { Store } from '../src/store/sqlite.ts'

it('binds an owner decision to an exact event/card, applies via Runtime, and settles committed replay once', async () => {
  const home = mkdtempSync(join(tmpdir(), 'lofibot-inbox-approval-'))
  const store = new Store(home)
  const owner = acquireInboxOwnership(home, 'local')
  const runtime = Runtime.create({ home: owner.home, inboxOwnership: owner, model: new MockModel(), instanceId: 'local' })
  const inboxId = localInboxId('local')
  const now = Date.now()
  const text = 'Prepare private summary'
  let released = false
  try {
    runtime.startInboxConsumer()
    async function accepts(key: string): Promise<string> {
      const { eventId } = store.inbox.append({
        inboxId, sourceNamespace: LOCAL_INBOX_NAMESPACE, routeKey: LOCAL_INBOX_ROUTE,
        sourceEventId: key, payloadVersion: 1, payloadDigest: localInboxTextDigest(text),
        payloadRef: store.putSpill(JSON.stringify({ text, acceptedAt: new Date(now).toISOString() })),
        availableAt: now, maxAttempts: 3,
      })
      await consumeLocalInboxOnce(store, runtime, owner, inboxId, now)
      return eventId
    }
    // Keep normal ingress and Engine persistence. Disable worker and resume
    // turns so the fixture can assert decision accounting without effects.
    vi.spyOn(runtime.harness, 'launch').mockResolvedValue(undefined)
    const resume = vi.spyOn(runtime.harness, 'resume').mockResolvedValue(undefined)
    const first = await accepts('first')
    const other = await accepts('other')
    const ticket = runtime.store.listDocs<Ticket>('ticket')[0]!
    const { approval } = runtime.engine.requestApproval(ticket.id, { action: 'Save the private draft' })
    const target = { eventId: first, approvalId: approval.id, actionId: approval.actionId, decision: 'approved' as const }
    await expect(runtime.decideApproval(ticket.id, approval.id, 'approved', undefined, approval.actionId))
      .rejects.toThrow(/requires the active owner/)
    await expect(runtime.decideApproval(ticket.id, approval.id, 'approved', undefined, approval.actionId, { ...owner }))
      .rejects.toThrow(/owner does not match/)
    await expect(runtime.decideApproval(ticket.id, approval.id, 'approved', undefined, undefined, owner))
      .rejects.toThrow(/requires an action ID/)
    expect(runtime.store.getDoc<Ticket>('ticket', ticket.id)?.collab?.approvals?.[0]?.status).toBe('pending')
    expect(resume).not.toHaveBeenCalled()
    expect(() => enqueueLocalInboxDecision(store, runtime.store, inboxId, { ...target, eventId: other }, now))
      .toThrow(/not found/)
    expect(() => enqueueLocalInboxDecision(store, runtime.store, inboxId, { ...target, actionId: 'act_0000000000000000' }, now))
      .toThrow(/does not match/)
    const accepted = enqueueLocalInboxDecision(store, runtime.store, inboxId, target, now)
    expect(accepted.status).toBe('accepted')
    expect(enqueueLocalInboxDecision(store, runtime.store, inboxId, target, now))
      .toMatchObject({ status: 'duplicate', eventId: accepted.eventId })
    expect(enqueueLocalInboxDecision(store, runtime.store, inboxId, { ...target, decision: 'denied' }, now))
      .toMatchObject({ status: 'conflict', eventId: accepted.eventId })
    expect(await consumeLocalInboxOnce(store, runtime, owner, inboxId, now)).toBe(true)
    expect(store.inbox.event(accepted.eventId)?.state).toBe('completed')
    expect(runtime.store.getDoc<Ticket>('ticket', ticket.id)?.collab?.approvals?.[0]).toMatchObject({
      status: 'approved', decidedBy: 'human', actionId: approval.actionId,
    })
    expect(resume).toHaveBeenCalledTimes(1)

    const otherTicket = runtime.store.listDocs<Ticket>('ticket')[1]!
    const { approval: replay } = runtime.engine.requestApproval(otherTicket.id, { action: 'Keep the draft local' })
    const repeated = enqueueLocalInboxDecision(store, runtime.store, inboxId, {
      eventId: other, ticketId: otherTicket.id, approvalId: replay.id, actionId: replay.actionId, decision: 'denied',
    }, now)
    store.inbox.claim(inboxId, now)
    await runtime.decideApproval(otherTicket.id, replay.id, 'denied', undefined, replay.actionId, owner)
    expect(resume).toHaveBeenCalledTimes(2)
    expect(await consumeLocalInboxOnce(store, runtime, owner, inboxId, now)).toBe(true)
    expect(store.inbox.event(repeated.eventId)).toMatchObject({ state: 'completed', attempts: 1 })
    expect(resume).toHaveBeenCalledTimes(2)

    const listed = spawnSync(process.execPath, ['--import', 'tsx', 'src/cli/main.ts', 'inbox', 'approvals', first], {
      env: { ...process.env, LOFIBOT_HOME: home, LOFIBOT_INSTANCE_ID: 'local', NODE_NO_WARNINGS: '1' },
      encoding: 'utf8', timeout: 10_000,
    })
    expect(listed.status, listed.stderr).toBe(0)
    expect(listed.stdout).toContain(approval.actionId)
    const nonTty = spawnSync(process.execPath, [
      '--import', 'tsx', 'src/cli/main.ts', 'inbox', 'approve', first, approval.id, '--action-id', approval.actionId,
    ], { env: { ...process.env, LOFIBOT_HOME: home }, encoding: 'utf8', timeout: 10_000 })
    expect(nonTty.status).toBe(1)
    expect(nonTty.stderr).toContain('interactive local terminal')

    const ptyAvailable = spawnSync('python3', ['-c', 'import pty'], { timeout: 2000 }).status === 0
    if (ptyAvailable) {
      const { approval: terminalCard } = runtime.engine.requestApproval(ticket.id, { action: 'Close the draft card' })
      const command = [
        process.execPath, '--import', 'tsx', 'src/cli/main.ts', 'inbox', 'dismiss',
        first, terminalCard.id, '--action-id', terminalCard.actionId,
      ]
      const terminal = spawnSync('python3', ['-c', `
import errno, os, pty, sys
pid, fd = pty.fork()
if pid == 0:
    os.execv(sys.argv[1], sys.argv[1:])
while True:
    try:
        data = os.read(fd, 65536)
    except OSError as error:
        if error.errno != errno.EIO:
            raise
        break
    if not data:
        break
    os.write(1, data)
_, status = os.waitpid(pid, 0)
sys.exit(os.waitstatus_to_exitcode(status))
`, ...command], {
        input: '', encoding: 'utf8', timeout: 10_000,
        env: { ...process.env, LOFIBOT_HOME: home, LOFIBOT_INSTANCE_ID: 'local', NODE_NO_WARNINGS: '1' },
      })
      expect(terminal.status, terminal.stderr + terminal.stdout).toBe(0)
      const receipt = terminal.stdout.match(/\{"status":"accepted","eventId":"([^"]+)"\}/)
      expect(receipt).not.toBeNull()
      expect(await consumeLocalInboxOnce(store, runtime, owner, inboxId, Date.now())).toBe(true)
      expect(store.inbox.event(receipt![1]!)?.state).toBe('completed')
      expect(runtime.store.getDoc<Ticket>('ticket', ticket.id)?.collab?.approvals?.find(card => card.id === terminalCard.id))
        .toMatchObject({ status: 'dismissed', decidedBy: 'human' })
    }
    const baselineResumes = resume.mock.calls.length
    const { approval: changed } = runtime.engine.requestApproval(ticket.id, { action: 'Read the project notes' })
    const mutated = enqueueLocalInboxDecision(store, runtime.store, inboxId, {
      eventId: first, approvalId: changed.id, actionId: changed.actionId, decision: 'approved',
    }, now)
    const altered = runtime.store.getDoc<Ticket>('ticket', ticket.id)!
    altered.collab!.approvals!.find(card => card.id === changed.id)!.action = 'Write to the project notes'
    runtime.store.putDoc('ticket', ticket.id, altered)
    expect(await consumeLocalInboxOnce(store, runtime, owner, inboxId, now)).toBe(true)
    expect(store.inbox.event(mutated.eventId)?.state).toBe('failed')
    expect(resume).toHaveBeenCalledTimes(baselineResumes)

    const thread = runtime.store.getDoc<Thread>('thread', `cli:inbox/${first}`)!
    const extra = { ...otherTicket, id: 'ticket_extra', originTriggerId: ticket.originTriggerId }
    runtime.store.putDoc('ticket', extra.id, extra)
    runtime.store.putDoc('thread', thread.key, { ...thread, subscriptions: [...thread.subscriptions, extra.id] })
    expect(() => enqueueLocalInboxDecision(store, runtime.store, inboxId, target, now)).toThrow(/supply --ticket/)
    expect(enqueueLocalInboxDecision(store, runtime.store, inboxId, { ...target, ticketId: ticket.id }, now))
      .toMatchObject({ status: 'duplicate' })
    await runtime.finish()
    owner.close()
    released = true
  } finally {
    if (!released) {
      await runtime.finish()
      owner.close()
    }
    store.close()
    rmSync(home, { recursive: true, force: true })
  }
}, 25_000)
