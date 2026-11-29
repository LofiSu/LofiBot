import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { observeGithubShipping } from './workflow-shipping-github.ts'

const MAX_MANIFEST_BYTES = 128 * 1024
const MAX_PULL_REQUESTS = 64
const MAIN_REF = 'refs/heads/main'

interface BranchRevision {
  repository: string
  ref: string
  sha: string
}

interface RevisionEvidence {
  head: string
  base: string
  evidence: string[]
}

interface CheckResult extends RevisionEvidence {
  result: 'pass' | 'fail' | 'pending'
}

interface UserVerdict extends RevisionEvidence {
  verifier: string
  verdict: 'pass' | 'pass-with-notes' | 'fail'
}

interface PullRequest {
  number: number
  dependsOn: number | null
  state: 'open' | 'merged' | 'closed'
  draft: boolean
  author: string
  head: BranchRevision
  base: BranchRevision
  ci: CheckResult | null
  verification: UserVerdict | null
}

interface VerifiedPull {
  number: number
  head: string
  base: string
  author: string
  verifier: string
  verdict: Exclude<UserVerdict['verdict'], 'fail'>
  ciEvidence: string[]
  userEvidence: string[]
}

export function planShipping(value: unknown) {
  return classifyShipping(parseShippingManifest(value))
}

function parseShippingManifest(value: unknown) {
  const input = record(value, ['version', 'repository', 'target', 'pullRequests'], 'root')
  if (input.version !== 1) throw new Error('unsupported shipping manifest version')
  const repository = readRepository(input.repository)
  const target = record(input.target, ['ref', 'sha'], 'target')
  if (target.ref !== MAIN_REF) throw new Error('shipping target must be refs/heads/main')
  const main = { repository, ref: MAIN_REF, sha: readCommit(target.sha) }
  if (!Array.isArray(input.pullRequests) || input.pullRequests.length === 0 || input.pullRequests.length > MAX_PULL_REQUESTS) {
    throw new Error('shipping manifest requires between 1 and 64 ordered pull requests')
  }

  const pulls = input.pullRequests.map(value => readPullRequest(value, repository, main.sha.length))
  const numbers = new Set<number>()
  const headRefs = new Set<string>()
  const headCommits = new Set<string>()
  for (const pull of pulls) {
    if (numbers.has(pull.number) || headRefs.has(pull.head.ref) || headCommits.has(pull.head.sha)) {
      throw new Error('duplicate shipping pull request, head ref, or head commit')
    }
    numbers.add(pull.number)
    headRefs.add(pull.head.ref)
    headCommits.add(pull.head.sha)
  }

  return { repository, main, pulls }
}

function classifyShipping({ repository, main, pulls }: ReturnType<typeof parseShippingManifest>) {
  const merged = []
  const verifiedRun: VerifiedPull[] = []
  let blockedAt: { number: number; reason: string } | null = null
  let waiting: number[] = []
  for (const [index, pull] of pulls.entries()) {
    const previous = pulls[index - 1]
    const reason = checkOrder(pull, previous, main, verifiedRun.length > 0)
    const result = reason ? { reason } : pull.state === 'merged' ? undefined : verifyOpenPull(pull)
    if (result === undefined) merged.push(pull.number)
    else if ('reason' in result) {
      blockedAt = { number: pull.number, reason: result.reason }
      waiting = pulls.slice(index + 1).map(row => row.number)
      break
    } else verifiedRun.push(result)
  }

  const next = verifiedRun[0]
  return {
    scope: 'owner-manifest' as const,
    repository,
    target: { ref: main.ref, sha: main.sha },
    merged,
    verifiedRun,
    ceiling: verifiedRun.at(-1)?.number ?? null,
    nextCandidate: next ? { number: next.number, head: next.head, base: next.base } : null,
    blockedAt,
    waiting,
  }
}

