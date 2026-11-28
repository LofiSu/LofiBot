import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { requireLiveModelFromEnv, type Model } from '../src/harness/model.ts'
import { AutoDream } from '../src/memory/auto-dream.ts'
import { CONSOLIDATED_MEMORY_PATH } from '../src/memory/notes.ts'
import { SessionMemory } from '../src/memory/tools.ts'
import { Store } from '../src/store/sqlite.ts'

// Explicit live acceptance: node --import tsx scripts/memory-wiki-live-acceptance.ts
const provider = requireLiveModelFromEnv()
const diagnostics = process.argv.includes('--details')
const model: Model = diagnostics ? {
  name: provider.name,
  classify: trigger => provider.classify(trigger),
  async complete(request) {
    try {
      const completion = await provider.complete(request)
      console.error(JSON.stringify({ proposal: completion.text?.slice(0, 4_000) }))
      return completion
    } catch (error) {
      const status = error instanceof Error ? /^Http\w+ (\d{3})\b/.exec(error.message)?.[1] : undefined
      console.error(JSON.stringify({ providerError: status ? `HTTP ${status}` : 'provider or transport error' }))
      throw error
    }
  },
} : provider
const home = mkdtempSync(path.join(os.tmpdir(), 'lofibot-wiki-live-'))
let store = new Store(home)
const session = { sessionId: 'worker_wiki-source', role: 'worker' as const, ticketId: 'wiki-source' }
const at = new Date(0).toISOString()
const redact = (text: string): string => text
let memory = new SessionMemory(store, redact)
const indexPath = '/memories/MEMORY.md'
const ownerIndex = 'Owner navigation'
const evidenceText = 'Our development workflow has two evergreen topics: Build and Release. '
  + 'Build uses pnpm and must run tests before tagging. Release uses signed tags and must reference the build check. '
  + 'Keep separate topic pages with reciprocal links and surface both from the top-level memory index, '
  + 'since both policies are needed every day.'

function addWorker(ticketId: string, thread: string) {
  const context = { sessionId: 'worker_' + ticketId, role: 'worker' as const, ticketId }
  store.putDoc('ticket', ticketId, { id: ticketId, threadKeys: [thread], memoryThreadKeys: [thread] })
  store.upsertSession({ id: context.sessionId, role: context.role, ticketId, status: 'idle', createdAt: at, heartbeat: at })
  return context
}

try {
  addWorker(session.ticketId, 'cli:wiki-live')
  memory.execute(session, { command: 'create', path: indexPath, file_text: ownerIndex })
  store.appendMessage(session.sessionId, 'user', JSON.stringify({ role: 'user', kind: 'message', evidenceText }))
  await new AutoDream(store, memory, () => model, redact, line => console.error(line)).tick(1_000_000)

  store.close()
  store = new Store(home)
  memory = new SessionMemory(store, redact)
  const successor = addWorker('wiki-successor', 'cli:wiki-live')
  const unrelated = addWorker('wiki-unrelated', 'cli:wiki-separate')
  const scope = memory.consolidationScope(session)
  if (!scope) throw new Error('Expected an authorized memory scope')
  const topics = memory.readWikiSnapshot(scope)
    .filter(note => note.path.startsWith('/memories/wiki/') && note.path !== CONSOLIDATED_MEMORY_PATH)
  const index = memory.index(successor) ?? ''
  const linkedTopics = topics.filter(first => topics.some(second => first !== second
    && first.text.includes(`](${second.path})`) && second.text.includes(`](${first.path})`)))
  const promoted = linkedTopics.filter(topic => index.includes(`](${topic.path})`))

  const citedIds = new Set(topics.flatMap(topic => (topic.text.match(/Evidence rows: ([0-9, ]+)$/m)?.[1] ?? '')
    .split(',').map(Number).filter(id => id > 0)))
  const tracedSources = [...citedIds].filter(id =>
    memory.transcript(successor.sessionId, { ref: { id } }).entries.some(entry => entry.text === evidenceText)).length
  const isolated = !memory.index(unrelated) && [...citedIds].every(id =>
    memory.transcript(unrelated.sessionId, { ref: { id } }).entries.length === 0)

  const [draft] = memory.listDrafts(session)
  const review = draft?.status === 'published' && draft.source === 'automatic'
    ? memory.reviewDraft(session, draft.id, 'show') : undefined
  const changes = review && 'changes' in review ? review.changes ?? [] : []
  const reviewed = promoted.length >= 2 && promoted.every(topic => changes.some(change =>
    change.path === topic.path && change.before === null && change.after === topic.text))
    && changes.some(change => change.path === indexPath && change.before === ownerIndex
      && promoted.every(topic => change.after?.includes(`](${topic.path})`)))

  const restored = reviewed && draft !== undefined && (() => {
    const result = memory.reviewDraft(session, draft.id, 'restore')
    return result.status === 'restored' && memory.index(session) === ownerIndex
      && !memory.readWikiSnapshot(scope).some(note => topics.some(topic => topic.path === note.path))
  })()

  const pass = linkedTopics.length >= 2 && promoted.length >= 2 && tracedSources > 0 && isolated && reviewed && restored
  console.log(JSON.stringify({ provider: model.name, configuredModel: process.env.LOFIBOT_API_MODEL, paths: topics.map(topic => topic.path),
    linkedTopics: linkedTopics.length, promoted: promoted.length, indexChars: index.length, tracedSources, isolated, reviewed, restored, pass }))
  if (!pass) process.exitCode = 1
} finally {
  if (store.isOpen) store.close()
  rmSync(home, { recursive: true, force: true })
}
