import { spawn } from 'node:child_process'
import { createHmac } from 'node:crypto'
import { once } from 'node:events'
import { createServer, request } from 'node:http'
import { rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  createGithubWebhookOutboxAdapter,
  GITHUB_WEBHOOK_PATH,
  resolveGithubWebhookConfig,
  startGithubWebhook,
} from '../src/channels/github-webhook.ts'
import { Outbox } from '../src/channels/outbox-adapter.ts'
import { EXTERNAL_OP_KIND } from '../src/core/external-effects.ts'
import type { OutboxRow } from '../src/shared/types.ts'
import { Runtime } from '../src/runtime.ts'
import { Store } from '../src/store/sqlite.ts'
import { tempHome } from './fixtures.ts'
import { ScriptedModel } from './scripted-model.ts'

const secret = 'github-webhook-test-secret-32-bytes'
const token = 'github_pat_fixture'
const config = {
  port: 0,
  repo: { owner: 'example', repo: 'agent', full: 'example/agent' },
  secret,
  senderLogin: 'reply-service',
  token,
  allowedActors: new Set(['operator']),
}
const user = { type: 'User', login: 'operator' }
const repo = { full_name: 'Example/Agent' }
const issue = {
  id: 123, number: 7, title: 'Look here', body: 'hello',
  user, author_association: 'OWNER', created_at: '2026-11-29T00:00:00Z',
}
const comment = {
  id: 456, body: '@LofiBot please check', user, author_association: 'MEMBER', created_at: '2026-11-29T00:01:00Z',
}
const closeHandlers: Array<() => Promise<unknown>> = []

afterEach(async () => {
  for (const close of closeHandlers.splice(0).reverse()) await close()
})

async function listen(enqueue: Parameters<typeof startGithubWebhook>[1]): Promise<number> {
  const listener = startGithubWebhook(config, enqueue)
  closeHandlers.push(listener.close)
  return listener.ready
}

function delivery(port: number, event: string, payload: unknown, opts: {
  path?: string
  method?: string
  signingKey?: string
  contentType?: string
  chunked?: boolean
  contentLength?: number
} = {}): Promise<number> {
  const body = typeof payload === 'string' ? payload : JSON.stringify(payload)
  const signature = createHmac('sha256', opts.signingKey ?? secret).update(body).digest('hex')
  return new Promise((resolve, reject) => {
    const req = request({
      host: '127.0.0.1',
      port,
      method: opts.method ?? 'POST',
      path: opts.path ?? GITHUB_WEBHOOK_PATH,
      headers: {
        'Content-Type': opts.contentType ?? 'application/json',
        'x-github-event': event,
        'x-hub-signature-256': `sha256=${signature}`,
        ...(!opts.chunked ? { 'Content-Length': opts.contentLength ?? Buffer.byteLength(body) }
          : { 'Transfer-Encoding': 'chunked' }),
      },
    }, res => {
      res.resume()
      res.once('end', () => resolve(res.statusCode!))
      res.once('error', reject)
    })
    req.once('error', reject)
    req.end(body)
  })
}

describe('GitHub webhook configuration', () => {
  const valid = {
    LOFIBOT_GITHUB_WEBHOOK_PORT: '8123', LOFIBOT_GH_REPO: 'Example/Agent',
    LOFIBOT_GITHUB_WEBHOOK_SECRET: secret, LOFIBOT_GITHUB_OUTBOX_LOGIN: 'Reply-Service',
    LOFIBOT_GITHUB_OUTBOX_TOKEN: token, LOFIBOT_GITHUB_WEBHOOK_ACTORS: 'OpErAtOr',
  }

  it('is disabled by default and normalizes one explicit repository', () => {
    expect(resolveGithubWebhookConfig({})).toBeUndefined()
    expect(resolveGithubWebhookConfig(valid)).toEqual({ ...config, port: 8123 })
  })

  it('rejects invalid opt-in settings without exposing their values', () => {
    expect(() => resolveGithubWebhookConfig({ ...valid, LOFIBOT_GITHUB_WEBHOOK_PORT: '0' })).toThrow('PORT')
    expect(() => resolveGithubWebhookConfig({ ...valid, LOFIBOT_GH_REPO: '' })).toThrow('GH_REPO')
    expect(() => resolveGithubWebhookConfig({ ...valid, LOFIBOT_GITHUB_WEBHOOK_SECRET: 'abc' })).toThrow('SECRET')
    expect(() => resolveGithubWebhookConfig({ ...valid, LOFIBOT_GITHUB_OUTBOX_LOGIN: '' })).toThrow('LOGIN')
    expect(() => resolveGithubWebhookConfig({ ...valid, LOFIBOT_GITHUB_OUTBOX_TOKEN: '' })).toThrow('TOKEN')
    expect(() => resolveGithubWebhookConfig({ ...valid, LOFIBOT_GITHUB_WEBHOOK_ACTORS: 'reply-service' })).toThrow('ACTORS')
  })
})

