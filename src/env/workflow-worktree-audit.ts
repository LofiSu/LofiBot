import { createHash } from 'node:crypto'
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
const MAX_REMOVAL_ENTRIES = 20_000
const MAX_REMOVAL_DEPTH = 64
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
  revalidationToken: string | null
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
  repository: string, baseInput: string, options: { githubRepository?: string; runeProfile?: string; focusPath?: string } = {},
) {
  const { githubRepository, runeProfile, focusPath } = options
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
      return runWorktreeGit(scratch, cwd, args, { ...options, signal })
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
        admin: await gitPath(checkout, '--absolute-git-dir'),
      }
    }

    async function inspect(registration: WorktreeRegistration, ordinal: number): Promise<{ status: WorktreeStatus; revalidationToken: string | null } | null> {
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
          || after.head !== head || after.index !== before.index || after.admin !== before.admin) return null
        const currentIndex = await readBounded(after.index, MAX_INDEX_BYTES)
        if (bytes ? !currentIndex?.equals(bytes) : currentIndex !== undefined) return null
        const codes = porcelain.split('\0').filter(Boolean).map(entry => entry.slice(0, 2))
        return {
          status: {
            tracked: codes.some(code => code !== '??' && code !== '!!'),
            untracked: codes.includes('??'),
            ignored: codes.includes('!!'),
          },
          revalidationToken: await createRemovalToken(registration, base, commonDir, after.admin, bytes),
        }
      } catch {
        signal.throwIfAborted()
        return null
      }
    }

    const worktrees: WorktreeAuditRow[] = []
    for (const [ordinal, record] of records.entries()) {
      const focused = focusPath === undefined || focusPath === record.path
      const ancestry = focused ? await compare(record.head) : 'unknown'
      const inspection = focused ? await inspect(record, ordinal) : null
      worktrees.push({
        ...record, primary: ordinal === 0, ancestry,
        status: inspection?.status ?? null,
        revalidationToken: inspection?.revalidationToken ?? null,
        usage: 'unknown',
        pullRequest: 'unknown',
        eligibility: 'unknown',
      })
      await fs.rm(path.join(scratch, `index-${ordinal}`), { force: true })
    }
    if (worktrees.every(item => item.ancestry === 'unrelated' || item.ancestry === 'unknown')) {
      throw new Error('the pinned base has no verified relationship to any registered worktree HEAD')
    }
    const checked = focusPath === undefined ? worktrees : worktrees.filter(row => row.path === focusPath)
    if (runeProfile !== undefined) await correlateRuneUsage(checked, runeProfile, async row => {
      const binding = await worktreeBinding(row.path)
      return binding.common === commonDir && binding.top === binding.checkout && binding.head === row.head
    })
    if (githubRepository) await correlatePullRequests(checked, githubRepository, scratch, async ref => {
      const result = await git(scratch, ['check-ref-format', ref])
      return result.kind === 'exit' && result.code === 0
    })
    return {
      version: 1, repository: records[0]!.path, commonGitDirectory: commonDir,
      base: { input: baseInput, commit: base },
      checks: { githubRepository: githubRepository ?? null, runeUsage: runeProfile !== undefined },
      worktrees,
    }
  } finally {
    await fs.rm(scratch, { recursive: true, force: true })
  }
}

interface WorktreeRemovalOptions {
  repository: string
  report: string
  target: string
  head: string
  base: string
  acknowledgeCoverage: string
  runeProfile: string
  githubRepository?: string
}

