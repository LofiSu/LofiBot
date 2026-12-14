import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { AutoDream } from '../src/memory/auto-dream.ts'
import { dreamMemory } from '../src/memory/dream.ts'
import { SessionMemory } from '../src/memory/tools.ts'
import { Store } from '../src/store/sqlite.ts'
import type { Model } from '../src/harness/model.ts'

const roots: string[] = []
const stores: Store[] = []
const id = 'router:thread:budget'
const session = { sessionId: id, role: 'router' as const }
const redact = (text: string) => text
function fixture() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dream-budget-'))
  roots.push(home)
  const store = new Store(home)
  stores.push(store)
  store.upsertSession({ id, role: 'router', status: 'idle', heartbeat: new Date(0).toISOString(), createdAt: new Date(0).toISOString() })
  const evidenceId = store.appendMessage(id, 'user', JSON.stringify({ role: 'user', kind: 'message', evidenceText: 'Use pnpm.' }))
  return { store, memory: new SessionMemory(store, redact), evidenceId }
}
function model(complete: Model['complete'], window = 8_000): Model {
  return { name: 'fixture', classify: () => ({ pass: false, strength: 'explicit', reason: 'fixture' }), complete,
    contextBudget: { contextWindowTokens: window, reservedOutputTokens: 500, safetyMarginTokens: 100 } }
}
afterEach(() => {
  for (const store of stores.splice(0)) store.close()
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true })
})
it('bounds automatic optional context while protecting omitted existing Wiki pages', async () => {
  const { store, memory } = fixture()
  for (let i = 0; i < 12; i++) memory.execute(session, { command: 'create', path: `/memories/wiki/topic-${i}.md`, file_text: 'reference '.repeat(280) })
  let invoked = false
  await new AutoDream(store, memory, () => model(async request => {
    invoked = true
    const body = JSON.parse(request.messages[1]!.content)
    expect(body.wiki.filter((note: { text?: string }) => note.text).length).toBeLessThan(12)
    return { text: JSON.stringify({ page: 'Use pnpm.', evidence_ids: [body.evidence[0].id] }) }
  }), redact, () => {}).tick(1_000_000)
  expect(invoked).toBe(true)
  expect(memory.readConsolidated(memory.consolidationScope(session)!)).toContain('Use pnpm.')
})
it('bounds manual tool results and keeps complete tool batches', async () => {
  const { memory } = fixture()
  memory.execute(session, { command: 'create', path: '/memories/large.md', file_text: 'reference\n'.repeat(2_000) })
  let calls = 0
  const result = await dreamMemory(model(async request => {
    calls++
    if (calls === 1) return { toolCalls: [{ id: 'view', name: 'memory', args: { command: 'view', path: '/memories/large.md' } }] }
    expect(request.messages[0]!.role).toBe('system')
    expect(request.messages[1]!.content).toContain('Review and consolidate')
    expect(request.messages.at(-1)!.toolCallId).toBe('view')
    expect(request.messages.at(-1)!.content).toContain('/memories/large.md')
    return { text: 'Reviewed' }
  }), memory, { id, role: 'router' }, redact)
  expect(result.summary).toBe('Reviewed')
  expect(calls).toBe(2)
})
it('retains written manual draft when the step limit is reached', async () => {
  const { memory } = fixture()
  let step = 0
  const result = await dreamMemory(model(async request => {
    step++
    if (step === 1) return { toolCalls: [{ id: 'evidence', name: 'memory_transcript', args: {} }] }
    const receipt = request.messages.find(message => message.name === 'memory_transcript')
    const evidence = receipt ? JSON.parse(receipt.content).entries[0].id : 1
    return { toolCalls: [{ id: `write-${step}`, name: 'memory', args: { command: step === 2 ? 'create' : 'view', path: '/memories/saved.md', file_text: 'Use pnpm.', evidence_ids: [evidence] } }] }
  }, 40_000), memory, { id, role: 'router' }, redact)
  expect(result.limitReached).toBe(true)
  expect(result.draftId).toEqual(expect.any(String))
  expect(() => memory.execute(session, { command: 'view', path: '/memories/saved.md' })).toThrow('does not exist')
})