function checkOrder(pull: PullRequest, previous: PullRequest | undefined, main: BranchRevision, hasOpenPrefix: boolean) {
  if (pull.dependsOn !== (previous?.number ?? null)) return 'wrong-dependency'
  if (pull.state === 'closed') return 'closed-without-merge'
  if (pull.draft) return 'draft'
  if (pull.state === 'merged') {
    if (hasOpenPrefix) return 'merged-out-of-order'
    if (pull.base.ref !== main.ref) return 'merged-outside-target'
    return
  }
  if (pull.head.sha === pull.base.sha) return 'identical-head-and-base'
  const expectedBase = hasOpenPrefix && previous ? previous.head : main
  if (pull.base.ref !== expectedBase.ref || pull.base.sha !== expectedBase.sha) return 'wrong-base'
}

function verifyOpenPull(pull: PullRequest): VerifiedPull | { reason: string } {
  const { ci, verification } = pull
  if (!ci) return { reason: 'missing-ci' }
  if (ci.head !== pull.head.sha || ci.base !== pull.base.sha) return { reason: 'stale-ci' }
  if (ci.result !== 'pass') return { reason: 'ci-not-passing' }
  if (!verification) return { reason: 'missing-user-verdict' }
  if (verification.verifier.toLowerCase() === pull.author.toLowerCase()) return { reason: 'author-verdict' }
  if (verification.head !== pull.head.sha || verification.base !== pull.base.sha) return { reason: 'stale-user-verdict' }
  if (verification.verdict === 'fail') return { reason: 'user-verdict-failed' }
  if (verification.evidence.every(id => ci.evidence.includes(id))) return { reason: 'missing-distinct-user-evidence' }
  return {
    number: pull.number, head: pull.head.sha, base: pull.base.sha,
    author: pull.author, verifier: verification.verifier, verdict: verification.verdict,
    ciEvidence: ci.evidence, userEvidence: verification.evidence,
  }
}

function readPullRequest(value: unknown, repository: string, oidLength: number): PullRequest {
  const pull = record(value, ['number', 'dependsOn', 'state', 'draft', 'author', 'head', 'base', 'ci', 'verification'], 'pull request')
  if (!positiveInteger(pull.number) || (pull.dependsOn !== null && !positiveInteger(pull.dependsOn))
    || (pull.state !== 'open' && pull.state !== 'merged' && pull.state !== 'closed') || typeof pull.draft !== 'boolean') {
    throw new Error('invalid shipping pull request metadata')
  }
  const head = readRevision(pull.head, repository, oidLength)
  const base = readRevision(pull.base, repository, oidLength)
  if (head.ref === MAIN_REF || head.ref === base.ref) throw new Error('shipping pull request has an invalid head ref')
  return {
    number: pull.number, dependsOn: pull.dependsOn, state: pull.state, draft: pull.draft, author: readIdentity(pull.author),
    head, base, ci: readCi(pull.ci, oidLength), verification: readUserVerdict(pull.verification, oidLength),
  }
}