export async function removeAuditedWorktree(options: WorktreeRemovalOptions) {
  const { repository, target, head, base, githubRepository, runeProfile } = options
  if (!path.isAbsolute(repository) || !path.isAbsolute(target) || repository === target
    || target !== options.acknowledgeCoverage || !isExactCommit(head) || !isExactCommit(base)) {
    throw new Error('worktree removal requires exact paths, pinned commits, and per-target coverage acknowledgment')
  }
  const repositoryIdentity = await trustedDirectoryPath(repository)
  await trustedDirectoryPath(target)
  if (containsPath(target, await fs.realpath(process.cwd()))) throw new Error('current directory is inside the removal target')
  const priorReport = path.resolve(options.report)
  const report = await readOwnerFile(priorReport, MAX_OUTPUT_BYTES)
  const prior = jsonObject(JSON.parse(decoder.decode(report.bytes)))
  const checks = jsonObject(prior?.checks)
  if (prior?.version !== 1 || prior.repository !== repository || jsonObject(prior.base)?.commit !== base
    || typeof prior.commonGitDirectory !== 'string' || !path.isAbsolute(prior.commonGitDirectory)
    || !checks || typeof checks.runeUsage !== 'boolean'
    || (checks.githubRepository !== null && checks.githubRepository !== githubRepository)
    || !Array.isArray(prior.worktrees) || prior.worktrees.length > MAX_WORKTREES) {
    throw new Error('prior worktree audit does not match the repository, base or GitHub scope')
  }
  const candidates = prior.worktrees.map(jsonObject).filter(row => row?.path === target)
  const priorRow = candidates[0]
  if (candidates.length !== 1 || !priorRow || !removalRowIsSafe(priorRow, head,
    typeof checks.githubRepository === 'string' ? checks.githubRepository : undefined)) {
    throw new Error('prior audit does not provide an unprotected clean merged target')
  }
  const token = priorRow.revalidationToken
  const branch = String(priorRow.branch)

  function checkAudit(audit: Awaited<ReturnType<typeof auditLocalWorktrees>>) {
    const row = audit.worktrees.find(item => item.path === target)
    if (audit.repository !== repository || audit.commonGitDirectory !== prior?.commonGitDirectory
      || audit.base.commit !== base || !row || row.branch !== branch || row.revalidationToken !== token
      || !removalRowIsSafe({ ...row }, head, audit.checks.githubRepository ?? undefined)) {
      throw new Error('worktree changed or is no longer an unprotected clean merged target')
    }
    return row
  }
  const fresh = await auditLocalWorktrees(repository, base, { githubRepository, runeProfile, focusPath: target })
  checkAudit(fresh)

  const temporary = await fs.realpath(os.tmpdir())
  await trustedDirectoryPath(temporary, true)
  const scratch = await fs.mkdtemp(path.join(temporary, 'lofibot-worktree-remove-'))
  try {
    await trustedDirectoryPath(scratch)
    const config = await checkRemovalConfig(scratch, fresh.commonGitDirectory)
    const commonView = await createRemovalView(scratch, fresh.commonGitDirectory, config.bytes)
    const admin = await readGitAbsolutePath(scratch, target, '--absolute-git-dir')
    if (path.dirname(admin) !== path.join(fresh.commonGitDirectory, 'worktrees')) {
      throw new Error('worktree administration directory is outside the authorized repository')
    }
    await checkRemovalTrees(scratch, target, admin)
    // Recheck local state after remote, configuration, and filesystem reads.
    const final = await auditLocalWorktrees(repository, base, { runeProfile, focusPath: target })
    const row = checkAudit(final)
    for (const other of final.worktrees) {
      if (other.path === target) continue
      const canonical = await fs.realpath(other.path).catch(() => other.path)
      if (containsPath(target, canonical)) throw new Error('another registered worktree is inside the removal target')
    }
    if (await readGitAbsolutePath(scratch, target, '--absolute-git-dir') !== admin) {
      throw new Error('worktree administration directory changed before removal')
    }
    await readWorktreeGit(scratch, target, ['check-ref-format', branch])
    await checkInactiveWorktree(target, fresh.commonGitDirectory, admin, branch)
    const finalIndex = (await readOwnerFile(path.join(admin, 'index'), MAX_INDEX_BYTES)).bytes
    const common = await readGitAbsolutePath(scratch, target, '--git-common-dir')
    const top = await readGitAbsolutePath(scratch, target, '--show-toplevel')
    if (common !== fresh.commonGitDirectory || top !== target
      || await createRemovalToken(row, base, common, admin, finalIndex) !== token
      || (await readWorktreeGit(scratch, target, ['rev-parse', '--verify', 'HEAD'])).trim() !== head) {
      throw new Error('worktree metadata changed before removal')
    }
    if (await trustedDirectoryPath(repository) !== repositoryIdentity) {
      throw new Error('authorized repository directory changed before removal')
    }
    await trustedDirectoryPath(target)
    await trustedDirectoryPath(admin)
    const liveConfig = path.join(common, 'config')
    await checkDarwinAcl(scratch, [repository, target, admin, priorReport, liveConfig,
      path.join(admin, 'index'), path.join(admin, 'HEAD'), path.join(target, '.git'), path.join(commonView, 'config')])
    const currentConfig = await readOwnerFile(liveConfig, MAX_OUTPUT_BYTES)
    if (currentConfig.identity !== config.identity || !currentConfig.bytes.equals(config.bytes)) {
      throw new Error('Git configuration changed during worktree removal checks')
    }
    const result = await runWorktreeGit(scratch, repository, ['--git-dir', common, 'worktree', 'remove', '--', target], {
      commonView, timeoutMs: 30_000,
    })
    if (result.kind !== 'exit' || result.code !== 0 || await pathExists(target)) {
      throw new Error('Git worktree removal did not complete; inspect the repository state before retrying')
    }
    return { path: target, head, branch, base }
  } finally {
    await fs.rm(scratch, { recursive: true, force: true }).catch(() => {})
  }
}

