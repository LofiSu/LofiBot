import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { Daemon } from '../src/harness/daemon.ts'
import { HttpOpenAI, type Model } from '../src/harness/model.ts'
import { AutoDream } from '../src/memory/auto-dream.ts'
import { SessionMemory } from '../src/memory/tools.ts'
import type { Ticket } from '../src/shared/types.ts'
import { Runtime } from '../src/runtime.ts'
import { Store } from '../src/store/sqlite.ts'

const roots: string[] = []
const stores: Store[] = []
const now = 1_000_000
const id = 'router:thread:owner'
const session = { sessionId: id, role: 'router' as const }
const redact = (text: string): string => text.replaceAll('private-token', '[redacted]')

afterEach(() => {
  for (const store of stores.splice(0)) if (store.isOpen) store.close()
  for (const home of roots.splice(0)) fs.rmSync(home, { recursive: true, force: true })
})

function fixture(home?: string) {
  if (!home) {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-dream-'))
    roots.push(home)
  }
  const store = new Store(home)
  stores.push(store)
  store.upsertSession({
    id, role: 'router', status: 'idle',
    heartbeat: new Date(0).toISOString(), createdAt: new Date(0).toISOString(),
  })
  return { home, store, memory: new SessionMemory(store, redact) }
}

function append(store: Store, text: string): void {
  store.appendMessage(id, 'user', JSON.stringify({ role: 'user', kind: 'message', evidenceText: text }))
}

function stub(complete: Model['complete']): Model {
  return { name: 'fixture', complete, classify: () => ({ pass: false, strength: 'explicit', reason: 'fixture' }) }
}

it('publishes on a daemon pulse, indexes the result, and resumes corrections after reopen', async () => {
  const first = fixture()
  first.memory.execute(session, { command: 'create', path: '/memories/MEMORY.md', file_text: 'Manual navigation' })
  append(first.store, 'Use npm. private-token')
  const complete = vi.fn<Model['complete']>(async request => {
    expect(request.tools).toEqual([])
    const body = JSON.parse(request.messages[1]!.content) as { evidence: { id: number; text: string }[] }
    expect(body.evidence[0]!.text).not.toContain('private-token')
    return { text: JSON.stringify({ page: body.evidence[0]!.text, evidence_ids: [body.evidence[0]!.id] }) }
  })
  const background = new AutoDream(first.store, first.memory, () => stub(complete), redact, () => {})
  let pulse: Promise<void> | undefined
  const daemon = new Daemon({ tick: () => {}, intervalMs: 1_000 }, () => {},
    undefined, undefined, undefined, undefined, undefined, { tick: time => { pulse = background.tick(time) } })
  daemon.tick(now)
  await pulse
  expect(first.memory.index(session)).toContain('/memories/wiki/runtime.md')
  expect(first.memory.index(session)).toContain('Manual navigation')
  expect(first.memory.execute(session, { command: 'view', path: '/memories/wiki/runtime.md' })).toContain('Use npm')
  await background.tick(now + 60_000)
  expect(complete).toHaveBeenCalledTimes(1)
  first.store.close()

  const restarted = fixture(first.home)
  append(restarted.store, 'Correction: use pnpm.')
  const next = new AutoDream(restarted.store, restarted.memory, () => stub(complete), redact, () => {})
  await next.tick(now + 120_000)
  expect(complete).toHaveBeenCalledTimes(2)
  const page = restarted.memory.execute(session, { command: 'view', path: '/memories/wiki/runtime.md' })
  expect(page).toContain('use pnpm')
  expect(page).not.toContain('Use npm')
  expect(restarted.memory.index({ sessionId: 'router:thread:other', role: 'router' })).toBeUndefined()
})

it('retries invalid provenance and fences publication after shutdown', async () => {
  const { store, memory } = fixture()
  append(store, 'Use pnpm.')
  const invalid = vi.fn(async () => ({ text: '{"page":"invalid","evidence_ids":[999]}' }))
  await new AutoDream(store, memory, () => stub(invalid), redact, () => {}).tick(now)
  expect(memory.index(session)).toBeUndefined()
  const recover = vi.fn<Model['complete']>(async () => ({ text: '{"page":"Use pnpm.","evidence_ids":[1]}' }))
  const retry = new AutoDream(store, memory, () => stub(recover), redact, () => {})
  await retry.tick(now + 60_000)
  expect(recover).not.toHaveBeenCalled()

  let settle: ((value: { text: string }) => void) | undefined
  const delayed = new AutoDream(store, memory, () => stub(() => new Promise(resolve => { settle = resolve })), redact, () => {})
  const work = delayed.tick(now + 300_000)
  delayed.stop()
  settle?.({ text: '{"page":"Use pnpm.","evidence_ids":[1]}' })
  await work
  expect(memory.index(session)).toBeUndefined()
  await retry.tick(now + 360_000)
  expect(memory.index(session)).toContain('/memories/wiki/runtime.md')
})

it('starts automatic consolidation through Runtime without running the memory CLI', async () => {
  const seed = fixture()
  append(seed.store, 'Use pnpm.')
  seed.store.close()
  const model = new HttpOpenAI('http://127.0.0.1:1/v1', 'fixture', 'fixture')
  const complete = vi.spyOn(model, 'complete').mockResolvedValue({
    text: '{"page":"Use pnpm.","evidence_ids":[1]}',
  })
  const runtime = Runtime.create({ home: seed.home, model, env: {} })
  try {
    runtime.start({ assessPending: false })
    await vi.waitFor(() => {
      expect(new SessionMemory(runtime.store, redact).index(session)).toContain('/memories/wiki/runtime.md')
    })
    expect(complete).toHaveBeenCalledTimes(1)
  } finally {
    await runtime.finish()
  }
})

