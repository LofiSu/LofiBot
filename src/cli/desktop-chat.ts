import { execFileSync } from 'node:child_process'
import { realpathSync } from 'node:fs'
import { Console } from 'node:console'
import { randomUUID } from 'node:crypto'
import { createInterface } from 'node:readline'
import { cliTrigger } from '../channels/cli.ts'
import { listDesktopBots, listDesktopGroups, routeDesktopGroupMessage, type DesktopBot, type DesktopGroup } from '../harness/desktop-bots.ts'
import { runDesktopApprovalRequest } from './desktop-approvals.ts'
import { runDesktopCancelRequest, runDesktopTasksRequest } from './desktop-tasks.ts'
import { desktopTicketConversation, listDesktopConversations, readDesktopHistory, runDesktopHistoryPageRequest, validDesktopConversationId } from './desktop-history.ts'
import { MockModel, requireLiveModelFromEnv, resolveLiveModelApi, type Model } from '../harness/model.ts'
import { requiredMeshCapabilities } from '../harness/mesh-runtime.ts'
import { Runtime } from '../runtime.ts'
import { Store } from '../store/sqlite.ts'
import { threadKey, type Ticket } from '../shared/types.ts'

function profileConversation(profile: DesktopBot | DesktopGroup) {
  return {
    id: profile.id, title: profile.name, lastAt: null,
    ...('avatar' in profile ? { avatar: profile.avatar } : {}),
    ...('members' in profile ? { members: profile.members } : {}),
  }
}

function conversationCatalog(
  store: Store, conversation: string, profiles: readonly (DesktopBot | DesktopGroup)[],
) {
  const entries = listDesktopConversations(store, conversation)
  const profilesById = new Map(profiles.map(profile => [profile.id, profileConversation(profile)]))
  const summaries = entries.map(entry => {
    const profile = profilesById.get(entry.id)
    profilesById.delete(entry.id)
    return profile ? { ...profile, ...entry, title: profile.title } : entry
  })
  return [...summaries, ...profilesById.values()]
}

const DESKTOP_PROTOCOL_VERSION = '1'

import { desktopPreviewScope, receiveDesktopPreviewFrames } from '../harness/desktop-reply-preview.ts'
import { receiveResidentPreview } from '../harness/resident-desktop-preview.ts'

type EventType = 'model' | 'status' | 'task' | 'stopped' | 'preview' | 'delta' | 'reply' | 'error'

function emit(type: EventType | 'history' | 'catalog', text: unknown): void {
  emitFrame({ type, text })
}

function emitFrame(frame: object): void {
  if (!process.stdout.destroyed) process.stdout.write(JSON.stringify(frame) + '\n')
}

function requestText(request: unknown): string {
  if (request === null || typeof request !== 'object' || !('text' in request)
    || typeof request.text !== 'string' || !request.text.trim() || request.text.length > 65_536) {
    throw new Error('Enter a message of 1 to 65,536 characters.')
  }
  return request.text.trim()
}

export async function chatTurn(
  runtime: Runtime,
  session: string,
  text: string,
  emit: (type: EventType, text: string, previewId?: string) => void,
  workspaceRoot?: string,
  previewSignal?: AbortSignal,
  desktopBot?: string,
): Promise<void> {
  const trigger = cliTrigger({ id: 'trg_desktop_' + randomUUID(), text })
  const thread = { source: 'cli', id: session }
  const key = threadKey(thread)
  trigger.threads = [thread]
  trigger.channel = {
    source: 'cli', thread: session,
    address: { desktop: '1', ...(workspaceRoot ? { workspaceRoot } : {}), ...(desktopBot ? { desktopBot } : {}) },
  }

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
        emit('delta', (replies.length ? '\n\n' : '') + reply.text, reply.previewId)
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
    if (result !== 'stored') throw new Error('The Agent did not accept this message.')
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

function resolveDesktopModel(): { model: Model; label: string } {
  const live = resolveLiveModelApi()
  if (!live && process.env.LOFIBOT_ALLOW_MOCK_FIXTURE === '1') {
    return { model: new MockModel(), label: 'Offline fixture' }
  }
  const model = requireLiveModelFromEnv()
  const id = live?.model ?? ''
  // Render model IDs as plain labels and never emit values that contain the provider key.
  const label = live && /^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,127}$/.test(id) && !id.includes(live.apiKey)
    ? id
    : 'Configured model'
  return { model, label }
}

