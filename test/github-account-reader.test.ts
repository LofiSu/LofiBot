import { expect, it, vi } from 'vitest'
import { GithubAccountReader } from '../src/connectors/github-account.ts'
import type { GithubApi } from '../src/channels/github-source.ts'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Runtime } from '../src/runtime.ts'
import { ToolRegistry } from '../src/harness/tools.ts'
import { bindRolePorts } from '../src/core/role-ports.ts'
import type { Disposition, Ticket, Trigger } from '../src/shared/types.ts'
import { ScriptedModel } from './scripted-model.ts'

const repo = (owner: string, name: string, privateRepo = false) => ({
  owner: { login: owner }, name, full_name: `${owner}/${name}`,
  html_url: `https://github.com/${owner}/${name}`, description: null,
  private: privateRepo, fork: false, archived: false, updated_at: '2026-12-07T00:00:00Z',
  open_issues_count: 2, stargazers_count: 3, forks_count: 1,
})

function seedCliTicket(runtime: Runtime, id: string, thread: string): void {
  const at = '2026-12-07T00:00:00Z'
  const trigger: Trigger = { id: `origin-${id}`, source: 'cli', threads: [{ source: 'cli', id: thread }],
    actor: { source: 'cli', id: 'owner' }, human: true, at, text: 'inspect GitHub',
    channel: { source: 'cli', thread }, meta: {} }
  runtime.store.putDoc('trigger', trigger.id, trigger)
  runtime.store.putDoc('disposition', trigger.id, { at, fanout: [], context: [] } satisfies Disposition)
  runtime.store.putDoc('ticket', id, { id, channels: [trigger.channel], originTriggerId: trigger.id } as Ticket)
}

it('reads only fixed owners after verifying the authenticated account', async () => {
  const request = vi.fn(async (path: string): Promise<unknown> => path === 'user'
    ? { login: 'LofiSu' }
    : [repo('LofiSu', 'LofiBot', true), repo('loomlab-ai', 'gate'), repo('other', 'unrelated')])
  const reader = new GithubAccountReader({ request } as Pick<GithubApi, 'request'>, 'LofiSu', ['LofiSu', 'loomlab-ai'])
  const result = await reader.listRepositories()
  expect(result).toMatchObject({ authenticatedAs: 'LofiSu', repositories: [
    { fullName: 'LofiSu/LofiBot', visibility: 'private' },
    { fullName: 'loomlab-ai/gate', visibility: 'public' },
  ] })
  expect(request).toHaveBeenCalledWith('user')
  expect(request).toHaveBeenCalledWith('user/repos?affiliation=owner,organization_member&per_page=100&page=1&sort=updated')
})

it('refuses a different authenticated GitHub identity before reading repositories', async () => {
  const request = vi.fn(async () => ({ login: 'someone-else' }))
  await expect(new GithubAccountReader({ request } as Pick<GithubApi, 'request'>, 'LofiSu', ['LofiSu'])
    .listRepositories()).rejects.toThrow(/account mismatch/)
  expect(request).toHaveBeenCalledTimes(1)
})

it('rejects malformed repository identity instead of trusting a mismatched API row', async () => {
  const request = vi.fn(async (path: string): Promise<unknown> => path === 'user'
    ? { login: 'LofiSu' } : [{ ...repo('LofiSu', 'LofiBot'), full_name: 'someone/private' }])
  await expect(new GithubAccountReader({ request } as Pick<GithubApi, 'request'>, 'LofiSu', ['LofiSu'])
    .listRepositories()).rejects.toThrow(/identity mismatch/)
})

it('retries one transient GitHub read failure without retrying permanent errors', async () => {
  let pageAttempts = 0
  const request = vi.fn(async (endpoint: string): Promise<unknown> => {
    if (endpoint === 'user') return { login: 'LofiSu' }
    if (/&page=1(?:&|$)/.test(endpoint)) return Array.from({ length: 100 }, (_, index) => repo('LofiSu', `public-${index}`))
    if (++pageAttempts === 1) throw new Error('Get "https://api.github.com/user/repos": net/http: TLS handshake timeout')
    return [repo('LofiSu', 'final')]
  })
  const reader = new GithubAccountReader({ request } as Pick<GithubApi, 'request'>, 'LofiSu', ['LofiSu'])
  expect((await reader.listRepositories()).repositories).toHaveLength(101)
  expect(pageAttempts).toBe(2)

  const denied = vi.fn(async () => { throw new Error('HTTP 403: resource not accessible') })
  await expect(new GithubAccountReader({ request: denied } as Pick<GithubApi, 'request'>, 'LofiSu', ['LofiSu'])
    .listRepositories()).rejects.toThrow(/HTTP 403/)
  expect(denied).toHaveBeenCalledTimes(1)
})