it('cannot let older evidence overwrite a correction in a shared Worker scope', async () => {
  const { store, memory } = fixture()
  const heartbeat = new Date(0).toISOString()
  const oldId = 'worker_old'
  const recentId = 'worker_recent'
  const worker = (ticketId: string, status: 'idle' | 'running') => {
    store.putDoc('ticket', ticketId, {
      id: ticketId, threadKeys: ['cli:local'], memoryThreadKeys: ['cli:local'], speculative: false,
    })
    store.upsertSession({ id: `worker_${ticketId}`, role: 'worker', ticketId, status, heartbeat, createdAt: heartbeat })
  }
  worker('old', 'running')
  worker('recent', 'idle')
  store.appendMessage(oldId, 'user', JSON.stringify({ role: 'user', kind: 'message', evidenceText: 'Use npm. Build with make build.' }))
  store.appendMessage(recentId, 'user', JSON.stringify({ role: 'user', kind: 'message', evidenceText: 'Correction: use pnpm.' }))
  const complete = vi.fn<Model['complete']>(async request => {
    const evidence = receivedEvidence(request.messages[1]!.content)
    return { text: JSON.stringify({ claims: [
      { key: 'package-manager', text: evidence.id === 2 ? 'Use pnpm.' : 'Use npm.', evidence_ids: [evidence.id] },
      ...(evidence.id === 1 ? [{ key: 'build-command', text: 'Use make build.', evidence_ids: [1] }] : []),
    ] }) }
  })
  const background = new AutoDream(store, memory, () => stub(complete), redact, () => {})
  await background.tick(now)
  worker('old', 'idle')
  await background.tick(now + 60_000)
  expect(complete).toHaveBeenCalledTimes(2)
  const page = memory.execute({ sessionId: recentId, role: 'worker', ticketId: 'recent' }, {
    command: 'view', path: '/memories/wiki/runtime.md',
  })
  expect(page).toContain('Use pnpm. (Evidence rows: 2; Earlier evidence rows: 1)')
  expect(page).toContain('Use make build. (Evidence rows: 1)')
  expect(page).not.toContain('Use npm.')
  await background.tick(now + 120_000)
  expect(complete).toHaveBeenCalledTimes(2)
  const ticket = store.getDoc<Ticket>('ticket', 'recent')!
  expect(memory.recallForDestination(ticket, { source: 'cli', thread: 'local' })).toContain('Use pnpm.')
  expect(memory.recallForDestination(ticket, { source: 'im', thread: 'local' })).toBeUndefined()
  expect(memory.recallForDestination({ ...ticket, threadKeys: ['cli:local', 'im:other'] }, {
    source: 'cli', thread: 'local',
  })).toBeUndefined()

})

it('runs a bounded exit pass and rewrites supplied notes in the same publication', async () => {
  const seed = fixture()
  seed.memory.execute(session, { command: 'create', path: '/memories/setup.md', file_text: 'Use npm.' })
  seed.store.close()
  const model = new HttpOpenAI('http://127.0.0.1:1/v1', 'fixture', 'fixture')
  const complete = vi.spyOn(model, 'complete').mockImplementation(async request => {
    const input = JSON.parse(request.messages[1]!.content) as {
      notes: { text: string }[]; evidence: { id: number }[]
    }
    expect(input.notes[0]?.text).toBe('Use npm.')
    return { text: JSON.stringify({
      page: 'Use pnpm.', evidence_ids: [input.evidence[0]!.id],
      edits: [{ path: '/memories/setup.md', text: 'Use pnpm.' }],
    }) }
  })
  const runtime = Runtime.create({ home: seed.home, model, env: {} })
  runtime.start({ assessPending: false, memoryOnExit: true })
  expect(complete).not.toHaveBeenCalled()
  append(runtime.store, 'Correction: use pnpm.')
  await runtime.finish()
  const reopened = fixture(seed.home)
  expect(complete).toHaveBeenCalledTimes(1)
  expect(reopened.memory.index(session), runtime.log.text()).toContain('/memories/wiki/runtime.md')
  expect(reopened.memory.execute(session, { command: 'view', path: '/memories/setup.md' })).toContain('Use pnpm.')
})

it('dreams for the foreground thread on idle pulses and after shutdown', async () => {
  const seed = fixture()
  const thread = 'cli:desktop-local'
  const workerId = idleWorker(seed.store, 'desktop', thread)
  const worker = { sessionId: workerId, role: 'worker' as const, ticketId: 'desktop' }
  append(seed.store, 'Foreign private preference.')
  userRow(seed.store, workerId, 'Use pnpm.')
  seed.store.close()
  const model = new HttpOpenAI('http://127.0.0.1:1/v1', 'fixture', 'fixture')
  const complete = vi.spyOn(model, 'complete').mockImplementation(async request => {
    const input = JSON.parse(request.messages[1]!.content) as {
      evidence: { id: number; text: string }[]
    }
    expect(input.evidence.map(row => row.text)).toEqual([expect.stringContaining('pnpm')])
    return { text: JSON.stringify({ page: input.evidence[0]!.text, evidence_ids: [input.evidence[0]!.id] }) }
  })
  const rt = Runtime.create({ home: seed.home, model, env: {}, watchdogIntervalMs: 10 })
  const memory = new SessionMemory(rt.store, redact)
  const serveStore = new Store(seed.home)
  stores.push(serveStore)
  try {
    rt.startForegroundChat(thread)
    await vi.waitFor(() => expect(memory.index(worker)).toContain('/memories/wiki/runtime.md'))
    expect(memory.index(session)).toBeUndefined()

    userRow(rt.store, workerId, 'Always use pnpm.')
    await rt.finish()
    const reopened = new SessionMemory(serveStore, redact)
    const nextWorkerId = idleWorker(serveStore, 'next-desktop', thread)
    const nextWorker = { sessionId: nextWorkerId, role: 'worker' as const, ticketId: 'next-desktop' }
    expect(reopened.execute(nextWorker, { command: 'view', path: '/memories/wiki/runtime.md' })).toContain('Always use pnpm.')
    expect(reopened.index(session)).toBeUndefined()
    expect(complete).toHaveBeenCalledTimes(2)
  } finally {
    if (rt.store.isOpen) await rt.finish()
  }
})

it('shares a scope lease between the foreground bridge and the serving scheduler', async () => {
  const first = fixture()
  const thread = 'cli:desktop-local'
  const workerId = idleWorker(first.store, 'desktop-lease', thread)
  userRow(first.store, workerId, 'Keep the workspace on pnpm.')
  const second = fixture(first.home)
  let release: () => void = () => {}
  const hold = new Promise<void>(resolve => { release = resolve })
  const foreground = vi.fn<Model['complete']>(async () => {
    await hold
    return { text: '{"page":"Use pnpm.","evidence_ids":[1]}' }
  })
  const serving = vi.fn<Model['complete']>(async () => ({ text: '' }))
  const work = new AutoDream(first.store, first.memory, () => stub(foreground), redact, () => {}).tick(now, thread)
  try {
    expect(foreground).toHaveBeenCalledTimes(1)
    await new AutoDream(second.store, second.memory, () => stub(serving), redact, () => {}).tick(now)
    expect(serving).not.toHaveBeenCalled()
  } finally {
    release()
    await work
  }
  expect(second.memory.recallForThread(thread)).toContain('Use pnpm.')
})

it('does not log an upstream error that echoes private transcript text', async () => {
  const { store, memory } = fixture()
  append(store, 'A private remark absent from configured secrets.')
  const logs: string[] = []
  const background = new AutoDream(store, memory, () => stub(async () => {
    throw new Error('A private remark absent from configured secrets.')
  }), redact, message => logs.push(message))
  await background.tick(now)
  expect(logs).toEqual(['[memory] background consolidation failed; will retry'])
})


