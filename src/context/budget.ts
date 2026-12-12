import type { ModelMessage, ToolSpec } from '../harness/model.ts'
import type { ContextBudgetConfig, TokenEstimator } from './types.ts'
export type { ContextBudgetConfig, TokenEstimator } from './types.ts'

export const DEFAULT_CONTEXT_BUDGET: Readonly<ContextBudgetConfig> = Object.freeze({
  contextWindowTokens: 200_000,
  reservedOutputTokens: 16_000,
  safetyMarginTokens: 8_000,
  triggerThreshold: 0.75,
  targetInputTokens: 140_000,
  keepRecentTokens: 20_000,
  maxSummaryTokens: 8_000,
  maxMemoryTokens: 10_000,
  maxRetrievedTokens: 10_000,
})

/** Scale only omitted defaults; explicit contradictory configuration is an error. */
export function resolveContextBudget(config: Partial<ContextBudgetConfig> = {}): ContextBudgetConfig {
  for (const [key, value] of Object.entries(config)) {
    if (!(key in DEFAULT_CONTEXT_BUDGET) || typeof value !== 'number' || !Number.isFinite(value)
      || (key === 'triggerThreshold' ? value <= 0 || value > 1 : !Number.isSafeInteger(value) || value < 0)) {
      throw new Error(`Invalid context budget: ${key}`)
    }
  }
  const window = config.contextWindowTokens ?? DEFAULT_CONTEXT_BUDGET.contextWindowTokens
  if (window < 1) throw new Error('Context window must be positive')
  const scale = Math.min(1, window / DEFAULT_CONTEXT_BUDGET.contextWindowTokens)
  const value = (key: keyof ContextBudgetConfig): number => config[key] ?? Math.floor(DEFAULT_CONTEXT_BUDGET[key] * scale)
  const reservedOutputTokens = value('reservedOutputTokens')
  const safetyMarginTokens = value('safetyMarginTokens')
  const capacity = window - reservedOutputTokens - safetyMarginTokens
  if (capacity < 1) throw new Error('Context output reserve and safety margin exhaust the window')
  let targetInputTokens = config.targetInputTokens ?? Math.min(capacity, Math.max(1, value('targetInputTokens')))
  if (targetInputTokens < 1 || targetInputTokens > capacity) throw new Error('Context target exceeds input capacity')
  if ((config.keepRecentTokens ?? 0) > targetInputTokens || (config.maxSummaryTokens ?? 0) > targetInputTokens) {
    throw new Error('Context history or summary budget exceeds target')
  }
  // A target at the trigger would immediately compact again on the next call.
  const trigger = Math.min(capacity, window * (config.triggerThreshold ?? DEFAULT_CONTEXT_BUDGET.triggerThreshold))
  targetInputTokens = Math.min(targetInputTokens, Math.max(1, Math.ceil(trigger) - 1))
  const result: ContextBudgetConfig = {
    contextWindowTokens: window, reservedOutputTokens, safetyMarginTokens,
    triggerThreshold: config.triggerThreshold ?? DEFAULT_CONTEXT_BUDGET.triggerThreshold,
    targetInputTokens,
    keepRecentTokens: Math.min(targetInputTokens, value('keepRecentTokens')),
    maxSummaryTokens: Math.min(targetInputTokens, value('maxSummaryTokens')),
    maxMemoryTokens: value('maxMemoryTokens'), maxRetrievedTokens: value('maxRetrievedTokens'),
  }
  if (result.keepRecentTokens > targetInputTokens || result.maxSummaryTokens > targetInputTokens) {
    throw new Error('Context history or summary budget exceeds target')
  }
  return result
}

/** A deliberately conservative UTF-8 byte bound when no reliable tokenizer exists. */
function fallbackText(text: string): number { return Buffer.byteLength(text, 'utf8') }

function fallbackMessages(messages: ModelMessage[], tools: ToolSpec[]): number {
  let tokens = 3
  if (tools.length) tokens += fallbackText(JSON.stringify(tools)) + 12
  for (const message of messages) {
    tokens += 8 + fallbackText(message.role) + fallbackText(message.content)
    if (message.name) tokens += fallbackText(message.name)
    if (message.toolCallId) tokens += fallbackText(message.toolCallId)
    if (message.toolCalls?.length) tokens += fallbackText(JSON.stringify(message.toolCalls))
    // Image dimensions are not available in ModelMessage. Reserve the larger of
    // a high-resolution allowance and encoded payload size; never treat it as free.
    if (message.toolImage) tokens += Math.max(16_384, fallbackText(message.toolImage.data))
  }
  return tokens
}

function safeEstimate(estimate: () => number, fallback: () => number): number {
  try {
    const value = estimate()
    if (Number.isFinite(value) && value >= 0 && value <= Number.MAX_SAFE_INTEGER) return Math.ceil(value)
  } catch { /* Provider tokenizer failure must not disable budget enforcement. */ }
  return fallback()
}

export function createTokenEstimator(provider?: TokenEstimator): TokenEstimator {
  return {
    estimateText: text => provider
      ? safeEstimate(() => provider.estimateText(text), () => fallbackText(text))
      : fallbackText(text),
    estimateMessages: (messages, tools) => provider
      ? safeEstimate(() => provider.estimateMessages(messages, tools), () => fallbackMessages(messages, tools))
      : fallbackMessages(messages, tools),
  }
}