describe('GitHub webhook delivery', () => {
  it('durably accepts an issue and comment on the same repository-qualified route before acknowledging', async () => {
    const home = tempHome()
    const runtime = Runtime.create({ home, model: new ScriptedModel(() => ({ text: 'done' })) })
    closeHandlers.push(async () => {
      await runtime.finish()
      rmSync(home, { recursive: true, force: true })
    })
    const accept = vi.fn(runtime.acceptInboxTrigger.bind(runtime))
    const port = await listen(accept)
    expect(await delivery(port, 'issues', { action: 'opened', issue, sender: user, repository: repo })).toBe(202)
    const payload = { action: 'created', issue, comment, sender: user, repository: repo }
    expect(await delivery(port, 'issue_comment', payload)).toBe(202)
    expect(await delivery(port, 'issue_comment', payload)).toBe(204)
    expect(await delivery(port, 'issue_comment', { ...payload, comment: { ...comment, body: 'changed' } })).toBe(409)
    expect(accept).toHaveBeenCalledWith(expect.objectContaining({
      id: 'gh_comment_456',
      actor: { source: 'github', id: 'operator' },
      addressed: 'mention',
      threads: [{ source: 'github', id: 'example/agent/issue:7' }],
      channel: expect.objectContaining({ address: expect.objectContaining({ repo: 'example/agent', issue: '7' }) }),
    }), 'github:example/agent')
    const queued = runtime.store.claimInboxRun('owner', Date.now(), 2)!
    expect(queued.events.map(row => row.sourceEventId)).toEqual(['gh_issue_123_body', 'gh_comment_456'])
  })

  it('rejects invalid signatures, other repositories, malformed issue data, and persistence failure', async () => {
    const accept = vi.fn(() => { throw new Error('database is busy') })
    const port = await listen(accept)
    const payload = { action: 'opened', issue, sender: user, repository: repo }
    expect(await delivery(port, 'issues', payload, { signingKey: 'wrong' })).toBe(401)
    expect(await delivery(port, 'issues', { ...payload, repository: { full_name: 'other/agent' } })).toBe(403)
    expect(await delivery(port, 'issues', { ...payload, issue: { ...issue, id: 'invalid' } })).toBe(400)
    expect(await delivery(port, 'issues', payload)).toBe(503)
    expect(accept).toHaveBeenCalledTimes(1)
  })

  it('ignores bots, the reply account, unassociated writers, PR comments, and mutable events', async () => {
    const accept = vi.fn(() => 'accepted' as const)
    const port = await listen(accept)
    const payload = { action: 'created', issue, comment, sender: user, repository: repo }
    const self = { type: 'User', login: 'Reply-Service' }
    const bot = { type: 'Bot', login: 'another-bot[bot]' }
    const unlisted = { type: 'User', login: 'Unlisted-Collaborator' }
    for (const event of [
      { ...payload, comment: { ...comment, user: bot }, sender: bot },
      { ...payload, comment: { ...comment, user: self }, sender: self },
      { ...payload, comment: { ...comment, user: unlisted }, sender: unlisted },
      { ...payload, comment: { ...comment, author_association: 'NONE' } },
      { ...payload, issue: { ...issue, pull_request: {} } },
      { ...payload, action: 'edited' },
    ]) {
      expect(await delivery(port, 'issue_comment', event)).toBe(204)
    }
    expect(await delivery(port, 'ping', { repository: repo })).toBe(204)
    expect(accept).not.toHaveBeenCalled()
  })

  it('enforces the route, method, JSON media type, and body size', async () => {
    const accept = vi.fn(() => 'accepted' as const)
    const port = await listen(accept)
    expect(await delivery(port, 'issues', '', { path: '/health' })).toBe(404)
    expect(await delivery(port, 'issues', '', { method: 'GET' })).toBe(405)
    expect(await delivery(port, 'issues', '', { contentType: 'text/plain' })).toBe(415)
    const oversized = 'x'.repeat(1024 * 1024 + 1)
    expect(await delivery(port, 'issues', '', { contentLength: oversized.length })).toBe(413)
    expect(await delivery(port, 'issues', oversized, { chunked: true })).toBe(413)
    expect(accept).not.toHaveBeenCalled()
  })
})

