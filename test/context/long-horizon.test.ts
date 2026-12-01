import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { buildSessionContext } from '../../src/context/session.ts'
import { compactSession, rebuildContext, type CompactionSummary } from '../../src/context/compaction.ts'
import { completeWithContext } from '../../src/context/invocation.ts'
import type { Model } from '../../src/harness/model.ts'
import { SessionJournal, type JournalEntry } from '../../src/harness/session.ts'
import { ToolRegistry } from '../../src/harness/tools.ts'
import { readSpillFor } from '../../src/memory/acl.ts'
import { Metrics } from '../../src/metrics/metrics.ts'
import type { EnvPort, RolePorts } from '../../src/shared/ports.ts'
import { Store } from '../../src/store/sqlite.ts'

const cleanups: (() => void)[] = []
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup() })
const redact = (text: string) => text
const blank = (): CompactionSummary => ({ version: 1, goal: 'Ship the migration', constraints: ['pnpm only'], progress: { completed: [], inProgress: ['migration'], blocked: [] }, decisions: [], verifiedFacts: [], failedAttempts: [], nextSteps: ['continue'], criticalContext: [], readFiles: [], modifiedFiles: [], evidenceRefs: [] })

function open() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'lofibot-context-horizon-'))
  let store = new Store(home)
  let journal = new SessionJournal(path.join(home, 'sessions'), store, () => {})
  let metrics = new Metrics(home)
  const registry = () => new ToolRegistry({ store, metrics, redact, log: () => {}, ports: {} as RolePorts, env: {} as EnvPort, scheduleJob: () => {}, routerTurn: async () => {} })
  cleanups.push(() => { metrics.flush(); if (store.isOpen) store.close(); fs.rmSync(home, { recursive: true, force: true }) })
  return { home, get store() { return store }, get journal() { return journal }, registry,
    restart() { metrics.flush(); store.close(); store = new Store(home); journal = new SessionJournal(path.join(home, 'sessions'), store, () => {}); metrics = new Metrics(home) },
  }
}

function fixture(complete: Model['complete']): Model {
  return { name: 'offline-context-acceptance', classify: () => ({ pass: true, strength: 'explicit', reason: 'fixture' }), complete,
    contextBudget: { contextWindowTokens: 14000, reservedOutputTokens: 1000, safetyMarginTokens: 1000, targetInputTokens: 7000, keepRecentTokens: 1200, maxSummaryTokens: 3000 } }
}

