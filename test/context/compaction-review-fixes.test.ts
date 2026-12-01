import { expect, it, vi } from 'vitest'
import { compactSession, planCompaction } from '../../src/context/compaction.ts'
import { createTokenEstimator } from '../../src/context/budget.ts'
import { ContextBudgetError } from '../../src/context/builder.ts'
import { buildSessionContext } from '../../src/context/session.ts'
import type { SessionJournal, JournalEntry } from '../../src/harness/session.ts'
import type { Model } from '../../src/harness/model.ts'
const entries = (): JournalEntry[] => Array.from({ length: 8 }, (_, i) => ({ id: `e${i}`, role: i % 2 ? 'assistant' : 'user', content: 'history '.repeat(60) }))
const summary = { version: 1, goal: 'task', constraints: [], progress: { completed: [], inProgress: [], blocked: [] }, decisions: [], verifiedFacts: [], failedAttempts: [], nextSteps: [], criticalContext: [], readFiles: [], modifiedFiles: [], evidenceRefs: [] }
it('retains a safe nonempty suffix with zero recent-token budget', () => {
  const plan = planCompaction(entries(), 0)!
  expect(plan.kept.length).toBeGreaterThan(0)
  expect(plan.covered.length).toBeGreaterThan(0)
})
it('inherits model window and estimator for manual compaction', async () => {
  const complete = vi.fn(async () => ({ text: JSON.stringify(summary) }))
  const estimateMessages = vi.fn(createTokenEstimator().estimateMessages)
  const model = { complete, contextBudget: { contextWindowTokens: 1000, keepRecentTokens: 0 }, tokenEstimator: { estimateText: () => 1, estimateMessages } }
  await expect(compactSession({ sessionId: 's', role: 'worker', journal: { history: entries, append: () => ({}) }, model })).rejects.toThrow(ContextBudgetError)
  expect(estimateMessages).toHaveBeenCalled()
  expect(complete).not.toHaveBeenCalled()
})
for (const stale of [false, true]) it(`does not retry model after ${stale ? 'stale snapshot' : 'commit failure'}`, async () => {
  const history = entries()
  const complete = vi.fn(async () => { if (stale) history.push({ id: 'new', role: 'user', content: 'new' }); return { text: JSON.stringify(summary) } })
  const append = vi.fn(() => { throw new Error('SQLite failure') })
  await expect(compactSession({ sessionId: 's', role: 'worker', journal: { history: () => history, append }, model: { complete }, keepRecentTokens: 500 })).rejects.toThrow(stale ? /changed/ : /SQLite/)
  expect(complete).toHaveBeenCalledTimes(1)
})
it('reports invalid manual summaries while allowing automatic fallback below capacity', async () => {
  const journal = { history: entries, append: () => ({}) } as unknown as SessionJournal
  const model: Model = { name: 'review-test', classify: () => ({ pass: true, strength: 'explicit', reason: 'test' }), complete: async () => ({ text: '{}' }), contextBudget: { keepRecentTokens: 500 } }
  const input = { sessionId: 's', role: 'worker' as const, journal, model, system: 'system', tools: [], redact: (s: string) => s }
  await expect(buildSessionContext({ ...input, force: true })).rejects.toThrow(/Invalid/)
  await expect(buildSessionContext({ ...input, model: { ...model, contextBudget: { contextWindowTokens: 20000, triggerThreshold: 0.01, keepRecentTokens: 500 } } })).resolves.toHaveProperty('messages')
})
