import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { wrapSandboxCommand } from './seccomp.ts'
import { runVerificationProcess } from './workflow-verifier-host.ts'

const PROFILE_LIMIT = 8 * 1024 * 1024
const SCRIPT_LIMIT = 2 * 1024 * 1024
const PROFILE_NAME = 'capture.cpuprofile'

interface RuntimeProfileRequest {
  script: string
  output: string
  timeoutMs?: number
  maxProfileBytes?: number
}

export async function captureWorkflowRuntimeProfile(request: RuntimeProfileRequest) {
  const { script, output, timeoutMs = 30_000, maxProfileBytes = PROFILE_LIMIT } = request
  if (!path.isAbsolute(script) || !path.isAbsolute(output) || !/\.(?:cjs|mjs|js)$/.test(script)
    || path.extname(output) !== '.cpuprofile') {
    throw new Error('runtime forensics requires an absolute Node script and an absolute .cpuprofile destination')
  }
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 120_000) {
    throw new Error('runtime profiling timeout must be between 1 and 120000 milliseconds')
  }
  if (!Number.isInteger(maxProfileBytes) || maxProfileBytes < 1 || maxProfileBytes > PROFILE_LIMIT) {
    throw new Error('runtime profile size limit is invalid')
  }
  const platform = process.platform
  if (platform !== 'linux' && platform !== 'darwin') {
    throw new Error('runtime profiling requires a supported strict filesystem sandbox')
  }
  const wrapper = platform === 'linux' ? '/usr/bin/bwrap' : '/usr/bin/sandbox-exec'
  if (!fs.existsSync(wrapper)) throw new Error('runtime profiling requires a supported strict filesystem sandbox')

  const destination = path.dirname(output)
  const parent = fs.realpathSync(destination)
  const parentIdentity = ownerDirectoryIdentity(parent)
  const original = fs.realpathSync(script)
  const source = readBounded(script, SCRIPT_LIMIT, 'runtime script')
  const node = fs.realpathSync(process.execPath)
  const temp = fs.realpathSync(platform === 'linux' ? '/var/tmp' : os.tmpdir())
  const work = fs.mkdtempSync(path.join(temp, 'lofibot-runtime-'))
  try {
    const snapshot = path.join(work, 'source')
    const capture = path.join(work, 'capture')
    const scratch = path.join(work, 'scratch')
    for (const directory of [snapshot, capture, scratch]) fs.mkdirSync(directory, { mode: 0o700 })
    const entry = path.join(snapshot, path.basename(script))
    fs.writeFileSync(entry, source, { flag: 'wx', mode: 0o400 })
    const { argv } = wrapSandboxCommand([
      node, '--preserve-symlinks-main', '--cpu-prof', `--cpu-prof-dir=${capture}`, `--cpu-prof-name=${PROFILE_NAME}`, '--', entry,
    ], {
      enabled: true, readIsolation: true, allowNetwork: false, writableRoots: [capture, scratch],
      readRoots: platform === 'linux' ? [snapshot, path.dirname(node)] : [snapshot],
    }, { platform, available: () => true, execPath: node })
    const args = argv.slice(1)
    if (platform === 'linux') args.unshift('--die-with-parent')
    else {
      const policy = args[1]
      if (!policy?.includes('(allow process-fork)')) throw new Error('runtime profiling cannot confine child processes')
      args[1] = policy.replace('(allow process-fork)', '(deny process-fork)')
    }
    const result = await runVerificationProcess(wrapper, args, {
      cwd: scratch, timeoutMs, maxOutputBytes: 64 * 1024,
      env: { PATH: '/usr/bin:/bin', HOME: scratch, XDG_CONFIG_HOME: scratch, TMPDIR: scratch, LC_ALL: 'C' },
    })
    if (result.kind === 'timeout') throw new Error('runtime profiling timed out')
    if (result.kind !== 'exit') throw new Error('runtime profiling process failed or exceeded its output limit')
    if (result.code !== 0) throw new Error(`runtime profiling process returned exit ${result.code}`)

    assertOriginalScript(script, original, source)
    const captured = readBounded(path.join(capture, PROFILE_NAME), maxProfileBytes, 'runtime profile')
    const profile = rewriteSnapshotUrls(captured, entry, original, maxProfileBytes)
    if (fs.realpathSync(destination) !== parent || ownerDirectoryIdentity(parent) !== parentIdentity) {
      throw new Error('runtime profile destination directory changed')
    }
    publishProfile(profile, parent, path.basename(output))
    return {
      output, bytes: profile.length, sha256: digest(profile), scriptSha256: digest(source),
      nodeVersion: process.version, format: 'v8-cpu-profile' as const,
    }
  } finally {
    fs.rmSync(work, { recursive: true, force: true })
  }
}

function readBounded(file: string, limit: number, label: string): Buffer {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK)
  try {
    const original = fs.fstatSync(fd)
    if (!original.isFile() || original.size < 1 || original.size > limit) {
      throw new Error(`${label} must be a regular file within the size limit`)
    }
    const contents = Buffer.allocUnsafe(original.size)
    let position = 0
    while (position < contents.length) {
      const bytes = fs.readSync(fd, contents, position, contents.length - position, null)
      if (!bytes) throw new Error(`${label} changed while reading`)
      position += bytes
    }
    const after = fs.fstatSync(fd)
    if (original.size !== after.size || original.mtimeMs !== after.mtimeMs || original.ctimeMs !== after.ctimeMs) {
      throw new Error(`${label} changed while reading`)
    }
    return contents
  } finally {
    fs.closeSync(fd)
  }
}