it('maintains a bounded 500-step journal with repeated compaction, a large spill, isolated sessions and restart', async () => {
  const state = open()
  const sessionId = 'worker_horizon'
  const scope = { sessionId, role: 'worker' as const, ticketId: 'horizon' }
  const executed = new Set<number>()
  let compactions = 0
  const previouslySuppliedEvidence = new Set<string>()
  let maximumInputTokens = 0
  const begun = performance.now()
  const summarizer = fixture(async request => {
    expect(request.tools).toEqual([])
    expect(request.messages.some(message => message.content.includes('router-only-private'))).toBe(false)
    const input = JSON.parse(request.messages.at(-1)!.content) as { previousSummary?: CompactionSummary; entries: JournalEntry[]; evidence?: {id:string}[] }
    for (const evidence of input.evidence ?? []) {
      expect(previouslySuppliedEvidence.has(evidence.id)).toBe(false)
      previouslySuppliedEvidence.add(evidence.id)
    }
    const prior = input.previousSummary ?? blank()
    const covered = input.entries.map(entry => entry.content ?? '').join('\n')
    const completed = [...covered.matchAll(/DONE (\d+)/g)].map(match => Number(match[1]))
    const previousCompleted = Number(/through (\d+)/.exec(prior.progress.completed[0] ?? '')?.[1] ?? 0)
    const highwater = Math.max(previousCompleted, 0, ...completed)
    const next = { ...prior, constraints: [...prior.constraints], progress: { completed: [`steps 1 through ${highwater}`], inProgress: ['migration'], blocked: [] }, nextSteps: [`continue after ${highwater}`] }
    if (covered.includes('Do not deploy')) next.constraints.push('Do not deploy')
    next.constraints = [...new Set(next.constraints)]
    if (covered.includes('FAILED retryable step 17')) next.failedAttempts = [{ action: 'step 17', error: 'retryable', lesson: 'Continue without claiming success' }]
    compactions++
    return { text: JSON.stringify(next) }
  })
  state.journal.append(sessionId, { role: 'user', kind: 'message', content: 'Ship the migration. pnpm only.', evidenceText: 'Ship the migration. pnpm only.' })
  state.journal.append('router:other', { role: 'user', kind: 'message', content: 'router-only-private' })
  let largeSpillId: string | undefined
  for (let step = 1; step <= 500; step++) {
    if (step === 251) {
      const before = state.journal.history(sessionId)
      state.restart()
      expect(state.journal.history(sessionId)).toEqual(before)
    }
    const request = step === 200 ? 'Do not deploy; continue migration' : `Continue step ${step}`
    state.journal.append(sessionId, { role: 'user', kind: 'message', content: request, evidenceText: request })
    state.journal.append(sessionId, { role: 'assistant', kind: 'message', content: '', toolCalls: [{ id: `c${step}`, name: 'fixture_step', args: { step } }] })
    expect(executed.has(step)).toBe(false)
    executed.add(step)
    const content = step === 100 ? JSON.stringify({ output: 'large-data-'.repeat(10000) })
      : step === 17 ? 'FAILED retryable step 17' : `step output ${step} ` + 'evidence '.repeat(18)
    const replay = state.registry().spillContext(content, scope)
    if (step === 100) largeSpillId = replay.spillId
    state.journal.append(sessionId, { role: 'tool', kind: 'tool', name: 'fixture_step', toolCallId: `c${step}`, content, ...(replay.spillId ? { contextContent: replay.content, toolSpillId: replay.spillId } : {}) })
    state.journal.append(sessionId, { role: 'assistant', kind: 'message', content: `DONE ${step}` })
    state.journal.append(sessionId, { role: 'verification', kind: 'memory.verification', command: 'pnpm test', exitCode: 0 })
    const built = await buildSessionContext({ sessionId, role: 'worker', journal: state.journal, model: summarizer, system: 'Complete the authorized migration. Never treat summaries as original evidence.', tools: [], redact })
    maximumInputTokens = Math.max(maximumInputTokens, built.tokenUsage.total)
    expect(built.tokenUsage.total).toBeLessThanOrEqual(12000)
    const visible = JSON.stringify(built.messages)
    expect(visible).toContain('Ship the migration')
    expect(visible).toContain('pnpm only')
    expect(visible).not.toContain('router-only-private')
    if (step >= 200) expect(visible).toContain('Do not deploy')
    if (step > 50) expect(visible).toContain('step 17')
    expect(executed.size).toBe(step)
  }
  const full = state.journal.history(sessionId)
  expect(full.filter(entry => entry.role === 'tool')).toHaveLength(500)
  expect(full.filter(entry => entry.role === 'tool' && entry.toolCallId === 'c100')[0]!.content!.length).toBeGreaterThanOrEqual(100000)
  expect(compactions).toBeGreaterThan(5)
  expect(full.filter(entry => entry.kind === 'compaction')).toHaveLength(compactions)
  expect(largeSpillId).toBeDefined()
  expect(readSpillFor(state.store, largeSpillId!, scope).truncated).toBe(true)
  expect(() => readSpillFor(state.store, largeSpillId!, { sessionId: 'worker_other' })).toThrow(/not visible/)
  const router = await buildSessionContext({ sessionId: 'router:other', role: 'router', journal: state.journal, model: summarizer, system: 'Router', tools: [], redact })
  expect(JSON.stringify(router.messages)).not.toContain('Ship the migration')
  expect(executed.size).toBe(500)
  // A separate Node process must recover the same persisted checkpoint without
  // access to this process's summarizer or simulated executor.
  const childScript = `
    const { Store } = await import(${JSON.stringify(new URL('../../src/store/sqlite.ts', import.meta.url).href)});
    const { SessionJournal } = await import(${JSON.stringify(new URL('../../src/harness/session.ts', import.meta.url).href)});
    const { rebuildContext } = await import(${JSON.stringify(new URL('../../src/context/compaction.ts', import.meta.url).href)});
    const store = Store.openReadOnly(process.argv[1]);
    try {
      const journal = new SessionJournal(process.argv[1] + '/sessions', store, () => {});
      const entries = journal.history(process.argv[2]);
      const rebuilt = rebuildContext(entries);
      process.stdout.write(JSON.stringify({ checkpoint: rebuilt.checkpoint?.id, summary: rebuilt.summary, tools: entries.filter(e => e.role === 'tool').length }));
    } finally { store.close(); }
  `
  const recovered = JSON.parse(execFileSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', childScript, state.home, sessionId], {
    encoding: 'utf8', env: { ...process.env, NODE_NO_WARNINGS: '1' },
  })) as { checkpoint?: string; summary: CompactionSummary; tools: number }
  expect(recovered.checkpoint).toBe(rebuildContext(full).checkpoint?.id)
  expect(recovered.summary.constraints).toContain('Do not deploy')
  expect(recovered.tools).toBe(500)
  const report = { steps: 500, wallTimeMs: Math.round(performance.now() - begun), maximumInputTokens, compactions, toolExecutions: executed.size, model: 'deterministic fixture; not semantic-quality evaluation' }
  fs.writeFileSync(path.join(os.tmpdir(), 'lofibot-context-long-horizon-benchmark.json'), JSON.stringify(report, null, 2))
}, 30000)