it('separates public open issues from pull requests and refuses private repositories', async () => {
  const issue = (number: number, pull = false) => ({ number, title: `Item ${number}`,
    html_url: `https://github.com/LofiSu/LofiBot/issues/${number}`,
    created_at: '2026-12-01T00:00:00Z', updated_at: number === 1 ? '2026-12-01T00:00:00Z' : '2026-12-07T00:00:00Z',
    ...(pull ? { pull_request: { url: 'https://api.github.com/pulls/2' } } : {}) })
  const request = vi.fn(async (endpoint: string): Promise<unknown> => endpoint === 'user'
    ? { login: 'LofiSu' }
    : endpoint.includes('/issues?') ? [issue(1), issue(2, true)]
      : repo('LofiSu', 'LofiBot'))
  const reader = new GithubAccountReader({ request } as Pick<GithubApi, 'request'>, 'LofiSu', ['LofiSu'])
  expect(await reader.inspectPublicRepository('LofiSu/LofiBot')).toMatchObject({
    openIssues: 1, openPullRequests: 1,
    recentOpenItems: [{ number: 1, kind: 'issue' }, { number: 2, kind: 'pull_request' }],
    oldestOpenItem: { number: 1, kind: 'issue' },
    scope: expect.stringMatching(/do not claim no updates since creation/i),
  })
  request.mockImplementation(async endpoint => endpoint === 'user' ? { login: 'LofiSu' } : repo('LofiSu', 'LofiBot', true))
  await expect(reader.inspectPublicRepository('LofiSu/LofiBot')).rejects.toThrow(/not verified public/)
  await expect(reader.inspectPublicRepository('other/private')).rejects.toThrow(/outside the configured owner list/)
})

it('refuses open-item results if repository visibility changes during the read', async () => {
  let reads = 0
  const request = vi.fn(async (endpoint: string): Promise<unknown> => endpoint === 'user'
    ? { login: 'LofiSu' }
    : endpoint.includes('/issues?') ? []
      : ++reads === 1 ? repo('LofiSu', 'LofiBot') : repo('LofiSu', 'LofiBot', true))
  const reader = new GithubAccountReader({ request } as Pick<GithubApi, 'request'>, 'LofiSu', ['LofiSu'])
  await expect(reader.inspectPublicRepository('LofiSu/LofiBot')).rejects.toThrow(/visibility changed/)
})

it('selects the oldest open item by creation time even when it was updated recently', async () => {
  const request = vi.fn(async (endpoint: string): Promise<unknown> => endpoint === 'user'
    ? { login: 'LofiSu' }
    : endpoint.includes('/issues?') ? [
      { number: 2, title: 'Newer issue', html_url: 'https://github.com/LofiSu/LofiBot/issues/2',
        created_at: '2026-12-05T00:00:00Z', updated_at: '2026-12-05T00:00:00Z' },
      { number: 1, title: 'Older issue updated today', html_url: 'https://github.com/LofiSu/LofiBot/issues/1',
        created_at: '2026-12-01T00:00:00Z', updated_at: '2026-12-07T00:00:00Z' },
    ] : repo('LofiSu', 'LofiBot'))
  const reader = new GithubAccountReader({ request } as Pick<GithubApi, 'request'>, 'LofiSu', ['LofiSu'])
  expect((await reader.inspectPublicRepository('LofiSu/LofiBot')).oldestOpenItem).toMatchObject({
    number: 1, createdAt: '2026-12-01T00:00:00Z',
  })
})

