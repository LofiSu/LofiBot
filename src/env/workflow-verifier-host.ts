import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { VerificationEvidence } from '../core/workflow-evidence.ts'
import { wrapSandboxCommand } from './seccomp.ts'
import { createWorkflowVerifier } from './workflow-verifier.ts'

interface LocalWorkflowVerifierOptions {
  repository: string
  source: string
  argv: readonly string[]
  /** Owner-supplied version of the installed tools and dependencies. */
  environmentRevision: string
  timeoutMs?: number
  candidateTransfer?: {
    baseline: string
    resolve(commit: string, signal?: AbortSignal): Promise<Buffer | undefined>
  }
}

type Outcome = VerificationEvidence['outcome']

const GIT_TIMEOUT_MS = 30_000
const MAX_OUTPUT_BYTES = 256 * 1024
const MAX_TOOL_BYTES = 512n * 1024n * 1024n
// The macOS /usr/bin/git shim needs xcode-select's host state, which the
// strict sandbox does not expose. Pin the installed toolchain executable.
const SYSTEM_GIT = '/usr/bin/git'
const DARWIN_GIT = '/Library/Developer/CommandLineTools/usr/bin/git'
const GIT = process.platform === 'darwin' && fs.existsSync(DARWIN_GIT) ? DARWIN_GIT : SYSTEM_GIT
export const MAX_WORKFLOW_BUNDLE_BYTES = 32 * 1024 * 1024

// Only this process writes the private status pipe. Tool output is drained
// separately, so a wrapper error or a tool's stdout cannot impersonate an exit.
const OBSERVER = `
const { spawn } = require('node:child_process')
const [binary, ...args] = process.argv.slice(1)
const command = spawn(binary, args, { stdio: ['ignore', 'pipe', 'pipe'] })
let bytes = 0
let excessive = false
function count(chunk) {
  bytes += chunk.length
  if (bytes > ${MAX_OUTPUT_BYTES} && !excessive) {
    excessive = true
    command.kill('SIGKILL')
  }
}
command.stdout.on('data', count)
command.stderr.on('data', count)
command.on('error', () => process.exitCode = 1)
command.on('close', (code, signal) => {
  const outcome = excessive || process.exitCode ? { kind: 'execution-error' }
    : signal ? { kind: 'signal' } : { kind: 'exit', code }
  process.stdout.write(JSON.stringify(outcome))
})
`

