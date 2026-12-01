import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { ToolRegistry, type ToolSession } from '../src/harness/tools.ts'
import { SessionMemory } from '../src/memory/tools.ts'
import { readSpillFor } from '../src/memory/acl.ts'
import { SpillBackedLongTermMemory } from '../src/memory/long-term.ts'
import { Metrics } from '../src/metrics/metrics.ts'
import { recallScopedContextMemory } from '../src/runtime.ts'
import type { EnvPort, RolePorts } from '../src/shared/ports.ts'
import { Store } from '../src/store/sqlite.ts'

const opened: { home: string; store: Store }[] = []
afterEach(() => {
  vi.restoreAllMocks()
  for (const { home, store } of opened.splice(0)) {
    if (store.isOpen) store.close()
    fs.rmSync(home, { recursive: true, force: true })
  }
})
function setup() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'context-hybrid-'))
  const store = new Store(home)
  opened.push({ home, store })
  const memory = new SpillBackedLongTermMemory(store)
  const session = { sessionId: 'worker_reader', role: 'worker' as const, ticketId: 'reader' }
  const ticket = (id: string, threads: string[], extra = {}) => store.putDoc('ticket', id, {
    id, threadKeys: threads, memoryThreadKeys: threads, ...extra,
  })
  ticket('reader', ['a'])
  ticket('source', ['a'])
  ticket('other', ['b'])
  return { home, store, memory, session, ticket }
}

it('filters hybrid candidates before ranking, embedding backfill and spill grants', () => {
  const { store, memory } = setup()
  const yes = memory.put('source', 'deploy pipeline failed')
  const no = memory.put('other', 'deploy pipeline failed')
  expect(memory.query({ ticketId: 'reader', text: 'deploy', allowedTicketIds: ['source'] }).map(row => row.id)).toEqual([yes.id])
  expect(() => readSpillFor(store, no.spillId, { ticketId: 'reader' })).toThrow(/not visible/)
  expect(memory.query({ ticketId: 'reader', text: 'deploy', allowedTicketIds: [] })).toEqual([])
  // Existing CLI/API behavior remains compatible when no server scope is supplied.
  expect(memory.query({ ticketId: 'reader', text: 'deploy' })).toHaveLength(2)
})

it('derives context scope from live source tickets and excludes missing, multi-source and other-thread entries', () => {
  const { store, memory, session, ticket } = setup()
  const yes = memory.put('source', 'deployment pipeline failed', { refs: [{ kind: 'ticket', id: 'ticket:source' }] })
  const no = memory.put('other', 'deployment pipeline failed')
  const missing = memory.put('deleted', 'deployment pipeline failed')
  ticket('multi', ['a', 'b'])
  const multi = memory.put('multi', 'deployment pipeline failed')
  const results = recallScopedContextMemory(store, memory, session, 'deployment')
  expect(results.join('\n')).toContain(yes.spillId)
  expect(results.join('\n')).toContain('ticket:source')
  expect(results.join('\n')).toContain('unverified')
  for (const entry of [no, missing, multi]) {
    expect(results.join('\n')).not.toContain(entry.spillId)
    expect(() => readSpillFor(store, entry.spillId, { sessionId: session.sessionId })).toThrow(/not visible/)
  }
  ticket('reader', ['a'], { memoryThreadKeys: ['a', 'b'] })
  expect(recallScopedContextMemory(store, memory, session, 'deployment')).toEqual([])
})

it('isolates speculative and Router contexts and checks Worker identity', () => {
  const { store, memory, session, ticket } = setup()
  memory.put('source', 'deployment pipeline failed')
  expect(recallScopedContextMemory(store, memory, { sessionId: 'router:thread:a', role: 'router' }, 'deployment')).toEqual([])
  expect(recallScopedContextMemory(store, memory, { ...session, sessionId: 'worker_other' }, 'deployment')).toEqual([])
  ticket('reader', ['a'], { speculative: true })
  expect(recallScopedContextMemory(store, memory, session, 'deployment')).toEqual([])
})

it('keeps lexical hits when optional embedding fails and never embeds out-of-scope source text during recall', () => {
  const { store, session } = setup()
  const embed = vi.fn((_text: string): number[] => { throw Error('embedding offline') })
  const memory = new SpillBackedLongTermMemory(store, { embedding: { id: 'offline', embed } })
  const yes = memory.put('source', 'deployment pipeline failed')
  memory.put('other', 'other-thread secret')
  embed.mockClear()
  const result = recallScopedContextMemory(store, memory, session, 'deployment')
  expect(result.join('\n')).toContain(yes.spillId)
  expect(embed.mock.calls.map(args => args[0])).not.toContain('other-thread secret')
})

