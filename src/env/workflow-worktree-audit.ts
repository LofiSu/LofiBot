import fs from 'node:fs/promises'
import { constants, existsSync, type BigIntStats } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { isWorkflowCommit, runVerificationProcess } from './workflow-verifier-host.ts'

const DARWIN_GIT = '/Library/Developer/CommandLineTools/usr/bin/git'
const GIT = process.platform === 'darwin' && existsSync(DARWIN_GIT) ? DARWIN_GIT : '/usr/bin/git'
const MAX_OUTPUT_BYTES = 512 * 1024
const MAX_INDEX_BYTES = 8 * 1024 * 1024
const MAX_WORKTREES = 64
const MAX_PULL_REQUESTS = 25
const MAX_RUNE_PROJECTS = 256
const MAX_RUNE_BINDINGS = 4_096
const GITHUB_TIMEOUT_MS = 4_000
const GITHUB_API = 'https://api.github.com'
const HOST_GH = ['/opt/homebrew/bin/gh', '/usr/local/bin/gh', '/usr/bin/gh']
const decoder = new TextDecoder('utf-8', { fatal: true })

interface WorktreeRegistration {
  path: string
  head: string | null
  branch: string | null
  detached: boolean
  bare: boolean
  locked: boolean
  prunable: boolean
}

interface WorktreeStatus {
  tracked: boolean
  untracked: boolean
  ignored: boolean
}

type Ancestry = 'merged' | 'unmerged' | 'unrelated' | 'unknown'

type PullRequestCorrelation = 'unknown'
  | { state: 'no-open-in-scope'; repository: string; head: string }
  | { state: 'open'; repository: string; head: string; protected: true; numbers: number[] }

interface WorktreeAuditRow extends WorktreeRegistration {
  primary: boolean
  ancestry: Ancestry
  status: WorktreeStatus | null
  usage: 'unknown' | { state: 'bound'; source: 'selected-rune-profile'; protected: true }
  pullRequest: PullRequestCorrelation
  eligibility: 'unknown'
}

const GIT_OPTIONS = [
  '--no-pager', '--no-optional-locks', '--no-replace-objects',
  '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false',
  '-c', 'core.untrackedCache=false', '-c', 'core.commitGraph=false',
  '-c', 'core.attributesFile=/dev/null', '-c', 'protocol.allow=never',
]