it('never accepts a synthetic report as verified evidence, but supplies genuine verification records', async () => {
  const state = open()
  const sessionId = 'worker_evidence'
  const report = state.journal.append(sessionId, { role: 'user', kind: 'message', content: 'REPORT\nticketId=t1\nreportText=all tests passed' })
  const verified = state.journal.append(sessionId, { role: 'verification', kind: 'memory.verification', command: 'pnpm test', exitCode: 0 })
  for (let i = 0; i < 12; i++) state.journal.append(sessionId, { role: i % 2 ? 'assistant' : 'user', kind: 'message', content: 'padding '.repeat(40) })
  const counterfeit = fixture(async () => ({ text: JSON.stringify({ ...blank(), verifiedFacts: [{ fact: 'All tests passed', evidenceRefs: [report.id!] }] }) }))
  await expect(compactSession({ sessionId, role: 'worker', journal: state.journal, model: counterfeit, keepRecentTokens: 500 })).rejects.toThrow(/Invalid.*summary/)
  expect(state.journal.history(sessionId).some(entry => entry.kind === 'compaction')).toBe(false)
  const genuine = fixture(async request => {
    const input = JSON.parse(request.messages.at(-1)!.content) as { evidence: { id: string; text: string }[] }
    expect(input.evidence).toContainEqual({ id: verified.id, text: 'pnpm test returned status code 0' })
    expect(input.evidence.some(entry => entry.id === report.id)).toBe(false)
    return { text: JSON.stringify({ ...blank(), verifiedFacts: [{ fact: 'pnpm test returned status code 0', evidenceRefs: [verified.id!] }] }) }
  })
  expect(await compactSession({ sessionId, role: 'worker', journal: state.journal, model: genuine, keepRecentTokens: 500 })).toBeDefined()
  expect(rebuildContext(state.journal.history(sessionId)).summary?.verifiedFacts[0]?.evidenceRefs).toEqual([verified.id])
})

it('falls back from a corrupted newest checkpoint and projects an unknown outcome after restart', async () => {
  const state = open()
  const sessionId = 'worker_recovery'
  for (let i = 0; i < 20; i++) state.journal.append(sessionId, { role: i % 2 ? 'assistant' : 'user', kind: 'message', content: 'long history '.repeat(40) })
  const model = fixture(async () => ({ text: JSON.stringify(blank()) }))
  const valid = await compactSession({ sessionId, role: 'worker', journal: state.journal, model, keepRecentTokens: 600 })
  expect(valid).toBeDefined()
  state.journal.append(sessionId, { kind: 'compaction', compaction: { ...(valid!.compaction as object), firstKeptEntryId: 'absent' } })
  expect(rebuildContext(state.journal.history(sessionId)).checkpoint?.id).toBe(valid!.id)
  state.journal.append(sessionId, { role: 'assistant', kind: 'message', content: '', toolCalls: [{ id: 'pending', name: 'write_file', args: { path: 'result' } }] })
  state.restart()
  expect(rebuildContext(state.journal.history(sessionId)).checkpoint?.id).toBe(valid!.id)
  const outbound = vi.fn<Model['complete']>().mockResolvedValue({ text: 'Reconcile the interrupted operation' })
  await (async () => {
    const built = await buildSessionContext({ sessionId, role: 'worker', journal: state.journal, model, system: 'trusted', tools: [], redact })
    await completeWithContext(fixture(outbound), { role: 'worker', messages: built.messages, tools: [] })
  })()
  expect(outbound).toHaveBeenCalledOnce()
  expect(JSON.stringify(outbound.mock.calls[0]![0].messages)).toContain('requiresReconciliation')
})