function isExactCommit(value: string): boolean {
  return (value.length === 40 || value.length === 64) && isWorkflowCommit(value)
}

function removalRowIsSafe(row: Record<string, unknown>, head: string, githubRepository?: string): boolean {
  const status = jsonObject(row.status)
  const pullRequest = jsonObject(row.pullRequest)
  return row.head === head && row.primary === false && row.bare === false && row.detached === false
    && row.locked === false && row.prunable === false && row.ancestry === 'merged'
    && typeof row.branch === 'string' && row.branch.startsWith('refs/heads/')
    && typeof row.revalidationToken === 'string' && /^[a-f0-9]{64}$/u.test(row.revalidationToken)
    && status?.tracked === false && status.untracked === false && status.ignored === false
    && row.usage === 'unknown'
    && (row.pullRequest === 'unknown' || (githubRepository !== undefined && pullRequest?.state === 'no-open-in-scope'
      && pullRequest.repository === githubRepository
      && pullRequest.head === githubRepository.split('/')[0] + ':' + row.branch.slice('refs/heads/'.length)))
}

async function createRemovalToken(
  row: WorktreeRegistration, base: string, common: string, admin: string, index: Buffer | undefined,
): Promise<string | null> {
  if (!row.branch?.startsWith('refs/heads/') || !row.head || !index
    || path.dirname(admin) !== path.join(common, 'worktrees')) return null
  try {
    const pointer = (await readOwnerFile(path.join(row.path, '.git'), 4096)).bytes
    const symbolic = (await readOwnerFile(path.join(admin, 'HEAD'), 4096)).bytes
    if (symbolic.toString('utf8') !== 'ref: ' + row.branch + '\n') return null
    const directories = await Promise.all([row.path, common, admin].map(dir => directoryIdentity(dir, true)))
    return createHash('sha256').update(JSON.stringify([
      'worktree-revalidation-v1', row.path, row.head, row.branch, base, common, admin, directories,
      pointer.toString('base64'), createHash('sha256').update(index).digest('hex'),
    ])).digest('hex')
  } catch { return null }
}

async function checkInactiveWorktree(target: string, common: string, admin: string, branch: string) {
  await trustedDirectoryPath(target)
  await trustedDirectoryPath(admin)
  const blocked = [
    ...['locked', 'config.worktree', 'index.lock', 'HEAD.lock', 'MERGE_HEAD', 'CHERRY_PICK_HEAD',
      'REVERT_HEAD', 'REBASE_HEAD', 'BISECT_START', 'rebase-apply', 'rebase-merge', 'sequencer']
      .map(name => path.join(admin, name)),
    path.join(common, 'config.lock'), path.join(common, 'packed-refs.lock'),
    path.resolve(common, branch + '.lock'),
  ]
  for (const file of blocked) {
    if (await pathExists(file)) throw new Error('worktree has an in-progress Git operation or unsupported metadata')
  }
}

const SAFE_REMOVE_CONFIG = new Set([
  'core.repositoryformatversion', 'core.filemode', 'core.bare', 'core.logallrefupdates',
  'core.ignorecase', 'core.precomposeunicode', 'extensions.objectformat', 'user.name', 'user.email',
])

