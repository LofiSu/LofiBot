import type { ModelMessage, ToolSpec } from '../harness/model.ts'

/** All token counts are input estimates unless explicitly reserved for output. */
export interface ContextBudgetConfig {
  contextWindowTokens: number
  reservedOutputTokens: number
  safetyMarginTokens: number
  triggerThreshold: number
  targetInputTokens: number
  keepRecentTokens: number
  maxSummaryTokens: number
  maxMemoryTokens: number
  maxRetrievedTokens: number
}

/** Provider implementations must include protocol framing, tools and image costs. */
export interface TokenEstimator {
  estimateText(text: string): number
  estimateMessages(messages: ModelMessage[], tools: ToolSpec[]): number
}

export interface ContextTokenUsage {
  total: number
  system: number
  task: number
  compaction: number
  tools: number
  history: number
  memory: number
  retrieval: number
  outputReserved: number
}

export interface ContextBuildInput {
  messages: ModelMessage[]
  tools: ToolSpec[]
  budget?: Partial<ContextBudgetConfig>
  estimator?: TokenEstimator
  optionalMemory?: string
  optionalRetrieved?: string
}

export interface ContextBuildResult {
  messages: ModelMessage[]
  tools: ToolSpec[]
  tokenUsage: ContextTokenUsage
  decision: { action: 'continue' | 'compact'; reason?: string }
}