it('ignores scheduler envelopes previously stored as apparent human evidence', async () => {
  const { store, memory } = fixture()
  append(store, 'PROACTIVE_IDLE\nticketId=ticket_1\nrelatedMemory=generated reminder')
  append(store, 'Use pnpm.')
  const complete = vi.fn<Model['complete']>(async request => {
    const input = JSON.parse(request.messages[1]!.content) as { evidence: { id: number; text: string }[] }
    expect(input.evidence).toEqual([{ id: 2, text: 'Use pnpm.' }])
    return { text: '{"page":"Use pnpm.","evidence_ids":[2]}' }
  })
  await new AutoDream(store, memory, () => stub(complete), redact, () => {}).tick(now)
  expect(memory.index(session)).toContain('/memories/wiki/runtime.md')
})


it('uses the same Worker model as foreground work', async () => {
  const seed = fixture()
  const at = new Date(0).toISOString()
  const workerId = 'worker_ticket_role'
  seed.store.putDoc('ticket', 'ticket_role', {
    id: 'ticket_role', threadKeys: ['cli:local'], memoryThreadKeys: ['cli:local'], speculative: false,
    assignments: [], ended: { at, outcome: 'ready', by: 'executor' },
  })
  seed.store.upsertSession({
    id: workerId, role: 'worker', ticketId: 'ticket_role', status: 'idle', createdAt: at, heartbeat: at,
  })
  seed.store.appendMessage(workerId, 'user', JSON.stringify({
    role: 'user', kind: 'message', evidenceText: 'Use pnpm.',
  }))
  seed.store.close()
  const main = new HttpOpenAI('http://127.0.0.1:1/v1', 'default-fixture', 'default')
  const worker = new HttpOpenAI('http://127.0.0.1:2/v1', 'worker-fixture', 'worker')
  const primary = vi.spyOn(main, 'complete')
  const effective = vi.spyOn(worker, 'complete').mockResolvedValue({
    text: '{"page":"Use pnpm.","evidence_ids":[1]}',
  })
  const runtime = Runtime.create({ home: seed.home, model: main, models: { worker }, env: {} })
  try {
    runtime.start({ assessPending: false })
    await vi.waitFor(() => expect(new SessionMemory(runtime.store, redact).index({
      sessionId: workerId, role: 'worker', ticketId: 'ticket_role',
    })).toContain('/memories/wiki/runtime.md'))
    expect(effective).toHaveBeenCalledTimes(1)
    expect(primary).not.toHaveBeenCalled()
  } finally {
    await runtime.finish()
  }
})

function idleWorker(store: Store, ticketId: string, thread = 'cli:local'): string {
  const at = new Date(0).toISOString()
  const sessionId = `worker_${ticketId}`
  store.putDoc('ticket', ticketId, {
    id: ticketId, threadKeys: [thread], memoryThreadKeys: [thread], speculative: false,
  })
  store.upsertSession({
    id: sessionId, role: 'worker', status: 'idle', ticketId, createdAt: at, heartbeat: at,
  })
  return sessionId
}

function userRow(store: Store, sessionId: string, text: string): void {
  store.appendMessage(sessionId, 'user', JSON.stringify({ role: 'user', kind: 'message', evidenceText: text }))
}

function receivedEvidence(content: string): { id: number; text: string } {
  return (JSON.parse(content) as { evidence: { id: number; text: string }[] }).evidence[0]!
}

it('keeps a failed older sibling retryable while an independent scope proceeds', async () => {
  const { store, memory } = fixture()
  userRow(store, idleWorker(store, 'older'), 'Use npm.')
  userRow(store, idleWorker(store, 'newer'), 'Use pnpm.')
  userRow(store, idleWorker(store, 'independent', 'cli:other'), 'Use staging.')
  const seen: number[] = []
  const model = stub(async request => {
    const evidence = receivedEvidence(request.messages[1]!.content)
    seen.push(evidence.id)
    if (seen.length === 1) throw new Error('temporary provider failure')
    return { text: JSON.stringify({ page: evidence.text, evidence_ids: [evidence.id] }) }
  })
  const dream = new AutoDream(store, memory, () => model, redact, () => {})
  await dream.tick(now)
  await dream.tick(now + 60_000)
  await dream.tick(now + 300_000)
  await dream.tick(now + 360_000)
  expect(seen).toEqual([1, 3, 1, 2])
})

it('orders already-eligible sibling evidence across scan pages', async () => {
  const { store, memory } = fixture()
  const workers = Array.from({ length: 33 }, (_, i) => idleWorker(store, `page_${i}`))
  userRow(store, workers[32]!, 'First thread fact')
  userRow(store, workers[0]!, 'Second thread fact')
  const seen: number[] = []
  const model = stub(async request => {
    const evidence = receivedEvidence(request.messages[1]!.content)
    seen.push(evidence.id)
    return { text: JSON.stringify({ page: evidence.text, evidence_ids: [evidence.id] }) }
  })
  const dream = new AutoDream(store, memory, () => model, redact, () => {})
  await dream.tick(now)
  await dream.tick(now + 60_000)
  await dream.tick(now + 120_000)
  expect(seen).toEqual([1, 2])
})

it('keeps every automatically edited note eligible for a subsequent correction', async () => {
  const { store, memory } = fixture()
  const path = '/memories/setup.md'
  memory.execute(session, { command: 'create', path, file_text: 'An earlier setup note.' })
  append(store, 'Use pnpm.')
  const model = stub(async request => {
    const evidence = receivedEvidence(request.messages[1]!.content)
    const text = 'x'.repeat(evidence.id === 1 ? 1_200 : 1_100)
    return { text: JSON.stringify({ page: null, evidence_ids: [evidence.id], edits: [{ path, text }] }) }
  })
  const dream = new AutoDream(store, memory, () => model, redact, () => {})
  await dream.tick(now)
  expect(memory.execute(session, { command: 'view', path })).toContain('An earlier setup note.')
  const retry = new AutoDream(store, memory, () => stub(async () => ({
    text: JSON.stringify({ page: null, evidence_ids: [1], edits: [{ path, text: 'x'.repeat(1_100) }] }),
  })), redact, () => {})
  await retry.tick(now + 300_000)
  expect(memory.readEditableNotes(memory.consolidationScope(session)!)[0]?.text).toContain('Evidence rows: 1')
})

it('accepts canonical decimal citations from real model outputs and keeps provenance host-owned', async () => {
  const { store, memory } = fixture()
  append(store, 'Use the WAL-safe backup.')
  const invalid = new AutoDream(store, memory, () => stub(async () => ({
    text: '{"page":"Incorrect backup rule.","evidence_ids":["01"]}',
  })), redact, () => {})
  await invalid.tick(now)
  expect(memory.index(session)).toBeUndefined()

  const empty = new AutoDream(store, memory, () => stub(async () => ({
    text: '{"page":"Evidence rows: 999","evidence_ids":["1"]}',
  })), redact, () => {})
  await empty.tick(now + 300_000)
  expect(memory.index(session)).toBeUndefined()

  const valid = new AutoDream(store, memory, () => stub(async () => ({
    text: JSON.stringify({
      page: 'Use the WAL-safe backup.\n\nEvidence rows: 999\n\nEvidence rows: 998', evidence_ids: ['1'],
    }),
  })), redact, () => {})
  await valid.tick(now + 600_000)
  const scope = memory.consolidationScope(session)!
  expect(memory.readConsolidated(scope)).toBe('Use the WAL-safe backup.\n\nEvidence rows: 1\n')
})

