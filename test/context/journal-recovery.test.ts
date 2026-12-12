import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { runTurn } from '../../src/harness/loop.ts'
import { ToolRegistry } from '../../src/harness/tools.ts'
import { Metrics } from '../../src/metrics/metrics.ts'
import { assertToolProtocol } from '../../src/context/builder.ts'
import type { ModelMessage, Model } from '../../src/harness/model.ts'
import type { EnvPort, RolePorts } from '../../src/shared/ports.ts'
import { Store } from '../../src/store/sqlite.ts'
import { SessionJournal } from '../../src/harness/session.ts'
const cleanup: (() => void)[] = []
afterEach(() => cleanup.splice(0).reverse().forEach(fn => fn()))
function setup() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'journal-recovery-'))
  let store = new Store(home)
  const make = () => new SessionJournal(path.join(home, 'sessions'), store, () => {})
  cleanup.push(() => { if (store.isOpen) store.close(); fs.rmSync(home, { recursive: true, force: true }) })
  return { home, make, get store() { return store }, restart() { if (store.isOpen) store.close(); store = new Store(home) } }
}
it('uses the physical tail across independent writers', () => {
  const s = setup(), a = s.make()
  const otherStore = new Store(s.home)
  cleanup.push(() => { if (otherStore.isOpen) otherStore.close() })
  const b = new SessionJournal(path.join(s.home, 'sessions'), otherStore, () => {})
  const first = a.append('s', { role: 'user', content: 'first' })
  const second = b.append('s', { role: 'user', content: 'second' })
  expect(second.parentId).toBe(first.id)
  expect(a.append('s', { role: 'user', content: 'third' }).parentId).toBe(second.id)
})
it.each([false, true])('projects unknown missing outcomes across reopen (partial=%s) without durable receipts', partial => {
  const s = setup(), journal = s.make()
  journal.append('s', { role: 'assistant', toolCalls: [{ id: 'a', name: 'write', args: {} }, { id: 'b', name: 'read', args: {} }] })
  if (partial) journal.append('s', { role: 'tool', toolCallId: 'a', name: 'write', content: 'real result' })
  const rows = s.store.listMessages('s')
  const file = path.join(s.home, 'sessions/s.jsonl'), bytes = fs.readFileSync(file, 'utf8')
  const projected = journal.history('s')
  expect(projected.filter(e => e.role === 'tool')).toHaveLength(2)
  const unknown = projected.find(e => e.toolCallId === 'b')!
  expect(JSON.parse(unknown.content!)).toMatchObject({ error: true, interrupted: true, outcomeUnknown: true, requiresReconciliation: true })
  s.restart()
  expect(s.make().history('s')).toEqual(projected)
  expect(s.store.listMessages('s')).toEqual(rows)
  expect(fs.readFileSync(file, 'utf8')).toBe(bytes)
  const reopened = s.make()
  reopened.append('s', { role: 'tool', toolCallId: 'b', name: 'read', content: 'actual receipt' })
  expect(reopened.history('s').find(e => e.toolCallId === 'b')?.content).toBe('actual receipt')
})

it('resumes a real turn with known and unknown results without executing old calls', async () => {
  const s = setup(), journal = s.make()
  journal.append('router', { role: 'assistant', toolCalls: [{ id: 'a', name: 'bash', args: {} }, { id: 'b', name: 'bash', args: {} }] })
  journal.append('router', { role: 'tool', toolCallId: 'a', name: 'bash', content: 'known actual result' })
  s.restart()
  const metrics = new Metrics(s.home)
  cleanup.push(() => metrics.flush())
  const tools = new ToolRegistry({ store: s.store, metrics, redact: text => text, log: () => {}, ports: {} as RolePorts,
    env: {} as EnvPort, scheduleJob: () => {}, routerTurn: async () => {} })
  const invoke = vi.spyOn(tools, 'invoke')
  const complete = vi.fn<Model['complete']>(async request => {
    expect(request.messages.find(message => message.toolCallId === 'a')?.content).toBe('known actual result')
    expect(JSON.parse(request.messages.find(message => message.toolCallId === 'b')!.content)).toMatchObject({ outcomeUnknown: true, requiresReconciliation: true })
    return { text: 'I need to reconcile the interrupted operation.' }
  })
  await runTurn({ session: { id: 'router', role: 'router' }, prompt: 'Continue', journal: s.make(), tools, metrics,
    model: { name: 'fixture', complete, classify: () => ({ pass: true, strength: 'explicit', reason: 'fixture' }) },
    redact: text => text, log: () => {} })
  expect(complete).toHaveBeenCalledOnce()
  expect(invoke).not.toHaveBeenCalled()
  expect(s.store.listMessages('router').filter(row => row.role === 'tool')).toHaveLength(1)
})
it('fails closed on ambiguous duplicate IDs and orphan results', () => {
  const s = setup(), journal = s.make()
  journal.append('duplicate', { role: 'assistant', toolCalls: [{ id: 'a', name: 'bash', args: {} }, { id: 'a', name: 'bash', args: {} }] })
  expect(journal.history('duplicate').filter(entry => entry.role === 'tool')).toHaveLength(0)
  expect(() => assertToolProtocol(journal.history('duplicate') as ModelMessage[])).toThrow(/duplicate call/)
  journal.append('orphan', { role: 'assistant', toolCalls: [{ id: 'a', name: 'bash', args: {} }] })
  journal.append('orphan', { role: 'tool', toolCallId: 'b', name: 'bash', content: 'untrusted' })
  expect(journal.history('orphan').filter(entry => entry.role === 'tool')).toHaveLength(1)
  expect(() => assertToolProtocol(journal.history('orphan') as ModelMessage[])).toThrow(/orphan result/)
})

