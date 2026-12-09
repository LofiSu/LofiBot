import type { GithubApi } from '../channels/github-source.ts'

export interface GithubRepositorySummary {
  fullName: string
  url: string
  description: string | null
  visibility: 'public' | 'private'
  isFork: boolean
  archived: boolean
  updatedAt: string
  /** GitHub's open_issues_count includes pull requests; it is not a pure issue count. */
  openIssuesAndPulls: number
  stars: number
  forks: number
}

export interface GithubOpenItem {
  number: number
  kind: 'issue' | 'pull_request'
  title: string
  url: string
  createdAt: string
  updatedAt: string
}

type RequestApi = Pick<GithubApi, 'request'>

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('GitHub returned an invalid object')
  return value as Record<string, unknown>
}

function string(value: unknown): string {
  if (typeof value !== 'string') throw new Error('GitHub returned a missing string field')
  return value
}

function number(value: unknown): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0) throw new Error('GitHub returned an invalid count')
  return value as number
}

/** Host-side, read-only account inventory. The caller owns authorization and thread admission. */
export class GithubAccountReader {
  constructor(private readonly api: RequestApi, private readonly expectedLogin: string,
    private readonly allowedOwners: readonly string[]) {
    if (!/^[A-Za-z0-9-]+$/.test(expectedLogin) || allowedOwners.length === 0
      || allowedOwners.some(owner => !/^[A-Za-z0-9-]+$/.test(owner))) {
      throw new Error('GitHub account reader requires fixed login and owner names')
    }
  }

  private async read<T = unknown>(endpoint: string): Promise<T> {
    try {
      return await this.api.request<T>(endpoint)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (!/(?:TLS handshake timeout|i\/o timeout|connection reset|ECONNRESET|ETIMEDOUT|EOF)/i.test(message)) throw error
      await new Promise(resolve => setTimeout(resolve, 250))
      return this.api.request<T>(endpoint)
    }
  }

  async listRepositories(): Promise<{ authenticatedAs: string; repositories: GithubRepositorySummary[] }> {
    const user = record(await this.read('user'))
    const login = string(user.login)
    if (login.toLowerCase() !== this.expectedLogin.toLowerCase()) {
      throw new Error(`GitHub account mismatch: expected ${this.expectedLogin}, received ${login}`)
    }
    const allowed = new Set(this.allowedOwners.map(owner => owner.toLowerCase()))
    const repositories: GithubRepositorySummary[] = []
    for (let page = 1; page <= 20; page++) {
      const raw = await this.read(`user/repos?affiliation=owner,organization_member&per_page=100&page=${page}&sort=updated`)
      if (!Array.isArray(raw)) throw new Error('GitHub returned an invalid repository page')
      for (const item of raw) {
        const repo = record(item)
        const owner = record(repo.owner)
        if (!allowed.has(string(owner.login).toLowerCase())) continue
        const fullName = string(repo.full_name)
        if (fullName.toLowerCase() !== `${string(owner.login)}/${string(repo.name)}`.toLowerCase()) {
          throw new Error('GitHub repository identity mismatch')
        }
        repositories.push({ fullName, url: string(repo.html_url),
          description: repo.description === null ? null : string(repo.description),
          visibility: repo.private === true ? 'private' : 'public',
          isFork: repo.fork === true, archived: repo.archived === true, updatedAt: string(repo.updated_at),
          openIssuesAndPulls: number(repo.open_issues_count), stars: number(repo.stargazers_count),
          forks: number(repo.forks_count) })
      }
      if (raw.length < 100) return { authenticatedAs: login, repositories }
    }
    throw new Error('GitHub repository inventory exceeded 20 pages; result is incomplete')
  }

  async inspectPublicRepository(fullName: string): Promise<{
    repository: string; openIssues: number; openPullRequests: number; recentOpenItems: GithubOpenItem[]
    oldestOpenItem: GithubOpenItem | null
    scope: string
  }> {
    const match = /^([A-Za-z0-9-]+)\/([A-Za-z0-9_.-]+)$/.exec(fullName)
    if (!match || !this.allowedOwners.some(owner => owner.toLowerCase() === match[1]!.toLowerCase())) {
      throw new Error('GitHub repository is outside the configured owner list')
    }
    const user = record(await this.read('user'))
    if (string(user.login).toLowerCase() !== this.expectedLogin.toLowerCase()) throw new Error('GitHub account mismatch')
    const repository = record(await this.read(`repos/${match[1]}/${match[2]}`))
    if (repository.private !== false || string(repository.full_name).toLowerCase() !== fullName.toLowerCase()) {
      throw new Error('GitHub repository is not verified public')
    }
    let openIssues = 0
    let openPullRequests = 0
    let oldestOpenItem: GithubOpenItem | null = null
    const recentOpenItems: GithubOpenItem[] = []
    for (let page = 1; page <= 20; page++) {
      const raw = await this.read(`repos/${match[1]}/${match[2]}/issues?state=open&sort=updated&direction=desc&per_page=100&page=${page}`)
      if (!Array.isArray(raw)) throw new Error('GitHub returned an invalid open-items page')
      for (const item of raw) {
        const row = record(item)
        const kind = row.pull_request ? 'pull_request' : 'issue'
        if (kind === 'pull_request') openPullRequests++
        else openIssues++
        const openItem: GithubOpenItem = {
          number: number(row.number), kind, title: string(row.title).slice(0, 240),
          url: string(row.html_url), createdAt: string(row.created_at), updatedAt: string(row.updated_at),
        }
        if (recentOpenItems.length < 30) recentOpenItems.push(openItem)
        if (!oldestOpenItem || openItem.createdAt < oldestOpenItem.createdAt) oldestOpenItem = openItem
      }
      if (raw.length < 100) {
        const latest = record(await this.read(`repos/${match[1]}/${match[2]}`))
        if (latest.private !== false || string(latest.full_name).toLowerCase() !== fullName.toLowerCase()) {
          throw new Error('GitHub repository visibility changed during inspection')
        }
        return { repository: fullName, openIssues, openPullRequests, recentOpenItems, oldestOpenItem,
          scope: 'Counts cover all currently open items returned by GitHub Issues API; pull requests are separated by the pull_request marker. recentOpenItems contains at most 30 items sorted by updated time. No closed or historical items are counted. updatedAt gives only the latest update time, not update frequency or the kind of activity. Some comments or state changes may affect updatedAt; these two timestamps alone cannot prove that activity did or did not occur. Do not claim no updates since creation or that an item is updated most frequently.' }
      }
    }
    throw new Error('GitHub open-items inventory exceeded 20 pages; result is incomplete')
  }
}
