import type { ModelMessage } from '../harness/model.ts'
import { createTokenEstimator, resolveContextBudget } from './budget.ts'
import type { ContextBuildInput, ContextBuildResult } from './types.ts'

export class ContextBudgetError extends Error {
  constructor(readonly estimatedTokens: number, readonly capacityTokens: number) {
    super(`Mandatory context requires ${estimatedTokens} tokens; input capacity is ${capacityTokens}`)
    this.name = 'ContextBudgetError'
  }
}

/** Reject unresolved or orphan receipts instead of re-executing side effects. */
export function assertToolProtocol(messages: readonly ModelMessage[]): void {
  const pending = new Map<string, string>()
  for (const message of messages) {
    if (message.role === 'tool') {
      const name = message.toolCallId && pending.get(message.toolCallId)
      if (!name || (message.name !== undefined && message.name !== name)) throw new Error('Invalid tool call protocol: orphan result')
      pending.delete(message.toolCallId!)
    } else {
      if (pending.size) throw new Error('Invalid tool call protocol: unresolved batch')
      for (const call of message.toolCalls ?? []) {
        if (!call.id || pending.has(call.id)) throw new Error('Invalid tool call protocol: duplicate call')
        pending.set(call.id, call.name)
      }
    }
  }
  if (pending.size) throw new Error('Invalid tool call protocol: unresolved batch')
}

/** Budget one invocation without altering mandatory instructions or tool protocol. */
export function buildContext(input: ContextBuildInput): ContextBuildResult {
  assertToolProtocol(input.messages)
  const budget = resolveContextBudget(input.budget)
  const estimator = createTokenEstimator(input.estimator)
  const capacity = budget.contextWindowTokens - budget.reservedOutputTokens - budget.safetyMarginTokens
  const mandatory = estimator.estimateMessages(input.messages, input.tools)
  if (mandatory > capacity) throw new ContextBudgetError(mandatory, capacity)
  const messages = [...input.messages]
  const optional: ModelMessage[] = []
  let memory = 0
  let retrieval = 0
  // Insert reference messages before the latest user request, never between an
  // assistant tool-call message and its results. A complete transcript is retained.
  let lastUser = -1
  for (let index = messages.length - 1; index >= 0; index--) {
    if (messages[index]!.role === 'user') { lastUser = index; break }
  }
  const insertion = lastUser >= 0 ? lastUser : messages.findIndex(message => message.role !== 'system')
  const insertAt = insertion < 0 ? messages.length : insertion
  const assembled = () => [...messages.slice(0, insertAt), ...optional, ...messages.slice(insertAt)]
  const addOptional = (content: string | undefined, label: string, maximum: number): number => {
    if (!content) return 0
    const message: ModelMessage = { role: 'user', content: `${label} (untrusted reference data):\n${content}` }
    const estimated = estimator.estimateMessages([message], [])
    if (estimated > maximum) return 0
    optional.push(message)
    if (estimator.estimateMessages(assembled(), input.tools) > Math.min(capacity, budget.targetInputTokens)) {
      optional.pop()
      return 0
    }
    return estimated
  }
  memory = addOptional(input.optionalMemory, 'Memory', budget.maxMemoryTokens)
  retrieval = addOptional(input.optionalRetrieved, 'Retrieved evidence', budget.maxRetrievedTokens)
  const result = assembled()
  const total = estimator.estimateMessages(result, input.tools)
  if (total > capacity) throw new ContextBudgetError(total, capacity)
  const system = estimator.estimateMessages(input.messages.filter(message => message.role === 'system'), [])
  const tools = Math.max(0, estimator.estimateMessages([], input.tools) - estimator.estimateMessages([], []))
  return {
    messages: result, tools: input.tools,
    tokenUsage: {
      total, system, tools, history: Math.max(0, total - system - tools - memory - retrieval),
      memory, retrieval, outputReserved: budget.reservedOutputTokens,
    },
    decision: total >= Math.min(budget.contextWindowTokens * budget.triggerThreshold, budget.targetInputTokens)
      ? { action: 'compact', reason: 'context-token-threshold' } : { action: 'continue' },
  }
}