it('rejects replacement of an existing automatic Wiki page omitted by budgeting', async () => {
  const { store, memory } = fixture()
  for (let i = 0; i < 12; i++) memory.execute(session, { command: 'create', path: `/memories/wiki/topic-${i}.md`, file_text: 'reference '.repeat(280) })
  let omitted = ''
  await new AutoDream(store, memory, () => model(async request => {
    const body = JSON.parse(request.messages[1]!.content)
    omitted = body.wiki.find((note: { text?: string }) => !note.text).path
    return { text: JSON.stringify({ wiki: { pages: [{ path: omitted, text: 'Replacement' }] }, evidence_ids: [body.evidence[0].id] }) }
  }), redact, () => {}).tick(1_000_000)
  expect(omitted).not.toBe('')
  expect(memory.execute(session, { command: 'view', path: omitted })).toContain('reference')
  expect(store.getDoc('memory_dream_progress', id)).not.toHaveProperty('through', 1)
})
it('splits automatic evidence without advancing past the supplied prefix', async () => {
  const { store, memory } = fixture()
  for (let i = 0; i < 7; i++) store.appendMessage(id, 'user', JSON.stringify({ role: 'user', kind: 'message', evidenceText: 'Durable '.repeat(150) }))
  const counts: number[] = []
  const background = new AutoDream(store, memory, () => model(async request => {
    const body = JSON.parse(request.messages[1]!.content)
    counts.push(body.evidence.length)
    return { text: JSON.stringify({ claims: [] }) }
  }, 6_000), redact, () => {})
  await background.tick(1_000_000)
  expect(counts[0]).toBeGreaterThan(0)
  expect(counts[0]).toBeLessThan(8)
  const first = store.getDoc<{ through: number }>('memory_dream_progress', id)!.through
  expect(first).toBe(counts[0])
  await background.tick(1_060_000)
  expect(store.getDoc<{ through: number }>('memory_dream_progress', id)!.through).toBeGreaterThan(first)
})
it('does not retry an unchanged irreducible automatic request forever', async () => {
  const { store, memory } = fixture()
  const logs: string[] = []
  let calls = 0
  const background = new AutoDream(store, memory, () => model(async () => { calls++; return {} }, 1_000), redact, line => logs.push(line))
  await background.tick(1_000_000)
  await background.tick(2_000_000)
  expect(calls).toBe(0)
  expect(logs.filter(line => line.includes('blocked'))).toHaveLength(1)
  expect(store.listTranscriptAfter(id, 0, 8)).toHaveLength(1)
})
it('saves unfinished manual writes as a draft when the latest tool batch cannot fit', async () => {
  const { memory } = fixture()
  let step = 0
  const result = await dreamMemory(model(async request => {
    if (++step === 1) return { toolCalls: [{ id: 'evidence', name: 'memory_transcript', args: {} }] }
    const evidence = JSON.parse(request.messages.at(-1)!.content).entries[0].id
    return { toolCalls: [{ id: 'large-write', name: 'memory', args: { command: 'create', path: '/memories/large-draft.md', file_text: 'Durable evidence\n'.repeat(1_000), evidence_ids: [evidence] } }] }
  }), memory, { id, role: 'router' }, redact)
  expect(step).toBe(2)
  expect(result).toMatchObject({ limitReached: true, writes: 0, draftId: expect.any(String) })
  expect(memory.listDrafts(session)).toContainEqual({ id: result.draftId, status: 'pending', source: 'manual' })
  expect(() => memory.execute(session, { command: 'view', path: '/memories/large-draft.md' })).toThrow('does not exist')
})

