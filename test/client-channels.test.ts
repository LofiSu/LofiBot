import { createHmac } from 'node:crypto'
import { createServer, Server } from 'node:http'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import type { ImessageInbound } from '../src/channels/imessage.ts'
import type { OutboxRow } from '../src/shared/types.ts'

const fake = vi.hoisted(() => ({
  events: [] as string[],
  imPull: undefined as undefined | (() => Promise<ImessageInbound[]>),
  holdFeishu: false,
  feishuError: undefined as Error | undefined,
  imCloseError: undefined as Error | undefined,
  githubIdentityError: undefined as Error | undefined,
  githubSend: vi.fn(async (_row: OutboxRow) => ({ externalId: 'fixture-github-comment' })),
  imConstructor: vi.fn(), feishuConstructor: vi.fn(), githubConstructor: vi.fn(),
}))
vi.mock('../src/channels/imessage.ts', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/channels/imessage.ts')>()
  return { ...actual, ChatDbImessageApi: class {
    constructor(dbPath: string) { fake.imConstructor(dbPath); fake.events.push('im.open') }
    async maxRowId() { fake.events.push('im.seed'); return 0 }
    async pull() { fake.events.push('im.pull'); return fake.imPull ? fake.imPull() : [] }
    async send() { return { externalId: 'unused' } }
    close() { fake.events.push('im.close'); if (fake.imCloseError) throw fake.imCloseError }
  } }
})
vi.mock('../src/channels/feishu.ts', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/channels/feishu.ts')>()
  return { ...actual, FeishuClient: class {
    constructor(config: unknown) { fake.feishuConstructor(config); fake.events.push('feishu.open'); if (fake.feishuError) throw fake.feishuError }
    async listMessages(_chat: string, options: { signal?: AbortSignal }) {
      fake.events.push('feishu.pull')
      if (!fake.holdFeishu || options.signal?.aborted) return []
      return new Promise(resolve => options.signal?.addEventListener('abort', () => { fake.events.push('feishu.abort'); resolve([]) }, { once: true }))
    }
  } }
})
vi.mock('../src/channels/github-webhook.ts', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/channels/github-webhook.ts')>()
  return { ...actual, createGithubWebhookOutboxAdapter: async (config: import('../src/channels/github-webhook.ts').GithubWebhookConfig) => {
    fake.githubConstructor(config); fake.events.push('github.identity')
    if (fake.githubIdentityError) throw fake.githubIdentityError
    return { channel: 'github', accepts: (row: OutboxRow) => row.target.repo === config.repo.full, send: fake.githubSend }
  } }
})

import { prepareClientChannels, startClientChannels } from '../src/client/channels.ts'
import { GITHUB_WEBHOOK_PATH } from '../src/channels/github-webhook.ts'
import { Outbox } from '../src/channels/outbox-adapter.ts'
import { Runtime } from '../src/runtime.ts'
import { MockModel } from '../src/harness/model.ts'
import { Store } from '../src/store/sqlite.ts'

const homes: string[] = [], runtimes: Runtime[] = [], hooks: { close(): Promise<void> }[] = [], listeners: Server[] = []
beforeEach(() => {
  fake.events.length = 0; fake.imPull = undefined; fake.holdFeishu = false; fake.feishuError = undefined; fake.imCloseError = undefined; fake.githubIdentityError = undefined
  fake.imConstructor.mockClear(); fake.feishuConstructor.mockClear(); fake.githubConstructor.mockClear(); fake.githubSend.mockClear()
})
afterEach(async () => {
  fake.imCloseError = undefined
  for (const hook of hooks.splice(0)) await hook.close().catch(() => undefined)
  for (const listener of listeners.splice(0)) await new Promise<void>(resolve => listener.close(() => resolve()))
  for (const runtime of runtimes.splice(0)) await runtime.finish()
  vi.restoreAllMocks()
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true })
})
function home(): string { const value = mkdtempSync(path.join(tmpdir(), 'client-channels-')); homes.push(value); return value }
function runtime(directory: string): Runtime {
  const value = Runtime.create({ home: directory, model: new MockModel(), jobDelayMs: 0, watchdogIntervalMs: 60_000 })
  value.start(); runtimes.push(value); return value
}
const argv = ['node', 'lofibot', 'serve', '--imessage', '--feishu', '--handle', '+15550000000', '--chat', 'oc_fixture', '--since', '1']
const env = { FEISHU_APP_ID: 'app-fixture', FEISHU_APP_SECRET: 'secret-fixture' }
async function port(): Promise<number> {
  const listener = createServer(); listeners.push(listener)
  await new Promise<void>(resolve => listener.listen(0, '127.0.0.1', resolve))
  const address = listener.address()
  if (!address || typeof address === 'string') throw Error('Missing test port')
  return address.port
}
async function freePort(): Promise<number> {
  const number = await port(), listener = listeners.pop()!
  await new Promise<void>(resolve => listener.close(() => resolve()))
  return number
}
function githubEnv(number: number): NodeJS.ProcessEnv {
  return { LOFIBOT_GITHUB_WEBHOOK_PORT: String(number), LOFIBOT_GH_REPO: 'Example/Agent', LOFIBOT_GITHUB_WEBHOOK_SECRET: 'fixture-github-secret-of-at-least-32-bytes', LOFIBOT_GITHUB_OUTBOX_LOGIN: 'reply-bot', LOFIBOT_GITHUB_OUTBOX_TOKEN: 'github_pat_fixture', LOFIBOT_GITHUB_WEBHOOK_ACTORS: 'operator' }
}
async function wait(check: () => boolean): Promise<void> { await vi.waitFor(() => expect(check()).toBe(true), { timeout: 2_000, interval: 5 }) }

