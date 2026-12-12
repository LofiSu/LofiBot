import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { SessionJournal } from '../../src/harness/session.ts'
import { Store } from '../../src/store/sqlite.ts'
import { buildSessionContext } from '../../src/context/session.ts'
import type { Model } from '../../src/harness/model.ts'

const cleanups: (() => void)[] = []
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup() })
function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lofibot-context-session-'))
  let store = new Store(dir)
  cleanups.push(() => { if (store.isOpen) store.close(); fs.rmSync(dir, { recursive: true, force: true }) })
  return { journal: new SessionJournal(path.join(dir, 'sessions'), store, () => {}), restart() { store.close(); store = new Store(dir); return new SessionJournal(path.join(dir, 'sessions'), store, () => {}) } }
}
const summary = { version: 1, goal: 'Ship with pnpm', constraints: ['pnpm only'], progress: { completed: ['step zero'], inProgress: ['finish'], blocked: [] }, decisions: [], verifiedFacts: [], failedAttempts: [], nextSteps: ['finish'], criticalContext: [], readFiles: [], modifiedFiles: [], evidenceRefs: [] }
function model(): Model {
  return { name: 'context-test', classify: () => ({ pass: true, strength: 'explicit', reason: 'test' }), complete: async () => ({ text: JSON.stringify(summary) }), contextBudget: { contextWindowTokens: 12000, reservedOutputTokens: 1000, safetyMarginTokens: 1000, targetInputTokens: 6000, triggerThreshold: 0.5, keepRecentTokens: 1000, maxSummaryTokens: 2000 } }
}
it('rebuilds a bounded context across multiple compactions and restart without executing tools', async () => {
  const { journal, restart } = setup()
  for (let i=0;i<30;i++) { journal.append('worker_a', { role: 'user', content: `task ${i} ` + 'x'.repeat(180) }); journal.append('worker_a', { role: 'assistant', content: 'result '+i }) }
  const input = { sessionId: 'worker_a', role: 'worker' as const, journal, model: model(), system: 'trusted instructions', tools: [], redact: (s:string) => s }
  const first = await buildSessionContext(input)
  expect(first.tokenUsage.total).toBeLessThan(10000)
  expect(journal.history('worker_a').filter(e => e.kind === 'compaction')).toHaveLength(1)
  expect(first.messages.some(m => m.content.includes('Ship with pnpm'))).toBe(true)
  for (let i=30;i<60;i++) { journal.append('worker_a', { role: 'user', content: `task ${i} `+'x'.repeat(180) }); journal.append('worker_a', { role: 'assistant', content: 'result '+i }) }
  journal.append('worker_a', { role: 'user', content: 'latest request' })
  const second = await buildSessionContext({ ...input, journal: restart() })
  expect(second.messages.at(-1)?.content).toBe('latest request')
  expect(second.messages.some(m => m.content.includes('Ship with pnpm'))).toBe(true)
  expect(second.tokenUsage.total).toBeLessThan(10000)
})
it('keeps the old history on invalid summary when still within hard capacity', async () => {
  const { journal } = setup()
  for (let i=0;i<12;i++) journal.append('router', { role: i%2?'assistant':'user', content: 'x'.repeat(650) })
  const m=model(); m.complete=async()=>({text:'invalid'})
  const result=await buildSessionContext({sessionId:'router',role:'router',journal,model:m,system:'rules',tools:[],redact:s=>s})
  expect(result.messages).toHaveLength(13)
  expect(journal.history('router').some(e=>e.kind==='compaction')).toBe(false)
})

it('keeps canonical task scope mandatory even when a generated summary omits it', async () => {
  const { journal } = setup()
  for(let i=0;i<30;i++) {journal.append('worker_a',{role:'user',content:'continue '+ 'x'.repeat(180)});journal.append('worker_a',{role:'assistant',content:'done'})}
  const task='Goal: migrate AUTH-731; authorized scope: staging only; never deploy'
  const built=await buildSessionContext({sessionId:'worker_a',role:'worker',journal,model:model(),system:'rules',tools:[],redact:s=>s,task})
  expect(built.messages.some(m=>m.content.includes(task))).toBe(true)
  expect(built.messages[0]?.role).toBe('system')
})
