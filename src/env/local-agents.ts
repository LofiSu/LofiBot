import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { UserError } from '../shared/errors.ts'
import { ownerAllowedEnv } from './sanitize.ts'

/**
 * Owner-configured local specialist agents (Claude Code, Codex, OpenCode,
 * Hermes, or a custom CLI). This is an execution surface, so it is opt-in,
 * allowlisted, and never takes a command from the model:
 *
 * - the owner names each agent and its argv in `local-agents.json` or
 *   `LOFIBOT_LOCAL_AGENTS`;
 * - the model only supplies an agent id and a task string;
 * - the task is one argv entry, never a shell string;
 * - cwd is the worker workspace, output and runtime are bounded, and the
 *   child receives only the base allowlist plus explicitly opted-in names.
 */
export interface LocalAgentSpec {
  /** Stable id the model may name. */
  id: string
  /** Absolute path or a bare executable name resolved on PATH. Never a shell string. */
  command: string
  /** Argv template. `{task}` and `{workspace}` are replaced as whole argv entries. */
  args?: string[]
  description?: string
  timeoutMs?: number
  maxOutputBytes?: number
  /** Extra environment names to copy from the parent, e.g. `ANTHROPIC_API_KEY`. */
  env?: string[]
}

export interface LocalAgentDeviceSpec { id: string; transport: 'ssh'; alias: string }
export interface LocalAgentConfig { agents: LocalAgentSpec[]; devices: LocalAgentDeviceSpec[] }

export interface LocalAgentInfo {
  id: string
  description?: string
}

export interface LocalAgentRunResult {
  agent: string
  code: number | null
  signal?: string
  timedOut: boolean
  aborted?: boolean
  truncated: boolean
  stdout: string
  stderr: string
}

export interface LocalAgentRegistryOptions {
  env?: NodeJS.ProcessEnv
  workspace: (workerId: string) => string
  /** Default per-run timeout; a spec may lower it. */
  timeoutMs?: number
  /** Default per-stream capture cap; a spec may lower it. */
  maxOutputBytes?: number
  /** Concurrent runs across all workers. */
  maxConcurrent?: number
}

export const LOCAL_AGENTS_FILE = 'local-agents.json'
export const LOCAL_AGENTS_ENV = 'LOFIBOT_LOCAL_AGENTS'
export const DEFAULT_LOCAL_AGENT_TIMEOUT_MS = 120_000
export const MAX_LOCAL_AGENT_TIMEOUT_MS = 600_000
export const DEFAULT_LOCAL_AGENT_OUTPUT_BYTES = 200_000
export const MAX_LOCAL_AGENT_OUTPUT_BYTES = 1_000_000
export const MAX_LOCAL_AGENT_TASK_CHARS = 16_000
export const MAX_LOCAL_AGENTS = 16

export const DISCOVERED_LOCAL_AGENT_IDS = ['claude', 'codex', 'opencode', 'hermes', 'deepseek', 'pi'] as const

type DiscoveredLocalAgent = { id: string; command: string; args: string[]; description: string }
const DISCOVERED_LOCAL_AGENTS: readonly Omit<DiscoveredLocalAgent, 'command'>[] = [
  { id: 'claude', args: ['-p', '--permission-mode', 'dontAsk', '{task}'], description: 'Claude Code' },
  { id: 'codex', args: ['exec', '--sandbox', 'read-only', '--skip-git-repo-check', '--ephemeral', '{task}'], description: 'Codex CLI' },
  { id: 'opencode', args: ['run', '{task}'], description: 'OpenCode' },
  { id: 'hermes', args: ['chat', '--quiet', '--ignore-rules', '--max-turns', '1', '--query={task}'], description: 'Hermes Agent' },
  { id: 'deepseek', args: ['--profile', 'headless', '{task}'], description: 'DeepSeek Harness' },
  { id: 'pi', args: ['--print', '--no-tools', '--no-extensions', '{task}'], description: 'Pi' },
]

const ID = /^[a-z][a-z0-9_-]{0,31}$/
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/
const COMMAND = /^[A-Za-z0-9._-]+$/
const SPEC_KEYS = new Set(['id', 'command', 'args', 'description', 'timeoutMs', 'maxOutputBytes', 'env'])

/**
 * Read the owner's local-agent list. A file wins over the environment seed.
 * Missing or blank configuration means "no local agents", not an error; a
 * malformed entry fails loudly so the owner can fix it.
 */