it('exposes account inventory only to the configured owner Worker thread', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'lofibot-github-account-'))
  const runtime = Runtime.create({ home, model: new ScriptedModel(() => ({ text: 'done' })) })
  try {
    seedCliTicket(runtime, 'owner-task', 'local')
    seedCliTicket(runtime, 'other-task', 'other')
    const request = vi.fn(async (endpoint: string): Promise<unknown> => endpoint === 'user'
      ? { login: 'LofiSu' } : [repo('LofiSu', 'LofiBot'), { ...repo('LofiSu', 'private-notes', true), stargazers_count: 999 }])
    const reader = new GithubAccountReader({ request } as Pick<GithubApi, 'request'>, 'LofiSu', ['LofiSu'])
    const tools = new ToolRegistry({ store: runtime.store, ports: bindRolePorts(runtime.engine), env: {} as never,
      metrics: runtime.metrics, redact: String, log: () => {}, scheduleJob: () => {}, routerTurn: async () => {},
      githubAccount: { reader, ownerThread: 'local' } })
    const call = { id: 'inspect-1', name: 'inspect_github_account', args: {} }
    expect((await tools.specsFor('worker', 'worker_owner-task')).some(spec => spec.name === call.name)).toBe(true)
    expect((await tools.specsFor('worker', 'worker_other-task')).some(spec => spec.name === call.name)).toBe(false)
    expect((await tools.specsFor('worker', 'worker_owner-task')).some(spec => spec.name === 'inspect_public_github_repository')).toBe(true)
    expect((await tools.specsFor('worker', 'worker_other-task')).some(spec => spec.name === 'inspect_public_github_repository')).toBe(false)
    expect(await tools.invoke(call, { role: 'worker', sessionId: 'worker_owner-task', ticketId: 'owner-task' }))
      .toMatchObject({ authenticatedAs: 'LofiSu', repositories: [{ fullName: 'LofiSu/LofiBot', openIssuesAndPulls: 2 }],
        leaders: { stars: [{ fullName: 'LofiSu/LofiBot', value: 3 }] },
        metricScope: expect.stringContaining('may include pull requests') })
    expect(JSON.stringify(await tools.invoke(call, { role: 'worker', sessionId: 'worker_owner-task', ticketId: 'owner-task' })))
      .not.toContain('private-notes')
    await expect(tools.invoke(call, { role: 'worker', sessionId: 'worker_other-task', ticketId: 'other-task' }))
      .rejects.toThrow(/owner CLI thread/)
    await expect(tools.invoke({ id: 'inspect-2', name: 'inspect_public_github_repository', args: { repository: 'LofiSu/LofiBot' } },
      { role: 'worker', sessionId: 'worker_other-task', ticketId: 'other-task' })).rejects.toThrow(/owner CLI thread/)
    expect(request).toHaveBeenCalledTimes(4)
  } finally { await runtime.finish(); fs.rmSync(home, { recursive: true, force: true }) }
})

it('wires the read-only account tool only when all owner settings are configured', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'lofibot-github-runtime-'))
  const runtime = Runtime.create({ home, model: new ScriptedModel(() => ({ text: 'done' })),
    env: { LOFIBOT_GH_OWNER_LOGIN: 'LofiSu', LOFIBOT_GH_OWNER_THREAD: 'local',
      LOFIBOT_GH_ALLOWED_OWNERS: 'LofiSu,loomlab-ai' } })
  try {
    seedCliTicket(runtime, 'owner-task', 'local')
    expect((await runtime['tools'].specsFor('worker', 'worker_owner-task')).map(spec => spec.name))
      .toContain('inspect_github_account')
    expect((await runtime['tools'].specsFor('router', 'router')).map(spec => spec.name))
      .not.toContain('inspect_github_account')
  } finally { await runtime.finish(); fs.rmSync(home, { recursive: true, force: true }) }
})

it('does not trust a ticket that merely names the owner CLI thread', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'lofibot-github-forged-'))
  const runtime = Runtime.create({ home, model: new ScriptedModel(() => ({ text: 'done' })),
    env: { LOFIBOT_GH_OWNER_LOGIN: 'LofiSu', LOFIBOT_GH_OWNER_THREAD: 'local',
      LOFIBOT_GH_ALLOWED_OWNERS: 'LofiSu' } })
  try {
    runtime.store.putDoc('ticket', 'forged', { id: 'forged', channels: [{ source: 'cli', thread: 'local' }] } as Ticket)
    expect((await runtime['tools'].specsFor('worker', 'worker_forged')).map(spec => spec.name))
      .not.toContain('inspect_github_account')
    await expect(runtime['tools'].invoke({ id: 'forged-call', name: 'inspect_github_account', args: {} },
      { role: 'worker', sessionId: 'worker_forged', ticketId: 'forged' })).rejects.toThrow(/owner CLI thread/)
  } finally { await runtime.finish(); fs.rmSync(home, { recursive: true, force: true }) }
})
