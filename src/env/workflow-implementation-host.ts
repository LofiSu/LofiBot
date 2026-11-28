import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { WorkflowImplementationAdapter } from '../core/bug-fix-workflow.ts'
import { strictReadIsolationIncludesPath, wrapSandboxCommand, type SandboxPolicy } from './seccomp.ts'
import { executableIdentity, runVerificationProcess } from './workflow-verifier-host.ts'

interface LocalWorkflowImplementationOptions {
  source: string
  baseline: string
  argv: readonly string[]
  timeoutMs?: number
  /** Import the inspected Git object into owner-controlled artifact storage. */
  publish(input: { checkout: string; candidate: string }, signal?: AbortSignal): Promise<{ commit: string }>
}

const GIT = '/usr/bin/git'
const TOOL_TIMEOUT_MS = 30_000
const MAX_OUTPUT_BYTES = 256 * 1024
const COMMIT = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/
const GIT_OPTIONS = [
  '-c', 'core.hooksPath=/dev/null',
  '-c', 'core.fsmonitor=false',
  '-c', 'uploadpack.packObjectsHook=',
  '-c', 'protocol.allow=never',
  '-c', 'protocol.file.allow=always',
] as const

export function createLocalWorkflowImplementation(
  options: LocalWorkflowImplementationOptions,
): WorkflowImplementationAdapter {
  const { source, baseline, publish } = options
  const [configuredExecutable, ...configuredArgs] = options.argv
  const timeoutMs = options.timeoutMs ?? 180_000
  if (!configuredExecutable || !path.isAbsolute(configuredExecutable) || options.argv.some(arg => arg.includes('\0'))) {
    throw new Error('implementation requires an absolute executable and valid arguments')
  }
  if (!path.isAbsolute(source) || source.includes('\0') || !COMMIT.test(baseline)) {
    throw new Error('implementation requires an absolute source and full Git commit ID')
  }
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 600_000) {
    throw new Error('implementation timeout must be between 1 and 600000 milliseconds')
  }

  const platform = process.platform
  if (platform !== 'darwin' && platform !== 'linux') {
    throw new Error('local implementation requires a supported filesystem sandbox')
  }
  const wrapper = platform === 'darwin' ? '/usr/bin/sandbox-exec' : '/usr/bin/bwrap'
  const system = {
    platform,
    execPath: fs.realpathSync(process.execPath),
    available: () => fs.existsSync(wrapper),
  }
  const executable = fs.realpathSync(configuredExecutable)
  if (!fs.statSync(executable).isFile()) throw new Error('implementation executable must be a regular file')
  const canonicalSource = fs.realpathSync(source)
  const sourceStat = fs.statSync(canonicalSource, { bigint: true })
  if (!sourceStat.isDirectory()) throw new Error('implementation source must be a directory')
  const assertSource = () => {
    const current = fs.realpathSync(source)
    const stat = fs.statSync(current, { bigint: true })
    if (current !== canonicalSource || stat.dev !== sourceStat.dev || stat.ino !== sourceStat.ino) {
      throw new Error('implementation source changed')
    }
  }
  const fingerprint = () => createHash('sha256').update(JSON.stringify([
    'local-git-implementer-v1', platform, process.arch, process.version,
    [configuredExecutable, ...configuredArgs], timeoutMs,
    ...[configuredExecutable, wrapper, GIT].map(executableIdentity),
  ])).digest('hex')
  const authorizationFingerprint = fingerprint()
  function assertImplementation() {
    if (fingerprint() !== authorizationFingerprint) throw new Error('implementation tool identity changed')
  }
  const id = 'local-git-implementer'

  return {
    id,
    authorizationFingerprint,
    async implement(run, claim, signal, context) {
      signal.throwIfAborted()
      if (run.id !== claim.runId || run.ownerId !== claim.ownerId || run.ticketId !== context.ticketId
        || run.targetRevision !== baseline || claim.targetRevision !== baseline || claim.stepId !== 'implement'
        || claim.executor !== id) {
        throw new Error('implementation claim does not match the configured workflow scope')
      }
      const { task } = context
      if (!task.trim() || task.trimStart().startsWith('-') || task.includes('\0')) {
        throw new Error('implementation requires a valid task argument')
      }
      assertSource()
      assertImplementation()
      const developerDir = platform === 'darwin' ? await findDeveloperDirectory(signal) : undefined
      const policy: SandboxPolicy = {
        enabled: true,
        readIsolation: true,
        allowNetwork: false,
        readRoots: developerDir ? [executable, developerDir] : [executable],
      }
      if (strictReadIsolationIncludesPath(canonicalSource, policy, system)) {
        throw new Error('implementation source must be outside sandbox read roots')
      }
      // Linux strict mode mounts a new /tmp, so checkout and scratch need
      // sibling binds outside that mount.
      const base = fs.realpathSync(platform === 'linux' ? '/var/tmp' : os.tmpdir())
      const root = fs.mkdtempSync(path.join(base, 'lofibot-implementation-'))
      const checkout = path.join(root, 'checkout')
      const scratch = path.join(root, 'scratch')
      try {
        fs.mkdirSync(scratch, { mode: 0o700 })
        const env = privateEnvironment(scratch)
        if (developerDir) env.DEVELOPER_DIR = developerDir
        const runProcess = (binary: string, argv: readonly string[], cwd: string, budget: number) =>
          runVerificationProcess(binary, argv, { cwd, env, timeoutMs: budget, maxOutputBytes: MAX_OUTPUT_BYTES, signal })
        const sandbox = (argv: readonly string[], budget: number) => {
          const wrapped = wrapSandboxCommand(argv, { ...policy, writableRoots: [checkout, scratch] }, system).argv.slice(1)
          if (platform === 'linux') wrapped.unshift('--die-with-parent')
          return runProcess(wrapper, wrapped, checkout, budget)
        }
        const inspectGit = async (...argv: string[]) => {
          // The implementation can modify .git/config. Every Git command
          // after preparation runs in the same strict sandbox as the tool.
          const result = await sandbox([GIT, ...GIT_OPTIONS, '--git-dir=.git', '--work-tree=.', ...argv], TOOL_TIMEOUT_MS)
          if (result.kind !== 'exit' || result.code !== 0) throw new Error('implementation Git inspection failed')
          return result.stdout.toString('utf8').trim()
        }

        const clone = await runProcess(GIT, [
          ...GIT_OPTIONS, 'clone', '--no-local', '--no-checkout', '--template=', '--', canonicalSource, checkout,
        ], root, TOOL_TIMEOUT_MS)
        if (clone.kind !== 'exit' || clone.code !== 0) throw new Error('could not clone the implementation source')
        await inspectGit('checkout', '--detach', baseline)
        const describe = async () => {
          const metadata = fs.lstatSync(path.join(checkout, '.git'))
          if (!metadata.isDirectory() || metadata.isSymbolicLink()) throw new Error('implementation Git metadata was replaced')
          const commit = await inspectGit('rev-parse', '--verify', 'HEAD^{commit}')
          const status = await inspectGit('status', '--porcelain', '--untracked-files=all', '--ignored=matching', '--ignore-submodules=none')
          return { commit, clean: status === '' }
        }
        const before = await describe()
        if (!before.clean || before.commit !== baseline) throw new Error('implementation checkout differs from the clean baseline')
        assertImplementation()
        const result = await sandbox([executable, ...configuredArgs, task], timeoutMs)
        assertImplementation()
        if (result.kind !== 'exit' || result.code !== 0) throw new Error('implementation command did not complete successfully')

        const { commit: candidate, clean } = await describe()
        if (!clean || !COMMIT.test(candidate) || candidate === baseline) {
          throw new Error('implementation requires a clean checkout at a changed commit')
        }
        await inspectGit('merge-base', '--is-ancestor', baseline, candidate)
        assertSource()
        signal.throwIfAborted()
        const imported = await publish({ checkout, candidate }, signal)
        signal.throwIfAborted()
        if (imported.commit !== candidate) throw new Error('published implementation commit does not match the inspected candidate')
        return candidate
      } finally {
        await fs.promises.rm(root, { recursive: true, force: true })
      }
    },
  }
}

/** Resolve the selected Apple toolchain before the sandbox hides xcode-select's system link. */
async function findDeveloperDirectory(signal: AbortSignal): Promise<string> {
  const result = await runVerificationProcess('/usr/bin/xcode-select', ['-p'], {
    cwd: '/', env: { PATH: '/usr/bin:/bin', LC_ALL: 'C' }, timeoutMs: TOOL_TIMEOUT_MS,
    maxOutputBytes: 4096, signal,
  })
  if (result.kind !== 'exit' || result.code !== 0 || !path.isAbsolute(result.stdout.toString('utf8').trim())) {
    throw new Error('implementation cannot resolve the macOS Git toolchain')
  }
  const directory = fs.realpathSync(result.stdout.toString('utf8').trim())
  if (!directory.startsWith('/Library/Developer/') && !/^\/Applications\/[^/]+\.app\/Contents\/Developer$/.test(directory)) {
    throw new Error('implementation requires a standard macOS Git toolchain path')
  }
  return directory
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
  }
}