export function loadLocalAgentConfig(
  home: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): LocalAgentConfig {
  const file = path.join(home, LOCAL_AGENTS_FILE)
  let content: string | undefined
  try {
    content = fs.readFileSync(file, 'utf8')
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code !== 'ENOENT') {
      throw new UserError(`${LOCAL_AGENTS_FILE} could not be read: ${messageOf(error)}`)
    }
  }
  let raw: unknown
  if (content !== undefined) {
    // An empty file is "no local agents", and it also suppresses the
    // environment seed: the file wins, including when the owner blanks it.
    if (!content.trim()) return { agents: [], devices: [] }
    try {
      raw = JSON.parse(content)
    } catch (error) {
      throw new UserError(`${LOCAL_AGENTS_FILE} is not valid JSON: ${messageOf(error)}`)
    }
  } else {
    const seed = env[LOCAL_AGENTS_ENV]?.trim()
    if (!seed) return { agents: [], devices: [] }
    try {
      raw = JSON.parse(seed)
    } catch (seedError) {
      throw new UserError(`${LOCAL_AGENTS_ENV} is not valid JSON: ${messageOf(seedError)}`)
    }
  }
  const list = Array.isArray(raw)
    ? raw
    : raw && typeof raw === 'object' && Array.isArray((raw as { agents?: unknown }).agents)
      ? (raw as { agents: unknown[] }).agents
      : undefined
  if (!list) throw new UserError(`${LOCAL_AGENTS_FILE} must be an array or {"agents": [...]}`)
  const devices: LocalAgentDeviceSpec[] = []
  if (!Array.isArray(raw)) {
    const object = raw as Record<string, unknown>
    if (Object.keys(object).some(key => !['version', 'agents', 'devices'].includes(key)) || (object.version !== undefined && object.version !== 1) || (object.devices !== undefined && object.version !== 1)) throw new UserError('Invalid local-agents.json configuration version or fields')
    if (object.devices !== undefined) {
      if (!Array.isArray(object.devices) || object.devices.length > 16) throw new UserError('At most 16 SSH devices may be configured')
      for (const item of object.devices) {
        if (!item || typeof item !== 'object' || Array.isArray(item)) throw new UserError('Invalid SSH device')
        const device = item as Record<string, unknown>
        if (Object.keys(device).some(key => !['id', 'transport', 'alias'].includes(key)) || device.transport !== 'ssh' || typeof device.id !== 'string' || device.id === 'local' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(device.id) || typeof device.alias !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(device.alias) || devices.some(entry => entry.id === device.id || entry.alias === device.alias)) throw new UserError('Invalid or duplicate SSH device identity or alias')
        devices.push({ id: device.id, transport: 'ssh', alias: device.alias })
      }
    }
  }
  return { agents: normalizeLocalAgents(list), devices }
}

export function loadLocalAgents(home: string, env: Readonly<Record<string, string | undefined>> = process.env): LocalAgentSpec[] {
  return loadLocalAgentConfig(home, env).agents
}

/** Discover only the known one-shot Harness commands on PATH. This is a
 * read-only executable check and never starts a Harness or reads its config. */
export function discoverLocalAgents(env: Readonly<Record<string, string | undefined>> = process.env): LocalAgentSpec[] {
  const directories = (env.PATH ?? '').split(path.delimiter).filter(Boolean)
  return normalizeLocalAgents(DISCOVERED_LOCAL_AGENTS.flatMap(template => {
    for (const directory of directories) {
      const candidate = path.resolve(directory, template.id === 'deepseek' ? 'dsh' : template.id)
      try {
        const stat = fs.statSync(candidate)
        if (stat.isFile() && (stat.mode & 0o111) !== 0) return [{ ...template, command: candidate }]
      } catch { /* PATH entries can disappear during startup. */ }
    }
    return []
  }))
}

export function localAgentDiscoveryAllowed(home: string, env: Readonly<Record<string, string | undefined>> = process.env): boolean {
  return !fs.existsSync(path.join(home, LOCAL_AGENTS_FILE)) && !env[LOCAL_AGENTS_ENV]?.trim()
}

/** Resolve the owner's explicit list first, then use the read-only built-in
 * discovery policy when no local-agent configuration exists. */
export function effectiveLocalAgents(home: string, env: Readonly<Record<string, string | undefined>> = process.env): LocalAgentSpec[] {
  const configured = loadLocalAgents(home, env)
  return configured.length || !localAgentDiscoveryAllowed(home, env) ? configured : discoverLocalAgents(env)
}