async function checkRemovalConfig(scratch: string, common: string) {
  const config = await readOwnerFile(path.join(common, 'config'), MAX_OUTPUT_BYTES)
  const snapshot = path.join(scratch, 'config')
  await fs.writeFile(snapshot, config.bytes, { flag: 'wx', mode: 0o400 })
  const contents = await readWorktreeGit(scratch, scratch, ['config', '--file', snapshot, '--no-includes', '--null', '--list'])
  for (const item of contents.split('\0').filter(Boolean)) {
    const key = item.split('\n', 1)[0]!
    if (!SAFE_REMOVE_CONFIG.has(key) && !/^(?:remote\..+\.(?:url|fetch)|branch\..+\.(?:remote|merge))$/u.test(key)) {
      throw new Error('repository Git configuration is unsupported for worktree removal')
    }
  }
  return config
}

async function createRemovalView(scratch: string, common: string, config: Buffer): Promise<string> {
  // Git and its internal status subprocess read only the vetted config.
  // Keep the real worktree registration and object/ref storage in this view.
  const view = path.join(scratch, 'git-common-view')
  await fs.mkdir(view, { mode: 0o700 })
  await fs.writeFile(path.join(view, 'config'), config, { flag: 'wx', mode: 0o400 })
  for (const name of ['objects', 'refs', 'packed-refs', 'info', 'shallow', 'worktrees']) {
    const live = path.join(common, name)
    if (await pathExists(live)) await fs.symlink(live, path.join(view, name))
  }
  return view
}

async function trustedDirectoryPath(directory: string, protectsOwnedChild = false): Promise<string> {
  const uid = process.getuid?.()
  if (uid === undefined || !path.isAbsolute(directory) || path.normalize(directory) !== directory) {
    throw new Error('untrusted worktree path')
  }
  let leafIdentity = ''
  for (let current = directory;; current = path.dirname(current)) {
    const stat = await fs.lstat(current, { bigint: true })
    const leaf = current === directory && !protectsOwnedChild
    const writable = (stat.mode & 0o022n) !== 0n
    // A trusted sticky-directory owner and trusted child owner prevent
    // unrelated users from substituting the child entry.
    if (!stat.isDirectory() || (stat.uid !== BigInt(uid) && (leaf || stat.uid !== 0n))
      || (writable && (leaf || (stat.mode & 0o1000n) === 0n))) {
      throw new Error('untrusted worktree path ownership or permissions')
    }
    if (current === directory) leafIdentity = `${stat.dev}:${stat.ino}`
    if (path.dirname(current) === current) return leafIdentity
  }
}

function fileIdentity(stat: BigIntStats): string {
  return [stat.dev, stat.ino, stat.mode, stat.uid, stat.nlink, stat.size, stat.mtimeNs, stat.ctimeNs].join(':')
}

async function readOwnerFile(file: string, maximumBytes: number): Promise<{ bytes: Buffer; identity: string }> {
  await trustedDirectoryPath(path.dirname(file), true)
  const stat = await fs.lstat(file, { bigint: true })
  if (!stat.isFile() || !ownerControlled(stat) || stat.nlink !== 1n) {
    throw new Error('worktree audit and Git metadata require owner-controlled regular files without aliases')
  }
  const identity = fileIdentity(stat)
  const bytes = await readBounded(file, maximumBytes, identity)
  if (!bytes || fileIdentity(await fs.lstat(file, { bigint: true })) !== identity) {
    throw new Error('worktree audit or Git metadata changed during read')
  }
  return { bytes, identity }
}

async function checkDarwinAcl(scratch: string, files: string[]) {
  if (process.platform !== 'darwin') return
  // POSIX mode bits do not report all macOS ACL grants.
  const paths = new Set<string>()
  for (const file of files) {
    for (let current = file;; current = path.dirname(current)) {
      paths.add(current)
      if (path.dirname(current) === current) break
    }
  }
  await checkDarwinAclPaths(scratch, paths)
}

async function checkDarwinAclPaths(scratch: string, files: Iterable<string> | AsyncIterable<string>) {
  const signal = AbortSignal.timeout(30_000)
  let batch: string[] = []
  let bytes = 0
  async function flush() {
    if (!batch.length) return
    const output = await runVerificationProcess('/bin/ls', ['-l', '-d', '-e', '-b', '-P', '--', ...batch], {
      cwd: scratch, env: { PATH: '/usr/bin:/bin', LC_ALL: 'C' },
      timeoutMs: 5_000, maxOutputBytes: MAX_OUTPUT_BYTES, signal,
    })
    if (output.kind !== 'exit' || output.code !== 0 || !restrictiveAclListing(decoder.decode(output.stdout), batch.length)) {
      throw new Error('worktree removal could not verify restrictive filesystem ACLs')
    }
    batch = []
    bytes = 0
  }
  for await (const file of files) {
    signal.throwIfAborted()
    if (process.platform !== 'darwin') continue
    const entryBytes = Buffer.byteLength(file) + 1
    if (entryBytes > 32 * 1024) throw new Error('worktree ACL inspection path exceeded its limit')
    if (batch.length === 128 || bytes + entryBytes > 32 * 1024) await flush()
    batch.push(file)
    bytes += entryBytes
  }
  await flush()
}

