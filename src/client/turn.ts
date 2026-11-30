import { createHash, randomUUID } from 'node:crypto'
import { cliTrigger } from '../channels/cli.ts'
import { desktopTicketConversation } from '../cli/desktop-history.ts'
import type { Runtime } from '../runtime.ts'
import { OWNER_INBOX_ID } from '../store/sqlite.ts'
import { threadKey, type Ticket } from '../shared/types.ts'
import { desktopPreviewScope, receiveDesktopPreviewFrames } from '../harness/desktop-reply-preview.ts'
import { receiveResidentPreview } from '../harness/resident-desktop-preview.ts'

type EventType = 'model' | 'status' | 'task' | 'stopped' | 'preview' | 'delta' | 'reply' | 'receipt' | 'error'

export async function chatTurn(
  runtime: Runtime,
  session: string,
  text: string,
  emit: (type: EventType, text: string, previewId?: string, replyId?: string) => void,
  workspaceRoot?: string,
  previewSignal?: AbortSignal,
  clientRequestId?: string,
): Promise<void> {
  const identity = clientRequestId
    ? createHash('sha256').update(JSON.stringify([session, clientRequestId])).digest('hex')
    : randomUUID()
  const trigger = cliTrigger({ id: 'trg_desktop_' + identity, text })
  const receiptState = () => clientRequestId && runtime.store.inboxEventState(OWNER_INBOX_ID, {
    source: trigger.source, sourceEventId: trigger.id,
  })
  const prior = receiptState()
  if (prior) {
    emit('receipt', prior)
    return
  }
  const thread = { source: 'cli', id: session }
  const key = threadKey(thread)
  trigger.threads = [thread]
  trigger.channel = { source: 'cli', thread: session, address: { desktop: '1', ...(workspaceRoot ? { workspaceRoot } : {}), ...(clientRequestId ? { desktopRequestId: clientRequestId } : {}) } }

  const ids = new Set<string>()
  // Ingress can append to an existing ticket. Its prior replies belong to earlier turns.
  const turnReplies = () => runtime.store.listReplies({ excludeApprovalContinuations: true, desktopThread: session })
  const seen = new Set(turnReplies().filter(reply => reply.channel === 'cli').map(reply => reply.id))
  const replies: string[] = []
  const outcomes: { ticketId: string; outcome: string }[] = []
  const inboxIdentityKey = JSON.stringify([trigger.source, trigger.id])
  let durableTriggerId: string | undefined
  const matchesTurn = (ticket: Ticket | undefined): ticket is Ticket => {
    const owner = desktopTicketConversation(ticket)
    if (!ticket || !owner || session !== 'desktop-' + owner) return false
    durableTriggerId ??= runtime.store.getDoc<{ id: string }>('inbox_trigger_identity', inboxIdentityKey)?.id
    const id = durableTriggerId ?? trigger.id
    return ticket.originTriggerId === id || ticket.inputs.some(input => input.kind === 'trigger' && input.triggerId === id)
  }
  const scopedTicket = (id: string): Ticket | undefined => {
    const ticket = runtime.store.getDoc<Ticket>('ticket', id)
    return matchesTurn(ticket) ? ticket : undefined
  }
  const announced = new Set<string>()
  const announceTask = (id: string): void => {
    if (announced.has(id)) return
    const task = scopedTicket(id)
    if (!task || task.ended || task.speculative) return
    announced.add(id)
    emit('task', id)
  }
  const collect = (): void => {
    // The resident runtime can claim this turn without publishing a local lifecycle event.
    for (const ticket of runtime.store.listDocs<Ticket>('ticket')) {
      if (matchesTurn(ticket)) ids.add(ticket.id)
    }
    if (!ids.size) return
    const scopedIds = new Set([...ids].filter(scopedTicket))
    for (const id of scopedIds) announceTask(id)
    for (const reply of turnReplies()) {
      if (!scopedIds.has(reply.ticketId) || reply.channel !== 'cli' || reply.status !== 'sent' || seen.has(reply.id)) continue
      seen.add(reply.id)
      if (reply.purpose === 'acknowledgement') {
        emit('status', reply.text)
      } else {
        emit('delta', (replies.length ? '\n\n' : '') + reply.text, reply.previewId, reply.id)
        replies.push(reply.text)
      }
    }
    for (const { ticketId, outcome } of outcomes.splice(0)) {
      if (scopedIds.has(ticketId)) emit('status', 'Task ' + outcome)
    }
  }
  const stopped = (): boolean => [...ids].some(id => scopedTicket(id)?.ended?.outcome === 'stopped')
  const stopCreated = runtime.lifecycle.subscribe('ticket.created', ({ payload }) => {
    const event = payload as { ticketId: string; threads: string[] }
    if (!event.threads.includes(key) || !scopedTicket(event.ticketId)) return
    ids.add(event.ticketId)
    announceTask(event.ticketId)
  })
  const stopEnded = runtime.lifecycle.subscribe('ticket.ended', ({ payload }) => {
    const event = payload as { ticketId: string; outcome: string }
    if (ids.has(event.ticketId)) outcomes.push(event)
  })

  // Read replies only between runtime transactions, after they are committed.
  let collectError: unknown
  const collectCommitted = (): void => {
    if (collectError) return
    try {
      collect()
    } catch (error) {
      collectError = error
      clearInterval(timer)
    }
  }
  const timer = setInterval(collectCommitted, 100)
  const stopReplies = runtime.store.subscribeDesktopReplies(session, collectCommitted)
  const previewLifetime = new AbortController()
  try {
    emit('status', 'Working…')
    const signal = previewSignal ? AbortSignal.any([previewSignal, previewLifetime.signal]) : undefined
    const receiver = signal ? await receiveResidentPreview({
      session, triggerId: trigger.id, workspaceRoot,
    }, signal, receiveDesktopPreviewFrames((chunk, id) => emit('preview', chunk, id))) : undefined
    const submit = () => runtime.submitInboxTrigger(trigger, 30_000, {
      desktopPreview: receiver?.lease,
      desktopPreviewWaitUntil: receiver?.authenticatedUntil,
    })
    const result = await (signal ? desktopPreviewScope.run({
      session,
      signal,
      write: (chunk, id) => emit('preview', chunk, id),
      ownsTicket: id => scopedTicket(id) !== undefined,
    }, submit) : submit())
    if (result === 'queued') {
      if (collectError) throw collectError
      collect()
      if (stopped()) {
        emit('stopped', replies.join('\n\n'))
        return
      }
      emit('reply', 'Message queued. The Agent will work on it when the inbox is available.')
      return
    }
    if (result !== 'stored') {
      // Simultaneous retries may both observe an empty inbox before one inserts the
      // durable row. The other's differing timestamp/preview lease conflicts with it.
      const existing = result === 'failed' ? receiptState() : undefined
      if (existing) {
        emit('receipt', existing)
        return
      }
      throw new Error('The Agent did not accept this message.')
    }
    await runtime.assessmentsSettled()
    if (collectError) throw collectError
    collect()
    const pendingApproval = [...ids].filter(id => {
      const ticket = scopedTicket(id)
      return ticket && !ticket.ended && ticket.collab?.approvals?.some(approval => approval.status === 'pending')
    })
    if (pendingApproval.length) {
      const message = 'Needs approval · ' + pendingApproval.join(', ')
      emit('status', message)
      replies.push(message)
    }
    if (stopped()) {
      emit('stopped', replies.join('\n\n'))
      return
    }
    if (!replies.length) throw new Error('The Agent finished without a reply.')
    emit('reply', replies.join('\n\n'))
  } finally {
    previewLifetime.abort()
    clearInterval(timer)
    stopCreated()
    stopEnded()
    stopReplies()
  }
}