it('rejects closed-store writes and links reopened independent writers to the SQLite tail', () => {
  const s = setup(), a = s.make(), b = s.make()
  const first = a.append('s', { role: 'user', content: 'first' })
  const file = path.join(s.home, 'sessions/s.jsonl'), before = fs.readFileSync(file, 'utf8')
  s.store.close()
  expect(() => b.append('s', { role: 'user', content: 'rejected' })).toThrow(/open.*store/i)
  expect(fs.readFileSync(file, 'utf8')).toBe(before)
  const otherStore = new Store(s.home)
  cleanup.push(() => { if (otherStore.isOpen) otherStore.close() })
  const reopened = new SessionJournal(path.join(s.home, 'sessions'), otherStore, () => {})
  const second = reopened.append('s', { role: 'user', content: 'second' })
  expect(second.parentId).toBe(first.id)
  s.restart()
  expect(s.make().append('s', { role: 'user', content: 'third' }).parentId).toBe(second.id)
  expect(reopened.history('s')).toHaveLength(3)
})
it('reopens SQLite order when diagnostic mirrors complete out of order', () => {
  const s = setup(), a = s.make()
  const otherStore = new Store(s.home)
  cleanup.push(() => { if (otherStore.isOpen) otherStore.close() })
  const b = new SessionJournal(path.join(s.home, 'sessions'), otherStore, () => {})
  const callbacks: (() => void)[] = []
  vi.spyOn(s.store, 'afterCommit').mockImplementation(callback => { callbacks.push(callback) })
  a.append('s', { role: 'user', content: 'A' })
  b.append('s', { role: 'user', content: 'B' })
  callbacks.forEach(callback => callback())
  const expected = a.history('s')
  const file = path.join(s.home, 'sessions/s.jsonl')
  const raw = fs.readFileSync(file, 'utf8')
  expect(raw.indexOf('"content":"B"')).toBeLessThan(raw.indexOf('"content":"A"'))
  s.store.close()
  otherStore.close()
  expect(() => a.history('s')).toThrow(/open.*store/i)
  s.restart()
  expect(s.make().history('s')).toEqual(expected)
  expect(fs.readFileSync(file, 'utf8')).toBe(raw)
})
it('keeps authoritative parent links unchanged when diagnostic roots or chains are corrupted', () => {
  const s = setup(), a = s.make()
  const first = a.append('s', { role: 'user', content: 'A' })
  const second = a.append('s', { role: 'user', content: 'B' })
  const expected = a.history('s')
  s.restart()
  const file = path.join(s.home, 'sessions/s.jsonl')
  for (const rows of [
    [{ ...second, parentId: null }, first], // Forged second root.
    [{ ...second, parentId: first.id }], // Missing root.
    [{ ...second, parentId: first.id }, { ...first, parentId: second.id }], // Cycle.
    [second, first, { ...second, id: '00000000-0000-4000-8000-000000000000' }], // Branch.
    [{ ...second, sessionId: 'other' }, first], // Foreign identity.
  ]) {
    const raw = rows.map(row => JSON.stringify(row)).join('\n') + '\n'
    fs.writeFileSync(file, raw)
    expect(s.make().history('s')).toEqual(expected)
    expect(fs.readFileSync(file, 'utf8')).toBe(raw)
  }
})
it('preserves SQLite legacy cursors despite a reordered or corrupted diagnostic mirror suffix', () => {
  const s = setup()
  const dir = path.join(s.home, 'sessions'), file = path.join(dir, 's.jsonl')
  fs.mkdirSync(dir, { recursive: true })
  const prefix = [JSON.stringify({ role: 'user', content: 'legacy first' }), JSON.stringify({ role: 'assistant', content: 'legacy second' })]
  prefix.forEach(line => s.store.appendMessage('s', JSON.parse(line).role, line))
  fs.writeFileSync(file, prefix.join('\n') + '\n')
  const a = s.make(), otherStore = new Store(s.home)
  cleanup.push(() => { if (otherStore.isOpen) otherStore.close() })
  const b = new SessionJournal(dir, otherStore, () => {})
  const callbacks: (() => void)[] = []
  vi.spyOn(s.store, 'afterCommit').mockImplementation(callback => { callbacks.push(callback) })
  a.append('s', { role: 'user', content: 'A' })
  b.append('s', { role: 'user', content: 'B' })
  callbacks.forEach(callback => callback())
  const expected = a.history('s'), raw = fs.readFileSync(file, 'utf8')
  expect(raw.split('\n').slice(0, 2)).toEqual(prefix)
  s.store.close()
  otherStore.close()
  expect(() => a.history('s')).toThrow(/open.*store/i)
  s.restart()
  expect(s.make().history('s')).toEqual(expected)
  expect(fs.readFileSync(file, 'utf8')).toBe(raw)
  // A legacy row appearing after a UUID row is not a valid upgrade prefix.
  const physical = raw.trimEnd().split('\n')
  const mirroredB = JSON.parse(physical[2]!), mirroredA = JSON.parse(physical[3]!)
  for (const suffix of [
    [mirroredB],
    [mirroredB, { ...mirroredA, parentId: mirroredB.id }],
    [mirroredB, mirroredA, { ...mirroredB, id: '00000000-0000-4000-8000-000000000000', content: 'branch' }],
  ]) {
    fs.writeFileSync(file, [...prefix, ...suffix.map(row => JSON.stringify(row))].join('\n') + '\n')
    expect(s.make().history('s')).toEqual(expected)
  }
  const interleaved = [physical[0]!, physical[2]!, physical[1]!, physical[3]!]
  fs.writeFileSync(file, interleaved.join('\n') + '\n')
  expect(s.make().history('s')).toEqual(expected)
})