function restrictiveAclListing(output: string, expectedEntries: number): boolean {
  let entries = 0
  for (const line of output.split('\n')) {
    if (!line) continue
    if (/^[d-][rwxstST-]{9}[+@ ]\s/u.test(line)) entries++
    else if (!/^\s+\d+: .*\bdeny\s/u.test(line) || /\ballow\s/u.test(line)) return false
  }
  return entries === expectedEntries
}

async function checkRemovalTrees(scratch: string, target: string, admin: string) {
  const roots = [target, admin]
  if (process.platform === 'linux') {
    const mounts = await fs.open('/proc/self/mountinfo', constants.O_RDONLY)
    try {
      const bytes: Buffer[] = []
      let size = 0
      for await (const chunk of mounts.createReadStream({ autoClose: false })) {
        size += chunk.length
        if (size > MAX_INDEX_BYTES) throw new Error('mount information exceeded its worktree removal limit')
        bytes.push(chunk)
      }
      for (const line of Buffer.concat(bytes).toString('utf8').split('\n').filter(Boolean)) {
        const mount = line.split(' ')[4]?.replace(/\\([0-7]{3})/gu, (_match, value: string) => String.fromCharCode(parseInt(value, 8)))
        if (!mount || !path.isAbsolute(mount) || roots.some(root => containsPath(root, mount))) {
          throw new Error('worktree removal cannot cross mounted filesystems')
        }
      }
    } finally {
      await mounts.close()
    }
  }

  let entries = 0
  async function* visit(directory: string, device: bigint, depth: number): AsyncGenerator<string> {
    if (depth > MAX_REMOVAL_DEPTH) throw new Error('worktree removal tree exceeds its depth limit')
    for await (const entry of await fs.opendir(directory)) {
      if (++entries > MAX_REMOVAL_ENTRIES) throw new Error('worktree removal tree exceeds its entry limit')
      const item = path.join(directory, entry.name)
      const stat = await fs.lstat(item, { bigint: true })
      if (stat.dev !== device) throw new Error('worktree removal cannot cross mounted filesystems')
      if (stat.isSymbolicLink()) continue
      if (!ownerControlled(stat) || (!stat.isFile() && !stat.isDirectory())) {
        throw new Error('worktree removal tree contains a non-private or special entry')
      }
      yield item
      if (stat.isDirectory()) yield* visit(item, device, depth + 1)
    }
  }
  async function* entriesToCheck() {
    for (const root of roots) {
      await trustedDirectoryPath(root)
      const stat = await fs.lstat(root, { bigint: true })
      if (stat.dev !== (await fs.lstat(path.dirname(root), { bigint: true })).dev) {
        throw new Error('worktree removal cannot cross mounted filesystems')
      }
      yield root
      yield* visit(root, stat.dev, 0)
    }
  }
  await checkDarwinAclPaths(scratch, entriesToCheck())
}