export function createLocalWorkflowVerifier(options: LocalWorkflowVerifierOptions) {
  const { repository, argv, environmentRevision } = options
  const candidateTransfer = options.candidateTransfer && { ...options.candidateTransfer }
  const executable = argv[0]
  const timeoutMs = options.timeoutMs ?? 30_000
  if (!executable || !path.isAbsolute(executable) || argv.some(arg => arg.includes('\0'))) {
    throw new Error('verification command requires an absolute executable path and valid arguments')
  }
  if (!path.isAbsolute(options.source) || !environmentRevision.trim()) {
    throw new Error('verification requires an absolute source path and environment revision')
  }
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 600_000) {
    throw new Error('verification timeout must be between 1 and 600000 milliseconds')
  }

  if (candidateTransfer && !isWorkflowCommit(candidateTransfer.baseline)) {
    throw new Error('candidate transfer requires a full baseline commit ID')
  }

  const platform = process.platform
  if (platform !== 'darwin' && platform !== 'linux') {
    throw new Error('local verification requires a supported filesystem sandbox')
  }
  const wrapper = platform === 'darwin' ? '/usr/bin/sandbox-exec' : '/usr/bin/bwrap'
  const { source } = options
  const node = fs.realpathSync(process.execPath)
  const readEnvironment = () => {
    const canonicalSource = fs.realpathSync(source)
    const sourceStat = fs.statSync(canonicalSource, { bigint: true })
    if (!sourceStat.isDirectory()) throw new Error('verification source must be a directory')
    const fingerprint = createHash('sha256').update(JSON.stringify([
      'local-git-verifier-v2', environmentRevision, platform, process.arch, process.version,
      canonicalSource, String(sourceStat.dev), String(sourceStat.ino),
      ...[executable, process.execPath, wrapper, GIT].map(executableIdentity),
    ])).digest('hex')
    return { fingerprint, canonicalSource }
  }
  const { fingerprint: environmentFingerprint, canonicalSource } = readEnvironment()
  const assertEnvironment = () => {
    if (readEnvironment().fingerprint !== environmentFingerprint) throw new Error('verification environment changed')
  }

  const verifier = createWorkflowVerifier({
    repository,
    command: { argv, environmentFingerprint },
    async open(commit, signal) {
      signal?.throwIfAborted()
      assertEnvironment()
      // Linux strict mode mounts a fresh /tmp. Bind these sibling paths under
      // /var/tmp so the checkout bind cannot be masked by that mount.
      const tempRoot = platform === 'linux' ? '/var/tmp' : os.tmpdir()
      const root = fs.mkdtempSync(path.join(fs.realpathSync(tempRoot), 'lofibot-workflow-'))
      const checkout = path.join(root, 'checkout')
      const scratch = path.join(root, 'scratch')
      const dispose = async () => fs.promises.rm(root, { recursive: true, force: true })
      try {
        fs.mkdirSync(scratch, { mode: 0o700 })
        const env = privateEnvironment(scratch)
        const git = async (cwd: string, ...args: string[]) =>
          (await runWorkflowGit(args, { cwd, scratch, signal })).toString('utf8').trim()

        await git(root, 'clone', '--no-local', '--no-checkout', '--template=', '--', canonicalSource, checkout)
        if (candidateTransfer && commit !== candidateTransfer.baseline) {
          const bundle = await candidateTransfer.resolve(commit, signal)
          if (!bundle) throw new Error('authorized candidate bundle is unavailable')
          await applyWorkflowCandidateBundle({
            checkout, scratch, baseline: candidateTransfer.baseline, commit, bundle, signal,
          })
        }
        await git(checkout, 'checkout', '--detach', commit)
        return {
          async inspect() {
            const head = await git(checkout, 'rev-parse', '--verify', 'HEAD^{commit}')
            const status = await git(checkout, 'status', '--porcelain', '--untracked-files=all', '--ignored=matching')
            assertEnvironment()
            return { commit: head, clean: status === '' }
          },
          async run(command) {
            assertEnvironment()
            const { argv: wrapped } = wrapSandboxCommand([node, '-e', OBSERVER, '--', ...command], {
              enabled: true, readIsolation: true, allowNetwork: false,
              writableRoots: [scratch],
              readRoots: platform === 'linux' ? [checkout, path.dirname(node)] : [checkout],
            }, { platform, execPath: node, available: () => fs.existsSync(wrapper) })
            const wrapperArgs = wrapped.slice(1)
            if (platform === 'linux') wrapperArgs.unshift('--die-with-parent')
            const result = await runVerificationProcess(wrapper, wrapperArgs, {
              cwd: checkout, env, timeoutMs, maxOutputBytes: 256, signal,
            })
            const outcome: Outcome = result.kind === 'timeout'
              ? { kind: 'timeout' }
              : result.kind === 'exit' && result.code === 0
                ? readOutcome(result.stdout.toString('utf8'))
                : { kind: 'execution-error' }
            assertEnvironment()
            return { environmentFingerprint, outcome }
          },
          dispose,
        }
      } catch {
        await dispose()
        signal?.throwIfAborted()
        throw new Error('could not prepare the verification checkout for the requested commit')
      }
    },
  })
  return { id: 'local-git-verifier', ...verifier }
}

function statIdentity(stat: fs.BigIntStats): string {
  return [stat.dev, stat.ino, stat.mode, stat.size, stat.mtimeNs, stat.ctimeNs].map(String).join(':')
}

export function executableIdentity(file: string): string {
  const canonical = resolveExecutable(file)
  if (canonical === undefined) return JSON.stringify([file, 'missing'])
  const stat = fs.statSync(canonical, { bigint: true })
  if (!stat.isFile() || stat.size > MAX_TOOL_BYTES) {
    throw new Error('verification tool must be a bounded regular file')
  }
  const identity = JSON.stringify([canonical, statIdentity(stat)])

  const fd = fs.openSync(canonical, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | fs.constants.O_NOFOLLOW)
  try {
    if (statIdentity(fs.fstatSync(fd, { bigint: true })) !== statIdentity(stat)) {
      throw new Error('verification tool identity changed')
    }
    const hash = createHash('sha256')
    const buffer = Buffer.allocUnsafe(64 * 1024)
    let remaining = Number(stat.size)
    while (remaining > 0) {
      const read = fs.readSync(fd, buffer, 0, Math.min(remaining, buffer.length), null)
      if (!read) throw new Error('verification tool identity changed')
      hash.update(buffer.subarray(0, read))
      remaining -= read
    }
    if (statIdentity(fs.fstatSync(fd, { bigint: true })) !== statIdentity(stat)) {
      throw new Error('verification tool identity changed')
    }
    return JSON.stringify([identity, hash.digest('hex')])
  } finally {
    fs.closeSync(fd)
  }
}