export function normalizeLocalAgents(list: readonly unknown[]): LocalAgentSpec[] {
  if (list.length > MAX_LOCAL_AGENTS) {
    throw new UserError(`at most ${MAX_LOCAL_AGENTS} local agents may be configured`)
  }
  const seen = new Set<string>()
  return list.map((entry, index) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new UserError(`local agent #${index + 1} must be an object`)
    }
    const raw = entry as Record<string, unknown>
    for (const key of Object.keys(raw)) {
      if (!SPEC_KEYS.has(key)) throw new UserError(`local agent #${index + 1} has unknown key ${key}`)
    }
    const id = typeof raw.id === 'string' ? raw.id.trim() : ''
    if (!ID.test(id)) throw new UserError(`local agent id ${JSON.stringify(raw.id)} is invalid`)
    if (seen.has(id)) throw new UserError(`duplicate local agent id ${id}`)
    seen.add(id)

    const command = typeof raw.command === 'string' ? raw.command.trim() : ''
    if (!command || command.includes('\0') || command.includes('\n') || command.includes('\r')) {
      throw new UserError(`local agent ${id} needs a command`)
    }
    const expanded = command.startsWith('~/') ? path.join(os.homedir(), command.slice(2)) : command
    const bareName = !expanded.startsWith('-') && COMMAND.test(expanded)
    if (!path.isAbsolute(expanded) && !bareName) {
      throw new UserError(
        `local agent ${id} command must be an absolute path, a ~/ path, or a bare executable name, not a shell string`,
      )
    }

    const args = raw.args === undefined ? [] : raw.args
    if (!Array.isArray(args) || args.some(arg => typeof arg !== 'string' || arg.includes('\0'))) {
      throw new UserError(`local agent ${id} args must be an array of strings without NUL`)
    }

    if (raw.description !== undefined && typeof raw.description !== 'string') {
      throw new UserError(`local agent ${id} description must be a string`)
    }
    const description = raw.description === undefined ? undefined : raw.description.trim()
    if (description && (description.length > 200 || /[\r\n]/.test(description))) {
      throw new UserError(`local agent ${id} description must be one line, at most 200 characters`)
    }

    const env = raw.env === undefined ? [] : raw.env
    if (!Array.isArray(env) || env.some(name => typeof name !== 'string' || !ENV_NAME.test(name))) {
      throw new UserError(`local agent ${id} env must be an array of environment names`)
    }

    return {
      id,
      command: expanded,
      ...(args.length ? { args: [...args] as string[] } : {}),
      ...(description ? { description } : {}),
      ...(raw.timeoutMs === undefined ? {} : {
        timeoutMs: boundedInt(raw.timeoutMs, id, 'timeoutMs', 50, MAX_LOCAL_AGENT_TIMEOUT_MS),
      }),
      ...(raw.maxOutputBytes === undefined ? {} : {
        maxOutputBytes: boundedInt(raw.maxOutputBytes, id, 'maxOutputBytes', 100, MAX_LOCAL_AGENT_OUTPUT_BYTES),
      }),
      ...(env.length ? { env: [...env] as string[] } : {}),
    }
  })
}

export class LocalAgentRegistry {
  private readonly specs = new Map<string, LocalAgentSpec>()
  private readonly env: NodeJS.ProcessEnv
  private readonly workspace: (workerId: string) => string
  private readonly defaultTimeoutMs: number
  private readonly defaultMaxOutputBytes: number
  private readonly maxConcurrent: number
  private running = 0
  private closed = false
  private readonly active = new Set<ReturnType<typeof spawn>>()

  constructor(agents: readonly LocalAgentSpec[], options: LocalAgentRegistryOptions) {
    for (const spec of normalizeLocalAgents(agents)) this.specs.set(spec.id, spec)
    this.env = options.env ?? process.env
    this.workspace = options.workspace
    this.defaultTimeoutMs = options.timeoutMs ?? DEFAULT_LOCAL_AGENT_TIMEOUT_MS
    this.defaultMaxOutputBytes = options.maxOutputBytes ?? DEFAULT_LOCAL_AGENT_OUTPUT_BYTES
    this.maxConcurrent = options.maxConcurrent ?? 2
  }

  list(): LocalAgentInfo[] {
    return [...this.specs.values()].map(spec => ({
      id: spec.id,
      ...(spec.description ? { description: spec.description } : {}),
    }))
  }

  get(id: string): LocalAgentSpec | undefined {
    return this.specs.get(id)
  }

  /** Number of children currently running; exposed for diagnostics and tests. */
  get activeCount(): number {
    return this.active.size
  }