async function pathExists(file: string): Promise<boolean> {
  try {
    await fs.lstat(file)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
}

function runWorktreeGit(
  scratch: string, cwd: string, args: readonly string[],
  options: { objects?: string; index?: string; signal?: AbortSignal; timeoutMs?: number; commonView?: string } = {},
) {
  return runVerificationProcess(GIT, [...GIT_OPTIONS, ...args], {
    cwd, signal: options.signal, timeoutMs: options.timeoutMs ?? 5_000, maxOutputBytes: MAX_OUTPUT_BYTES,
    env: {
      PATH: '/usr/bin:/bin', HOME: scratch, XDG_CONFIG_HOME: scratch, TMPDIR: scratch, LC_ALL: 'C',
      GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0',
      GIT_NO_LAZY_FETCH: '1', GIT_ATTR_NOSYSTEM: '1',
      ...(options.objects && { GIT_OBJECT_DIRECTORY: options.objects }),
      ...(options.index && { GIT_INDEX_FILE: options.index }),
      ...(options.commonView && { GIT_COMMON_DIR: options.commonView }),
    },
  })
}

async function readGitAbsolutePath(scratch: string, cwd: string, option: string): Promise<string> {
  const value = (await readWorktreeGit(scratch, cwd, ['rev-parse', '--path-format=absolute', option])).replace(/\n$/u, '')
  if (!path.isAbsolute(value)) throw new Error('Git metadata path is not absolute')
  return value
}

async function readWorktreeGit(scratch: string, cwd: string, args: readonly string[]): Promise<string> {
  const result = await runWorktreeGit(scratch, cwd, args)
  if (result.kind !== 'exit' || result.code !== 0) throw new Error('bounded Git worktree read failed')
  return decoder.decode(result.stdout)
}

async function correlateRuneUsage(
  worktrees: WorktreeAuditRow[], selectedProfile: string, currentWorktree: (row: WorktreeAuditRow) => Promise<boolean>,
) {
  try {
    const profile = path.resolve(selectedProfile)
    const desktop = path.join(profile, 'desktop')
    const catalog = path.join(desktop, 'projects.json')
    const profileIdentity = await directoryIdentity(profile, true)
    const desktopIdentity = await directoryIdentity(desktop, true)
    const fileIdentity = await runeCatalogIdentity(catalog)
    const bytes = await readBounded(catalog, MAX_OUTPUT_BYTES)
    if (!bytes || await runeCatalogIdentity(catalog) !== fileIdentity) return
    const boundProjects = await readRuneProjects(JSON.parse(decoder.decode(bytes)))
    const matched: Array<{ row: WorktreeAuditRow; identity: string }> = []
    for (const row of worktrees) {
      if (row.prunable || row.bare) continue
      if (!boundProjects.some(project => containsPath(row.path, project.root))) continue
      try {
        matched.push({ row, identity: await directoryIdentity(row.path) })
      } catch { /* A missing or aliased worktree has no verified binding. */ }
    }
    if (!matched.length) return
    for (const project of boundProjects) {
      if (await directoryIdentity(project.root) !== project.identity) return
    }
    const verified = []
    for (const match of matched) {
      if (await directoryIdentity(match.row.path) !== match.identity) return
      if (await currentWorktree(match.row).catch(() => false)) verified.push(match.row)
    }

    // Rune publishes catalogs by rename. Check identity and bytes so a reader
    // cannot attribute an older copy to the current selected profile.
    if (await directoryIdentity(profile, true) !== profileIdentity
      || await directoryIdentity(desktop, true) !== desktopIdentity
      || await runeCatalogIdentity(catalog) !== fileIdentity) return
    const current = await readBounded(catalog, MAX_OUTPUT_BYTES)
    if (!current?.equals(bytes) || await runeCatalogIdentity(catalog) !== fileIdentity
      || await directoryIdentity(desktop, true) !== desktopIdentity
      || await directoryIdentity(profile, true) !== profileIdentity) return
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
    const identity = await directoryIdentity(root)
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

async function directoryIdentity(directory: string, requireOwner = false): Promise<string> {
  const stat = await fs.lstat(directory, { bigint: true })
  if (!stat.isDirectory() || (requireOwner && !ownerControlled(stat)) || await fs.realpath(directory) !== directory) {
    throw new Error('directory is missing, aliased, or lacks the required ownership')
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

async function readBounded(file: string, maximumBytes: number, expectedIdentity?: string): Promise<Buffer | undefined> {
  let handle
  try {
    handle = await fs.open(file, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
    throw error
  }
  try {
    const before = await handle.stat({ bigint: true })
    if (!before.isFile() || before.size > BigInt(maximumBytes)
      || (expectedIdentity !== undefined && fileIdentity(before) !== expectedIdentity)) {
      throw new Error('unsupported or changed Git audit metadata')
    }
    const bytes = Buffer.alloc(Number(before.size))
    let offset = 0
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset)
      if (!bytesRead) throw new Error('Git audit metadata changed')
      offset += bytesRead
    }
    const after = await handle.stat({ bigint: true })
    if (fileIdentity(before) !== fileIdentity(after)) {
      throw new Error('Git audit metadata changed')
    }
    return bytes
  } finally {
    await handle.close()
  }
}