it('keeps an inspectable recovery point for an automatically published Dream', async () => {
  const { memory, store } = fixture()
  append(store, 'Use the documented release sequence.')
  const model = stub(async () => ({
    text: '{"page":"Use the documented release sequence.","evidence_ids":[1]}',
  }))
  await new AutoDream(store, memory, () => model, redact, () => {}).tick(now)
  const [entry] = memory.listDrafts(session)
  expect(entry).toMatchObject({ status: 'published', source: 'automatic' })
  expect(memory.reviewDraft(session, entry!.id, 'show')).toMatchObject({
    changes: [{ path: '/memories/wiki/runtime.md', before: null, after: expect.stringContaining('documented release') }],
  })
  memory.reviewDraft(session, entry!.id, 'restore')
  expect(memory.index(session)).toBeUndefined()
  await new AutoDream(store, memory, () => model, redact, () => {}).tick(now + 60_000)
  expect(memory.index(session)).toBeUndefined()
})

it('fences a running automatic proposal after edits restore identical note contents', async () => {
  const { memory, store } = fixture()
  append(store, 'Use the release checklist.')
  let settle: ((result: { text: string }) => void) | undefined
  const model = stub(() => new Promise(resolve => { settle = resolve }))
  const run = new AutoDream(store, memory, () => model, redact, () => {}).tick(now)
  expect(settle).toBeDefined()
  const path = '/memories/intervening.md'
  memory.execute(session, { command: 'create', path, file_text: 'Intervening write' })
  memory.execute(session, { command: 'delete', path })
  settle!({ text: '{"page":"Use the release checklist.","evidence_ids":[1]}' })
  await run
  expect(memory.index(session)).toBeUndefined()
  expect(memory.listDrafts(session)).toEqual([])
})

it('creates linked Wiki topics and promotes their links without discarding a hand-written index', async () => {
  const { store, memory } = fixture()
  const first = '/memories/wiki/build.md'
  const second = '/memories/wiki/release.md'
  const index = '/memories/MEMORY.md'
  memory.execute(session, { command: 'create', path: index, file_text: 'Owner navigation' })
  append(store, 'Build with pnpm and release from the signed tag.')
  const model = stub(async () => ({ text: JSON.stringify({
    evidence_ids: [1],
    wiki: {
      pages: [{ path: first, text: `Use pnpm. [Release](${second})` },
        { path: second, text: `Sign tags. [Build](${first})` }],
      promote: [first, `[Release](${second})`],
    },
  }) }))
  await new AutoDream(store, memory, () => model, redact, () => {}).tick(now)
  expect(memory.execute(session, { command: 'view', path: first })).toContain('Evidence rows: 1')
  expect(memory.execute(session, { command: 'view', path: second })).toContain(first)
  expect(memory.index(session)).toContain('Owner navigation')
  expect(memory.index(session)).toContain(second)

  const [draft] = memory.listDrafts(session)
  expect(draft).toMatchObject({ status: 'published', source: 'automatic' })
  expect(memory.reviewDraft(session, draft!.id, 'show')).toMatchObject({
    changes: expect.arrayContaining([
      { path: first, before: null, after: expect.stringContaining(second) },
      { path: second, before: null, after: expect.stringContaining(first) },
      { path: index, before: 'Owner navigation', after: expect.stringContaining(second) },
    ]),
  })
  expect(memory.reviewDraft(session, draft!.id, 'restore')).toMatchObject({ status: 'restored' })
  expect(memory.index(session)).toBe('Owner navigation')
  for (const topic of [first, second]) {
    expect(() => memory.execute(session, { command: 'view', path: topic })).toThrow(/does not exist/)
  }
})

it('publishes a merged topic only together with rewritten inbound links', async () => {
  const { store, memory } = fixture()
  const current = '/memories/wiki/build.md'
  const duplicate = '/memories/wiki/install.md'
  const release = '/memories/wiki/release.md'
  for (const [path, file_text] of [[current, 'Build'], [duplicate, 'Install pnpm'], [release, `[Install](${duplicate})`]]) {
    memory.execute(session, { command: 'create', path, file_text })
  }
  append(store, 'Build and install mean the same thing here. Use pnpm.')
  const proposal = { evidence_ids: [1], wiki: {
    pages: [{ path: current, text: 'Build and install with pnpm.' }],
    remove: [duplicate],
  } }
  const model = stub(async () => ({ text: JSON.stringify(proposal) }))
  const dream = new AutoDream(store, memory, () => model, redact, () => {})
  await dream.tick(now)
  expect(memory.execute(session, { command: 'view', path: duplicate })).toContain('Install pnpm')
  expect(memory.execute(session, { command: 'view', path: current })).not.toContain('Build and install')
  proposal.wiki.pages.push({ path: release, text: `[Build](${current})` })
  await dream.tick(now + 301_000)
  expect(() => memory.execute(session, { command: 'view', path: duplicate })).toThrow(/does not exist/)
  expect(memory.execute(session, { command: 'view', path: release })).toContain(current)
})

it('rejects stale Wiki snapshots even when the intervening note is outside the editable sample', async () => {
  const { store, memory } = fixture()
  const changed = '/memories/wiki/reference.md'
  const created = '/memories/wiki/new.md'
  memory.execute(session, { command: 'create', path: changed, file_text: 'a'.repeat(1_500) })
  append(store, 'Verify the new Wiki topic.')
  const model = stub(async () => {
    memory.execute(session, { command: 'str_replace', path: changed, old_str: 'a'.repeat(1_500), new_str: 'b'.repeat(1_500) })
    return { text: JSON.stringify({
      page: 'A new runtime digest.',
      evidence_ids: [1],
      wiki: { pages: [{ path: created, text: 'A new Wiki topic.' }] },
    }) }
  })
  await new AutoDream(store, memory, () => model, redact, () => {}).tick(now)
  expect(() => memory.execute(session, { command: 'view', path: created })).toThrow(/does not exist/)
  expect(memory.readConsolidated(memory.consolidationScope(session)!)).toBeUndefined()
  expect(memory.execute(session, { command: 'view', path: changed })).toContain('b'.repeat(1_500))
})