test('invalid combined configuration, permissions and webhook preflight touch no channel resources or new SQLite', () => {
  const directory = home()
  const listen = vi.spyOn(Server.prototype, 'listen')
  const outbox = vi.spyOn(Outbox.prototype, 'start')
  expect(() => prepareClientChannels(directory, ['node', 'lofibot', 'serve', '--imessage', '--feishu'], {})).toThrow(/iMessage:[\s\S]*Feishu:/)
  expect(() => prepareClientChannels(directory, argv, { ...env, LOFIBOT_GITHUB_WEBHOOK_PORT: 'invalid' })).toThrow('LOFIBOT_GITHUB_WEBHOOK_PORT')
  expect(() => prepareClientChannels(directory, argv, { ...env, LOFIBOT_TOOL_PERMISSIONS: 'restricted' })).toThrow('restricted tool permissions')
  expect(() => prepareClientChannels(directory, ['node', 'lofibot', 'client', '--daemon'], { ...githubEnv(7777), LOFIBOT_TOOL_PERMISSIONS: 'restricted' })).toThrow('restricted tool permissions')
  expect(fake.imConstructor).not.toHaveBeenCalled(); expect(fake.feishuConstructor).not.toHaveBeenCalled(); expect(fake.githubConstructor).not.toHaveBeenCalled()
  expect(listen).not.toHaveBeenCalled(); expect(outbox).not.toHaveBeenCalled()
  expect(existsSync(path.join(directory, 'lofibot.db'))).toBe(false)
})

test('stored restrictions and client daemon argv use the same preflight policy', () => {
  const directory = home(), store = new Store(directory)
  store.putDoc('runtime_policy', 'tool_permissions', { mode: 'restricted' }); store.close()
  expect(() => prepareClientChannels(directory, argv, env)).toThrow('restricted tool permissions')
  const normal = prepareClientChannels(home(), ['node', 'lofibot', 'client', '--daemon'], {})
  expect(normal.channels).toEqual({}); expect(normal.github).toBeUndefined()
  const configured = prepareClientChannels(home(), ['node', 'lofibot', 'client', '--daemon'], githubEnv(7777))
  expect(configured.github?.repo.full).toBe('example/agent')
})

test('combined channels share the owner Runtime, abort before draining and close chat API only after its pending pull', async () => {
  const directory = home(), prepared = prepareClientChannels(directory, [...argv, '--allow-any', '--allow-groups'], env), rt = runtime(directory)
  let release!: (rows: ImessageInbound[]) => void
  fake.imPull = () => new Promise(resolve => { release = resolve }); fake.holdFeishu = true
  const start = vi.spyOn(rt, 'start'), finish = vi.spyOn(rt, 'finish')
  const hook = await startClientChannels(rt, prepared); hooks.push(hook)
  await wait(() => fake.events.includes('im.pull') && fake.events.includes('feishu.pull'))
  expect(rt.log.text()).toContain('[imessage] WARNING: --allow-any')
  expect(rt.log.text()).toContain('[imessage] WARNING: --allow-groups')
  expect(rt.log.text()).toContain('[serve] MockModel: deferred assessments left queued')
  const closing = hook.close()
  expect(hook.close()).toBe(closing)
  await wait(() => fake.events.includes('feishu.abort'))
  expect(fake.events).not.toContain('im.close'); expect(rt.store.isOpen).toBe(true)
  release([])
  await closing
  expect(fake.events.filter(event => event === 'im.close')).toHaveLength(1)
  expect(fake.events.indexOf('feishu.abort')).toBeLessThan(fake.events.indexOf('im.close'))
  expect(start).not.toHaveBeenCalled(); expect(finish).not.toHaveBeenCalled(); expect(rt.store.isOpen).toBe(true)
})

test('partial channel constructor failure closes prior resources and preserves the first failure', async () => {
  const directory = home(), prepared = prepareClientChannels(directory, argv, env), rt = runtime(directory)
  const original = new Error('Feishu constructor refused fixture')
  fake.feishuError = original; fake.imCloseError = new Error('secondary API close failure')
  await expect(startClientChannels(rt, prepared)).rejects.toBe(original)
  expect(fake.events).toEqual(['im.open', 'feishu.open', 'im.close'])
  expect(rt.store.getDoc('imessage_cursor', 'cursor')).toBeUndefined()
  expect(rt.store.isOpen).toBe(true)
})