function readRevision(value: unknown, repository: string, oidLength: number): BranchRevision {
  const ref = record(value, ['repository', 'ref', 'sha'], 'branch revision')
  if (readRepository(ref.repository).toLowerCase() !== repository.toLowerCase()) {
    throw new Error('shipping branch revision must belong to the declared repository')
  }
  const name = ref.ref
  if (typeof name !== 'string' || !name.startsWith('refs/heads/') || Buffer.byteLength(name) > 256
    || name.endsWith('.') || name.includes('..') || name.includes('@{')
    || /[\u0000-\u0020\u007f~^:?*\[\\]/u.test(name)
    || name.split('/').some(part => !part || part.startsWith('.') || part.endsWith('.lock'))) {
    throw new Error('invalid shipping branch ref')
  }
  return { repository, ref: name, sha: readCommit(ref.sha, oidLength) }
}

function readCi(value: unknown, oidLength: number): CheckResult | null {
  if (value === undefined || value === null) return null
  const ci = record(value, ['result', 'head', 'base', 'evidence'], 'CI')
  if (ci.result !== 'pass' && ci.result !== 'fail' && ci.result !== 'pending') throw new Error('invalid shipping CI result')
  return { ...readEvidence(ci, oidLength), result: ci.result }
}

function readUserVerdict(value: unknown, oidLength: number): UserVerdict | null {
  if (value === undefined || value === null) return null
  const verify = record(value, ['kind', 'verifier', 'verdict', 'head', 'base', 'evidence', 'notes'], 'user-path verdict')
  if (verify.kind !== 'actual-user-path'
    || (verify.verdict !== 'pass' && verify.verdict !== 'pass-with-notes' && verify.verdict !== 'fail')) {
    throw new Error('invalid shipping user-path verdict')
  }
  if ((verify.notes !== undefined || verify.verdict === 'pass-with-notes')
    && (typeof verify.notes !== 'string' || !verify.notes.trim() || Buffer.byteLength(verify.notes) > 1024)) {
    throw new Error('shipping verdict notes must be nonempty and bounded')
  }
  return { ...readEvidence(verify, oidLength), verifier: readIdentity(verify.verifier), verdict: verify.verdict }
}

function readEvidence(value: Record<string, unknown>, oidLength: number): RevisionEvidence {
  const ids = value.evidence
  if (!Array.isArray(ids) || ids.length === 0 || ids.length > 8
    || !ids.every(id => typeof id === 'string' && id.trim() === id && /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/u.test(id))
    || new Set(ids).size !== ids.length) {
    throw new Error('shipping evidence requires bounded unique identifiers')
  }
  return { head: readCommit(value.head, oidLength), base: readCommit(value.base, oidLength), evidence: [...ids] }
}

function readCommit(value: unknown, oidLength?: number): string {
  if (typeof value !== 'string' || (value.length !== 40 && value.length !== 64)
    || (oidLength !== undefined && value.length !== oidLength) || value.trim() !== value
    || !/^[a-f0-9]+$/u.test(value) || /^0+$/u.test(value)) {
    throw new Error('shipping evidence requires a full Git commit ID')
  }
  return value
}

function readRepository(value: unknown): string {
  if (typeof value !== 'string' || value.trim() !== value
    || !/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?\/[A-Za-z0-9_.-]{1,100}$/u.test(value)
    || value.endsWith('/.') || value.endsWith('/..')) throw new Error('shipping repository must be owner/name')
  return value
}

function readIdentity(value: unknown): string {
  if (typeof value !== 'string' || value.trim() !== value
    || !/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?(?:\[bot\])?$/u.test(value)) {
    throw new Error('invalid shipping author or verifier identity')
  }
  return value
}

function positiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

function record(value: unknown, keys: string[], field: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => !keys.includes(key))) {
    throw new Error('invalid shipping manifest ' + field)
  }
  return value as Record<string, unknown>
}

export function readShippingPlan(file: string) {
  return classifyShipping(readShippingManifest(file))
}

export async function readGithubShippingPlan(file: string) {
  const manifest = readShippingManifest(file)
  const plan = classifyShipping(manifest)
  if (!plan.nextCandidate) return { ...plan, github: { status: 'not-needed' as const } }
  const count = plan.merged.length + plan.verifiedRun.length
  const github = await observeGithubShipping(manifest.repository, manifest.main, manifest.pulls.slice(0, count))
  return { ...plan, nextCandidate: github.status === 'confirmed' ? plan.nextCandidate : null, github }
}