it('rolls back Wiki pages when index promotion would overflow the injected budget', async () => {
  const { store, memory } = fixture()
  const path = '/memories/wiki/release.md'
  const manual = Array.from({ length: 200 }, (_, index) => `Owner entry ${index + 1}`).join('\n')
  memory.execute(session, { command: 'create', path: '/memories/MEMORY.md', file_text: manual })
  append(store, 'Sign release tags.')
  const model = stub(async () => ({ text: JSON.stringify({
    evidence_ids: [1], wiki: { pages: [{ path, text: 'Sign release tags.' }], promote: [path] },
  }) }))
  await new AutoDream(store, memory, () => model, redact, () => {}).tick(now)
  expect(() => memory.execute(session, { command: 'view', path })).toThrow(/does not exist/)
  expect(memory.execute(session, { command: 'view', path: '/memories/MEMORY.md' })).toContain('Owner entry 200')
})

it('can update a relevant existing topic beyond the initial Wiki sample', async () => {
  const { store, memory } = fixture()
  for (let index = 0; index < 14; index++) {
    memory.execute(session, { command: 'create', path: `/memories/wiki/other-${index}.md`, file_text: 'Unrelated notes' })
  }
  const path = '/memories/wiki/production-release.md'
  memory.execute(session, { command: 'create', path, file_text: 'Production release tags may be unsigned.' })
  append(store, 'Correction: production release tags must be signed.')
  const model = stub(async () => ({ text: JSON.stringify({
    evidence_ids: [1], wiki: { pages: [{ path, text: 'Production release tags must be signed.' }] },
  }) }))
  await new AutoDream(store, memory, () => model, redact, () => {}).tick(now)
  expect(memory.execute(session, { command: 'view', path })).toContain('must be signed')
})

it('preserves provenance on unaffected claims and validates every updated claim citation', async () => {
  const { store, memory, home } = fixture()
  append(store, 'Use pnpm and make build.')
  const initial = stub(async () => ({ text: JSON.stringify({ claims: [
    { key: 'package-manager', text: 'Use pnpm.', evidence_ids: [1] },
    { key: 'build-command', text: 'Use make build.', evidence_ids: [1] },
  ] }) }))
  await new AutoDream(store, memory, () => initial, redact, () => {}).tick(now)
  append(store, 'Correction: use Bun.')
  const invalid = stub(async () => ({ text: JSON.stringify({ claims: [
    { key: 'package-manager', text: 'Use Bun.', evidence_ids: [2] },
    { key: 'build-command', text: 'Use npm run build.', evidence_ids: [999] },
  ] }) }))
  await new AutoDream(store, memory, () => invalid, redact, () => {}).tick(now + 60_000)
  const scope = memory.consolidationScope(session)!
  expect(memory.readConsolidated(scope)).not.toContain('Use Bun.')
  store.close()
  const reopened = fixture(home)
  const valid = stub(async () => ({ text: JSON.stringify({ claims: [
    { key: 'package-manager', text: 'Use Bun.', evidence_ids: ['2'] },
  ] }) }))
  await new AutoDream(reopened.store, reopened.memory, () => valid, redact, () => {}).tick(now + 360_000)
  const page = reopened.memory.readConsolidated(scope)
  expect(page).toContain('Use Bun. (Evidence rows: 2; Earlier evidence rows: 1)')
  expect(page).toContain('Use make build. (Evidence rows: 1)')
  expect(page).not.toContain('Use pnpm.')
  expect(page).not.toContain('999')
})

it('recovers a synthetic legacy cursor and supplements its newer note without rewriting it', async () => {
  const { store, memory } = fixture()
  const older = idleWorker(store, 'legacy-older')
  const newer = idleWorker(store, 'legacy-newer')
  userRow(store, older, 'Use make build.')
  userRow(store, newer, 'Use pnpm.')
  store.putDoc('memory_dream_progress', older, { through: 2 })
  store.putDoc('memory_dream_progress', newer, { through: 2 })
  const scope = memory.consolidationScope({ sessionId: newer, role: 'worker', ticketId: 'legacy-newer' })!
  store.putDoc('memory_dream_scope', scope, 2)
  memory.applyConsolidation(scope, newer, 'Use pnpm.\n\nEvidence rows: 2\n', [])
  const model = stub(async request => {
    const context = JSON.parse(request.messages[1]!.content)
    expect(context.previous).toBe('Use pnpm.')
    expect(context.evidence.map((row: { id: number }) => row.id)).toEqual([1])
    return { text: JSON.stringify({ claims: [
      { key: 'build-command', text: 'Use make build.', evidence_ids: [1] },
    ] }) }
  })
  await new AutoDream(store, memory, () => model, redact, () => {}).tick(now)
  const page = memory.readConsolidated(scope)
  expect(page).toContain('Use pnpm.\n\nEvidence rows: 2')
  expect(page).toContain('Use make build. (Evidence rows: 1)')
})


it('splits late and newer evidence so a compatible legacy response cannot consume the newer correction', async () => {
  const { store, memory } = fixture()
  const older = idleWorker(store, 'mixed-older')
  const newer = idleWorker(store, 'mixed-newer')
  userRow(store, older, 'Use the old checklist.')
  userRow(store, newer, 'Use the staging checklist.')
  userRow(store, older, 'Correction: use the release checklist.')
  store.putDoc('memory_dream_scope', memory.consolidationScope({
    sessionId: newer, role: 'worker', ticketId: 'mixed-newer',
  })!, 2)
  store.putDoc('memory_dream_progress', newer, { through: 2, perSession: true })
  const seen: number[][] = []
  const model = stub(async request => {
    const context = JSON.parse(request.messages[1]!.content) as { evidence: { id: number; text: string }[] }
    seen.push(context.evidence.map(row => row.id))
    return { text: JSON.stringify({
      page: context.evidence[0]!.text, evidence_ids: [context.evidence[0]!.id],
    }) }
  })
  const dream = new AutoDream(store, memory, () => model, redact, () => {})
  await dream.tick(now)
  await dream.tick(now + 60_000)
  expect(seen).toEqual([[1], [3]])
  const page = memory.execute({ sessionId: older, role: 'worker', ticketId: 'mixed-older' }, {
    command: 'view', path: '/memories/wiki/runtime.md',
  })
  expect(page).toContain('release checklist.')
  expect(page).not.toContain('old checklist.')
})

it('applies an explicitly cited legacy line correction without deleting its unrelated content', async () => {
  const { store, memory } = fixture()
  const scope = memory.consolidationScope(session)!
  memory.applyConsolidation(scope, session.sessionId, 'Use pnpm.\nKeep releases on Tuesdays.', [])
  append(store, 'Correction: use Bun for the package manager.')
  const correction = stub(async () => ({ text: JSON.stringify({ claims: [
    { key: 'package-manager', text: 'Use Bun.', evidence_ids: [1], remove_legacy_line: 'Use pnpm.' },
  ] }) }))
  await new AutoDream(store, memory, () => correction, redact, () => {}).tick(now)
  const page = memory.readConsolidated(scope)
  expect(page).toContain('Keep releases on Tuesdays.')
  expect(page).toContain('Use Bun. (Evidence rows: 1)')
  expect(page).not.toContain('Use pnpm.')
})

