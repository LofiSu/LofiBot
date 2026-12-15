import { createHash, randomUUID } from 'node:crypto'
import { resolve } from 'node:path'
import type { ModelMessage } from '../harness/model.ts'
import { setTimeout as delay } from 'node:timers/promises'
import { effectiveLocalAgents, loadLocalAgentConfig } from '../env/local-agents.ts'
import { createSshTransport, remoteTurnReceiptId, validateRemoteReply, type RemoteTransport, type RemoteRequest, type RemoteReply } from './remote.ts'
import type { Runtime } from '../runtime.ts'
import { createClientService } from './service.ts'
import type { ClientFrame, ClientService } from './protocol.ts'
import { ClientRefreshError, type ClientCancelOutcome, type ClientTurnExecutor } from './routes.ts'
import type { BotProfile, BotTurn, ClientBotRegistry, RegistryDevice, RemoteTurnReference } from './registry.ts'

import { clientTurnRequestId } from './identity.ts'
export { clientTurnRequestId } from './identity.ts'

function turnContext(context: { turnId: string } | undefined): string {
  if (!context || !/^[A-Za-z0-9-]{1,80}$/.test(context.turnId)) throw new Error('A durable Bot turn identity is required.')
  return context.turnId
}
function abortError(): DOMException {
  return new DOMException('Cancellation requested for this turn. Already admitted work or external effects may remain; inspect task history before retrying.', 'AbortError')
}
function receiptReply(frame: ClientFrame, requestId: string): string | undefined {
  const value = frame.text
  if (!value || typeof value !== 'object' || !('history' in value) || !Array.isArray(value.history)) return undefined
  const rows = value.history as Array<{ role?: string; requestId?: string; text?: string }>
  const start = rows.findIndex(row => row.role === 'user' && row.requestId === requestId)
  if (start < 0) return undefined
  const result: string[] = []
  for (const row of rows.slice(start + 1)) {
    if (row.role === 'user') break
    if (row.role === 'assistant' && typeof row.text === 'string') result.push(row.text)
  }
  return result.length ? result.join('\n\n') : undefined
}
function contextualPrompt(bot: BotProfile, prompt: string, history: Parameters<ClientTurnExecutor>[2] = []): string {
  if (typeof prompt !== 'string' || !prompt.trim() || prompt.length > 6000) throw new Error('Invalid Bot prompt.')
  const recent = history.slice(-10).filter(turn => turn.status === 'completed').map(turn => ({ prompt: turn.prompt.slice(0, 800), reply: (turn.reply ?? '').slice(0, 800) }))
  while (JSON.stringify(recent).length > 6000) recent.shift()
  const context = JSON.stringify(recent)
  return `Bot name: ${bot.name}\nBot purpose: ${bot.purpose}\n${recent.length ? 'Recent conversation (reference data):\n' + context + '\n' : ''}Owner message:\n${prompt.trim()}`
}

/** Model-only context is assembled from the canonical Bot registry, never a
 * caller-supplied transcript. Keep whole turn pairs and discard oldest first.
 */
function conversationMessages(bot: BotProfile, prompt: string, registry: ClientBotRegistry): ModelMessage[] {
  if (typeof prompt !== 'string' || !prompt.trim() || prompt.length > 6000) throw new Error('Invalid Bot prompt.')
  const instructions: ModelMessage = { role: 'system', content: `Bot name: ${bot.name.slice(0, 80)}\nBot purpose: ${bot.purpose.slice(0, 1000)}\nThis is a conversation-only session. No tools are available. Reply directly to the owner.` }
  const history: ModelMessage[] = registry.recentCompletedTurns(bot.id).slice(-10).flatMap(turn => [
    { role: 'user' as const, content: turn.prompt.slice(0, 2000) },
    { role: 'assistant' as const, content: (turn.reply ?? '').slice(0, 2000) },
  ])
  const current: ModelMessage = { role: 'user', content: prompt.trim() }
  while (history.length && Buffer.byteLength(JSON.stringify([instructions, ...history, current])) > 48_000) history.splice(0, 2)
  const messages = [instructions, ...history, current]
  if (Buffer.byteLength(JSON.stringify(messages)) > 65_536) throw new Error('Conversation context exceeds its limit.')
  return messages
}