  /**
   * Kill every child and its process group, and refuse any later run. Shutdown
   * calls this so a detached specialist cannot outlive the daemon that spawned
   * it: draining queued Workers must not be able to start a fresh child.
   */
  killAll(): void {
    this.closed = true
    const children = [...this.active]
    this.active.clear()
    for (const child of children) killGroup(child.pid, child)
  }

  /** Abort stops only this run's process group; it never shuts down sibling agents. */
  async run(id: string, task: string, workerId: string, signal?: AbortSignal): Promise<LocalAgentRunResult> {
    if (signal?.aborted) throw new DOMException('Local agent execution aborted before admission.', 'AbortError')
    if (this.closed) throw new UserError('local agents are shut down; delegation is unavailable')
    const spec = this.specs.get(id)
    if (!spec) {
      const configured = [...this.specs.keys()].join(', ') || 'none'
      throw new UserError(`unknown local agent ${id || '(empty)'}; configured: ${configured}`)
    }
    const body = task.trim()
    if (!body) throw new UserError(`delegate_agent needs a task for ${id}`)
    // The task becomes one argv entry. A leading dash would let the specialist
    // CLI parse model-authored text as its own options.
    if (body.startsWith('-')) {
      throw new UserError('delegate_agent task must not start with "-" (it would be read as an option)')
    }
    if (body.length > MAX_LOCAL_AGENT_TASK_CHARS) {
      throw new UserError(`delegate_agent task is too long (max ${MAX_LOCAL_AGENT_TASK_CHARS} characters)`)
    }
    if (this.running >= this.maxConcurrent) {
      throw new UserError(`local agent slots are busy (${this.running}/${this.maxConcurrent})`)
    }
    const cwd = this.workspace(workerId)
    fs.mkdirSync(cwd, { recursive: true })
    // Substitute the workspace first: a task that literally contains
    // `{workspace}` must reach the agent unchanged, not be rewritten by us.
    // Function replacers keep `$&`, "$\`", `$'` and `$$` in the task literal:
    // a replacement string would interpret those patterns and corrupt it.
    const args = (spec.args ?? []).map(arg =>
      arg.replaceAll('{workspace}', () => cwd).replaceAll('{task}', () => body))
    if (!(spec.args ?? []).some(arg => arg.includes('{task}'))) args.push(body)
    const timeoutMs = Math.min(
      MAX_LOCAL_AGENT_TIMEOUT_MS,
      spec.timeoutMs ?? this.defaultTimeoutMs,
    )
    const maxOutputBytes = Math.min(
      MAX_LOCAL_AGENT_OUTPUT_BYTES,
      spec.maxOutputBytes ?? this.defaultMaxOutputBytes,
    )
    this.running += 1
    try {
      return await spawnAgent({
        spec,
        args,
        cwd,
        env: ownerAllowedEnv(this.env, spec.env ?? []),
        timeoutMs,
        maxOutputBytes,
        signal,
        onSpawn: child => {
          this.active.add(child)
          const ownerFile = this.env.LOFIBOT_TEST_DELEGATE_OWNER_FILE
          const ownerAck = this.env.LOFIBOT_TEST_DELEGATE_OWNER_ACK
          if (ownerFile && ownerAck && child.pid !== undefined) {
            const prePublishGate = this.env.LOFIBOT_TEST_DELEGATE_OWNER_PREPUBLISH_GATE
            if (prePublishGate) {
              fs.writeFileSync(prePublishGate, `${child.pid}\n`, { flag: 'wx' })
              const deadline = Date.now() + 10_000
              while (Date.now() < deadline) {
                Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10)
              }
              throw new Error('timed out at test pre-publication ownership gate')
            }
            const pidAuditFile = this.env.LOFIBOT_TEST_DELEGATE_OWNER_PID_AUDIT
            if (pidAuditFile) fs.writeFileSync(pidAuditFile, `${child.pid}\n`, { flag: 'wx' })
            const temp = `${ownerFile}.${process.pid}.tmp`
            fs.writeFileSync(temp, `${JSON.stringify({ pid: child.pid, helperPid: process.pid })}\n`, { flag: 'wx' })
            fs.renameSync(temp, ownerFile)
            const deadline = Date.now() + 10_000
            let acknowledged = false
            while (Date.now() < deadline) {
              try {
                acknowledged = fs.readFileSync(ownerAck, 'utf8').trim().startsWith(`${child.pid}:`)
              } catch {
                acknowledged = false
              }
              if (acknowledged) break
              Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10)
            }
            if (!acknowledged) {
              try {
                process.kill(-child.pid, 'SIGKILL')
              } catch {
                child.kill('SIGKILL')
              }
              this.active.delete(child)
              throw new Error('test process owner did not acknowledge delegate spawn')
            }
          }
        },
        onDone: child => this.active.delete(child),
      })
    } finally {
      this.running -= 1
    }
  }
}