it('composes hybrid references with curated notes and keeps notes when hybrid recall fails', () => {
  const { home, store, memory, session } = setup()
  const notes = new SessionMemory(store, text => text)
  notes.execute(session, { command: 'create', path: '/memories/MEMORY.md', file_text: 'Curated navigation' })
  const recallContext = vi.fn((actor: ToolSession, query: string) => recallScopedContextMemory(store, memory, actor, query))
  const tools = new ToolRegistry({ store, memory: notes, recallContext, metrics: new Metrics(home), redact: text => text,
    log: () => {}, ports: {} as RolePorts, env: {} as EnvPort, scheduleJob: () => {}, routerTurn: async () => {} })
  const saved = memory.put('source', 'deployment pipeline failed')
  expect(tools.memoryIndex(session, 'deployment')).toContain(saved.spillId)
  expect(tools.memoryIndex(session, 'deployment')).toContain('Curated navigation')
  recallContext.mockImplementation(() => { throw Error('recall offline') })
  expect(tools.memoryIndex(session, 'deployment')).toBe('Curated navigation')
})

it('uses semantic-only hits without sending excluded source bodies for embedding backfill', () => {
  const { store, session } = setup()
  const embed = vi.fn((_text: string) => [1, 0])
  const memory = new SpillBackedLongTermMemory(store, { embedding: { id: 'semantic-context', embed } })
  const yes = memory.put('source', 'launch moved to friday')
  const no = memory.put('other', 'confidential calendar details')
  store.putDoc('ltm', yes.id, { ...yes, embeddingId: 'stale' })
  store.putDoc('ltm', no.id, { ...no, embeddingId: 'stale' })
  embed.mockClear()
  const results = recallScopedContextMemory(store, memory, session, 'when is the ship window')
  expect(results.join('\n')).toContain(yes.spillId)
  expect(embed.mock.calls.map(args => args[0])).toContain('launch moved to friday')
  expect(embed.mock.calls.map(args => args[0])).not.toContain('confidential calendar details')
  expect(store.getDoc<{ embeddingId: string }>('ltm', no.id)?.embeddingId).toBe('stale')
  expect(() => readSpillFor(store, no.spillId, { ticketId: 'reader' })).toThrow(/not visible/)
})

it('never shares legacy or removed-source provenance across tickets even when current thread keys match', () => {
  const { store, memory, session, ticket } = setup()
  store.putDoc('ticket', 'legacy', { id: 'legacy', threadKeys: ['a'] })
  ticket('removed', ['a'], { memoryThreadKeys: ['a', 'b'] })
  const legacy = memory.put('legacy', 'deployment pipeline failed')
  const removed = memory.put('removed', 'deployment pipeline failed')
  const results = recallScopedContextMemory(store, memory, session, 'deployment')
  expect(results).toEqual([])
  for (const entry of [legacy, removed]) expect(() => readSpillFor(store, entry.spillId, { ticketId: 'reader' })).toThrow(/not visible/)
})

it('recalls new cold digests only with complete authorized source provenance',()=>{
 const {store,session}=setup()
 const memory=new SpillBackedLongTermMemory(store,{maxEntries:1,coldMaxEntries:10})
 memory.put('source','deployment pipeline failed',{refs:[{kind:'thread',id:'thread:a'}]})
 memory.put('other','unrelated travel record',{refs:[{kind:'thread',id:'thread:b'}]})
 const digest=memory.recent(10).find(entry=>entry.kind==='digest' && entry.ticketId==='thread:a')!
 expect(digest).toBeTruthy()
 expect(recallScopedContextMemory(store,memory,session,'deployment').join('\n')).toContain(digest.spillId)
 const body=store.getSpill(digest.spillId)
 expect(body).toContain('deployment')
})

it('denies cold digests with mixed or legacy provenance before granting them',()=>{
 const {store,session}=setup()
 const memory=new SpillBackedLongTermMemory(store,{maxEntries:1,coldMaxEntries:10})
 memory.put('source','deployment pipeline failed',{refs:[{kind:'thread',id:'thread:a'}]})
 memory.put('other','deployment secret outside scope',{refs:[{kind:'thread',id:'thread:a'}]})
 memory.put('reader','unrelated document')
 const digest=memory.recent(10).find(entry=>entry.kind==='digest' && entry.ticketId==='thread:a')!
 expect(digest.archivedTicketIds).toEqual(expect.arrayContaining(['source','other']))
 expect(recallScopedContextMemory(store,memory,session,'deployment')).toEqual([])
 expect(()=>readSpillFor(store,digest.spillId,{ticketId:'reader'})).toThrow(/not visible/)
 store.putDoc('ltm',digest.id,{...digest,archivedTicketIds:['source'],provenanceComplete:false})
 expect(recallScopedContextMemory(store,memory,session,'deployment')).toEqual([])
 expect(()=>readSpillFor(store,digest.spillId,{ticketId:'reader'})).toThrow(/not visible/)
})