function desktopWorkspaceSource(): string | undefined {
  const project = process.env.LOFIBOT_DESKTOP_PROJECT_ROOT
  if (project === undefined) return undefined
  if (requiredMeshCapabilities(process.env).length) {
    throw new Error('Local desktop projects cannot run with required remote worker capabilities.')
  }
  try {
    const root = realpathSync(project)
    const top = execFileSync('git', ['rev-parse', '--show-toplevel'], {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 3_000,
    }).replace(/\r?\n$/, '')
    if (root === project && realpathSync(top) === root) return root
  } catch {
    // Report a stable configuration error without emitting subprocess output.
  }
  throw new Error('The desktop project must be an accessible Git repository root.')
}

/** Private NDJSON transport owned by the desktop child process. */
export async function runDesktopChat(home: string): Promise<void> {
  const originalConsole = globalThis.console
  globalThis.console = new Console(process.stderr)
  let runtime: Runtime | undefined
  let input: ReturnType<typeof createInterface> | undefined
  let finishing: Promise<void> | undefined
  const finish = (): Promise<void> => finishing ??= runtime?.finish() ?? Promise.resolve()
  let closing = false
  const bridgeLifetime = new AbortController()
  const close = (): void => {
    if (closing) return
    closing = true
    bridgeLifetime.abort()
    input?.close()
    void finish().catch(failure => originalConsole.error(failure))
  }
  const disconnect = (error: NodeJS.ErrnoException): void => {
    if (error.code !== 'EPIPE') originalConsole.error(error)
    close()
  }
  process.stdout.on('error', disconnect)
  // Covers a window process exiting before its shutdown message reaches stdin.
  const parent = Number(process.env.LOFIBOT_DESKTOP_PARENT_PID)
  const monitor = Number.isSafeInteger(parent) && parent > 1
    ? setInterval(() => {
      try {
        process.kill(parent, 0)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ESRCH') close()
      }
    }, 1_000).unref()
    : undefined
  try {
    const protocol = process.env.LOFIBOT_DESKTOP_PROTOCOL
    if (protocol !== undefined && protocol !== DESKTOP_PROTOCOL_VERSION) {
      emit('error', 'Unsupported desktop bridge protocol. Update the LofiBot client and backend together.')
      return
    }
    const conversation = process.env.LOFIBOT_DESKTOP_CONVERSATION ?? 'local'
    if (!validDesktopConversationId(conversation)) throw new Error('Invalid desktop conversation ID.')
    const session = 'desktop-' + conversation
    let selection: ReturnType<typeof resolveDesktopModel>
    try {
      selection = resolveDesktopModel()
    } catch {
      if (protocol !== undefined) {
        const bots = listDesktopBots(home)
        const profiles = [...bots, ...listDesktopGroups(home, bots)]
        let catalog: ReturnType<typeof conversationCatalog> = profiles.map(profileConversation)
        let history: ReturnType<typeof readDesktopHistory> | undefined
        try {
          const store = Store.openReadOnly(home)
          try {
            catalog = conversationCatalog(store, conversation, profiles)
            history = readDesktopHistory(store, session, new Map(bots.map(bot => [bot.id, bot.name])))
          } finally {
            store.close()
          }
        } catch {
          // A new profile may not have a database yet.
        }
        emit('catalog', catalog)
        if (history) emit('history', history)
      }
      emit('error', 'No usable desktop model configuration. Run lofibot setup or configure a model provider, then reopen LofiBot.')
      return
    }
    let workspaceSourceRepo: string | undefined
    try {
      workspaceSourceRepo = desktopWorkspaceSource()
    } catch (error) {
      emit('error', error instanceof Error ? error.message : 'Desktop project unavailable.')
      return
    }
    runtime = Runtime.create({
      home,
      model: selection.model,
      jobDelayMs: 20,
      watchdogIntervalMs: 60_000,
    })
    runtime.startForegroundChat(threadKey({ source: 'cli', id: session }))
    input = createInterface({ input: process.stdin, crlfDelay: Infinity, terminal: false })
    const activeRuntime = runtime
    input.on('line', line => {
      if (line === '{"shutdown":true}') {
        close()
        return
      }
      if (closing) return
      // A cancel frame is handled here even while the request iterator awaits a turn.
      // The iterator skips it below, so the committed decision is emitted only once.
      let control: unknown
      try { control = JSON.parse(line) } catch { return }
      if (control && typeof control === 'object' && 'type' in control && control.type === 'task.cancel') {
        runDesktopCancelRequest(activeRuntime, session, control, emitFrame)
      }
    })
    const bots = listDesktopBots(home)
    const botNames = new Map(bots.map(bot => [bot.id, bot.name]))
    const history = readDesktopHistory(runtime.store, session, botNames)
    const groups = listDesktopGroups(home, bots)
    const group = groups.find(entry => entry.id === conversation)
    const profiles = [...bots, ...groups]
    const conversations = conversationCatalog(runtime.store, conversation, profiles)
    if (protocol !== undefined) {
      emitFrame({
        type: 'hello',
        text: {
          version: Number(DESKTOP_PROTOCOL_VERSION),
          capabilities: ['chat', 'history', 'catalog', 'approvals', 'project.workspace', 'tasks.catalog', 'history.page', 'task.cancel'],
        },
      })
    }
    emit('model', selection.label)
    emit('history', history)
    emit('catalog', conversations)
    emit('status', 'Ready')
    for await (const line of input) {
      if (closing) break
      try {
        let request: unknown
        try {
          request = JSON.parse(line)
        } catch {
          throw new Error('Expected a JSON message.')
        }
        if (request && typeof request === 'object' && 'type' in request && request.type === 'task.cancel') continue
        if (request && typeof request === 'object' && 'type' in request && request.type === 'tasks.list') {
          runDesktopTasksRequest(runtime.store, request, emitFrame)
          continue
        }
        if (request && typeof request === 'object' && 'type' in request && request.type === 'history.page') {
          runDesktopHistoryPageRequest(runtime.store, session, protocol !== undefined, request, emitFrame, botNames)
          continue
        }
        if (request && typeof request === 'object' && 'type' in request
          && (request.type === 'approvals.list' || request.type === 'approval.decide')) {
          await runDesktopApprovalRequest(runtime, session, request, emitFrame)
          continue
        }
        const store = runtime.store
        const text = requestText(request)
        if (conversation.startsWith('group-') && !group) throw new Error('This group is unavailable.')
        const member = request && typeof request === 'object' && 'member' in request && typeof request.member === 'string'
          ? request.member : undefined
        const routed = group ? routeDesktopGroupMessage(group, bots, text, member) : undefined
        const authorId = routed?.botId ?? conversation
        const author = botNames.get(authorId)
        if (author && protocol !== undefined) emitFrame({ type: 'author', text: { id: authorId, name: author } })
        await chatTurn(runtime, session, routed?.text ?? text, (type, text, previewId) => {
          if (type === 'reply' || type === 'stopped') emit('catalog', conversationCatalog(store, conversation, profiles))
          if (type === 'stopped' && protocol === undefined) emit('reply', text || 'Task stopped.')
          else if (previewId && protocol !== undefined && process.env.LOFIBOT_DESKTOP_PREVIEW_IDS === '1'
            && (type === 'preview' || type === 'delta')) {
            emitFrame({ type: type === 'preview' ? 'previewframe' : 'replycommit', text: { previewId, text } })
          } else if (type !== 'task' || protocol !== undefined) emit(type, text)
        }, workspaceSourceRepo, protocol !== undefined && process.env.LOFIBOT_DESKTOP_PREVIEW === '1'
          ? bridgeLifetime.signal : undefined, routed?.botId)
      } catch (error) {
        emit('error', error instanceof Error ? error.message : 'Chat failed.')
      }
    }
  } finally {
    clearInterval(monitor)
    input?.close()
    try {
      await finish()
    } finally {
      globalThis.console = originalConsole
    }
  }
}