describe('GitHub webhook outbound', () => {
  const row: OutboxRow = {
    id: 'outbox_1', replyId: 'reply_1', ticketId: 'ticket_1', channel: 'github',
    thread: 'example/agent/issue:7',
    target: { repo: 'example/agent', issue: '7' }, text: 'hello', status: 'pending',
    createdAt: new Date().toISOString(),
  }

  it('verifies the configured sender and pins the HTTPS host, token, and repo', async () => {
    const transport = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ login: 'reply-service' }))
      .mockResolvedValueOnce(Response.json({ id: 123 }, { status: 201 }))
    const adapter = await createGithubWebhookOutboxAdapter(config, transport)
    await expect(adapter.send({ ...row, target: { repo: 'other/project', issue: '7' } })).rejects.toThrow('configured repository')
    await expect(adapter.send(row)).resolves.toEqual({ externalId: '123' })
    expect(transport.mock.calls.map(([url]) => url)).toEqual([
      'https://api.github.com/user',
      'https://api.github.com/repos/example/agent/issues/7/comments',
    ])
    for (const [, init] of transport.mock.calls) {
      expect(new Headers(init?.headers).get('authorization')).toBe(`Bearer ${token}`)
      expect(init).toMatchObject({ redirect: 'error', signal: expect.any(AbortSignal) })
    }
  })

  it('persists indeterminate POST results and never automatically sends the row again', async () => {
    const home = tempHome()
    const store = new Store(home)
    closeHandlers.push(async () => {
      store.close()
      rmSync(home, { recursive: true, force: true })
    })
    const transport = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ login: 'reply-service' }))
      .mockRejectedValueOnce(new TypeError('connection reset'))
    const adapter = await createGithubWebhookOutboxAdapter(config, transport)
    store.enqueueOutbox(row)
    const outbox = new Outbox(store, [adapter])
    await outbox.flush()
    await outbox.flush()
    expect(store.listOutbox('unknown_outcome')).toHaveLength(1)
    expect(store.listDocs(EXTERNAL_OP_KIND)).toEqual([expect.objectContaining({ phase: 'unknown_outcome' })])
    expect(store.listOutbox('pending')).toHaveLength(0)
    expect(transport).toHaveBeenCalledTimes(2)
  })

  it('leaves pending rows for other repositories available to their own dispatcher', async () => {
    const home = tempHome()
    const store = new Store(home)
    closeHandlers.push(async () => {
      store.close()
      rmSync(home, { recursive: true, force: true })
    })
    const transport = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ login: 'reply-service' }))
      .mockResolvedValueOnce(Response.json({ id: 123 }, { status: 201 }))
    const adapter = await createGithubWebhookOutboxAdapter(config, transport)
    store.enqueueOutbox({ ...row, id: 'other_repo', target: { repo: 'other/project', issue: '7' } })
    store.enqueueOutbox(row)

    await new Outbox(store, [adapter]).flush()
    expect(store.listOutbox('pending').map(item => item.id)).toEqual(['other_repo'])
    expect(store.listOutbox('sent').map(item => item.id)).toEqual([row.id])
    expect(store.listDocs(EXTERNAL_OP_KIND)).toEqual([expect.objectContaining({ id: `outbox_${row.id}` })])
    expect(transport).toHaveBeenCalledTimes(2)
  })
})

it('wires GitHub into serve and closes the listener on SIGTERM', async () => {
  const home = tempHome()
  closeHandlers.push(async () => { rmSync(home, { recursive: true, force: true }) })
  const preload = path.join(home, 'github-fetch.mjs')
  writeFileSync(preload, `globalThis.fetch = async (url) => {
    if (url !== 'https://api.github.com/user') throw new Error('unexpected fetch')
    return Response.json({ login: 'reply-service' })
  }`)
  const reservation = createServer()
  reservation.listen(0, '127.0.0.1')
  await once(reservation, 'listening')
  const address = reservation.address()
  if (!address || typeof address === 'string') throw new Error('expected IP listener')
  const port = address.port
  await new Promise<void>(resolve => reservation.close(() => resolve()))
  const child = spawn(process.execPath, ['--import', preload, '--import', 'tsx', 'src/cli/main.ts', 'serve'], {
    env: {
      PATH: process.env.PATH,
      HOME: home,
      LOFIBOT_HOME: home,
      LOFIBOT_ALLOW_MOCK_FIXTURE: '1',
      LOFIBOT_GITHUB_WEBHOOK_PORT: String(port),
      LOFIBOT_GH_REPO: 'example/agent',
      LOFIBOT_GITHUB_WEBHOOK_SECRET: secret,
      LOFIBOT_GITHUB_OUTBOX_LOGIN: config.senderLogin,
      LOFIBOT_GITHUB_OUTBOX_TOKEN: token,
      LOFIBOT_GITHUB_WEBHOOK_ACTORS: 'operator',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const closed = once(child, 'close')
  closeHandlers.push(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    await closed
  })
  await new Promise<void>((resolve, reject) => {
    let output = ''
    const timeout = setTimeout(() => reject(new Error(`serve never reported ready: ${output}`)), 8_000)
    const append = (chunk: Buffer) => {
      output += chunk
      if (output.includes('lofibot serve ready')) {
        clearTimeout(timeout)
        resolve()
      }
    }
    child.stdout.on('data', append)
    child.stderr.on('data', append)
    child.once('close', () => {
      clearTimeout(timeout)
      reject(new Error(`serve exited: ${output}`))
    })
  })
  expect(await delivery(port, 'issues', { action: 'opened', issue, sender: user, repository: repo })).toBe(202)
  const store = Store.openReadOnly(home)
  try {
    expect(store.inboxEventState('owner', {
      source: 'github:example/agent',
      sourceEventId: 'gh_issue_123_body',
    })).toBeDefined()
  } finally {
    store.close()
  }
  child.kill('SIGTERM')
  await expect(closed).resolves.toEqual([0, null])
  await expect(delivery(port, 'ping', { repository: repo })).rejects.toMatchObject({ code: 'ECONNREFUSED' })
}, 15_000)