function spawnAgent(input: {
  spec: LocalAgentSpec
  args: string[]
  cwd: string
  env: NodeJS.ProcessEnv
  timeoutMs: number
  maxOutputBytes: number
  signal?: AbortSignal
  onSpawn?: (child: ReturnType<typeof spawn>) => void
  onDone?: (child: ReturnType<typeof spawn>) => void
}): Promise<LocalAgentRunResult> {
  const { spec, args, cwd, env, timeoutMs, maxOutputBytes, signal: abortSignal } = input
  return new Promise((resolve, reject) => {
    if (abortSignal?.aborted) { reject(new DOMException('Local agent execution aborted before admission.', 'AbortError')); return }
    let child: ReturnType<typeof spawn>
    try {
      child = spawn(spec.command, args, {
        cwd,
        env,
        // Lead a process group so a timeout can kill grandchildren too.
        detached: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
    } catch (error) {
      reject(new UserError(`could not start local agent ${spec.id}: ${messageOf(error)}`))
      return
    }
    let stdout: Buffer = Buffer.alloc(0)
    let stderr: Buffer = Buffer.alloc(0)
    let truncated = false
    let timedOut = false
    let settled = false
    let spawnHookError: unknown
    // Capture bytes, not UTF-16 code units. Decode only complete trailing UTF-8
    // sequences so replacement characters cannot make the byte cap grow.
    const append = (current: Buffer, chunk: Buffer): Buffer => {
      const remaining = maxOutputBytes - current.length
      if (chunk.length > remaining) truncated = true
      if (remaining <= 0) return current
      return Buffer.concat([current, chunk.subarray(0, remaining)])
    }
    const decode = (value: Buffer): string => {
      const decoded = new TextDecoder().decode(value, { stream: true })
      // Invalid input bytes can expand to multi-byte replacement characters.
      // Canonicalize and cap again before exposing the decoded string.
      const canonical = Buffer.from(decoded)
      if (canonical.length > maxOutputBytes) truncated = true
      return new TextDecoder().decode(canonical.subarray(0, maxOutputBytes), { stream: true })
    }
    const abort = (): void => { killGroup(child.pid, child) }
    const cleanup = (): void => { clearTimeout(timer); abortSignal?.removeEventListener('abort', abort); input.onDone?.(child) }
    child.stdout?.on('data', (chunk: Buffer) => { stdout = append(stdout, chunk) })
    child.stderr?.on('data', (chunk: Buffer) => { stderr = append(stderr, chunk) })
    const timer = setTimeout(() => {
      timedOut = true
      killGroup(child.pid, child)
    }, timeoutMs)
    const settle = (result: LocalAgentRunResult): void => {
      if (settled) return
      settled = true
      cleanup()
      if (spawnHookError !== undefined) {
        reject(new UserError(`could not initialize local agent ${spec.id}: ${messageOf(spawnHookError)}`))
      } else {
        resolve(result)
      }
    }
    child.on('error', error => {
      if (settled) return
      settled = true
      cleanup()
      reject(new UserError(`could not start local agent ${spec.id}: ${messageOf(error)}`))
    })
    child.on('close', (code, signal) => {
      const stdoutText = decode(stdout)
      const stderrText = decode(stderr)
      settle({
        agent: spec.id,
        code,
        ...(signal ? { signal } : {}),
        timedOut,
        truncated,
        ...(abortSignal?.aborted ? { aborted: true } : {}),
        stdout: stdoutText,
        stderr: stderrText,
      })
    })
    abortSignal?.addEventListener('abort', abort, { once: true })
    if (abortSignal?.aborted) abort()
    try {
      input.onSpawn?.(child)
    } catch (error) {
      spawnHookError = error
      killGroup(child.pid, child)
    }
  })
}

function killGroup(pid: number | undefined, child: ReturnType<typeof spawn>): void {
  if (pid == null) return
  try {
    process.kill(-pid, 'SIGKILL')
  } catch {
    child.kill('SIGKILL')
  }
}

function boundedInt(value: unknown, id: string, field: string, min: number, max: number): number {
  const number = typeof value === 'number' ? value : Number.NaN
  if (!Number.isInteger(number) || number < min || number > max) {
    throw new UserError(`local agent ${id} ${field} must be an integer between ${min} and ${max}`)
  }
  return number
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