function resolveExecutable(file: string): string | undefined {
  try {
    return fs.realpathSync(file)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    return undefined
  }
}

function privateEnvironment(scratch: string): NodeJS.ProcessEnv {
  return {
    PATH: '/usr/bin:/bin',
    HOME: scratch,
    XDG_CONFIG_HOME: scratch,
    TMPDIR: scratch,
    LC_ALL: 'C',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_TERMINAL_PROMPT: '0',
    GIT_OPTIONAL_LOCKS: '0',
    GIT_NO_REPLACE_OBJECTS: '1',
    GIT_NO_LAZY_FETCH: '1',
  }
}

export function isWorkflowCommit(value: string): boolean {
  return /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(value)
}

export async function runWorkflowGit(
  args: readonly string[],
  options: {
    cwd: string; scratch: string; signal?: AbortSignal; maxOutputBytes?: number
    readOnlyObjects?: string
  },
): Promise<Buffer> {
  const { cwd, scratch, signal, maxOutputBytes = MAX_OUTPUT_BYTES, readOnlyObjects } = options
  const gitArgs = [
    '-c', 'core.hooksPath=/dev/null',
    '-c', 'core.fsmonitor=false',
    '-c', 'core.commitGraph=false',
    '-c', 'uploadpack.packObjectsHook=',
    '-c', 'protocol.allow=never',
    '-c', 'protocol.file.allow=always',
    ...args,
  ]
  const env = privateEnvironment(scratch)
  const processOptions = { cwd, env, signal, timeoutMs: GIT_TIMEOUT_MS, maxOutputBytes }
  let result: VerificationProcessResult
  if (readOnlyObjects) {
    env.GIT_OBJECT_DIRECTORY = readOnlyObjects
    result = await runWorkflowSandboxProcess([GIT, ...gitArgs], processOptions, scratch, readOnlyObjects)
  } else {
    result = await runVerificationProcess(GIT, gitArgs, processOptions)
  }
  if (result.kind !== 'exit' || result.code !== 0) throw new Error('verification Git step failed')
  return result.stdout
}

/** Read only the selected Git metadata, without invoking Git in the implementation checkout. */
export async function readWorkflowGitMetadata(
  file: string, options: { gitDirectory: string; scratch: string; signal?: AbortSignal },
): Promise<string | undefined> {
  const { gitDirectory, scratch, signal } = options
  const result = await runWorkflowSandboxProcess(['/bin/cat', file], {
    cwd: scratch, env: privateEnvironment(scratch), signal, timeoutMs: GIT_TIMEOUT_MS, maxOutputBytes: MAX_OUTPUT_BYTES,
  }, scratch, gitDirectory)
  return result.kind === 'exit' && result.code === 0 ? result.stdout.toString('utf8').trim() : undefined
}

function runWorkflowSandboxProcess(
  command: readonly string[], options: VerificationProcessOptions, scratch: string, readRoot: string,
): Promise<VerificationProcessResult> {
  const platform = process.platform
  if (platform !== 'darwin' && platform !== 'linux') throw new Error('candidate export requires a local filesystem sandbox')
  const wrapper = platform === 'darwin' ? '/usr/bin/sandbox-exec' : '/usr/bin/bwrap'
  const { argv } = wrapSandboxCommand(command, {
    enabled: true, readIsolation: true, allowNetwork: false, writableRoots: [scratch],
    readRoots: platform === 'darwin' ? [readRoot] : [],
  }, { platform, available: () => fs.existsSync(wrapper) })
  const args = argv.slice(1)
  if (platform === 'linux') {
    const separator = args.indexOf('--')
    // Mount after the isolated /tmp so checkout roots under /tmp remain visible.
    args.splice(separator, 0, '--ro-bind', readRoot, readRoot)
    args.unshift('--die-with-parent')
  }
  return runVerificationProcess(wrapper, args, options)
}

