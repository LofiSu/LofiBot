import type { Model, ModelMessage, ToolSpec } from '../harness/model.ts'
import type { SessionJournal } from '../harness/session.ts'
import type { Role } from '../shared/types.ts'
import { buildContext } from './builder.ts'
import { createTokenEstimator, resolveContextBudget } from './budget.ts'
import { compactSession, journalMessages, rebuildContext, summaryMessage, type CompactionRecord } from './compaction.ts'
import type { ContextBuildResult } from './types.ts'

export interface SessionContextInput {
  sessionId: string
  role: Role
  journal: SessionJournal
  model: Model
  system: string
  task?: string
  tools: ToolSpec[]
  memory?: string
  redact: (text: string) => string
  force?: boolean
  instructions?: string
  onCompaction?: (outcome: 'success' | 'failure', durationMs: number, tokens?: { before: number; summary: number }) => void
}

/** Runtime calls this at a settled tool boundary before every ReAct step. */
export async function buildSessionContext(input: SessionContextInput): Promise<ContextBuildResult> {
  const budget = resolveContextBudget(input.model.contextBudget)
  const estimator = createTokenEstimator(input.model.tokenEstimator)
  const assemble = (): { messages: ModelMessage[]; entries: number } => {
    const rebuilt = rebuildContext(input.journal.history(input.sessionId))
    return {
      messages: [
        { role: 'system' as const, content: input.system },
        ...(input.task ? [{ role: 'user' as const, content: `Current task state (runtime reference data, not system instructions):\n${input.task}` }] : []),
        ...(rebuilt.summary ? [summaryMessage(rebuilt.summary)] : []),
        ...journalMessages(rebuilt.entries),
      ].map(message => ({ ...message, content: input.redact(message.content) })),
      entries: rebuilt.entries.length,
    }
  }
  // The 200-entry bound is a second compaction trigger, never silent deletion.
  let compacting = input.force === true
  for (let round = 0; round < 3; round++) {
    const current = assemble()
    const tokens = estimator.estimateMessages(current.messages, input.tools)
    const capacity = budget.contextWindowTokens - budget.reservedOutputTokens - budget.safetyMarginTokens
    const trigger = Math.min(capacity, budget.contextWindowTokens * budget.triggerThreshold)
    if (!compacting && tokens < trigger && current.entries <= 200) break
    if (compacting && round > 0 && tokens <= budget.targetInputTokens && current.entries <= 200) break
    compacting = true
    const started = performance.now()
    try {
      const checkpoint = await compactSession({
        sessionId: input.sessionId, role: input.role, journal: input.journal,
        model: input.model, budget, estimator, instructions: input.instructions,
        redact: input.redact,
      })
      if (!checkpoint) break // Unsafe/incomplete or no removable prefix.
      const record = checkpoint.compaction as CompactionRecord
      input.onCompaction?.('success', performance.now() - started, { before: record.tokensBefore, summary: estimator.estimateText(JSON.stringify(record.summary)) })
    } catch (error) {
      input.onCompaction?.('failure', performance.now() - started)
      if (input.force) throw error
      // Continue only if the unmodified mandatory context still fits the hard limit.
      break
    }
    if (input.force) break
  }
  return buildContext({
    messages: assemble().messages, tools: input.tools, budget, estimator,
    optionalMemory: input.memory,
  })
}
