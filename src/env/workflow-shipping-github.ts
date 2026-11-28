import os from 'node:os'
import { runVerificationProcess } from './workflow-verifier-host.ts'

const MAX_RESPONSE_BYTES = 512 * 1024
const REQUEST_TIMEOUT_MS = 4_000
const GITHUB_API = 'https://api.github.com'

interface ExpectedRevision {
  repository: string
  ref: string
  sha: string
}

interface ExpectedPull {
  number: number
  author: string
  state: 'open' | 'merged' | 'closed'
  draft: boolean
  head: ExpectedRevision
  base: ExpectedRevision
}

export async function observeGithubShipping(repository: string, main: ExpectedRevision, pulls: ExpectedPull[]) {
  const normalized = repository.toLowerCase()
  const observedPullRequests: number[] = []
  const signal = AbortSignal.timeout(30_000)
  let pullRequest: number | undefined
  const unknown = (reason: 'unavailable' | 'repository-mismatch' | 'main-mismatch' | 'pull-request-mismatch') => ({
    status: 'unknown' as const, repository: normalized, reason, observedPullRequests,
    ...(pullRequest !== undefined && { pullRequest }),
  })
  if (!/^[a-z0-9-]+\/[a-z0-9_.-]+$/u.test(normalized)
    || normalized.trim() !== normalized || normalized.endsWith('/.') || normalized.endsWith('/..')) {
    return unknown('repository-mismatch')
  }
  try {
    const token = await githubToken(signal)
    if (!token) return unknown('unavailable')
    const endpoint = '/repos/' + normalized
    const repo = object(await githubGet(endpoint, token, signal))
    if (!sameName(repo?.full_name, normalized)) return unknown('repository-mismatch')
    const readMain = async () => {
      const branch = object(await githubGet(endpoint + '/git/ref/heads/main', token, signal))
      const commit = object(branch?.object)
      return branch?.ref === main.ref && commit?.type === 'commit' && commit.sha === main.sha
    }
    if (!(await readMain())) return unknown('main-mismatch')
    for (const expected of pulls) {
      pullRequest = expected.number
      const current = object(await githubGet(endpoint + '/pulls/' + expected.number, token, signal))
      if (!matchesPull(current, expected)) return unknown('pull-request-mismatch')
      observedPullRequests.push(expected.number)
    }
    pullRequest = undefined
    if (!(await readMain())) return unknown('main-mismatch')
    return { status: 'confirmed' as const, repository: normalized, main: main.sha, observedPullRequests }
  } catch { return unknown('unavailable') }
}

function matchesPull(current: Record<string, unknown> | undefined, expected: ExpectedPull): boolean {
  const merged = expected.state === 'merged'
  return current?.number === expected.number && current.draft === expected.draft
    && current.state === (merged ? 'closed' : 'open') && current.merged === merged
    && sameName(object(current.user)?.login, expected.author)
    && matchesRevision(current.head, expected.head) && matchesRevision(current.base, expected.base)
}

function matchesRevision(value: unknown, expected: ExpectedRevision): boolean {
  const revision = object(value)
  return revision?.sha === expected.sha && revision.ref === expected.ref.slice('refs/heads/'.length)
    && sameName(object(revision.repo)?.full_name, expected.repository)
}

function sameName(value: unknown, expected: string): boolean {
  return typeof value === 'string' && Buffer.byteLength(value) === value.length
    && value.toLowerCase() === expected.toLowerCase()
}

function object(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>
}

async function githubToken(signal: AbortSignal): Promise<string | undefined> {
  const configured = process.env.GH_TOKEN ?? process.env.GITHUB_TOKEN
  if (configured !== undefined) return validToken(configured) ? configured : undefined
  const home = process.env.HOME ?? os.homedir()
  const env: NodeJS.ProcessEnv = {
    PATH: '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin', HOME: home,
    GH_HOST: 'github.com', GH_PROMPT_DISABLED: '1',
    GH_NO_UPDATE_NOTIFIER: '1', GH_NO_EXTENSION_UPDATE_NOTIFIER: '1',
  }
  for (const key of ['XDG_CONFIG_HOME', 'GH_CONFIG_DIR']) {
    if (process.env[key]) env[key] = process.env[key]
  }
  const result = await runVerificationProcess('gh', ['auth', 'token', '--hostname', 'github.com'], {
    cwd: home, env, signal, timeoutMs: REQUEST_TIMEOUT_MS, maxOutputBytes: 4096,
  })
  if (result.kind !== 'exit' || result.code !== 0) return
  const token = new TextDecoder('utf-8', { fatal: true }).decode(result.stdout).trim()
  return validToken(token) ? token : undefined
}

function validToken(value: string): boolean {
  return value.trim() === value && /^[A-Za-z0-9_-]{1,2048}$/u.test(value)
}

async function githubGet(endpoint: string, token: string, deadline: AbortSignal): Promise<unknown> {
  const url = new URL(endpoint, GITHUB_API)
  const signal = AbortSignal.any([deadline, AbortSignal.timeout(REQUEST_TIMEOUT_MS)])
  const response = await fetch(url, {
    method: 'GET', redirect: 'error', cache: 'no-store', signal,
    headers: {
      Accept: 'application/vnd.github+json', Authorization: `Bearer ${token}`,
      'User-Agent': 'lofibot-shipping-plan', 'X-GitHub-Api-Version': '2022-11-28',
    },
  })
  const length = response.headers.get('content-length')
  if (response.status !== 200 || response.redirected || (response.url && response.url !== url.href)
    || response.headers.has('content-range') || !/^application\/(?:vnd\.github\+)?json(?:;|$)/iu.test(response.headers.get('content-type') ?? '')
    || (length !== null && (!/^\d+$/u.test(length) || Number(length) > MAX_RESPONSE_BYTES))) {
    void response.body?.cancel().catch(() => {})
    throw new Error('GitHub observation unavailable')
  }
  const reader = response.body?.getReader()
  if (!reader) throw new Error('GitHub observation unavailable')
  let size = 0
  const chunks: Buffer[] = []
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > MAX_RESPONSE_BYTES) throw new Error('GitHub observation exceeded its limit')
      chunks.push(Buffer.from(value))
    }
    const encoding = response.headers.get('content-encoding')
    if (length !== null && (!encoding || encoding === 'identity') && size !== Number(length)) {
      throw new Error('GitHub observation changed length')
    }
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, size)))
  } finally {
    void reader.cancel().catch(() => {})
    reader.releaseLock()
  }
}
