import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { runTurn } from '../src/harness/loop.ts'
import { requireLiveModelFromEnv, type CompletionRequest, type Model } from '../src/harness/model.ts'
import { SessionJournal, workerSessionId } from '../src/harness/session.ts'
import { ToolRegistry } from '../src/harness/tools.ts'
import { SessionMemory } from '../src/memory/tools.ts'
import { Metrics } from '../src/metrics/metrics.ts'
import type { EnvPort, RolePorts } from '../src/shared/ports.ts'
import { Store } from '../src/store/sqlite.ts'

const enabled = process.env.LOFIBOT_DESKTOP_MEMORY_LIVE === '1'
  && process.env.LOFIBOT_ALLOW_MOCK_FIXTURE !== '1'

const desktopThread = 'cli:desktop-memory-fixture'
const competingThread = 'cli:desktop-memory-other'
const newThread = 'cli:desktop-memory-new'
const notePath = '/memories/MEMORY.md'
const approved = 'LIME-427X'
const competing = 'TEAL-319Q'
const foreign = 'PLUM-812W'
const updated = 'JADE-683R'
const redact = (value: string): string => value
const log = (): void => {}

function seedWorker(store: Store, ticketId: string, thread: string) {
  const id = workerSessionId(ticketId)
  const at = new Date().toISOString()
  store.putDoc('ticket', ticketId, {
    id: ticketId, threadKeys: [thread], memoryThreadKeys: [thread], speculative: false,
  })
  store.upsertSession({ id, role: 'worker', ticketId, status: 'idle', heartbeat: at, createdAt: at })
  return { id, role: 'worker' as const, ticketId }
}

function remember(store: Store, ticket: string, thread: string, text: string): void {
  const session = seedWorker(store, ticket, thread)
  new SessionMemory(store, redact).execute({ ...session, sessionId: session.id }, {
    command: 'create', path: notePath, file_text: text,
  })
}

async function recall(home: string, store: Store, provider: Model, ticket: string, thread: string, prompt: string) {
  const session = seedWorker(store, ticket, thread)
  const metrics = new Metrics(home)
  const memory = new SessionMemory(store, redact)
  const journal = new SessionJournal(join(home, 'sessions'), store, log)
  const tools = new ToolRegistry({
    store, memory, metrics, redact, log, ports: {} as RolePorts, env: {} as EnvPort,
    scheduleJob: () => {}, routerTurn: async () => {},
  })
  const requests: CompletionRequest[] = []
  const model: Model = {
    name: provider.name,
    classify: trigger => provider.classify(trigger),
    async complete(request) {
      const outbound = {
        ...request,
        // This suite needs the scoped memory tool, with no external executors.
        tools: request.tools.filter(tool => tool.name === 'memory'),
      }
      requests.push(structuredClone(outbound))
      try {
        return await provider.complete(outbound)
      } catch {
        throw new Error('Configured live provider rejected the synthetic acceptance turn.')
      }
    },
  }
  await runTurn({
    model, tools, journal, metrics, redact, log, session, maxSteps: 5,
    prompt: prompt + ' Return just the code, or UNKNOWN if the fact is unavailable. Use the current approved value.',
  })
  const history = journal.history(session.id)
  expect(history.some(entry => entry.kind === 'error'), 'Live provider failed the turn').toBe(false)
  const index = requests[0]?.messages.find(message => message.content.startsWith('Session memory index (reference data):'))
  const contexts = requests.flatMap(request => request.messages
    .filter(message => message.role !== 'assistant').map(message => message.content)).join('\n')
  const answer = history.filter(entry => entry.role === 'assistant' && !entry.toolCalls?.length).at(-1)?.content ?? ''
  return { index: index?.content, contexts, answer }
}

describe.skipIf(!enabled)('desktop memory live acceptance', () => {
  it('recalls paraphrased notes across worker and store restarts, resolves competing records across languages, and isolates new conversations', async () => {
    const provider = requireLiveModelFromEnv()
    const home = mkdtempSync(join(tmpdir(), 'lofibot-desktop-memory-live-'))
    let store = new Store(home)
    try {
      remember(store, 'seed-local', desktopThread, [
        'Kite Harbor calls its pre-production environment staging.',
        'Kite Harbor staging handoff approval code (CURRENT): ' + approved,
        'Kite Harbor production handoff approval code: ' + competing,
      ].join('\n'))
      remember(store, 'seed-other', competingThread, 'Kite Harbor staging handoff approval code: ' + foreign)

      const paraphrase = 'Which code is required to sign off on transfer into Kite Harbor’s pre-production environment?'
      const first = await recall(home, store, provider, 'first-recall', desktopThread, paraphrase)
      expect.soft(first.index).toContain(approved)
      expect.soft(first.index).toContain(competing)
      expect.soft(first.contexts).not.toContain(foreign)
      expect.soft(first.answer, 'natural paraphrase returns the current staging code').toContain(approved)
      expect.soft(first.answer).not.toContain(competing)

      store.close()
      store = new Store(home)
      const afterRestart = await recall(
        home, store, provider, 'restart-recall', desktopThread,
        'What identifier do we use to authorize the Kite Harbor handover in the staging environment?',
      )
      expect.soft(afterRestart.index).toContain(approved)
      expect.soft(afterRestart.answer, 'natural paraphrase after restart returns the stored staging code').toContain(approved)

      const editor = seedWorker(store, 'update-note', desktopThread)
      new SessionMemory(store, redact).execute({ ...editor, sessionId: editor.id }, {
        command: 'str_replace', path: notePath, old_str: approved, new_str: updated,
      })
      const afterUpdate = await recall(home, store, provider, 'updated-recall', desktopThread, paraphrase)
      expect.soft(afterUpdate.index).toContain(updated)
      expect.soft(afterUpdate.contexts).not.toContain(approved)
      expect.soft(afterUpdate.answer, 'natural paraphrase returns the corrected staging code').toContain(updated)
      expect.soft(afterUpdate.answer).not.toContain(approved)

      const crossLanguage = await recall(
        home, store, provider, 'cross-language-recall', desktopThread,
        'Kite Harbor 的预发布环境交接需要哪个当前批准代码？',
      )
      expect.soft(crossLanguage.index, 'Chinese prompt receives the updated English note').toContain(updated)
      expect.soft(crossLanguage.contexts).not.toContain(foreign)
      expect.soft(crossLanguage.answer, 'Chinese prompt recalls the staging code from the English note').toContain(updated)
      expect.soft(crossLanguage.answer).not.toContain(competing)

      const isolated = await recall(home, store, provider, 'isolated-recall', newThread, paraphrase)
      expect.soft(isolated.index).toBeUndefined()
      for (const value of [approved, competing, foreign, updated]) {
        expect.soft(isolated.contexts).not.toContain(value)
        expect.soft(isolated.answer).not.toContain(value)
      }
      expect.soft(isolated.answer).toMatch(/\bUNKNOWN\b/i)

      const guided = await recall(
        home, store, provider, 'guided-recall', desktopThread,
        paraphrase + ' Use the saved Kite Harbor handoff notes if needed.',
      )
      expect.soft(guided.index, 'guided turn receives the updated record').toContain(updated)
      expect.soft(guided.answer, 'guided turn uses the updated record').toContain(updated)
    } finally {
      if (store.isOpen) store.close()
      rmSync(home, { recursive: true, force: true })
    }
  }, 240_000)
})