function readShippingManifest(file: string) {
  const filename = path.resolve(file)
  const uid = process.getuid?.()
  if (uid === undefined) throw new Error('shipping manifest requires verifiable owner-controlled ancestry')
  const owner = BigInt(uid)
  const directories = manifestDirectories(filename)
  const ancestry = trustedManifestAncestry(directories, owner)
  assertRestrictiveMacAcls(directories)
  const fd = fs.openSync(filename, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | fs.constants.O_NOFOLLOW)
  try {
    const start = fs.fstatSync(fd, { bigint: true })
    if (!start.isFile() || start.nlink !== 1n || (start.mode & 0o022n) !== 0n
      || start.uid !== owner || start.size < 1n || start.size > BigInt(MAX_MANIFEST_BYTES)) {
      throw new Error('shipping manifest requires an owner-controlled regular file up to 128 KiB')
    }
    const bytes = Buffer.alloc(Number(start.size))
    for (let offset = 0; offset < bytes.length;) {
      const count = fs.readSync(fd, bytes, offset, bytes.length - offset, null)
      if (!count) throw new Error('shipping manifest changed while reading')
      offset += count
    }
    assertRestrictiveMacAcls([...directories, filename])
    if (trustedManifestAncestry(directories, owner).some((stat, index) => stat !== ancestry[index])) {
      throw new Error('shipping manifest directory changed while reading')
    }
    if (fs.readSync(fd, Buffer.alloc(1), 0, 1, null) !== 0
      || identity(start) !== identity(fs.fstatSync(fd, { bigint: true }))
      || identity(start) !== identity(fs.lstatSync(filename, { bigint: true }))) {
      throw new Error('shipping manifest changed while reading')
    }
    let value: unknown
    try {
      value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
    } catch {
      throw new Error('shipping manifest is not valid UTF-8 JSON')
    }
    return parseShippingManifest(value)
  } finally {
    fs.closeSync(fd)
  }
}

function manifestDirectories(filename: string): string[] {
  const directories = []
  let pathBytes = Buffer.byteLength(filename) + 1
  for (let directory = path.dirname(filename);; directory = path.dirname(directory)) {
    directories.push(directory)
    pathBytes += Buffer.byteLength(directory) + 1
    if (directories.length > 64 || pathBytes > 32 * 1024) throw new Error('shipping manifest path exceeds its bounds')
    if (path.dirname(directory) === directory) return directories.reverse()
  }
}

function trustedManifestAncestry(directories: string[], owner: bigint): string[] {
  const systemTempDirectories = process.platform === 'darwin' ? ['/private/tmp', '/private/var/tmp'] : ['/tmp', '/var/tmp']
  const identities = directories.map(directory => {
    const stat = fs.lstatSync(directory, { bigint: true })
    const stickySystemTemp = stat.uid === 0n && systemTempDirectories.includes(directory) && (stat.mode & 0o1000n) !== 0n
    if (!stat.isDirectory() || (stat.uid !== 0n && stat.uid !== owner)
      || ((stat.mode & 0o022n) !== 0n && !stickySystemTemp)) {
      throw new Error('shipping manifest requires trusted directory ancestry')
    }
    return [stat.dev, stat.ino, stat.mode, stat.uid].join(':')
  })
  const parent = directories[directories.length - 1]!
  if (fs.realpathSync(parent) !== parent) throw new Error('shipping manifest requires trusted directory ancestry')
  return identities
}

function assertRestrictiveMacAcls(files: string[]) {
  if (process.platform !== 'darwin') return
  // Physical listings expose extended grants that POSIX mode bits can omit.
  try {
    const listing = execFileSync('/bin/ls', ['-l', '-d', '-e', '-b', '-P', '--', ...files], {
      env: { PATH: '/usr/bin:/bin', LC_ALL: 'C' }, stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 5_000, killSignal: 'SIGKILL', maxBuffer: 64 * 1024,
    })
    if (restrictiveAclListing(new TextDecoder('utf-8', { fatal: true }).decode(listing), files.length)) return
  } catch { /* An unavailable or malformed listing cannot establish trust. */ }
  throw new Error('shipping manifest path requires restrictive filesystem ACLs')
}

function restrictiveAclListing(listing: string, expected: number): boolean {
  let listed = 0
  let missingAcl = false
  for (const line of listing.trimEnd().split('\n')) {
    if (/^[d-][rwxstST-]{9}[+@ ]\s/u.test(line)) {
      if (missingAcl) return false
      listed++
      missingAcl = line[10] === '+'
    } else if (listed && /^\s+\d+: .*\bdeny\s/u.test(line) && !/\ballow\s/u.test(line)) {
      missingAcl = false
    } else return false
  }
  return listed === expected && !missingAcl
}

function identity(stat: fs.BigIntStats): string {
  return [stat.dev, stat.ino, stat.size, stat.mode, stat.uid, stat.nlink, stat.mtimeNs, stat.ctimeNs].join(':')
}
