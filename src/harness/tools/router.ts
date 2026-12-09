import { ticketStage } from '../../core/stage.ts'
import { UserError } from '../../shared/errors.ts'
import type { RolePortFor } from '../../shared/ports.ts'
import type { Disposition,Ticket } from '../../shared/types.ts'
import { visibleTickets } from '../../speculate/index.ts'
import type { Store } from '../../store/sqlite.ts'
import { desktopPreviewScope } from '../desktop-reply-preview.ts'
import { routerOwnerShard,routerSessionId } from '../session.ts'
import type { ToolDef,ToolDeps } from './types.ts'
import { guard,schema } from './types.ts'



export function listTasks(store: Store): ToolDef {
  return {
    name: 'list_tasks',
    description: 'List tickets and their stages.',
    parameters: schema(),
    roles: ['router', 'watchdog'],
    run: async () => visibleTickets(store.listDocs<Ticket>('ticket')).map(ticket => ({
      id: ticket.id,
      title: ticket.title,
      stage: ticketStage(ticket),
      speculative: ticket.speculative,
    })),
  }
}


/**
 * Shard arbitration (P2-2): the first shard in `Disposition.shards` is the
 * ticket's reply owner. Every matching shard runs its own Router session, but
 * only that session may speak to the user or end the ticket, so a trigger has
 * at most one terminal Router decision and one reply path.
 *
 * A call that names a trigger is resolved from that trigger's Disposition, not
 * from the supplied ticket's origin. When both ids are present they must agree;
 * otherwise a session could borrow another trigger's ownership. Missing ticket
 * or disposition is fail-closed because every Ticket is created with an origin
 * trigger and every admitted trigger has a Disposition.
 */
function assertShardOwner(
  store: Store,
  sessionId: string,
  call: { ticketId?: string; triggerId?: string },
): void {
  const ticket = call.ticketId ? store.getDoc<Ticket>('ticket', call.ticketId) : undefined
  if (call.ticketId && !ticket) throw new UserError(`unknown ticket ${call.ticketId}`)
  if (call.triggerId && ticket && ticket.originTriggerId !== call.triggerId && ticket.conversation !== true) {
    throw new UserError(
      `trigger ${call.triggerId} does not belong to ticket ${call.ticketId}; `
      + 'refusing cross-trigger shard ownership',
    )
  }
  const dispositionKey = call.triggerId ?? ticket?.originTriggerId
  if (!dispositionKey) {
    // A ticket-scoped call without an origin is not a known path: Tickets.create
    // always sets originTriggerId. Fail closed instead of falling back to default.
    if (call.ticketId) {
      throw new UserError(`ticket ${call.ticketId} has no origin trigger; cannot resolve shard owner`)
    }
    return
  }
  const disposition = store.getDoc<Disposition>('disposition', dispositionKey)
  if (!disposition) {
    throw new UserError(`no disposition for trigger ${dispositionKey}; cannot resolve shard owner`)
  }
  // A direct chat runs in its own thread Router session, not the disposition
  // shard, so ownership must follow the same rule the Harness used to run it.
  const owner = routerSessionId(
    ticket ? routerOwnerShard(ticket, disposition.shards?.[0]) : disposition.shards?.[0],
  )
  if (sessionId !== owner) {
    throw new UserError(
      `router shard session ${sessionId} does not own ticket ${call.ticketId ?? '-'} (owner=${owner}); `
      + 'only the first matching shard may reply or decide',
    )
  }
}