export async function applyWorkflowCandidateBundle(input: {
  checkout: string
  scratch: string
  baseline: string
  commit: string
  bundle: Buffer
  signal?: AbortSignal
}): Promise<void> {
  const { checkout, scratch, baseline, commit, signal, bundle } = input
  if (!isWorkflowCommit(baseline) || !isWorkflowCommit(commit) || baseline === commit
    || bundle.length === 0 || bundle.length > MAX_WORKFLOW_BUNDLE_BYTES) {
    throw new Error('invalid candidate bundle or commit binding')
  }
  const file = path.join(scratch, 'candidate.bundle')
  await fs.promises.writeFile(file, bundle, { flag: 'wx', mode: 0o600, signal })
  const git = (...args: string[]) => runWorkflowGit(args, { cwd: checkout, scratch, signal })
  try {
    await git('cat-file', '-e', `${baseline}^{commit}`)
    const heads = (await git('bundle', 'list-heads', file)).toString('utf8').trim()
    if (heads !== `${commit} HEAD`) throw new Error('candidate bundle head does not match the requested commit')
    await git('bundle', 'unbundle', file)
    try {
      await git('merge-base', '--is-ancestor', baseline, commit)
    } catch {
      signal?.throwIfAborted()
      throw new Error('candidate must be a descendant of the configured baseline')
    }
  } finally {
    await fs.promises.rm(file, { force: true })
  }
}

interface VerificationProcessOptions {
  cwd: string
  env: NodeJS.ProcessEnv
  timeoutMs: number
  maxOutputBytes: number
  signal?: AbortSignal
}

type VerificationProcessResult =
  | { kind: 'exit'; code: number; stdout: Buffer }
  | { kind: 'timeout' | 'execution-error' }

/** Bound output and stop the group before signaling completion to the checkout owner. */
export async function runVerificationProcess(
  executable: string, args: readonly string[], options: VerificationProcessOptions,
): Promise<VerificationProcessResult> {
  const { cwd, env, timeoutMs, maxOutputBytes, signal } = options
  signal?.throwIfAborted()
  return new Promise((resolve, reject) => {
    const child = spawn(executable, args, { cwd, env, detached: true, stdio: ['ignore', 'pipe', 'ignore'] })
    const output: Buffer[] = []
    let bytes = 0
    let forced: 'timeout' | 'execution-error' | undefined
    const terminate = () => {
      if (!child.pid) return
      try {
        process.kill(-child.pid, 'SIGKILL')
      } catch {
        child.kill('SIGKILL')
      }
    }
    const stop = (kind: 'timeout' | 'execution-error') => {
      forced ??= kind
      terminate()
      child.stdout.destroy()
    }
    const abort = () => stop('execution-error')
    const timer = setTimeout(() => stop('timeout'), timeoutMs)
    child.stdout.on('data', (chunk: Buffer) => {
      bytes += chunk.length
      if (bytes > maxOutputBytes) stop('execution-error')
      else output.push(chunk)
    })
    child.on('error', () => stop('execution-error'))
    child.on('close', code => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', abort)
      terminate()
      // The close event means the process was reaped and our streams closed.
      // In particular, abort never rejects early while Git still owns files.
      if (signal?.aborted) reject(signal.reason)
      else if (forced) resolve({ kind: forced })
      else if (code === null) resolve({ kind: 'execution-error' })
      else resolve({ kind: 'exit', code, stdout: Buffer.concat(output, bytes) })
    })
    signal?.addEventListener('abort', abort, { once: true })
    if (signal?.aborted) abort()
  })
}

function readOutcome(raw: string): Outcome {
  try {
    const value = JSON.parse(raw)
    if (value?.kind === 'signal') return { kind: 'signal' }
    if (value?.kind === 'exit' && Number.isInteger(value.code) && value.code >= 0 && value.code <= 255) {
      return { kind: 'exit', code: value.code }
    }
  } catch { /* Invalid supervisor output cannot establish a command exit. */ }
  return { kind: 'execution-error' }
}
