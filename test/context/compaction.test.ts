import { describe, expect, it } from 'vitest'
import { planCompaction, rebuildContext, validateSummary, compactSession } from '../../src/context/compaction.ts'
import type { JournalEntry } from '../../src/harness/session.ts'

const entry = (id: string, role: string, content: string, extra = {}): JournalEntry => ({ id, role, content, ...extra })
const summary = () => ({ version: 1, goal: 'Finish task', constraints: ['Use pnpm'], progress: { completed: [], inProgress: ['implementation'], blocked: [] }, decisions: [], verifiedFacts: [], failedAttempts: [], nextSteps: ['test'], criticalContext: [], readFiles: [], modifiedFiles: [], evidenceRefs: [] })
const history = () => Array.from({ length: 12 }, (_, i) => entry(`e${i}`, i % 2 ? 'assistant' : 'user', 'body '.repeat(40)))

describe('persistent context compaction', () => {
  it('chooses a token-aware complete turn boundary and does not split tool batches', () => {
    const entries = history()
    entries.splice(2, 2,
      entry('e2', 'assistant', '', { toolCalls: [{ id: 'call', name: 'bash', args: {} }] }),
      entry('e3', 'tool', 'ok', { toolCallId: 'call', name: 'bash' }))
    const plan = planCompaction(entries, 600)
    expect(plan).toBeDefined()
    expect(plan!.kept[0]!.role).toBe('user')
    expect(plan!.covered.some(e => e.id === 'e2')).toBe(plan!.covered.some(e => e.id === 'e3'))
  })
  it('defers unresolved calls and never fabricates tool receipts', () => {
    const entries = [...history(), entry('pending', 'assistant', '', { toolCalls: [{ id: 'p', name: 'bash', args: {} }] })]
    expect(planCompaction(entries, 300)).toBeUndefined()
  })
  it('validates nested schema and rejects invented evidence IDs', () => {
    expect(validateSummary(summary(), new Set())).toEqual(summary())
    expect(() => validateSummary({ ...summary(), verifiedFacts: [{ fact: 'green', evidenceRefs: ['fake'] }] }, new Set())).toThrow()
    expect(() => validateSummary({ ...summary(), progress: { completed: 'yes' } }, new Set())).toThrow()
  })
  it('rebuilds from a valid checkpoint and falls back when the newest cursor is missing', () => {
    const entries = history()
    const checkpoint = { kind: 'compaction', id: 'c1', compaction: { version: 1, summary: summary(), firstKeptEntryId: 'e6', coveredEntryIds: entries.slice(0, 6).map(e => e.id), tokensBefore: 1000 } }
    const bad = { ...checkpoint, id: 'c2', compaction: { ...checkpoint.compaction, firstKeptEntryId: 'missing' } }
    const rebuilt = rebuildContext([...entries, checkpoint, bad])
    expect(rebuilt.checkpoint?.id).toBe('c1')
    expect(rebuilt.entries.map(e => e.id)).toEqual(entries.slice(6).map(e => e.id))
  })
  it('does not persist invalid or tool-calling summaries', async () => {
    let appended = 0
    const journal = { history, append: () => { appended++; return {} } }
    const model = { complete: async () => ({ text: '{}', toolCalls: [{ id: 'bad', name: 'bash', args: {} }] }) }
    await expect(compactSession({ sessionId: 's', role: 'worker', journal, model, keepRecentTokens: 500 })).rejects.toThrow()
    expect(appended).toBe(0)
  })
  it('compacts incrementally using the prior summary and only newly covered records', async () => {
    const entries = history()
    const requests: string[] = []
    const journal = { history: () => entries, append: (_s: string, value: Record<string, unknown>) => { const e = { ...value, id: `c${entries.length}` }; entries.push(e); return e } }
    const model = { complete: async (request: { messages: { content: string }[] }) => { requests.push(request.messages.at(-1)!.content); return { text: JSON.stringify(summary()) } } }
    await compactSession({ sessionId: 's', role: 'worker', journal, model, keepRecentTokens: 500 })
    entries.push(entry('new1', 'user', 'new '.repeat(200)), entry('new2', 'assistant', 'ok'))
    await compactSession({ sessionId: 's', role: 'worker', journal, model, keepRecentTokens: 200 })
    expect(requests).toHaveLength(2)
    const second = JSON.parse(requests[1]!)
    expect(second.previousSummary.goal).toBe('Finish task')
    expect(second.entries.some((e: { id: string }) => e.id === 'e0')).toBe(false)
    expect(entries.filter(e => e.kind === 'compaction')).toHaveLength(2)
  })
})

it('continues incremental split-turn compaction with the same retained user anchor', async () => {
  const entries: JournalEntry[] = [entry('u', 'user', 'original goal'), ...Array.from({length:10},(_,i)=>entry(`a${i}`,'assistant','x'.repeat(200)))]
  const journal={history:()=>entries,append:(_s:string,v:Record<string,unknown>)=>{const e={...v,id:`c${entries.length}`};entries.push(e);return e}}
  const model={complete:async()=>({text:JSON.stringify(summary())})}
  expect(await compactSession({sessionId:'s',role:'worker',journal,model,keepRecentTokens:400})).toBeDefined()
  for(let i=10;i<20;i++) entries.push(entry(`a${i}`,'assistant','x'.repeat(200)))
  expect(await compactSession({sessionId:'s',role:'worker',journal,model,keepRecentTokens:400})).toBeDefined()
  expect(rebuildContext(entries).entries[0]?.id).toBe('u')
})