interface ProfileWithFrames {
  nodes: { callFrame: { url: string } }[]
}

export function validateCapturedRuntimeProfile(bytes: Buffer): ProfileWithFrames {
  const invalid = () => new Error('runtime artifact is not a nonempty V8 CPU profile')
  let profile: unknown
  try {
    profile = JSON.parse(bytes.toString('utf8'))
  } catch {
    throw invalid()
  }
  if (!profile || typeof profile !== 'object') throw invalid()
  const { startTime, endTime, nodes, samples, timeDeltas } = profile as Record<string, unknown>
  if (!finite(startTime) || !finite(endTime) || endTime < startTime
    || !Array.isArray(nodes) || !nodes.length || !Array.isArray(samples) || !samples.length
    || !Array.isArray(timeDeltas) || timeDeltas.length !== samples.length) throw invalid()
  const ids = new Set<number>()
  for (const node of nodes) {
    if (!node || !Number.isSafeInteger(node.id) || node.id < 1 || ids.has(node.id)
      || typeof node.callFrame?.functionName !== 'string' || typeof node.callFrame.url !== 'string') throw invalid()
    ids.add(node.id)
  }
  if (!samples.every(id => ids.has(id)) || !timeDeltas.every(value => finite(value) && value >= 0)) {
    throw invalid()
  }
  return profile as ProfileWithFrames
}

function assertOriginalScript(requested: string, canonical: string, sampled: Buffer): void {
  try {
    if (fs.realpathSync(requested) === canonical && readBounded(requested, SCRIPT_LIMIT, 'runtime script').equals(sampled)) {
      return
    }
  } catch {
    // A missing, aliased or unreadable source cannot back an inspectable location.
  }
  throw new Error('runtime script changed during capture')
}

function rewriteSnapshotUrls(bytes: Buffer, snapshot: string, source: string, limit: number): Buffer {
  const profile = validateCapturedRuntimeProfile(bytes)
  const sourceUrl = pathToFileURL(source).href
  let changed = false
  let growth = 0
  for (const { callFrame } of profile.nodes) {
    const prior = callFrame.url
    const replacement = prior === snapshot ? source : sameFileUrl(prior, snapshot) ? sourceUrl : undefined
    if (!replacement) continue
    changed = true
    growth += Math.max(0, Buffer.byteLength(JSON.stringify(replacement)) - Buffer.byteLength(JSON.stringify(prior)))
    if (bytes.length + growth > limit) throw new Error('rewritten runtime profile exceeds the size limit')
    callFrame.url = replacement
  }
  if (!changed) return bytes
  const rewritten = JSON.stringify(profile)
  if (Buffer.byteLength(rewritten) > limit) throw new Error('rewritten runtime profile exceeds the size limit')
  return Buffer.from(rewritten, 'utf8')
}

function sameFileUrl(value: string, file: string): boolean {
  if (!value.startsWith('file:')) return false
  try {
    const url = new URL(value)
    return !url.search && !url.hash && fileURLToPath(url) === file
  } catch {
    return false
  }
}

function finite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

function ownerDirectoryIdentity(directory: string): string {
  const uid = process.getuid?.()
  if (uid === undefined) throw new Error('runtime profile destination ownership cannot be verified')
  const owner = BigInt(uid)
  const stat = fs.lstatSync(directory, { bigint: true })
  if (!stat.isDirectory() || stat.uid !== owner || (stat.mode & 0o022n)) {
    throw new Error('runtime profile destination requires an owner-controlled directory')
  }
  // Other principals must not be able to replace the directory by writing to
  // an ancestor. A sticky system temporary directory protects owned entries.
  let ancestor = directory
  while (path.dirname(ancestor) !== ancestor) {
    ancestor = path.dirname(ancestor)
    const info = fs.lstatSync(ancestor, { bigint: true })
    if (!info.isDirectory() || (info.uid !== 0n && info.uid !== owner)
      || ((info.mode & 0o022n) && !(info.mode & 0o1000n))) {
      throw new Error('runtime profile destination has an unsafe ancestor')
    }
  }
  return `${stat.dev}:${stat.ino}`
}

function publishProfile(profile: Buffer, parent: string, name: string): void {
  const staging = fs.mkdtempSync(path.join(parent, '.lofibot-profile-'))
  const file = path.join(staging, PROFILE_NAME)
  try {
    const fd = fs.openSync(file, 'wx', 0o600)
    try {
      fs.writeFileSync(fd, profile)
      fs.fsyncSync(fd)
    } finally {
      fs.closeSync(fd)
    }
    // Both paths are on the same filesystem. A hard link publishes complete
    // bytes atomically and refuses an existing destination without unlinking it.
    fs.linkSync(file, path.join(parent, name))
  } finally {
    fs.rmSync(file, { force: true })
    fs.rmdirSync(staging)
  }
}

function digest(data: Buffer): string {
  return createHash('sha256').update(data).digest('hex')
}
