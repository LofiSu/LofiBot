import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  applyWorkflowCandidateBundle, isWorkflowCommit, MAX_WORKFLOW_BUNDLE_BYTES, readWorkflowGitMetadata, runWorkflowGit,
} from './workflow-verifier-host.ts'

interface WorkflowCandidateOptions {
  repository: string
  source: string
  stateDirectory: string
  baseline: string
}

interface PublishCandidateInput {
  checkout: string
  candidate: string
}

interface CandidateReceipt {
  commit: string
  bundleDigest: string
}

/** The caller authorizes the project and obtains the implementation checkout from the host. */
export function createWorkflowCandidateStore(options: WorkflowCandidateOptions) {
  const { repository, baseline } = options
  if (!repository.trim() || !path.isAbsolute(options.source) || !path.isAbsolute(options.stateDirectory)
    || !isWorkflowCommit(baseline)) throw new Error('invalid workflow candidate scope')
  const source = fs.realpathSync(options.source)
  const sourceIdentity = directoryIdentity(source)
  const state = fs.realpathSync(options.stateDirectory)
  assertOwnerDirectory(state, 0o022)
  if (inside(source, state)) throw new Error('candidate state must be outside the configured repository')

  const candidates = path.join(state, 'workflow-candidates')
  const namespace = path.join(candidates, digest(JSON.stringify([repository, source, sourceIdentity, baseline])))
  ensurePrivateDirectory(candidates)
  ensurePrivateDirectory(namespace)

  function assertScope() {
    if (fs.realpathSync(options.source) !== source || directoryIdentity(source) !== sourceIdentity) {
      throw new Error('configured candidate repository changed')
    }
    assertOwnerDirectory(candidates)
    assertOwnerDirectory(namespace)
  }

  function artifact(commit: string): { receipt: CandidateReceipt; bundle: Buffer } | undefined {
    if (!isWorkflowCommit(commit) || commit === baseline) return undefined
    assertScope()
    const directory = path.join(namespace, commit)
    if (!assertOwnerDirectory(directory, 0o077, true)) return undefined
    const [file, ...extra] = fs.readdirSync(directory)
    if (!file || extra.length || !/^[a-f0-9]{64}\.bundle$/.test(file)) {
      throw new Error('invalid stored candidate bundle')
    }
    const fd = fs.openSync(path.join(directory, file), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK)
    try {
      const stat = fs.fstatSync(fd)
      if (!stat.isFile() || stat.uid !== process.getuid?.() || (stat.mode & 0o077)
        || stat.size <= 0 || stat.size > MAX_WORKFLOW_BUNDLE_BYTES) {
        throw new Error('invalid stored candidate bundle')
      }
      const bundle = Buffer.allocUnsafe(stat.size)
      let offset = 0
      while (offset < bundle.length) {
        const count = fs.readSync(fd, bundle, offset, bundle.length - offset, null)
        if (count === 0) throw new Error('candidate bundle digest mismatch')
        offset += count
      }
      const bundleDigest = digest(bundle)
      if (file !== `${bundleDigest}.bundle` || fs.fstatSync(fd).size !== stat.size) {
        throw new Error('candidate bundle digest mismatch')
      }
      return { receipt: { commit, bundleDigest }, bundle }
    } finally {
      fs.closeSync(fd)
    }
  }

  async function publish({ checkout, candidate }: PublishCandidateInput, signal?: AbortSignal): Promise<CandidateReceipt> {
    signal?.throwIfAborted()
    assertScope()
    if (!isWorkflowCommit(candidate) || candidate === baseline || !path.isAbsolute(checkout)) {
      throw new Error('candidate requires a full commit distinct from its baseline and an isolated checkout')
    }
    const workspace = fs.realpathSync(checkout)
    if (inside(source, workspace) || inside(workspace, source) || inside(workspace, namespace)) {
      throw new Error('candidate requires an isolated implementation checkout')
    }
    const gitDirectory = path.join(workspace, '.git')
    const objects = path.join(gitDirectory, 'objects')
    if (!fs.lstatSync(gitDirectory, { throwIfNoEntry: false })?.isDirectory()
      || !fs.lstatSync(objects, { throwIfNoEntry: false })?.isDirectory()
      || fs.lstatSync(path.join(objects, 'info', 'alternates'), { throwIfNoEntry: false })
      || fs.lstatSync(path.join(objects, 'info', 'http-alternates'), { throwIfNoEntry: false })) {
      throw new Error('candidate requires an independent implementation repository without object alternates')
    }
    const tempRoot = process.platform === 'linux' ? '/var/tmp' : os.tmpdir()
    const scratch = await fs.promises.mkdtemp(path.join(fs.realpathSync(tempRoot), 'lofibot-candidate-'))
    try {
      if (await readImplementationHead(gitDirectory, scratch, signal) !== candidate) {
        throw new Error('candidate must match the implementation checkout HEAD')
      }
      const existing = artifact(candidate)
      if (existing) {
        await syncPublication()
        return existing.receipt
      }

      // Build the pack using a host-owned config and refs. The sandbox sees
      // only the implementation object database, mounted read-only.
      const exportRepo = path.join(scratch, 'export')
      const format = candidate.length === 40 ? 'sha1' : 'sha256'
      await runWorkflowGit(['init', '--bare', '--template=', `--object-format=${format}`, exportRepo], {
        cwd: scratch, scratch, signal,
      })
      await fs.promises.writeFile(path.join(exportRepo, 'HEAD'), `${candidate}\n`, { mode: 0o600, signal })
      const exportOptions = { cwd: exportRepo, scratch, signal, readOnlyObjects: objects }
      try {
        await runWorkflowGit(['merge-base', '--is-ancestor', baseline, candidate], exportOptions)
      } catch {
        signal?.throwIfAborted()
        throw new Error('candidate must be a descendant of the configured baseline')
      }
      const bundle = await runWorkflowGit(['bundle', 'create', '-', 'HEAD', `^${baseline}`], {
        ...exportOptions, maxOutputBytes: MAX_WORKFLOW_BUNDLE_BYTES,
      })
      const proof = path.join(scratch, 'proof')
      await runWorkflowGit(['clone', '--no-local', '--no-checkout', '--template=', '--', source, proof], {
        cwd: scratch, scratch, signal,
      })
      await applyWorkflowCandidateBundle({ checkout: proof, scratch, baseline, commit: candidate, bundle, signal })

      assertScope()
      signal?.throwIfAborted()
      const bundleDigest = digest(bundle)
      const incoming = await fs.promises.mkdtemp(path.join(namespace, '.incoming-'))
      try {
        const file = await fs.promises.open(path.join(incoming, `${bundleDigest}.bundle`), 'wx', 0o600)
        try {
          await file.writeFile(bundle, { signal })
          await file.sync()
        } finally {
          await file.close()
        }
        await syncDirectory(incoming)
        signal?.throwIfAborted()
        try {
          await fs.promises.rename(incoming, path.join(namespace, candidate))
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code
          if (code !== 'EEXIST' && code !== 'ENOTEMPTY') throw error
          const concurrent = artifact(candidate)
          if (!concurrent) throw error
          await syncPublication()
          return concurrent.receipt
        }
        await syncPublication()
        return { commit: candidate, bundleDigest }
      } finally {
        await fs.promises.rm(incoming, { recursive: true, force: true })
      }
    } finally {
      await fs.promises.rm(scratch, { recursive: true, force: true })
    }
  }

  async function syncPublication(): Promise<void> {
    await syncDirectory(namespace)
    await syncDirectory(candidates)
    await syncDirectory(state)
  }

  return {
    publish,
    async resolve(commit: string, signal?: AbortSignal): Promise<Buffer | undefined> {
      signal?.throwIfAborted()
      return artifact(commit)?.bundle
    },
  }
}