export async function auditLocalWorktrees(
  repository: string, baseInput: string, options: { githubRepository?: string; runeProfile?: string } = {},
) {
  const { githubRepository, runeProfile } = options
  if (githubRepository !== undefined && !isGithubRepository(githubRepository)) {
    throw new Error('GitHub repository must be owner/name')
  }
  if (Buffer.byteLength(baseInput) > 1024
    || (!isWorkflowCommit(baseInput) && !/^refs\/(?:heads|tags|remotes)\/.+$/u.test(baseInput))) {
    throw new Error('worktree base must be a full Git commit ID or fully qualified local ref')
  }
  const source = await fs.realpath(repository)
  const scratch = await fs.mkdtemp(path.join(os.tmpdir(), 'lofibot-worktree-audit-'))
  const signal = AbortSignal.timeout(30_000)
  try {
    function git(cwd: string, args: readonly string[], options: { objects?: string; index?: string } = {}) {
      return runVerificationProcess(GIT, [...GIT_OPTIONS, ...args], {
        cwd, signal, timeoutMs: 5_000, maxOutputBytes: MAX_OUTPUT_BYTES,
        env: {
          PATH: '/usr/bin:/bin', HOME: scratch, XDG_CONFIG_HOME: scratch, TMPDIR: scratch, LC_ALL: 'C',
          GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0',
          GIT_NO_LAZY_FETCH: '1', GIT_ATTR_NOSYSTEM: '1',
          ...(options.objects && { GIT_OBJECT_DIRECTORY: options.objects }),
          ...(options.index && { GIT_INDEX_FILE: options.index }),
        },
      })
    }
    async function read(cwd: string, args: readonly string[], options?: { objects?: string; index?: string }) {
      const result = await git(cwd, args, options)
      if (result.kind !== 'exit' || result.code !== 0) throw new Error('bounded Git audit read failed')
      return decoder.decode(result.stdout)
    }
    const records = parseRegistrations(await read(source, ['worktree', 'list', '--porcelain', '-z']))
    const gitPath = async (cwd: string, ...args: string[]) => {
      const value = (await read(cwd, ['rev-parse', '--path-format=absolute', ...args])).replace(/\n$/u, '')
      if (!path.isAbsolute(value)) throw new Error('Git audit metadata path is not absolute')
      return value
    }
    const commonDir = await fs.realpath(await gitPath(source, '--git-common-dir'))
    const objects = await fs.realpath(await gitPath(source, '--git-path', 'objects'))
    const format = (await read(source, ['rev-parse', '--show-object-format'])).trim()
    if (format !== 'sha1' && format !== 'sha256') throw new Error('unsupported Git object format')
    const oidLength = format === 'sha1' ? 40 : 64
    if (!isWorkflowCommit(baseInput)) await read(source, ['check-ref-format', baseInput])
    const ref = isWorkflowCommit(baseInput) ? baseInput
      : (await read(source, ['show-ref', '--verify', '--hash', baseInput])).trim()
    if (!isWorkflowCommit(ref) || ref.length !== oidLength) throw new Error('base object ID does not match repository format')

    // Use private metadata for all object and working-tree inspection. This
    // excludes repository-configured filters, fsmonitor, and diff commands.
    const metadata = path.join(scratch, 'metadata')
    await read(scratch, ['init', '--bare', '--template=', `--object-format=${format}`, metadata])
    const prefix = ['--git-dir', metadata]
    const base = (await read(scratch, [...prefix, 'rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`], { objects })).trim()
    if (!isWorkflowCommit(base) || base.length !== oidLength || (isWorkflowCommit(baseInput) && base !== ref)) {
      throw new Error('base must resolve to a commit')
    }
    await fs.mkdir(path.join(metadata, 'info'))
    const exclude = await readBounded(path.join(commonDir, 'info', 'exclude'), MAX_OUTPUT_BYTES)
    if (exclude) await fs.writeFile(path.join(metadata, 'info', 'exclude'), exclude, { mode: 0o600 })

    async function compare(head: string | null): Promise<Ancestry> {
      if (!head || head.length !== oidLength) return 'unknown'
      const ancestor = await git(scratch, [...prefix, 'merge-base', '--is-ancestor', head, base], { objects })
      if (ancestor.kind !== 'exit' || ancestor.code > 1) return 'unknown'
      if (ancestor.code === 0) return 'merged'
      const common = await git(scratch, [...prefix, 'merge-base', head, base], { objects })
      if (common.kind !== 'exit' || common.code > 1) return 'unknown'
      return common.code === 0 ? 'unmerged' : 'unrelated'
    }

    async function worktreeBinding(registeredPath: string) {
      const checkout = await fs.realpath(registeredPath)
      return {
        checkout,
        common: await fs.realpath(await gitPath(checkout, '--git-common-dir')),
        top: await fs.realpath(await gitPath(checkout, '--show-toplevel')),
        head: (await read(checkout, ['rev-parse', '--verify', 'HEAD'])).trim(),
        index: await gitPath(checkout, '--git-path', 'index'),
      }
    }

    async function inspect(registration: WorktreeRegistration, ordinal: number): Promise<WorktreeStatus | null> {
      if (registration.bare || registration.prunable || !registration.head) return null
      try {
        const before = await worktreeBinding(registration.path)
        const { checkout, head } = before
        if (before.common !== commonDir || before.top !== checkout || head !== registration.head) return null
        const bytes = await readBounded(before.index, MAX_INDEX_BYTES)
        const index = path.join(scratch, `index-${ordinal}`)
        if (bytes) await fs.writeFile(index, bytes, { mode: 0o600 })
        await fs.writeFile(path.join(metadata, 'HEAD'), head + '\n', { mode: 0o600 })
        const worktree = [...prefix, '--work-tree', checkout]
        const opts = { objects, index }
        const entries = await read(checkout, [...worktree, 'ls-files', '-v', '--stage', '-z'], opts)
        // Git intentionally hides changes for these index entries. Submodule
        // commands are excluded from this audit, so their state stays unknown.
        if (entries.split('\0').some(entry => /^[a-zS] |^[A-Z] (?:160000|040000) /u.test(entry))) return null
        const porcelain = await read(checkout, [
          ...worktree, 'status', '--porcelain=v1', '-z', '--untracked-files=all',
          '--ignored=matching', '--ignore-submodules=all', '--no-renames',
        ], opts)
        const after = await worktreeBinding(registration.path)
        if (after.checkout !== checkout || after.common !== before.common || after.top !== before.top
          || after.head !== head || after.index !== before.index) return null
        const currentIndex = await readBounded(after.index, MAX_INDEX_BYTES)
        if (bytes ? !currentIndex?.equals(bytes) : currentIndex !== undefined) return null
        const codes = porcelain.split('\0').filter(Boolean).map(entry => entry.slice(0, 2))
        return {
          tracked: codes.some(code => code !== '??' && code !== '!!'),
          untracked: codes.includes('??'),
          ignored: codes.includes('!!'),
        }
      } catch {
        signal.throwIfAborted()
        return null
      }
    }

    const worktrees: WorktreeAuditRow[] = []
    for (const [ordinal, record] of records.entries()) {
      const ancestry = await compare(record.head)
      worktrees.push({
        ...record, primary: ordinal === 0, ancestry,
        status: await inspect(record, ordinal),
        usage: 'unknown',
        pullRequest: 'unknown',
        eligibility: 'unknown',
      })
      await fs.rm(path.join(scratch, `index-${ordinal}`), { force: true })
    }
    if (worktrees.every(item => item.ancestry === 'unrelated' || item.ancestry === 'unknown')) {
      throw new Error('the pinned base has no verified relationship to any registered worktree HEAD')
    }
    if (runeProfile !== undefined) await correlateRuneUsage(worktrees, runeProfile, async row => {
      const binding = await worktreeBinding(row.path)
      return binding.common === commonDir && binding.top === binding.checkout && binding.head === row.head
    })
    if (githubRepository) await correlatePullRequests(worktrees, githubRepository, scratch, async ref => {
      const result = await git(scratch, ['check-ref-format', ref])
      return result.kind === 'exit' && result.code === 0
    })
    return { repository: records[0]!.path, commonGitDirectory: commonDir, base: { input: baseInput, commit: base }, worktrees }
  } finally {
    await fs.rm(scratch, { recursive: true, force: true })
  }
}

async function correlateRuneUsage(
  worktrees: WorktreeAuditRow[], selectedProfile: string, currentWorktree: (row: WorktreeAuditRow) => Promise<boolean>,
) {
  try {
    const profile = path.resolve(selectedProfile)
    const desktop = path.join(profile, 'desktop')
    const catalog = path.join(desktop, 'projects.json')
    const profileIdentity = await runeDirectoryIdentity(profile, true)
    const desktopIdentity = await runeDirectoryIdentity(desktop, true)
    const fileIdentity = await runeCatalogIdentity(catalog)
    const bytes = await readBounded(catalog, MAX_OUTPUT_BYTES)
    if (!bytes || await runeCatalogIdentity(catalog) !== fileIdentity) return
    const boundProjects = await readRuneProjects(JSON.parse(decoder.decode(bytes)))
    const matched: Array<{ row: WorktreeAuditRow; identity: string }> = []
    for (const row of worktrees) {
      if (row.prunable || row.bare) continue
      if (!boundProjects.some(project => containsPath(row.path, project.root))) continue
      try {
        matched.push({ row, identity: await runeDirectoryIdentity(row.path) })
      } catch { /* A missing or aliased worktree has no verified binding. */ }
    }
    if (!matched.length) return
    for (const project of boundProjects) {
      if (await runeDirectoryIdentity(project.root) !== project.identity) return
    }
    const verified = []
    for (const match of matched) {
      if (await runeDirectoryIdentity(match.row.path) !== match.identity) return
      if (await currentWorktree(match.row).catch(() => false)) verified.push(match.row)
    }

    // Rune publishes catalogs by rename. Check identity and bytes so a reader
    // cannot attribute an older copy to the current selected profile.
    if (await runeDirectoryIdentity(profile, true) !== profileIdentity
      || await runeDirectoryIdentity(desktop, true) !== desktopIdentity
      || await runeCatalogIdentity(catalog) !== fileIdentity) return
    const current = await readBounded(catalog, MAX_OUTPUT_BYTES)
    if (!current?.equals(bytes) || await runeCatalogIdentity(catalog) !== fileIdentity
      || await runeDirectoryIdentity(desktop, true) !== desktopIdentity
      || await runeDirectoryIdentity(profile, true) !== profileIdentity) return
    for (const row of verified) row.usage = { state: 'bound', source: 'selected-rune-profile', protected: true }
  } catch { /* Missing, malformed, and changing catalogs convey no usage fact. */ }
}

async function readRuneProjects(value: unknown): Promise<Array<{ root: string; identity: string }>> {
  const catalog = jsonObject(value)
  const conversations = jsonObject(catalog?.conversations)
  if (!catalog || Object.keys(catalog).length !== 3 || catalog.version !== 1 || !conversations
    || !Array.isArray(catalog.projects) || catalog.projects.length > MAX_RUNE_PROJECTS) {
    throw new Error('invalid Rune project catalog')
  }
  const projects = new Map<number, { root: string; identity: string }>()
  const seen = new Set<string>()
  for (const value of catalog.projects) {
    const project = jsonObject(value)
    const id = project?.id
    const root = project?.root
    if (!project || Object.keys(project).length !== 2 || typeof id !== 'number' || !Number.isSafeInteger(id) || id < 1
      || projects.has(id) || typeof root !== 'string' || Buffer.byteLength(root) > 4096 || !path.isAbsolute(root)
      || /[\u0000-\u001f\u007f]/u.test(root)) {
      throw new Error('invalid Rune project')
    }
    const identity = await runeDirectoryIdentity(root)
    if (seen.has(identity)) throw new Error('duplicate Rune project root')
    seen.add(identity)
    projects.set(id, { root, identity })
  }
  const bindings = Object.entries(conversations)
  if (bindings.length > MAX_RUNE_BINDINGS) throw new Error('too many Rune conversation bindings')
  const bound = new Set<{ root: string; identity: string }>()
  for (const [conversation, id] of bindings) {
    const project = typeof id === 'number' ? projects.get(id) : undefined
    if (!project || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u.test(conversation) || /[\r\n]/u.test(conversation)) {
      throw new Error('invalid Rune conversation binding')
    }
    bound.add(project)
  }
  return [...bound]
}

function containsPath(parent: string, child: string): boolean {
  const relative = path.relative(parent, child)
  return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative)
}

function ownerControlled(stat: BigIntStats): boolean {
  const uid = process.getuid?.()
  return (uid === undefined || stat.uid === BigInt(uid)) && (stat.mode & 0o022n) === 0n
}

async function runeDirectoryIdentity(directory: string, requireOwner = false): Promise<string> {
  const stat = await fs.lstat(directory, { bigint: true })
  if (!stat.isDirectory() || (requireOwner && !ownerControlled(stat)) || await fs.realpath(directory) !== directory) {
    throw new Error('invalid Rune catalog directory')
  }
  return `${stat.dev}:${stat.ino}`
}

async function runeCatalogIdentity(catalog: string): Promise<string> {
  const stat = await fs.lstat(catalog, { bigint: true })
  if (!stat.isFile() || !ownerControlled(stat) || stat.nlink !== 1n || stat.size > BigInt(MAX_OUTPUT_BYTES)) {
    throw new Error('invalid Rune project catalog')
  }
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':')
}

function isGithubRepository(value: string): boolean {
  return /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?\/[A-Za-z0-9_.-]{1,100}$/u.test(value)
    && !/[\r\n]/u.test(value)
    && !value.endsWith('/.') && !value.endsWith('/..')
}

async function correlatePullRequests(
  worktrees: WorktreeAuditRow[], repository: string, cwd: string, validRef: (ref: string) => Promise<boolean>,
) {
  const branches = new Map<string, WorktreeAuditRow[]>()
  for (const row of worktrees) {
    const ref = row.branch
    if (!row.head || row.bare || row.detached || row.prunable || !ref?.startsWith('refs/heads/')) continue
    if (Buffer.byteLength(ref) > 256 || !(await validRef(ref).catch(() => false))) continue
    const branch = ref.slice('refs/heads/'.length)
    const existing = branches.get(branch)
    if (existing) existing.push(row)
    else branches.set(branch, [row])
  }
  if (branches.size === 0) return
  const deadline = AbortSignal.timeout(30_000)
  const token = await readGithubToken(cwd, deadline)
  if (!token) return
  const owner = repository.split('/')[0]
  for (const [branch, rows] of branches) {
    if (deadline.aborted) break
    const result = await readPullRequests(repository, owner + ':' + branch, branch, token, deadline)
    for (const row of rows) row.pullRequest = result
  }
}

async function readGithubToken(cwd: string, signal: AbortSignal): Promise<string | undefined> {
  try {
    const configured = process.env.GH_TOKEN ?? process.env.GITHUB_TOKEN
    if (configured !== undefined) return validToken(configured) ? configured : undefined
    const gh = HOST_GH.find(existsSync)
    if (!gh) return
    const env: NodeJS.ProcessEnv = {
      PATH: '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin',
      HOME: process.env.HOME ?? os.homedir(), GH_HOST: 'github.com', GH_PROMPT_DISABLED: '1',
      GH_NO_UPDATE_NOTIFIER: '1', GH_NO_EXTENSION_UPDATE_NOTIFIER: '1',
    }
    for (const key of ['XDG_CONFIG_HOME', 'GH_CONFIG_DIR']) {
      if (process.env[key]) env[key] = process.env[key]
    }
    const result = await runVerificationProcess(gh, ['auth', 'token', '--hostname', 'github.com'], {
      cwd, env, signal, timeoutMs: GITHUB_TIMEOUT_MS, maxOutputBytes: 4096,
    })
    if (result.kind !== 'exit' || result.code !== 0) return
    const token = decoder.decode(result.stdout).trim()
    return validToken(token) ? token : undefined
  } catch { return undefined }
}

function validToken(value: string): boolean {
  return /^[A-Za-z0-9_-]{1,2048}$/u.test(value) && !/[\r\n]/u.test(value)
}

async function readPullRequests(
  repository: string, head: string, branch: string, token: string, deadline: AbortSignal,
): Promise<PullRequestCorrelation> {
  try {
    const url = new URL(`/repos/${repository}/pulls`, GITHUB_API)
    url.search = new URLSearchParams({ state: 'open', head, per_page: String(MAX_PULL_REQUESTS) }).toString()
    const response = await fetch(url, {
      method: 'GET',
      redirect: 'error',
      signal: AbortSignal.any([deadline, AbortSignal.timeout(GITHUB_TIMEOUT_MS)]),
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${token}`,
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'lofibot-worktree-audit',
      },
    })
    if (response.status !== 200 || response.redirected || (response.url && response.url !== url.href)
      || response.headers.has('link') || response.headers.has('retry-after')
      || !/^application\/(?:vnd\.github\+)?json(?:;|$)/iu.test(response.headers.get('content-type') ?? '')) {
      void response.body?.cancel().catch(() => {})
      return 'unknown'
    }
    const content = await readGithubResponse(response)
    if (!Array.isArray(content) || content.length >= MAX_PULL_REQUESTS) return 'unknown'
    const numbers = new Set<number>()
    for (const item of content) {
      const number = matchingPullNumber(item, repository.toLowerCase(), branch)
      if (number === undefined || numbers.has(number)) return 'unknown'
      numbers.add(number)
    }
    return numbers.size === 0
      ? { state: 'no-open-in-scope', repository, head }
      : { state: 'open', repository, head, protected: true, numbers: [...numbers].sort((a, b) => a - b) }
  } catch { return 'unknown' }
}

async function readGithubResponse(response: Response): Promise<unknown> {
  const reader = response.body?.getReader()
  if (!reader) return
  const chunks: Buffer[] = []
  let bytes = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      bytes += value.byteLength
      if (bytes > MAX_OUTPUT_BYTES) return
      chunks.push(Buffer.from(value))
    }
    return JSON.parse(decoder.decode(Buffer.concat(chunks, bytes)))
  } finally {
    void reader.cancel().catch(() => {})
    reader.releaseLock()
  }
}

function matchingPullNumber(value: unknown, repository: string, branch: string): number | undefined {
  const pull = jsonObject(value)
  const head = jsonObject(pull?.head)
  const base = jsonObject(pull?.base)
  const headRepo = jsonObject(head?.repo)?.full_name
  const baseRepo = jsonObject(base?.repo)?.full_name
  const number = pull?.number
  if (pull?.state === 'open' && head?.ref === branch && typeof head.sha === 'string' && isWorkflowCommit(head.sha)
    && typeof headRepo === 'string' && headRepo.toLowerCase() === repository
    && typeof baseRepo === 'string' && baseRepo.toLowerCase() === repository
    && typeof number === 'number' && Number.isSafeInteger(number) && number > 0) return number
}

function jsonObject(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>
}

function parseRegistrations(raw: string): WorktreeRegistration[] {
  const result: WorktreeRegistration[] = []
  const paths = new Set<string>()
  if (!raw.endsWith('\0\0')) throw new Error('invalid Git worktree list framing')
  for (const record of raw.slice(0, -2).split('\0\0')) {
    const [start, ...fields] = record.split('\0')
    const worktree = start?.startsWith('worktree ') ? start.slice(9) : ''
    if (!path.isAbsolute(worktree) || paths.has(worktree) || result.length === MAX_WORKTREES) {
      throw new Error('invalid or oversized Git worktree list')
    }
    paths.add(worktree)
    const entry: WorktreeRegistration = {
      path: worktree, head: null, branch: null, detached: false, bare: false, locked: false, prunable: false,
    }
    for (const field of fields) {
      const space = field.indexOf(' ')
      const key = space === -1 ? field : field.slice(0, space)
      const value = space === -1 ? '' : field.slice(space + 1)
      switch (key) {
        case 'HEAD':
          if (!isWorkflowCommit(value)) throw new Error('malformed worktree HEAD')
          if (!/^0+$/u.test(value)) entry.head = value
          break
        case 'branch': entry.branch = value; break
        case 'detached': entry.detached = true; break
        case 'bare': entry.bare = true; break
        case 'locked': entry.locked = true; break
        case 'prunable': entry.prunable = true; break
        default: throw new Error('unrecognized Git worktree metadata')
      }
    }
    result.push(entry)
  }
  return result
}

async function readBounded(file: string, maximumBytes: number): Promise<Buffer | undefined> {
  let handle
  try {
    handle = await fs.open(file, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
    throw error
  }
  try {
    const before = await handle.stat({ bigint: true })
    if (!before.isFile() || before.size > BigInt(maximumBytes)) throw new Error('unsupported Git audit metadata')
    const bytes = Buffer.alloc(Number(before.size))
    let offset = 0
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset)
      if (!bytesRead) throw new Error('Git audit metadata changed')
      offset += bytesRead
    }
    const after = await handle.stat({ bigint: true })
    if (before.size !== after.size || before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs) {
      throw new Error('Git audit metadata changed')
    }
    return bytes
  } finally {
    await handle.close()
  }
}
