import { describe, expect, it } from 'vitest'
import type { ModelMessage, ToolSpec } from '../src/harness/model.ts'
import { createTokenEstimator, DEFAULT_CONTEXT_BUDGET, resolveContextBudget } from '../src/context/budget.ts'
import { buildContext, ContextBudgetError } from '../src/context/builder.ts'

const messages: ModelMessage[] = [
  { role: 'system', content: 'Trusted instructions' },
  { role: 'user', content: 'Keep the original goal.' },
  { role: 'assistant', content: '', toolCalls: [{ id: 'c1', name: 'read', args: { path: 'file' } }] },
  { role: 'tool', name: 'read', toolCallId: 'c1', content: 'evidence' },
  { role: 'user', content: 'Continue with this constraint.' },
]
const tool: ToolSpec = { name: 'read', description: 'Read a file', parameters: { type: 'object' } }

describe('context budget foundation', () => {
  it('uses the proposed default budget and adapts unspecified budgets to smaller windows', () => {
    expect(resolveContextBudget()).toEqual(DEFAULT_CONTEXT_BUDGET)
    const small = resolveContextBudget({ contextWindowTokens: 1000 })
    expect(small.targetInputTokens).toBeLessThanOrEqual(1000 - small.reservedOutputTokens - small.safetyMarginTokens)
    expect(small.keepRecentTokens).toBeLessThanOrEqual(small.targetInputTokens)
    expect(small.maxSummaryTokens).toBeLessThanOrEqual(small.targetInputTokens)
  })

  it('rejects invalid thresholds, nonintegers and impossible explicit budgets', () => {
    for (const config of [
      { triggerThreshold: 0 }, { triggerThreshold: 1.1 }, { contextWindowTokens: NaN },
      { keepRecentTokens: -1 }, { reservedOutputTokens: 1.2 },
      { contextWindowTokens: 100, reservedOutputTokens: 100 },
      { contextWindowTokens: 1000, targetInputTokens: 2000 },
    ]) expect(() => resolveContextBudget(config)).toThrow()
  })

  it('counts tool definitions, arguments, results and multimodal payloads', () => {
    const estimator = createTokenEstimator()
    const plain = estimator.estimateMessages(messages, [])
    expect(estimator.estimateMessages(messages, [tool])).toBeGreaterThan(plain)
    expect(estimator.estimateMessages([...messages, { role: 'tool', content: 'x'.repeat(1000), toolCallId: 'c2' }], [])).toBeGreaterThan(plain + 900)
    expect(estimator.estimateMessages([{ role: 'assistant', content: '', toolCalls: [{ id: 'x', name: 'read', args: { text: 'x'.repeat(1000) } }] }], [])).toBeGreaterThan(1000)
    expect(estimator.estimateMessages([{ role: 'tool', content: '', toolImage: { mediaType: 'image/png', data: 'a', bytes: 1 } }], [])).toBeGreaterThan(4096)
    expect(estimator.estimateText('中文')).toBeGreaterThanOrEqual(2)
  })

  it('uses provider estimation and falls back for thrown or invalid results', () => {
    const custom = createTokenEstimator({ estimateText: () => 9, estimateMessages: () => 31 })
    expect(custom.estimateText('word')).toBe(9)
    expect(custom.estimateMessages(messages, [])).toBe(31)
    for (const result of [NaN, Infinity, -1]) {
      const invalid = createTokenEstimator({ estimateText: () => result, estimateMessages: () => result })
      expect(invalid.estimateText('word')).toBeGreaterThan(0)
      expect(invalid.estimateMessages(messages, [])).toBeGreaterThan(0)
    }
    expect(createTokenEstimator({ estimateText: () => { throw Error('offline') }, estimateMessages: () => { throw Error('offline') } }).estimateMessages(messages, [])).toBeGreaterThan(0)
  })

  it('preserves every mandatory message and tool batch without mutating inputs', () => {
    const result = buildContext({ messages, tools: [tool] })
    expect(result.messages).toEqual(messages)
    expect(result.tools).toEqual([tool])
    expect(result.tokenUsage.total).toBeGreaterThan(0)
    expect(result.tokenUsage.tools).toBeGreaterThan(0)
    expect(result.tokenUsage.outputReserved).toBe(16000)
    expect(result.decision.action).toBe('continue')
  })

  it('requests compaction before the hard limit and rejects mandatory overflow', () => {
    const input: ModelMessage[] = [{ role: 'user', content: 'x'.repeat(760) }]
    const budget = { contextWindowTokens: 1000, reservedOutputTokens: 100, safetyMarginTokens: 50, targetInputTokens: 700 }
    expect(buildContext({ messages: input, tools: [], budget }).decision.action).toBe('compact')
    expect(() => buildContext({ messages: [{ role: 'user', content: 'x'.repeat(900) }], tools: [], budget })).toThrow(ContextBudgetError)
  })

  it('drops optional retrieval whole before memory when they do not fit', () => {
    const base: ModelMessage[] = [{ role: 'system', content: 'rules' }, { role: 'user', content: 'request' }]
    const result = buildContext({ messages: base, tools: [], optionalMemory: 'memory '.repeat(10), optionalRetrieved: 'retrieved '.repeat(30), budget: { contextWindowTokens: 400, reservedOutputTokens: 40, safetyMarginTokens: 20, targetInputTokens: 280, maxMemoryTokens: 160, maxRetrievedTokens: 350 } })
    expect(result.tokenUsage.memory).toBeGreaterThan(0)
    expect(result.tokenUsage.retrieval).toBe(0)
    expect(result.messages.at(-1)).toEqual(base.at(-1))
    expect(result.messages[0]).toEqual(base[0])
    expect(result.messages.some(m => m.content.includes('untrusted'))).toBe(true)
    expect(base).toHaveLength(2)
  })
})

it('rejects incomplete or orphan tool batches before invocation', () => {
  expect(() => buildContext({ tools: [], messages: [
    { role: 'user', content: 'task' },
    { role: 'assistant', content: '', toolCalls: [{ id: 'pending', name: 'bash', args: {} }] },
    { role: 'user', content: 'resume' },
  ] })).toThrow(/tool.*protocol/i)
  expect(() => buildContext({ tools: [], messages: [{ role: 'tool', content: 'orphan', toolCallId: 'missing' }] })).toThrow(/tool.*protocol/i)
})

it('separates the trigger threshold from the lower post-compaction target', () => {
  const budget = { contextWindowTokens: 1000, reservedOutputTokens: 100, safetyMarginTokens: 50, targetInputTokens: 700, triggerThreshold: 0.8 }
  expect(buildContext({ messages: [{ role: 'user', content: 'x'.repeat(740) }], tools: [], budget }).decision.action).toBe('continue')
  expect(buildContext({ messages: [{ role: 'user', content: 'x'.repeat(800) }], tools: [], budget }).decision.action).toBe('compact')
})

it('clamps compaction targets strictly below the effective trigger', () => {
  for (const targetInputTokens of [500, 700]) {
    const budget = resolveContextBudget({ contextWindowTokens: 1000, triggerThreshold: 0.5, targetInputTokens })
    expect(budget.targetInputTokens).toBe(499)
  }
  expect(resolveContextBudget({ contextWindowTokens: 1000, triggerThreshold: 0.1 }).targetInputTokens).toBe(99)
})
