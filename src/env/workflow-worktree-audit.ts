import fs from 'node:fs/promises'
import { constants, existsSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { isWorkflowCommit, runVerificationProcess } from './workflow-verifier-host.ts'

const DARWIN_GIT = '/Library/Developer/CommandLineTools/usr/bin/git'
const GIT = process.platform === 'darwin' && existsSync(DARWIN_GIT) ? DARWIN_GIT : '/usr/bin/git'
const MAX_OUTPUT_BYTES = 512 * 1024
const MAX_INDEX_BYTES = 8 * 1024 * 1024
const MAX_WORKTREES = 64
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

const GIT_OPTIONS = [
  '--no-pager', '--no-optional-locks', '--no-replace-objects',
  '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false',
  '-c', 'core.untrackedCache=false', '-c', 'core.commitGraph=false',
  '-c', 'core.attributesFile=/dev/null', '-c', 'protocol.allow=never',
]

export async function auditLocalWorktrees(repository: string, baseInput: string) {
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

    const worktrees = []
    for (const [ordinal, record] of records.entries()) {
      const ancestry = await compare(record.head)
      worktrees.push({
        ...record, primary: ordinal === 0, ancestry,
        status: await inspect(record, ordinal),
        usage: 'unknown' as const,
        pullRequest: 'unknown' as const,
        eligibility: 'unknown' as const,
      })
      await fs.rm(path.join(scratch, `index-${ordinal}`), { force: true })
    }
    if (worktrees.every(item => item.ancestry === 'unrelated' || item.ancestry === 'unknown')) {
      throw new Error('the pinned base has no verified relationship to any registered worktree HEAD')
    }
    return { repository: records[0]!.path, commonGitDirectory: commonDir, base: { input: baseInput, commit: base }, worktrees }
  } finally {
    await fs.rm(scratch, { recursive: true, force: true })
  }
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