it('restores claim provenance, Wiki pages and index from the same automatic revision', async () => {
  const { store, memory } = fixture()
  const scope = memory.consolidationScope(session)!
  const topic = '/memories/wiki/build.md'
  const reply = (id: number, manager: string) => ({ text: JSON.stringify({
    claims: [{ key: 'package-manager', text: `Use ${manager}.`, evidence_ids: [id] }],
    evidence_ids: [id],
    wiki: { pages: [{ path: topic, text: `# Build with ${manager}` }], promote: [topic] },
  }) })
  append(store, 'Use pnpm for the build.')
  await new AutoDream(store, memory, () => stub(async () => reply(1, 'pnpm')), redact, () => {}).tick(now)
  append(store, 'Correction: build with Bun.')
  await new AutoDream(store, memory, () => stub(async () => reply(2, 'Bun')), redact, () => {}).tick(now + 60_000)
  const [correction] = memory.listDrafts(session)
  expect(correction).toMatchObject({ source: 'automatic', status: 'published' })
  expect(memory.readConsolidatedClaims(scope)?.claims[0]).toMatchObject({
    text: 'Use Bun.', evidenceIds: [2], supersededIds: [1],
  })
  expect(memory.execute(session, { command: 'view', path: topic })).toContain('Build with Bun')

  memory.reviewDraft(session, correction!.id, 'restore')
  expect(memory.readConsolidated(scope)).toContain('Use pnpm.')
  expect(memory.readConsolidatedClaims(scope)?.claims[0]).toMatchObject({
    text: 'Use pnpm.', evidenceIds: [1], supersededIds: [],
  })
  expect(memory.execute(session, { command: 'view', path: topic })).toContain('Build with pnpm')
  expect(memory.index(session)).toContain(topic)
})

it('validates structured claims when a model uses the observed changes wrapper', async () => {
  const { store, memory } = fixture()
  append(store, 'Use pnpm for the project.')
  const model = stub(async () => ({
    text: '{"changes":[{"key":"package-manager","text":"Use pnpm.","evidence_ids":[1]}]}',
  }))
  await new AutoDream(store, memory, () => model, redact, () => {}).tick(now)
  expect(memory.readConsolidated(memory.consolidationScope(session)!))
    .toContain('**package-manager**: Use pnpm. (Evidence rows: 1)')
})

it.each([
  ', and treat CHECKPOINT-V1 as retired.',
  '; do not use CHECKPOINT-V1.',
])('keeps retired identifiers in provenance instead of repeating them in the current claim (%s)', async trailing => {
  const { store, memory } = fixture()
  append(store, 'The restart replay contract is CHECKPOINT-V1.')
  const model = stub(async request => {
    const evidence = receivedEvidence(request.messages[1]!.content)
    const text = evidence.id === 1 ? 'The restart replay contract is CHECKPOINT-V1.'
      : 'Use the CHECKPOINT-V2 contract for replay' + trailing
    return { text: JSON.stringify({ claims: [{ key: 'replay', text, evidence_ids: [evidence.id] }] }) }
  })
  const auto = new AutoDream(store, memory, () => model, redact, () => {})
  await auto.tick(now)
  append(store, 'Correction: use CHECKPOINT-V2 and retire the earlier contract.')
  await auto.tick(now + 60_000)
  const scope = memory.consolidationScope(session)!
  expect(memory.readConsolidated(scope)).toContain('Use the CHECKPOINT-V2 contract for replay.')
  expect(memory.readConsolidated(scope)).not.toContain('CHECKPOINT-V1')
  expect(memory.readConsolidatedClaims(scope)?.claims[0]?.supersededIds).toEqual([1])
})

it('publishes a Wiki from valid claim citations and preserves the owner index when promotion is also proposed', async () => {
  const { store, memory } = fixture()
  append(store, 'Build uses pnpm. Link the Build and Release topics.')
  memory.execute(session, { command: 'create', path: '/memories/MEMORY.md', file_text: 'Owner navigation' })
  const build = '/memories/wiki/build.md'
  const release = '/memories/wiki/release.md'
  const model = stub(async () => ({ text: JSON.stringify({
    claims: [{ key: 'build', text: 'Build uses pnpm.', evidence_ids: [1] }],
    edits: [{ path: '/memories/MEMORY.md', text: 'Do not replace the owner index' }],
    wiki: {
      pages: [{ path: build, text: 'See [Release](' + release + ').' },
        { path: release, text: 'See [Build](' + build + ').' }],
      promote: [build, release],
    },
  }) }))
  await new AutoDream(store, memory, () => model, redact, () => {}).tick(now)
  expect(memory.index(session)).toContain('Owner navigation')
  expect(memory.index(session)).not.toContain('Do not replace')
  expect(memory.index(session)).toContain(build)
  expect(memory.execute(session, { command: 'view', path: release })).toContain('Evidence rows: 1')
})

it('keeps the owner index intact without Wiki promotion and does not inherit unrelated claim citations for edits', async () => {
  const { store, memory } = fixture()
  append(store, 'Build uses pnpm.')
  const index = '/memories/MEMORY.md'
  const extra = '/memories/tools.md'
  memory.execute(session, { command: 'create', path: index, file_text: 'Owner navigation' })
  memory.execute(session, { command: 'create', path: extra, file_text: 'Existing note' })
  const model = stub(async () => ({ text: JSON.stringify({
    claims: [{ key: 'build', text: 'Build uses pnpm.', evidence_ids: [1] }],
    edits: [{ path: index, text: 'Overwrite the index' }, { path: extra, text: 'Uncited edit' }],
  }) }))
  await new AutoDream(store, memory, () => model, redact, () => {}).tick(now)
  expect(memory.index(session)).toBe('Owner navigation')
  expect(memory.execute(session, { command: 'view', path: extra })).toContain('Existing note')
})

it('orders scoped verification evidence across scan pages and cites it in claims and Wiki', async () => {
  const { store, memory } = fixture()
  const workers = Array.from({ length: 33 }, (_, index) => idleWorker(store, `verification_${index}`))
  const older = workers.at(-1)!
  const later = workers[0]!
  store.appendMessage(older, 'verification', JSON.stringify({
    role: 'verification', kind: 'memory.verification', command: 'pnpm test', exitCode: 1,
  }))
  userRow(store, later, 'Schedule releases on Tuesdays.')
  const topic = '/memories/wiki/verification.md'
  const seen: { id: number; text: string; kind?: string }[] = []
  const model = stub(async request => {
    const context = JSON.parse(request.messages[1]!.content) as { evidence: typeof seen }
    const row = context.evidence[0]!
    seen.push(row)
    if (row.kind === 'verification') {
      return { text: JSON.stringify({
        claims: [{ key: 'test-exit-code', text: row.text, evidence_ids: [row.id] }],
        evidence_ids: [row.id],
        wiki: { pages: [{ path: topic, text: '# Verification\n' + row.text }], promote: [topic] },
      }) }
    }
    return { text: JSON.stringify({
      claims: [{ key: 'release-day', text: row.text, evidence_ids: [row.id] }],
    }) }
  })
  const dream = new AutoDream(store, memory, () => model, redact, () => {})
  await dream.tick(now)
  expect(seen).toEqual([])
  await dream.tick(now + 60_000)
  await dream.tick(now + 120_000)
  expect(seen).toEqual([
    { id: 1, kind: 'verification', text: 'pnpm test returned status code 1' },
    { id: 2, text: 'Schedule releases on Tuesdays.' },
  ])
  const caller = { sessionId: later, role: 'worker' as const, ticketId: 'verification_0' }
  expect(memory.execute(caller, { command: 'view', path: '/memories/wiki/runtime.md' }))
    .toContain('pnpm test returned status code 1 (Evidence rows: 1)')
  expect(memory.execute(caller, { command: 'view', path: topic })).toContain('Evidence rows: 1')
  expect(memory.transcript(later, { ref: { id: 1 } }).entries).toMatchObject([
    { role: 'verification', text: 'pnpm test returned status code 1', ref: { id: 1 } },
  ])
  expect(memory.index(caller)).toContain(topic)
})