async function readImplementationHead(
  gitDirectory: string, scratch: string, signal?: AbortSignal,
): Promise<string | undefined> {
  const metadata = (file: string) =>
    readWorkflowGitMetadata(path.join(gitDirectory, file), { gitDirectory, scratch, signal })
  const head = await metadata('HEAD')
  if (!head?.startsWith('ref: ')) return head
  const ref = head.slice(5)
  if (!ref.startsWith('refs/heads/')) return undefined
  try {
    await runWorkflowGit(['check-ref-format', ref], { cwd: scratch, scratch, signal })
  } catch {
    signal?.throwIfAborted()
    return undefined
  }
  const loose = await metadata(ref)
  if (loose !== undefined) return loose
  const packed = await metadata('packed-refs')
  return packed?.split('\n').find(line => line.endsWith(` ${ref}`))?.split(' ')[0]
}

function digest(value: Buffer | string): string {
  return createHash('sha256').update(value).digest('hex')
}

function inside(root: string, target: string): boolean {
  const relative = path.relative(root, target)
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)
}

function directoryIdentity(directory: string): string {
  const stat = fs.statSync(directory, { bigint: true })
  if (!stat.isDirectory()) throw new Error('candidate repository must be a directory')
  return `${stat.dev}:${stat.ino}`
}

function ensurePrivateDirectory(directory: string): void {
  try {
    fs.mkdirSync(directory, { mode: 0o700 })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
  }
  assertOwnerDirectory(directory)
}

function assertOwnerDirectory(directory: string, disallowedMode = 0o077, allowMissing = false): boolean {
  const stat = fs.lstatSync(directory, { throwIfNoEntry: false })
  if (!stat && allowMissing) return false
  if (!stat?.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & disallowedMode)) {
    throw new Error('candidate state requires a private owner-controlled directory')
  }
  return true
}

async function syncDirectory(directory: string): Promise<void> {
  const handle = await fs.promises.open(directory, 'r')
  try {
    await handle.sync()
  } finally {
    await handle.close()
  }
}
