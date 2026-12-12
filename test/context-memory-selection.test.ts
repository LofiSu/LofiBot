import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { ToolRegistry } from '../src/harness/tools.ts'
import { SessionMemory } from '../src/memory/tools.ts'
import { readSpillFor } from '../src/memory/acl.ts'
import { Metrics } from '../src/metrics/metrics.ts'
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
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'context-memory-'))
  const store = new Store(home)
  opened.push({ home, store })
  const redact = (text: string) => text.replaceAll('clear-secret', '[redacted]')
  const memory = new SessionMemory(store, redact)
  const tools = new ToolRegistry({ store, memory, metrics: new Metrics(home), redact, log: () => {},
    ports: {} as RolePorts, env: {} as EnvPort, scheduleJob: () => {}, routerTurn: async () => {} })
  const session = { sessionId: 'router:thread:one', role: 'router' as const }
  const write = (notePath: string, text: string, target = session) => memory.execute(target, {
    command: 'create', path: notePath, file_text: text,
  })
  return { home, store, memory, tools, session, write }
}

it('selects relevant notes with existing retrieval normalization, preserving default indices and thread isolation', () => {
  const { tools, session, write } = setup()
  write('/memories/MEMORY.md', '[Build](/memories/wiki/build.md)\n[Travel](/memories/wiki/travel.md)')
  write('/memories/wiki/build.md', 'Use pnpm for compilation. [Errors](/memories/wiki/errors.md)')
  write('/memories/wiki/errors.md', 'Known diagnostics and fixes. Evidence rows: 42')
  write('/memories/wiki/travel.md', 'Trip destination is Kyoto.')
  write('/memories/MEMORY.md', 'Another owner build secret', { ...session, sessionId: 'router:thread:other' })
  const original = tools.memoryIndex(session)
  expect(original).toContain('[Travel]')
  const selected = tools.memoryIndex(session, 'compilation')
  expect(selected).toContain('Use pnpm')
  expect(selected).toContain('/memories/wiki/errors.md')
  expect(selected).not.toContain('Kyoto')
  expect(selected).not.toContain('Another owner')
  expect(tools.memoryIndex(session, 'no-related-topic')).toBe(original)
  expect(tools.memoryIndex(session, 'Continue')).toBe(original)
  expect(tools.memoryIndex(session)).toBe(original)
})

it('retains evidence references in relevant consolidated claims and fails soft on retrieval errors', () => {
  const { memory, tools, session, write } = setup()
  write('/memories/wiki/runtime.md', 'Package manager is pnpm. Evidence rows: 7')
  expect(tools.memoryIndex(session, 'package manager')).toContain('Evidence rows: 7')
  vi.spyOn(memory, 'index').mockImplementation(() => { throw Error('read failed') })
  expect(tools.memoryIndex(session, 'package')).toBeUndefined()
})

it('spills large worker results with bounded JSON preview and paginated current-session access only', () => {
  const { tools, store } = setup()
  const session = { sessionId: 'worker_a', role: 'worker' as const, ticketId: 'a' }
  const original = JSON.stringify({ data: 'clear-secret ' + 'x'.repeat(20_000), status: 'ok' })
  const spilled = tools.spillContext(original, session)
  expect(spilled.spillId).toBeTruthy()
  expect(spilled.content.length).toBeLessThan(1100)
  const preview = JSON.parse(spilled.content)
  expect(preview.spillId).toBe(spilled.spillId)
  expect(preview.preview.length).toBeLessThanOrEqual(500)
  expect(spilled.content).not.toContain('clear-secret')
  const id = spilled.spillId!
  const first = readSpillFor(store, id, { sessionId: 'worker_a' })
  expect(first.nextOffset).toBe(200)
  const next = readSpillFor(store, id, { ticketId: 'a' }, { offset: first.nextOffset })
  expect(next.offset).toBe(200)
  expect(store.getSpill(id)).toContain('"status":"ok"')
  expect(store.getSpill(id)).not.toContain('clear-secret')
  expect(() => readSpillFor(store, id, { sessionId: 'worker_b', ticketId: 'b' })).toThrow(/not visible/)
  expect(tools.spillContext('small', session)).toEqual({ content: 'small' })
})

it('keeps Router output inline while its tool surface lacks read_object', () => {
  const { tools, session } = setup()
  const content = 'x'.repeat(20_000)
  expect(tools.spillContext(content, session)).toEqual({ content })
})