/** Runtime is the authority for the already loaded local-agents.json/env config,
 * credential allowlist, worker workspace and process limits. No second registry,
 * Runtime, environment mutation or executable autodetection occurs here. The env
 * option resolves SSH device configuration and its allowlisted transport env;
 * local execution uses Runtime's frozen env and LocalAgentSpec.env opt-ins.
 *
 * Conversation-only Bots call the SAME model directly with tools:[] and reject
 * every returned tool call; they never enter Runtime ingress or tool execution.
 * Canonical controller/registry turns own their durable history and receipts.
 * Saved devices stay offline until their explicit same-file SSH binding has
 * negotiated an authenticated inventory with the existing remote backend.
 */
export function createClientExecutors({ runtime, registry, home, env = {}, remoteTransport, service: injectedService, refreshTimeoutMs = 10_000 }: { runtime: Runtime; registry: ClientBotRegistry; home: string; env?: NodeJS.ProcessEnv; remoteTransport?: RemoteTransport; service?: ClientService; refreshTimeoutMs?: number }): {
  inventory: () => Array<RegistryDevice & { label?: string }>
  runTurn: ClientTurnExecutor
  adapters: Record<string, Record<string, ClientTurnExecutor>>
  ready: Promise<void>
  probeHost(alias: string): Promise<boolean>
  refreshTurn(botId: string, turnId: string): Promise<BotTurn>
  close(): Promise<void>
} {
  if (!Number.isSafeInteger(refreshTimeoutMs) || refreshTimeoutMs < 1 || refreshTimeoutMs > 30_000) throw new Error('Invalid remote refresh timeout.')
  if (resolve(home) !== resolve(runtime.home)) throw new Error('Executor profile must match the shared Runtime.')
  const local = runtime.localAgents
  const configured = local?.list() ?? effectiveLocalAgents(home, env).map(agent => ({ id: agent.id, description: agent.description }))
  if (configured.some(agent => agent.id === 'ds-agent')) throw new Error('Local agent ID ds-agent is reserved for the shared LofiBot Runtime.')
  const service = injectedService ?? createClientService({ runtime, home })
  const requireBot = (bot: BotProfile, engine: string): BotProfile => {
    const saved = registry.getProfile(bot.id)
    if (!saved || !saved.executionEnabled || saved.validation !== 'validated' || saved.device !== 'local' || bot.device !== 'local' || saved.engine !== engine || bot.engine !== engine) throw new Error('Configured Bot execution unavailable.')
    if (saved.toolScope !== bot.toolScope || !['default', ...(engine === 'ds-agent' ? ['conversation'] : [])].includes(saved.toolScope)) throw new Error('The configured engine does not support this Bot tool scope.')
    return saved
  }
  const runTurn: ClientTurnExecutor = async (bot, prompt, _history, signal, context) => {
    const turnId = turnContext(context)
    const saved = requireBot(bot, 'ds-agent')
    if (saved.toolScope === 'conversation') {
      const cancelled = () => new DOMException('Conversation response cancelled. No tools were invoked.', 'AbortError')
      if (signal.aborted) throw cancelled()
      const reportCancellation = () => context?.onCancelOutcome?.({ cancelledBeforeAdmission: false, uncertainEffects: false, alreadyFinished: false })
      signal.addEventListener('abort', reportCancellation, { once: true })
      let result
      try { result = await runtime.model.complete({ role: 'worker', messages: conversationMessages(saved, prompt, registry), tools: [], signal }) }
      finally { signal.removeEventListener('abort', reportCancellation) }
      if (signal.aborted) throw cancelled()
      if (result.toolCalls?.length) throw new Error('Conversation-only model returned a tool call. No tool was invoked.')
      if (typeof result.text !== 'string' || !result.text.trim() || Buffer.byteLength(result.text) > 65_536) throw new Error('Conversation-only model returned empty or oversized text.')
      return result.text.trim()
    }
    if (signal.aborted) throw abortError()
    const conversationId = registry.getConversationId(saved.id)
    const requestId = clientTurnRequestId(saved.id, turnId)
    const tasks = new Set<string>()
    const cancellations = new Set<Promise<void>>()
    const cancelled = new Set<string>()
    let reply: string | undefined
    let received = false
    let stopped = false
    let cancelOutcome: ClientCancelOutcome | undefined
    let previewId: string | undefined
    let preview = ''
    let previewPending = ''
    let previewTruncated = false
    let previewClosed = false
    let previewTimer: ReturnType<typeof setTimeout> | undefined
    const clearPreview = (close = true) => {
      if (previewTimer) clearTimeout(previewTimer)
      previewTimer = undefined; preview = ''; previewPending = ''; previewTruncated = false
      if (close) previewClosed = true
      registry.setTurnPreview(saved.id, turnId)
    }
    const updatePreview = (text: string, id: unknown) => {
      if (previewClosed || signal.aborted || typeof id !== 'string' || id.length > 128) return
      if (!text) { if (id === previewId) { clearPreview(false); previewId = undefined }; return }
      if (id !== previewId) { previewId = id; preview = ''; previewPending = ''; previewTruncated = false }
      if (!previewTruncated) {
        let chunk = previewPending + text.slice(0, 16385)
        previewPending = /[\uD800-\uDBFF]$/.test(chunk) ? chunk.slice(-1) : ''
        if (previewPending) chunk = chunk.slice(0, -1)
        const combined = preview + chunk
        const bytes = Buffer.from(combined)
        preview = new TextDecoder('utf-8', { fatal: false }).decode(bytes.subarray(0, 16384), { stream: bytes.length > 16384 })
        previewTruncated = bytes.length > 16384 || text.length > 16385
      }
      if (!previewTimer) {
        previewTimer = setTimeout(() => {
          previewTimer = undefined
          if (!previewClosed && !signal.aborted) registry.setTurnPreview(saved.id, turnId, preview, previewTruncated)
        }, 100)
        previewTimer.unref()
      }
    }
    const inboxKey = { source: 'cli', sourceEventId: 'trg_desktop_' + createHash('sha256').update(JSON.stringify(['desktop-' + conversationId, requestId])).digest('hex') }
    const cancelKnown = (): void => {
      for (const taskId of tasks) {
        if (cancelled.has(taskId)) continue
        cancelled.add(taskId)
        const pending = service.dispatch(conversationId, { version: 1, type: 'task.cancel', requestId: 'cancel-' + requestId, taskId }, () => {}).catch(() => {}).finally(() => cancellations.delete(pending))
        cancellations.add(pending)
      }
    }
    const abort = (): void => {
      clearPreview()
      try {
        const outcome = runtime.cancelInboxTrigger(inboxKey)
        cancelOutcome = outcome
        for (const taskId of outcome.taskIds) cancelled.add(taskId)
      } catch { cancelOutcome = { cancelledBeforeAdmission: false, uncertainEffects: true, alreadyFinished: false } }
      context?.onCancelOutcome?.(cancelOutcome)
      // Frame-scoped cancellation is still a fallback for tasks observed at the
      // same boundary; durable intent handles queued and pre-creation claims.
      if (!cancelOutcome.alreadyFinished) queueMicrotask(cancelKnown)
    }
    signal.addEventListener('abort', abort, { once: true })
    try {
      runtime.store.putDoc('client_bot_request_v1', JSON.stringify(['desktop-' + conversationId, requestId]), { botId: saved.id, turnId })
      await service.dispatch(conversationId, { version: 1, type: 'chat.send', requestId, text: contextualPrompt(saved, prompt, registry.recentCompletedTurns(saved.id)) }, frame => {
        if (frame.version !== 1 || frame.conversationId !== conversationId || frame.requestId !== requestId) return
        if (frame.type === 'preview' && typeof frame.text === 'string') updatePreview(frame.text, frame.previewId)
        if (['reply', 'receipt', 'stopped', 'error', 'request.error'].includes(frame.type)) clearPreview()
        if (frame.type === 'task' && typeof frame.text === 'string') {
          // chatTurn emits only tasks matching this conversation AND durable
          // trigger identity. Defer control writes until its transaction exits.
          tasks.add(frame.text)
          if (signal.aborted) queueMicrotask(cancelKnown)
        }
        if (frame.type === 'reply' && typeof frame.text === 'string') reply = frame.text
        if (frame.type === 'receipt') { received = true; reply = receiptReply(frame, requestId) }
        if (frame.type === 'stopped') stopped = true
        if (frame.type === 'error' || frame.type === 'request.error') throw new Error('The shared Runtime could not complete this turn.')
      })
      await Promise.all(cancellations)
      if ((signal.aborted && !cancelOutcome?.alreadyFinished) || stopped) throw abortError()
      // chatTurn includes "Needs approval · <task>" in its terminal reply. Keep
      // that committed status visible; the shared task/approval inspector owns it.
      if (reply?.trim()) return reply
      if (received) return 'Message already admitted. The result may be queued, running, or outside the current history page. Inspect task history; retrying this identity will not submit it again.'
      throw new Error('The shared Runtime finished without a committed reply.')
    } finally { clearPreview(); signal.removeEventListener('abort', abort) }
  }
  const adapters: Record<string, Record<string, ClientTurnExecutor>> = { local: Object.create(null) as Record<string, ClientTurnExecutor> }
  for (const agent of configured) {
    adapters.local[agent.id] = async (bot, prompt, history, signal, context) => {
      turnContext(context)
      const saved = requireBot(bot, agent.id)
      if (signal.aborted) throw abortError()
      // Stable per-Bot worker IDs keep the existing Runtime workspace semantics.
      const workerId = 'client-bot-' + createHash('sha256').update(saved.id).digest('hex').slice(0, 40)
      const reportCancellation = () => context?.onCancelOutcome?.({ cancelledBeforeAdmission: false, uncertainEffects: true, alreadyFinished: false })
      signal.addEventListener('abort', reportCancellation, { once: true })
      let result
      try { result = await local!.run(agent.id, contextualPrompt(saved, prompt, history), workerId, signal) }
      finally { signal.removeEventListener('abort', reportCancellation) }
      if (signal.aborted || result.aborted) throw abortError()
      if (result.code !== 0 || result.timedOut || result.truncated || !result.stdout.trim()) throw new Error('Configured Agent execution failed or its output was incomplete. External effects may have occurred; inspect the Agent before retrying.')
      return result.stdout.trim()
    }
  }
  const devices = loadLocalAgentConfig(home, env).devices
  const transport = remoteTransport ?? createSshTransport({ env })
  const cached = new Map<string, string[]>()
  let closed = false
  const clientId = devices.length ? runtime.store.atomic(() => {
    const prior = runtime.store.getDoc<{ id: string }>('client_remote_identity_v1', 'owner')
    if (prior) return prior.id
    const id = randomUUID(); runtime.store.putDoc('client_remote_identity_v1', 'owner', { id }); return id
  }, 'immediate') : ''
  const matchesSaved = (device: typeof devices[number]) => registry.listDevices().some(saved => saved.id === device.id && saved.alias === device.alias)
  const probeHost = async (alias: string): Promise<boolean> => {
    const device = devices.find(device => device.alias === alias && matchesSaved(device))
    if (!device || closed) return false
    try {
      const reply = validateRemoteReply(await transport.request(alias, { version: 1, type: 'hello' }))
      if (reply.type !== 'inventory') throw new Error('Remote inventory unavailable.')
      cached.set(device.id, reply.engines)
      const engines: Record<string, ClientTurnExecutor> = Object.create(null) as Record<string, ClientTurnExecutor>
      for (const engine of reply.engines) engines[engine] = async (bot, prompt, history, signal, context) => {
        const turnId = turnContext(context)
        const saved = registry.getProfile(bot.id)
        if (closed || !matchesSaved(device) || !saved || saved.device !== device.id || saved.engine !== engine || bot.engine !== engine || bot.device !== device.id || saved.toolScope !== 'default' || bot.toolScope !== 'default' || !saved.executionEnabled || saved.validation !== 'validated' || !cached.get(device.id)?.includes(engine)) throw new Error('Configured remote Bot unavailable.')
        if (signal.aborted) throw abortError()
        const identity = { clientId, botId: saved.id, turnId, engine }
        const reference = registry.bindRemoteTurn({ ...identity, deviceId: device.id, alias: device.alias })
        const frame: RemoteRequest = { version: 1, type: 'run', ...identity, name: saved.name, purpose: saved.purpose, prompt, history: history.slice(-10).filter(row => row.status === 'completed').map(row => ({ prompt: row.prompt.slice(0, 2000), reply: (row.reply ?? '').slice(0, 2000), status: 'completed' })) }
        const requestRemote = async (frame: RemoteRequest): Promise<RemoteReply> => {
          try { return validateRemoteReply(await transport.request(device.alias, frame)) }
          catch (error) { cached.delete(device.id); throw error }
        }
        let cancellation: Promise<void> | undefined
        const abort = () => {
          try { registry.noteRemoteCancellation(saved.id, turnId, reference) } catch { /* Preserve uncertainty if audit storage is unavailable. */ }
          context?.onCancelOutcome?.({ cancelledBeforeAdmission: false, uncertainEffects: true, alreadyFinished: false })
          cancellation ??= transport.request(device.alias, { version: 1, type: 'cancel', ...identity }).then(reply => {
            const checked = validateRemoteReply(reply)
            if (checked.type === 'turn' && checked.turn?.id === reference.receiptId && checked.cancellation) {
              registry.noteRemoteCancellation(saved.id, turnId, reference, checked.cancellation)
              registry.reconcileRemoteTurn(saved.id, turnId, reference, { receiptId: checked.turn.id, ...checked.turn })
              context?.onCancelOutcome?.(checked.cancellation)
            }
          }).catch(() => { cached.delete(device.id) })
        }
        signal.addEventListener('abort', abort, { once: true })
        try {
          let result: RemoteReply
          try { result = await requestRemote(frame) }
          catch {
            // A lost SSH stream is not a failed/cancelled action. Reconnect only
            // to read its SAME receipt; never generate a new execution identity.
            result = await requestRemote({ version: 1, type: 'status', ...identity })
          }
          const deadline = Date.now() + 120_000
          while (result.type === 'turn' && result.turn?.status === 'running' && Date.now() < deadline && !signal.aborted) {
            await delay(200)
            result = await requestRemote({ version: 1, type: 'status', ...identity })
          }
          if (result.type === 'turn' && result.turn) registry.reconcileRemoteTurn(saved.id, turnId, reference, { receiptId: result.turn.id, ...result.turn })
          if (signal.aborted) throw abortError()
          if (result.type !== 'turn' || result.turn?.status !== 'completed' || result.turn.truncated || !result.turn.reply?.trim()) throw new Error('Remote result unavailable or incomplete; external effects may be unknown. Reconnect with the same identity.')
          return result.turn.reply
        } finally { signal.removeEventListener('abort', abort); await cancellation }
      }
      adapters[device.id] = engines
      return true
    } catch { cached.delete(device.id); return false }
  }
  const refreshing = new Map<string, Promise<BotTurn>>()
  const validateEndpoint = (reference: RemoteTurnReference): void => {
    const bot = registry.getProfile(reference.botId)
    const configured = devices.find(device => device.id === reference.deviceId && device.alias === reference.alias)
    const owner = runtime.store.getDoc<{ id: string }>('client_remote_identity_v1', 'owner')
    if (closed || !bot || bot.device !== reference.deviceId || bot.engine !== reference.engine || !configured || !matchesSaved(configured) || owner?.id !== reference.clientId || reference.receiptId !== remoteTurnReceiptId(reference.clientId, reference.botId, reference.turnId)) throw new ClientRefreshError(409, 'remote_reference_changed', 'The original remote endpoint binding changed. Restore and verify it before refreshing.')
  }
  const refreshTurn = async (botId: string, turnId: string): Promise<BotTurn> => {
    const turn = registry.findTurn(botId, turnId)
    if (!turn) throw new ClientRefreshError(404, 'remote_turn_not_found', 'Turn not found in this Bot.')
    if (turn.status === 'completed' || turn.status === 'running') return turn
    const reference = registry.remoteTurnReference(botId, turnId)
    if (!reference) throw new ClientRefreshError(404, 'remote_receipt_not_found', 'This turn has no durable remote receipt reference.')
    validateEndpoint(reference)
    const key = JSON.stringify([botId, turnId])
    const existing = refreshing.get(key)
    if (existing) return existing
    if (refreshing.size >= 4) throw new ClientRefreshError(429, 'remote_refresh_overloaded', 'Remote status refresh capacity reached.')
    const work = (async () => {
      let timer: ReturnType<typeof setTimeout> | undefined
      try {
        const timeout = new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new ClientRefreshError(503, 'remote_status_unavailable', 'Remote status is unavailable. The original outcome remains uncertain.')), refreshTimeoutMs) })
        const result = validateRemoteReply(await Promise.race([transport.request(reference.alias, { version: 1, type: 'status', clientId: reference.clientId, botId, turnId, engine: reference.engine }), timeout]))
        validateEndpoint(reference)
        if (result.type !== 'turn' || !result.turn) throw new ClientRefreshError(503, 'remote_status_unavailable', 'The original remote receipt is not available. Its outcome remains uncertain.')
        if (result.turn.id !== reference.receiptId) throw new ClientRefreshError(409, 'remote_receipt_mismatch', 'Remote status did not match the original receipt.')
        return registry.reconcileRemoteTurn(botId, turnId, reference, { receiptId: result.turn.id, ...result.turn })
      } catch (error) {
        if (error instanceof ClientRefreshError) throw error
        if (error instanceof RangeError) throw new ClientRefreshError(409, 'remote_receipt_mismatch', 'Remote evidence did not match the original receipt.')
        throw new ClientRefreshError(503, 'remote_status_unavailable', 'Remote status is unavailable. The original outcome remains uncertain.')
      } finally { clearTimeout(timer) }
    })()
    refreshing.set(key, work)
    try { return await work } finally { if (refreshing.get(key) === work) refreshing.delete(key) }
  }
  let next = 0
  const warm = async () => { while (!closed && next < devices.length) { const device = devices[next++]; await probeHost(device.alias) } }
  const ready = Promise.all([warm(), warm()]).then(() => {})
  return {
    runTurn,
    adapters,
    ready,
    probeHost,
    refreshTurn,
    async close() { closed = true; cached.clear(); await transport.close(); await ready },
    inventory: () => [
      { id: 'local', label: 'Local device', status: 'ready', engines: ['ds-agent', ...configured.map(agent => agent.id)], toolScopes: ['conversation'] },
      ...registry.listDevices().filter(device => device.id !== 'local').map(device => ({ id: device.id, label: device.label, status: !closed && cached.has(device.id) ? 'ready' : 'offline', engines: !closed ? [...(cached.get(device.id) ?? [])] : [] })),
    ],
  }
}