it('retries blocked automatic evidence when its model budget changes', async () => {
  const { store, memory } = fixture()
  let calls = 0
  const adapter = model(async request => {
    calls++
    const body = JSON.parse(request.messages[1]!.content)
    return { text: JSON.stringify({ page: 'Use pnpm.', evidence_ids: [body.evidence[0].id] }) }
  }, 1_000)
  const background = new AutoDream(store, memory, () => adapter, redact, () => {})
  await background.tick(1_000_000)
  expect(calls).toBe(0)
  expect(store.getDoc('memory_dream_progress', id)).toBeUndefined()
  adapter.contextBudget!.contextWindowTokens = 8_000
  await background.tick(1_060_000)
  expect(calls).toBe(1)
  expect(store.getDoc('memory_dream_progress', id)).toHaveProperty('through', 1)
})
it('rejects edits to optional notes omitted by automatic budgeting', async () => {
  const { store, memory } = fixture()
  for (let i = 0; i < 12; i++) memory.execute(session, { command: 'create', path: `/memories/note-${i}.md`, file_text: 'reference '.repeat(110) })
  const eligiblePaths = memory.readEditableNotes(memory.consolidationScope(session)!).map(note => note.path)
  let suppliedCount = Infinity
  let omitted: string | undefined
  let invoked = false
  await new AutoDream(store, memory, () => model(async request => {
    invoked = true
    const body = JSON.parse(request.messages[1]!.content)
    suppliedCount = body.notes.length
    omitted = eligiblePaths.find(path => !body.notes.some((note: { path: string }) => note.path === path))
    return { text: JSON.stringify({ edits: [{ path: omitted, text: 'Replacement' }], evidence_ids: [body.evidence[0].id] }) }
  }, 5_500), redact, () => {}).tick(1_000_000)
  expect(invoked).toBe(true)
  expect(suppliedCount).toBeLessThan(eligiblePaths.length)
  expect(omitted).toBeDefined()
  for (let i = 0; i < 12; i++) expect(memory.execute(session, { command: 'view', path: `/memories/note-${i}.md` })).toContain('reference')
})

it('evicts only complete old manual batches and leaves original evidence references', async () => {
  const { memory } = fixture()
  memory.execute(session, { command: 'create', path: '/memories/large.md', file_text: 'reference\n'.repeat(2_000) })
  let step = 0
  let evicted = false
  const result = await dreamMemory(model(async request => {
    step++
    if (request.messages[1]!.content.includes('Earlier complete tool batches')) {
      evicted = true
      expect(request.messages[1]!.content).toContain('/memories/large.md')
      expect(request.messages[1]!.content).toContain('memory_transcript')
    }
    return { toolCalls: Array.from({ length: 4 }, (_, index) => ({ id: `view-${step}-${index}`, name: 'memory', args: { command: 'view', path: '/memories/large.md' } })) }
  }, 8_000), memory, { id, role: 'router' }, redact)
  expect(result.limitReached).toBe(true)
  expect(step).toBe(8)
  expect(evicted).toBe(true)
})

it('rejects promotion changes when the existing index was omitted', async () => {
  const { store, memory } = fixture()
  memory.execute(session, { command: 'create', path: '/memories/wiki/existing.md', file_text: 'Keep this knowledge.' })
  memory.execute(session, { command: 'create', path: '/memories/MEMORY.md', file_text: 'Owner navigation\n' + ('context '.repeat(25) + '\n').repeat(90) })
  let indexSupplied: boolean | undefined
  await new AutoDream(store, memory, () => model(async request => {
    const body = JSON.parse(request.messages[1]!.content)
    indexSupplied = body.wiki.some((note: { path: string; text?: string }) => note.path === '/memories/MEMORY.md' && note.text !== undefined)
    return { text: JSON.stringify({ wiki: { promote: [] }, evidence_ids: [body.evidence[0].id] }) }
  }, 5500), redact, () => {}).tick(1_000_000)
  expect(indexSupplied).toBe(false)
  expect(store.getDoc('memory_dream_progress', id)).toHaveProperty('through', 0)
  expect(memory.execute(session, { command: 'view', path: '/memories/MEMORY.md' })).toContain('Owner navigation')
})

it('preserves failed writes and short statuses while reducing large successful reads', async () => {
  const { memory } = fixture()
  memory.execute(session, { command: 'create', path: '/memories/large.md', file_text: 'reference\n'.repeat(2000) })
  let receipts: string[] = []
  let step = 0
  const result = await dreamMemory(model(async request => {
    if (++step === 1) return { toolCalls: [
      { id: 'failed', name: 'memory', args: { command: 'create', path: '/memories/fail.md', file_text: 'unsupported' } },
      { id: 'large', name: 'memory', args: { command: 'view', path: '/memories/large.md' } },
    ] }
    receipts = request.messages.filter(message => message.role === 'tool').map(message => message.content)
    return { text: 'Reviewed' }
  }), memory, { id, role: 'router' }, redact)
  expect(result.summary).toBe('Reviewed')
  expect(receipts[0]).toContain('error')
  expect(receipts[0]).toContain('evidence')
  expect(receipts[1]).toContain('contextOmitted')
})