/** Main Agent tools close over Route-level ports. That is the only session allowed to speak. */
export function mainAgentTools(
  ports: RolePortFor<'router'>,
  deps: ToolDeps,
  store: Store,
  log: (line: string) => void,
): ToolDef[] {
  return [
    {
      name: 'create_worker',
      description: 'Note a worker. The engine assignment is what actually starts it.',
      parameters: schema({ title: { type: 'string' } }),
      roles: ['router'],
      run: guard('router', 'create_worker', async args => {
        log(`[harness] create_worker noted title=${String(args.title ?? '')}`)
        return { status: 'engine-assigns' }
      }),
    },
    {
      name: 'stop_worker',
      description: 'Cancel a ticket and end its running assignment when explicitly requested or when continuing would be unsafe. Progress and file writes do not warrant cancellation.',
      parameters: schema({ ticketId: { type: 'string' } }),
      roles: ['router'],
      run: guard('router', 'stop_worker', async (args, ctx) => {
        const ticketId = String(args.ticketId ?? '')
        assertShardOwner(store, ctx.sessionId, { ticketId })
        // Actually end the work; a log line alone told the model a lie.
        ports.stop(ticketId, 'router stop_worker')
        log(`[harness] stop_worker ticketId=${ticketId}`)
        return { stopped: true, ticketId }
      }),
    },
    {
      name: 'reply_user',
      description: 'Send a user-facing reply to the Thread that produced the input.',
      parameters: schema({
        ticketId: { type: 'string' },
        text: { type: 'string' },
        purpose: { type: 'string' },
        thread: { type: 'string', description: 'Thread key (source:id). Defaults to the Ticket channel.' },
      }),
      roles: ['router'],
      run: guard('router', 'reply_user', async (args, ctx) => {
        const ticketId = String(args.ticketId ?? '')
        assertShardOwner(store, ctx.sessionId, { ticketId })
        const text = String(args.text ?? '')
        const purpose = String(args.purpose ?? 'result')
        const thread = typeof args.thread === 'string' && args.thread ? args.thread : undefined
        const final = purpose === 'result' && desktopPreviewScope.getStore()
          ? await deps.finalizeDesktopReply?.(ticketId, text, thread) : undefined
        const held = { sent: false, held: true, ticketId }
        const sent = { sent: true, ticketId, purpose, thread: thread ?? null }
        if (!store.isOpen || (final && 'held' in final)) return held
        if (final) return store.atomic(() => {
          assertShardOwner(store, ctx.sessionId, { ticketId })
          if (!final.eligible()) return held
          ports.reply(ticketId, final.text, purpose, thread, final.previewId)
          return sent
        })
        ports.reply(ticketId, text, purpose, thread)
        return sent
      }),
    },
    {
      name: 'subscribe_worker',
      description: 'Subscribe a ticket to a thread. contextOnly=true grants context but no follow-up bypass.',
      parameters: schema({
        ticketId: { type: 'string' },
        thread: { type: 'string' },
        contextOnly: { type: 'boolean' },
      }),
      roles: ['router'],
      run: guard('router', 'subscribe_worker', async args => {
        ports.subscribe(String(args.ticketId), String(args.thread), { contextOnly: args.contextOnly === true })
        return { subscribed: true, contextOnly: args.contextOnly === true }
      }),
    },
    {
      name: 'unsubscribe_worker',
      description: 'Stop a ticket from following a thread. Does not requeue a trigger; use handback for that.',
      parameters: schema({ ticketId: { type: 'string' }, thread: { type: 'string' }, reason: { type: 'string' } }),
      roles: ['router'],
      run: guard('router', 'unsubscribe_worker', async args => {
        const ticketId = String(args.ticketId ?? '')
        const thread = String(args.thread ?? '')
        const removed = ports.unsubscribe(ticketId, thread, String(args.reason ?? 'router-unsubscribe'))
        return { removed, ticketId, thread }
      }),
    },
    {
      name: 'assess_trigger',
      description:
        'Router veto for a ticket the Gate already accepted. kind=stop ends it before the Worker starts; kind=unavailable records an assessor outage.',
      parameters: schema({
        triggerId: { type: 'string' },
        ticketId: { type: 'string' },
        kind: { type: 'string' },
        reason: { type: 'string' },
      }),
      roles: ['router'],
      run: guard('router', 'assess_trigger', async (args, ctx) => {
        const triggerId = String(args.triggerId ?? '')
        const kind = String(args.kind ?? '')
        const reason = String(args.reason ?? 'router-assessment')
        if (!triggerId) throw new UserError('assess_trigger needs a triggerId')
        if (kind === 'stop') {
          const ticketId = String(args.ticketId ?? '')
          if (!ticketId) throw new UserError('assess_trigger stop needs a ticketId')
          assertShardOwner(store, ctx.sessionId, { ticketId, triggerId })
          const decision = ports.decide(triggerId, { kind: 'stop', ticketId, reason })
          log(`[harness] router veto ticketId=${ticketId} triggerId=${triggerId} reason=${reason}`)
          return { decision: decision.kind, ticketId: decision.ticketId }
        }
        if (kind === 'unavailable') {
          assertShardOwner(store, ctx.sessionId, {
            ticketId: String(args.ticketId ?? '') || undefined,
            triggerId,
          })
          const decision = ports.decide(triggerId, { kind: 'unavailable', reason })
          return { decision: decision.kind }
        }
        throw new UserError('assess_trigger kind must be stop or unavailable after the Gate accepted')
      }),
    },
    {
      name: 'dispatch_work',
      description:
        'Open a work ticket for deliverable work from a conversation turn. Reply first, then dispatch. Workers must report via report_to_router only.',
      parameters: schema({
        triggerId: { type: 'string' },
        conversationTicketId: { type: 'string' },
        title: { type: 'string' },
        scope: { type: 'string' },
        thread: { type: 'string', description: 'Direct thread key (source:id) to subscribe context-only.' },
      }),
      roles: ['router'],
      run: guard('router', 'dispatch_work', async (args, ctx) => {
        const triggerId = String(args.triggerId ?? '')
        const conversationTicketId = String(args.conversationTicketId ?? '')
        const title = String(args.title ?? '').trim()
        const scope = String(args.scope ?? title).trim()
        const thread = String(args.thread ?? '')
        if (!triggerId) throw new UserError('dispatch_work needs triggerId')
        if (!conversationTicketId) throw new UserError('dispatch_work needs conversationTicketId')
        if (!title) throw new UserError('dispatch_work needs title')
        assertShardOwner(store, ctx.sessionId, { ticketId: conversationTicketId, triggerId })
        const decision = ports.decide(triggerId, {
          kind: 'accept',
          title,
          scope,
          strength: 'explicit',
          reason: 'router-dispatch',
        })
        const workId = decision.ticketId
        if (workId && thread) ports.subscribe(workId, thread, { contextOnly: true })
        if (workId) deps.launchWork?.(workId)
        log(`[harness] dispatch_work workTicketId=${workId ?? '-'} conversation=${conversationTicketId}`)
        return { decision: decision.kind, ticketId: workId, conversationTicketId }
      }),
    },
  ]
}
