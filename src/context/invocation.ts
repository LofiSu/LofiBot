import type { Completion, CompletionRequest, Model } from '../harness/model.ts'
import { buildContext } from './builder.ts'
import { resolveContextBudget } from './budget.ts'

/** All stateless and provider invocations share the same mandatory-context gate. */
export function prepareCompletion(
  model: Pick<Model, 'contextBudget' | 'tokenEstimator' | 'defaultOutputTokens'>,
  request: CompletionRequest,
): CompletionRequest {
  const budget = resolveContextBudget(model.contextBudget)
  const requested = request.maxOutputTokens ?? model.defaultOutputTokens ?? budget.reservedOutputTokens
  if (!Number.isSafeInteger(requested) || requested < 1 || budget.reservedOutputTokens < 1) {
    throw new Error('Invalid model output token limit')
  }
  const context = buildContext({
    messages: request.messages, tools: request.tools,
    budget, estimator: model.tokenEstimator,
  })
  return { ...request, messages: context.messages, tools: context.tools,
    maxOutputTokens: Math.min(requested, budget.reservedOutputTokens) }
}

/** Preserve the concrete provider identity and optional capabilities. */
export async function completeWithContext(model: Model, request: CompletionRequest): Promise<Completion> {
  return model.complete(prepareCompletion(model, request))
}
