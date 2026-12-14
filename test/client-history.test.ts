import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, test } from 'vitest'
import { Store } from '../src/store/sqlite.ts'
import { cliTrigger } from '../src/channels/cli.ts'
import { ClientBotRegistry } from '../src/client/registry.ts'
import { ensureConversationProfiles } from '../src/client/conversations.ts'
const cleanups: (() => void)[] = []
afterEach(() => cleanups.splice(0).forEach(clean => clean()))
function setup() {
  const home = mkdtempSync(join(tmpdir(), 'client-history-'))
  const store = new Store(home)
  cleanups.push(() => { store.close(); rmSync(home, { recursive: true, force: true }) })
  const registry = new ClientBotRegistry(store, [{ id: 'local', status: 'ready', engines: ['ds-agent'] }])
  return { store, registry }
}
function prompt(store: Store, id: string, conversation: string, at: string) {
  const thread = 'desktop-' + conversation
  const channel = { source: 'cli' as const, thread, address: { desktop: '1' } }
  store.putDoc('trigger', id, { ...cliTrigger({ id, text: id }), at, human: true, channel, threads: [{ source: 'cli', id: thread }] })
  return channel
}
test('bootstraps every native identity beyond the UI catalog cap', () => {
  const { store, registry } = setup()
  for (let i = 0; i < 125; i++) prompt(store, 'p' + i, 'c' + i, new Date(i * 1000).toISOString())
  ensureConversationProfiles(store)
  expect(registry.list().filter(bot => bot.conversationId !== 'local')).toHaveLength(125)
})
test('projects complete native turns when the recent entry cutoff falls inside an assistant turn', () => {
  const { store, registry } = setup()
  const channel = prompt(store, 'first', 'local', '2026-01-01T00:00:00Z')
  store.putDoc('ticket', 'ticket', { id: 'ticket', channels: [channel] })
  for (let i = 0; i < 110; i++) store.addReply({ id: 'r' + i, ticketId: 'ticket', channel: 'cli', purpose: 'result', text: String(i), status: 'sent', createdAt: '2026-01-02T00:00:00Z' })
  ensureConversationProfiles(store)
  expect(registry.history(registry.list()[0]!.id)[0]?.reply).toBe(Array.from({ length: 110 }, (_, i) => String(i)).join('\n\n'))
})

test('pages stable ties without duplication and reconstructs giant escaped Unicode replies within byte budgets', async () => {
  const { createClientHistoryRoutes } = await import('../src/client/history.ts')
  const { store, registry } = setup()
  const bot = registry.create({ name: 'Paged', purpose: 'Help', device: 'local', engine: 'ds-agent' })
  const reply = ('中文😀\n\u0000\t\\"').repeat(70000)
  for (let i = 0; i < 65; i++) store.putDoc('client_bot_turn_v1', 'turn-' + String(i).padStart(3, '0'), { id: 'turn-' + String(i).padStart(3, '0'), version: 1, order: i, botId: bot.id, prompt: 'P', status: 'completed', reply: i === 64 ? reply : 'small', createdAt: '2026-01-01' })
  const route = createClientHistoryRoutes({ store, registry })
  const base = 'http://localhost/api/bots/' + bot.id + '/turns'
  const ids: string[] = []
  let before: string | null = null
  let firstCursor: string | null = null
  let first: { id: string; reply: string; replyOffset: number; replyVersion: string; replyTruncated: boolean } | undefined
  do {
    const response = route(new Request(base + (before ? '?before=' + before : '')))!
    expect(response.status).toBe(200)
    const raw = await response.text()
    expect(Buffer.byteLength(raw)).toBeLessThanOrEqual(256 * 1024)
    const page = JSON.parse(raw)
    first ??= page.turns.find((turn: { replyTruncated: boolean }) => turn.replyTruncated)
    ids.push(...page.turns.map((turn: { id: string }) => turn.id))
    before = page.before
    firstCursor ??= before
    expect(page.hasMore).toBe(Boolean(before))
  } while (before)
  expect(new Set(ids).size).toBe(65)
  expect(ids).toHaveLength(65)
  expect(first!.replyTruncated).toBe(true)
  let reconstructed = first!.reply
  let offset: number | null = first!.replyOffset
  while (offset !== null) {
    const response = route(new Request(base + '/' + first!.id + '/reply?offset=' + offset + '&version=' + first!.replyVersion))!
    expect(response.status).toBe(200)
    const raw = await response.text()
    expect(Buffer.byteLength(raw)).toBeLessThanOrEqual(64 * 1024)
    const segment = JSON.parse(raw)
    reconstructed += segment.text
    offset = segment.nextOffset
  }
  expect(reconstructed).toBe(reply)
  expect(route(new Request(base + '?before=garbage'))!.status).toBe(400)
  expect(route(new Request(base + '?limit=51'))!.status).toBe(400)
  expect(route(new Request(base + '/' + first!.id + '/reply?offset=-1&version=' + first!.replyVersion))!.status).toBe(400)
  expect(route(new Request(base + '/' + first!.id + '/reply?offset=1'))!.status).toBe(409)
  expect(route(new Request(base + '/' + first!.id + '/reply?offset=1&version=' + 'a'.repeat(64)))!.status).toBe(409)
  expect(route(new Request(base, { method: 'POST' }))).toBeUndefined()
  const other = registry.create({ name: 'Other', purpose: 'Help', device: 'local', engine: 'ds-agent' })
  expect(route(new Request('http://localhost/api/bots/' + other.id + '/turns?before=' + firstCursor))!.status).toBe(400)
  expect(route(new Request(base + '?before=' + firstCursor!.slice(0, -2) + 'xx'))!.status).toBe(400)
  expect(route(new Request('http://localhost/api/bots/' + other.id + '/turns/' + first!.id + '/reply?offset=0&version=' + first!.replyVersion))!.status).toBe(404)
})

test('includes escaped prompts and provisional previews in the page byte budget', async () => {
  const { createClientHistoryRoutes } = await import('../src/client/history.ts')
  const { store, registry } = setup()
  const bot = registry.create({ name: 'Budget', purpose: 'Help', device: 'local', engine: 'ds-agent' })
  for (let i = 0; i < 30; i++) store.putDoc('client_bot_turn_v1', 'budget-' + i, { id: 'budget-' + i, version: 1, order: i, botId: bot.id, prompt: '\u0000'.repeat(8000), reply: '\u0000'.repeat(8000), preview: '\u0000'.repeat(20000), status: 'running' })
  const response = createClientHistoryRoutes({ store, registry })(new Request('http://localhost/api/bots/' + bot.id + '/turns?limit=50'))!
  const raw = await response.text()
  expect(Buffer.byteLength(raw)).toBeLessThanOrEqual(256 * 1024)
  const page = JSON.parse(raw)
  expect(page.turns.length).toBeGreaterThan(0)
  expect(page.turns.length).toBeLessThan(30)
  expect(page.hasMore).toBe(true)
  expect(page.turns[0]).toMatchObject({ previewTruncated: true, promptTruncated: true, replyTruncated: true })
})