test('late webhook bind failure rolls back real running loops without masking bind error', async () => {
  const occupied = await port(), directory = home(), prepared = prepareClientChannels(directory, argv, { ...env, ...githubEnv(occupied) }), rt = runtime(directory)
  fake.holdFeishu = true; fake.imCloseError = new Error('secondary close failure')
  await expect(startClientChannels(rt, prepared)).rejects.toMatchObject({ code: 'EADDRINUSE' })
  expect(fake.events[0]).toBe('github.identity')
  expect(fake.events).toContain('feishu.abort'); expect(fake.events).toContain('im.close')
  expect(rt.store.isOpen).toBe(true)
})

test('GitHub identity verification fails before any other channel opens', async () => {
  const directory = home(), prepared = prepareClientChannels(directory, argv, { ...env, ...githubEnv(7777) }), rt = runtime(directory)
  const original = new Error('GitHub identity could not be verified'); fake.githubIdentityError = original
  await expect(startClientChannels(rt, prepared)).rejects.toBe(original)
  expect(fake.imConstructor).not.toHaveBeenCalled(); expect(fake.feishuConstructor).not.toHaveBeenCalled()
  expect(rt.store.isOpen).toBe(true)
})

function row(id: string, channel = 'github', repo = 'example/agent'): OutboxRow {
  return { id, replyId: id, ticketId: 'fixture-ticket', channel, thread: repo + '/issue:7', target: { repo, issue: '7' }, text: 'fixture reply', status: 'pending', attempts: 0, createdAt: new Date().toISOString() }
}

test('GitHub webhook and outbox retain the configured namespace on the same Runtime and stop idempotently', async () => {
  const number = await freePort(), directory = home(), prepared = prepareClientChannels(directory, ['node', 'lofibot', 'client', '--daemon'], githubEnv(number)), rt = runtime(directory)
  rt.store.enqueueOutbox(row('matching')); rt.store.enqueueOutbox(row('other-repo', 'github', 'other/project')); rt.store.enqueueOutbox(row('cli', 'cli')); rt.store.enqueueOutbox(row('imessage', 'imessage'))
  const accept = vi.spyOn(rt, 'acceptInboxTrigger')
  const hook = await startClientChannels(rt, prepared); hooks.push(hook)
  await wait(() => rt.store.listOutbox('sent').some(item => item.id === 'matching'))
  expect(fake.githubSend).toHaveBeenCalledTimes(1)
  expect(rt.store.listOutbox('pending').map(item => item.id).sort()).toEqual(['cli', 'imessage', 'other-repo'])
  const body = JSON.stringify({ action: 'opened', repository: { full_name: 'Example/Agent' }, sender: { type: 'User', login: 'operator' }, issue: { id: 123, number: 7, title: 'fixture', body: 'please check', created_at: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'), user: { type: 'User', login: 'operator' }, author_association: 'OWNER' } })
  const response = await fetch(`http://127.0.0.1:${number}${GITHUB_WEBHOOK_PATH}`, { method: 'POST', body, headers: { 'content-type': 'application/json', 'x-github-event': 'issues', 'x-github-delivery': 'fixture-delivery', 'x-hub-signature-256': 'sha256=' + createHmac('sha256', prepared.github!.secret).update(body).digest('hex') } })
  await response.arrayBuffer()
  expect(response.status).toBe(202)
  expect(accept).toHaveBeenCalledWith(expect.objectContaining({ threads: [{ source: 'github', id: 'example/agent/issue:7' }] }), 'github:example/agent')
  const closing = hook.close(); expect(hook.close()).toBe(closing); await closing
  await expect(fetch(`http://127.0.0.1:${number}${GITHUB_WEBHOOK_PATH}`)).rejects.toThrow()
  expect(rt.store.isOpen).toBe(true)
})

test('failed outbox drain still waits for channels and closes APIs without masking its first error', async () => {
  const number = await freePort(), directory = home(), prepared = prepareClientChannels(directory, argv, { ...env, ...githubEnv(number) }), rt = runtime(directory)
  fake.holdFeishu = true
  const hook = await startClientChannels(rt, prepared); hooks.push(hook)
  await wait(() => fake.events.includes('feishu.pull'))
  const original = new Error('outbox drain failed'), secondary = new Error('API close also failed')
  const due = vi.spyOn(rt.store, 'listDueOutbox').mockImplementation(() => { throw original })
  fake.imCloseError = secondary
  try {
    const closing = hook.close()
    await expect(closing).rejects.toBe(original)
    expect(hook.close()).toBe(closing)
    expect(fake.events).toContain('feishu.abort'); expect(fake.events).toContain('im.close')
    expect(rt.store.isOpen).toBe(true)
  } finally { due.mockRestore(); fake.imCloseError = undefined }
})

test('a prepared profile cannot be attached to another Runtime', async () => {
  const prepared = prepareClientChannels(home(), argv, env), rt = runtime(home())
  await expect(startClientChannels(rt, prepared)).rejects.toThrow('profile must match')
  expect(fake.imConstructor).not.toHaveBeenCalled(); expect(fake.feishuConstructor).not.toHaveBeenCalled()
})
