import { createHash } from 'node:crypto'
import { resolve } from 'node:path'
import type { ModelMessage } from '../harness/model.ts'
import type { Runtime } from '../runtime.ts'
import { createClientService } from './service.ts'
import type { ClientFrame } from './protocol.ts'
import type { ClientCancelOutcome, ClientTurnExecutor } from './routes.ts'
import type { BotProfile, ClientBotRegistry, RegistryDevice } from './registry.ts'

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
 * option is accepted for the launcher API; execution always uses Runtime's frozen
 * environment, including explicit LocalAgentSpec.env opt-ins.
 *
 * Conversation-only Bots call the SAME model directly with tools:[] and reject
 * every returned tool call; they never enter Runtime ingress or tool execution.
 * Canonical controller/registry turns own their durable history and receipts.
 * Remote saved devices stay offline until unified remote adapters are supplied.
 */
export function createClientExecutors({ runtime, registry, home }: { runtime: Runtime; registry: ClientBotRegistry; home: string; env?: NodeJS.ProcessEnv }): {
  inventory: () => Array<RegistryDevice & { label?: string }>
  runTurn: ClientTurnExecutor
  adapters: Record<string, Record<string, ClientTurnExecutor>>
} {
  if (resolve(home) !== resolve(runtime.home)) throw new Error('Executor profile must match the shared Runtime.')
  const local = runtime.localAgents
  const configured = local?.list() ?? []
  if (configured.some(agent => agent.id === 'ds-agent')) throw new Error('Local agent ID ds-agent is reserved for the shared LofiBot Runtime.')
  const service = createClientService({ runtime, home })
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
      await service.dispatch(conversationId, { version: 1, type: 'chat.send', requestId, text: contextualPrompt(saved, prompt) }, frame => {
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
    } finally { signal.removeEventListener('abort', abort) }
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
  return {
    runTurn,
    adapters,
    inventory: () => [
      { id: 'local', label: 'Local device', status: 'ready', engines: ['ds-agent', ...configured.map(agent => agent.id)], toolScopes: ['conversation'] },
      ...registry.listDevices().filter(device => device.id !== 'local').map(device => ({ id: device.id, label: device.label, status: 'offline', engines: [] })),
    ],
  }
}