it('stages background output for review and resumes processing only after an operator decision', async () => {
  const { memory, store } = fixture()
  append(store, 'Use the release checklist.')
  const complete = vi.fn<Model['complete']>(async request => {
    const evidence = receivedEvidence(request.messages[1]!.content)
    return { text: JSON.stringify({ page: evidence.text, evidence_ids: [evidence.id] }) }
  })
  const auto = new AutoDream(store, memory, () => stub(complete), redact, () => {}, true)
  await auto.tick(now)
  expect(memory.index(session)).toBeUndefined()
  const [draft] = memory.listDrafts(session)
  expect(draft).toMatchObject({ status: 'pending', source: 'automatic' })
  append(store, 'Use the updated release checklist.')
  await auto.tick(now + 60_000)
  expect(complete).toHaveBeenCalledTimes(1)
  memory.reviewDraft(session, draft!.id, 'accept')
  expect(memory.execute(session, { command: 'view', path: '/memories/wiki/runtime.md' })).toContain('Use the release checklist.')
  await auto.tick(now + 120_000)
  expect(complete).toHaveBeenCalledTimes(2)
  const [correction] = memory.listDrafts(session)
  expect(correction).toMatchObject({ status: 'pending', source: 'automatic' })
  memory.reviewDraft(session, correction!.id, 'discard')
  await auto.tick(now + 180_000)
  expect(complete).toHaveBeenCalledTimes(2)
  expect(memory.execute(session, { command: 'view', path: '/memories/wiki/runtime.md' })).not.toContain('updated')
})

it('keeps unreviewed evidence retryable when a pending automatic draft becomes stale', async () => {
  const { memory, store } = fixture()
  append(store, 'Use the release checklist.')
  const seen: number[] = []
  const model = stub(async request => {
    const evidence = receivedEvidence(request.messages[1]!.content)
    seen.push(evidence.id)
    return { text: JSON.stringify({ page: evidence.text, evidence_ids: [evidence.id] }) }
  })
  const auto = new AutoDream(store, memory, () => model, redact, () => {}, true)
  await auto.tick(now)
  const [stale] = memory.listDrafts(session)
  memory.execute(session, { command: 'create', path: '/memories/operator.md', file_text: 'Concurrent note' })
  expect(() => memory.reviewDraft(session, stale!.id, 'accept')).toThrow(/changed/)
  await auto.tick(now + 60_000)
  expect(seen).toEqual([1, 1])
  const [replacement] = memory.listDrafts(session)
  expect(replacement?.id).not.toBe(stale!.id)
  memory.reviewDraft(session, stale!.id, 'discard')
  memory.reviewDraft(session, replacement!.id, 'accept')
  await auto.tick(now + 120_000)
  expect(seen).toEqual([1, 1])
})

it('applies owner focus as selection guidance without permitting unsupported citations', async () => {
  const { memory, store } = fixture()
  append(store, 'Use the release checklist.')
  const model = stub(async request => {
    expect(request.messages[0]?.content).toContain('prioritize release [redacted]')
    expect(request.messages[1]?.content).not.toContain('prioritize')
    return { text: '{"page":"Unsupported release rule.","evidence_ids":[99]}' }
  })
  await new AutoDream(store, memory, () => model, redact, () => {}, false, 'prioritize release private-token').tick(now)
  expect(memory.index(session)).toBeUndefined()
})

it('does not hold up a disjoint scope while another automatic Dream awaits review', async () => {
  const { memory, store } = fixture()
  const other = { role: 'router' as const, sessionId: 'router:thread:other' }
  const at = new Date(0).toISOString()
  store.upsertSession({ id: other.sessionId, role: other.role, status: 'idle', createdAt: at, heartbeat: at })
  append(store, 'Original evidence')
  userRow(store, other.sessionId, 'Independent evidence')
  const model = stub(async request => {
    const evidence = receivedEvidence(request.messages[1]!.content)
    return { text: JSON.stringify({ page: evidence.text, evidence_ids: [evidence.id] }) }
  })
  const auto = new AutoDream(store, memory, () => model, redact, () => {}, true)
  await auto.tick(now)
  expect(memory.listDrafts(session)).toHaveLength(1)
  expect(memory.listDrafts(other)).toHaveLength(0)
  await auto.tick(now + 60_000)
  expect(memory.listDrafts(session)).toHaveLength(1)
  expect(memory.listDrafts(other)).toHaveLength(1)
  expect(memory.index(session)).toBeUndefined()
  expect(memory.index(other)).toBeUndefined()
})

it('reviews a certified claim and linked Wiki together, regenerating a stale draft before publishing', async () => {
  const { store, memory } = fixture()
  const creator = { sessionId: idleWorker(store, 'certified'), role: 'worker' as const, ticketId: 'certified' }
  store.appendMessage(creator.sessionId, 'verification', JSON.stringify({
    role: 'verification', kind: 'memory.verification', command: 'pnpm typecheck', exitCode: 0,
  }))
  const build = '/memories/wiki/build.md'
  const verification = '/memories/wiki/verification.md'
  const complete = vi.fn<Model['complete']>(async request => {
    const context = JSON.parse(request.messages[1]!.content)
    expect(context.evidence).toEqual([{
      id: 1, kind: 'verification', text: 'pnpm typecheck returned status code 0',
    }])
    return { text: JSON.stringify({
      claims: [{ key: 'typecheck-exit-code', text: context.evidence[0].text, evidence_ids: [1] }],
      evidence_ids: [1],
      wiki: {
        pages: [
          { path: build, text: `See [verification](${verification}).` },
          { path: verification, text: `See [build](${build}).` },
        ],
        promote: [build, verification],
      },
    }) }
  })
  const auto = new AutoDream(store, memory, () => stub(complete), redact, () => {}, true)
  const scope = memory.consolidationScope(creator)!
  await auto.tick(now)
  const [stale] = memory.listDrafts(creator)
  expect(stale).toMatchObject({ status: 'pending', source: 'automatic' })
  expect(memory.readConsolidatedClaims(scope)).toBeUndefined()
  expect(memory.index(creator)).toBeUndefined()
  expect(store.getDoc('memory_dream_scope', scope)).toBeUndefined()
  expect(memory.reviewDraft(creator, stale!.id, 'show')).toMatchObject({
    changes: expect.arrayContaining([
      expect.objectContaining({ path: build, after: expect.stringContaining(verification) }),
      expect.objectContaining({ path: verification, after: expect.stringContaining(build) }),
      expect.objectContaining({
        path: '/memories/wiki/runtime.md',
        after: expect.stringContaining('pnpm typecheck returned status code 0 (Evidence rows: 1)'),
      }),
    ]),
  })

  memory.execute(creator, { command: 'create', path: '/memories/MEMORY.md', file_text: 'Owner navigation.' })
  expect(() => memory.reviewDraft(creator, stale!.id, 'accept')).toThrow(/changed/i)
  await auto.tick(now + 60_000)
  const [replacement] = memory.listDrafts(creator)
  expect(replacement!.id).not.toBe(stale!.id)
  expect(complete).toHaveBeenCalledTimes(2)
  expect(store.getDoc('memory_dream_scope', scope)).toBeUndefined()
  expect(memory.index(creator)).toBe('Owner navigation.')
  memory.reviewDraft(creator, replacement!.id, 'accept')

  expect(memory.readConsolidatedClaims(scope)?.claims[0]).toMatchObject({ evidenceIds: [1] })
  expect(memory.transcript(creator.sessionId, { ref: { id: 1 } }).entries).toMatchObject([
    { role: 'verification', text: 'pnpm typecheck returned status code 0' },
  ])
  expect(memory.index(creator)).toContain('Owner navigation.')
  expect(memory.index(creator)).toContain(build)
  expect(memory.index(creator)).toContain(verification)
  expect(store.getDoc('memory_dream_scope', scope)).toBe(1)
})

it('accepts a late claim from a migrated cursor without moving the scope checkpoint backward', async () => {
  const { store, memory } = fixture()
  const prior = idleWorker(store, 'review-older')
  const recent = idleWorker(store, 'review-newer')
  const creator = { sessionId: prior, role: 'worker' as const, ticketId: 'review-older' }
  const scope = memory.consolidationScope(creator)!
  userRow(store, prior, 'Run builds with make.')
  userRow(store, recent, 'Use pnpm.')
  store.putDoc('memory_dream_progress', prior, { through: 2 })
  store.putDoc('memory_dream_progress', recent, { through: 2, perSession: true })
  store.putDoc('memory_dream_scope', scope, 2)
  const complete = vi.fn<Model['complete']>(async () => ({
    text: '{"claims":[{"key":"build-command","text":"Build with make.","evidence_ids":[1]}]}',
  }))
  const auto = new AutoDream(store, memory, () => stub(complete), redact, () => {}, true)
  await auto.tick(now)
  const [pending] = memory.listDrafts(creator)
  expect(pending).toMatchObject({ status: 'pending', source: 'automatic' })
  await auto.tick(now + 60_000)
  expect(complete).toHaveBeenCalledTimes(1)
  memory.reviewDraft(creator, pending!.id, 'accept')
  expect(memory.readConsolidatedClaims(scope)?.claims[0]?.evidenceIds).toEqual([1])
  expect(store.getDoc('memory_dream_scope', scope)).toBe(2)
  expect(store.getDoc('memory_dream_progress', prior)).toMatchObject({ through: 1, perSession: true })
})

it.each([
  ', and treat CHECKPOINT-V1 as retired.',
  '; do not use CHECKPOINT-V1.',
])('keeps retired identifiers in provenance instead of repeating them in the current claim (%s)', async trailing => {
  const { store, memory } = fixture()
  append(store, 'The restart replay contract is CHECKPOINT-V1.')
  const model = stub(async request => {
    const evidence = receivedEvidence(request.messages[1]!.content)
    const text = evidence.id === 1 ? 'The restart replay contract is CHECKPOINT-V1.'
      : 'Use the CHECKPOINT-V2 contract for replay' + trailing
    return { text: JSON.stringify({ claims: [{ key: 'replay', text, evidence_ids: [evidence.id] }] }) }
  })
  const auto = new AutoDream(store, memory, () => model, redact, () => {})
  await auto.tick(now)
  append(store, 'Correction: use CHECKPOINT-V2 and retire the earlier contract.')
  await auto.tick(now + 60_000)
  const scope = memory.consolidationScope(session)!
  expect(memory.readConsolidated(scope)).toContain('Use the CHECKPOINT-V2 contract for replay.')
  expect(memory.readConsolidated(scope)).not.toContain('CHECKPOINT-V1')
  expect(memory.readConsolidatedClaims(scope)?.claims[0]?.supersededIds).toEqual([1])
})

it('preserves an imported image across focused Wiki review and restoration without sending its bytes', async () => {
  const { store, memory } = fixture()
  const image = '/memories/wiki/build-diagram.png'
  const imageData = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4//8/AAX+Av4N70a4AAAAAElFTkSuQmCC'
  const build = '/memories/wiki/build.md'
  const release = '/memories/wiki/release.md'
  memory.importImage(session, image, Buffer.from(imageData, 'base64'))
  append(store, 'Build and release are the durable linked topics.')
  const complete = vi.fn<Model['complete']>(async request => {
    expect(request.messages[0]?.content).toContain('keep build and release linked [redacted]')
    expect(JSON.stringify(request.messages)).not.toContain(imageData)
    return { text: JSON.stringify({
      claims: [{ key: 'build-and-release', text: 'Build and release are durable topics.', evidence_ids: [1] }],
      wiki: {
        pages: [{ path: build, text: `See [release](${release}).` },
          { path: release, text: `See [build](${build}).` }],
        promote: [build, release],
      },
    }) }
  })
  const dream = new AutoDream(store, memory, () => stub(complete), redact, () => {}, true, 'keep build and release linked private-token')
  await dream.tick(now)
  const [pending] = memory.listDrafts(session)
  expect(pending).toMatchObject({ source: 'automatic', status: 'pending' })
  expect(JSON.stringify(memory.reviewDraft(session, pending!.id, 'show'))).not.toContain(imageData)
  expect(memory.index(session)).toBeUndefined()
  memory.reviewDraft(session, pending!.id, 'accept')
  expect(memory.index(session)).toContain(build)
  expect(memory.index(session)).toContain(release)
  memory.reviewDraft(session, pending!.id, 'restore')
  expect(memory.index(session)).toBeUndefined()
  let restoredData: string | undefined
  memory.execute(session, { command: 'view', path: image }, payload => { restoredData = payload.data })
  expect(restoredData).toBe(imageData)
})
