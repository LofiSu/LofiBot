import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { UserError } from '../shared/errors.ts'
import { ENV_ALLOWLIST } from './sanitize.ts'

/**
 * Resumable Agent CLI sessions (Claude Code, Codex).
 *
 * Unlike one-shot `delegate_agent`, a session is addressable: every turn runs the
 * CLI headless with a stable session id, its stream is persisted verbatim, and the
 * owner can continue the same conversation later. The CLI runs detached and writes
 * stdout to a file, so a LofiBot restart neither kills it nor loses its output.
 *
 * Safety: the argv comes from owner configuration only; the model-authored task goes
 * to the CLI on stdin (never argv), the child gets the base env allowlist plus
 * explicitly opted-in names, and every file is private to the OS user.
 */
export const AGENT_CLI_KINDS = ['claude', 'codex', 'opencode', 'hermes', 'deepseek', 'pi'] as const
export type AgentCliKind = (typeof AGENT_CLI_KINDS)[number]
export type AgentCliState = 'running' | 'completed' | 'failed' | 'cancelled'

export interface AgentCliConfig {
  kind: AgentCliKind
  /** Executable name or absolute path. Defaults to the kind's usual name. Never a shell string. */
  command?: string
  model?: string
  /**
   * Unattended runs cannot answer approval prompts. Per CLI: Claude `--permission-mode`
   * (default acceptEdits), DeepSeek/CodeWhale `--permission-mode` (default accept-edits).
   * `bypassPermissions`/`full-access` also turns on OpenCode `--auto` and Hermes `--yolo`.
   * Codex uses `sandbox`; Pi has no approval step.
   */
  permissionMode?: string
  /** Codex sandbox. Default workspace-write. */
  sandbox?: 'read-only' | 'workspace-write' | 'danger-full-access'
  /** Extra environment names to pass through, e.g. ANTHROPIC_API_KEY. */
  env?: string[]
  /** Per-turn limit. Default 30 minutes, at most 6 hours. */
  timeoutMs?: number
  /** Owner-configured extra flags appended to every turn. */
  extraArgs?: string[]
}

export type AgentCliEventType = 'session' | 'text' | 'tool_call' | 'tool_result' | 'error' | 'result' | 'other'
export interface AgentCliEvent {
  seq: number
  at: string
  turn: number
  type: AgentCliEventType
  text?: string
  tool?: string
  input?: unknown
  output?: unknown
  isError?: boolean
  sessionId?: string
  usage?: { input?: number; output?: number }
  costUsd?: number
  /** The CLI's original line, byte for byte. */
  raw: string
}

export interface AgentCliSessionInfo {
  key: string
  kind: AgentCliKind
  cliSessionId?: string
  /** Hermes sessions are addressed by this name, so they are resumable before an id is known. */
  cliSessionName?: string
  cwd: string
  state: AgentCliState
  turns: number
  pid?: number
  startedAt: string
  updatedAt: string
  /**
   * When the CLI last wrote output (or the turn started). Unlike `updatedAt` it does not move when a
   * reader merely looks at the session, so it is safe to use as a liveness signal.
   */
  lastActivityAt?: string
  /** Final text of the latest finished turn. */
  result?: string
  error?: string
  exitCode?: number
  usage?: { input: number; output: number }
  costUsd?: number
}

interface Stored extends AgentCliSessionInfo {
  config: AgentCliConfig
  outOffset: number
  seq: number
  turnStartedAt?: number
}

export const DEFAULT_AGENT_CLI_TIMEOUT_MS = 30 * 60_000
export const MAX_AGENT_CLI_TIMEOUT_MS = 6 * 60 * 60_000
export const MAX_AGENT_CLI_TASK_CHARS = 200_000
const POLL_MS = 100
const KEY = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$/
// Session ids differ per CLI (UUIDs, `ses_…`). A leading dash would let a stored id become an option.
const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/

type Parsed = Omit<AgentCliEvent, 'seq' | 'at' | 'turn' | 'raw'>
type Data = Record<string, unknown>
const obj = (value: unknown): Data => value && typeof value === 'object' && !Array.isArray(value) ? value as Data : {}
const num = (value: unknown): number | undefined => typeof value === 'number' && Number.isFinite(value) ? value : undefined
const str = (value: unknown): string | undefined => typeof value === 'string' && value ? value : undefined

interface TurnContext {
  /** Present when continuing a session whose CLI id is known. */
  resumeId?: string
  /** Pre-chosen id for a brand-new session of a CLI that lets us pick one. */
  newId?: string
  /** Stable name for CLIs that address sessions by name. */
  name: string
}
interface Adapter {
  /** Executable names to look for, in order. */
  commands: readonly string[]
  /**
   * assigned: LofiBot picks the id before the first turn. reported: the CLI prints it.
   * named: the session is addressed by a name LofiBot chooses (create-if-missing).
   */
  session: 'assigned' | 'reported' | 'named'
  /** Argv for one headless turn. The task is never here: it arrives on stdin. */
  args(config: AgentCliConfig, turn: TurnContext): string[]
  parse(data: Data): Parsed[]
  /** Command that continues this exact conversation in the CLI's own interface. */
  open(info: AgentCliSessionInfo): string
}

const full = (mode: string | undefined): boolean => mode === 'bypassPermissions' || mode === 'full-access'

/** Claude-style content blocks, shared by Claude Code and Hermes. */
function claudeBlocks(data: Data): Parsed[] {
  const content = obj(data.message).content
  const out: Parsed[] = []
  for (const block of Array.isArray(content) ? content : []) {
    const item = obj(block)
    if (item.type === 'text' && str(item.text)) out.push({ type: 'text', text: item.text as string })
    else if (item.type === 'tool_use') out.push({ type: 'tool_call', tool: str(item.name) ?? 'tool', input: item.input })
    else if (item.type === 'tool_result') out.push({ type: 'tool_result', output: item.content, isError: item.is_error === true })
  }
  return out.length ? out : [{ type: 'other' }]
}

const claude: Adapter = {
  commands: ['claude'], session: 'assigned',
  args: (config, turn) => ['-p', '--output-format', 'stream-json', '--verbose', '--permission-mode', config.permissionMode ?? 'acceptEdits',
    ...(config.model ? ['--model', config.model] : []),
    ...(turn.resumeId ? ['--resume', turn.resumeId] : turn.newId ? ['--session-id', turn.newId] : []), ...(config.extraArgs ?? [])],
  parse(data) {
    const type = str(data.type)
    if (type === 'system' && data.subtype === 'init') return [{ type: 'session', sessionId: str(data.session_id) }]
    if (type === 'assistant' || type === 'user') return claudeBlocks(data)
    if (type === 'result') {
      const usage = obj(data.usage)
      return [{ type: 'result', text: str(data.result) ?? '', isError: data.is_error === true || (str(data.subtype) !== undefined && data.subtype !== 'success'),
        sessionId: str(data.session_id), usage: { input: num(usage.input_tokens), output: num(usage.output_tokens) }, costUsd: num(data.total_cost_usd) }]
    }
    return [{ type: 'other' }]
  },
  open: info => `claude --resume ${info.cliSessionId}`,
}

const codex: Adapter = {
  commands: ['codex'], session: 'reported',
  // `codex exec resume` takes neither -s nor -C; the working directory and a config override keep both turns identical.
  args: (config, turn) => ['exec', ...(turn.resumeId ? ['resume', turn.resumeId] : []), '--json', '--skip-git-repo-check',
    '-c', `sandbox_mode="${config.sandbox ?? 'workspace-write'}"`, ...(config.model ? ['-m', config.model] : []), ...(config.extraArgs ?? []), '-'],
  parse(data) {
    const type = str(data.type)
    if (type === 'thread.started') return [{ type: 'session', sessionId: str(data.thread_id) }]
    if (type === 'turn.completed') {
      const usage = obj(data.usage)
      return [{ type: 'result', text: '', isError: false, usage: { input: num(usage.input_tokens), output: num(usage.output_tokens) } }]
    }
    if (type === 'turn.failed') return [{ type: 'result', text: str(obj(data.error).message) ?? str(data.message) ?? 'turn failed', isError: true }]
    // Codex reports transient "Reconnecting..." as `error`; only `turn.failed` ends a turn.
    if (type === 'error') return [{ type: 'error', text: str(data.message) ?? 'error' }]
    if (type === 'item.completed' || type === 'item.started') {
      const item = obj(data.item)
      const done = type === 'item.completed'
      if (item.type === 'agent_message' && done) return [{ type: 'text', text: str(item.text) ?? '' }]
      if (item.type === 'command_execution') {
        return done ? [{ type: 'tool_result', tool: 'bash', input: { command: item.command }, output: item.aggregated_output, isError: typeof item.exit_code === 'number' && item.exit_code !== 0 }]
          : [{ type: 'tool_call', tool: 'bash', input: { command: item.command } }]
      }
      if (item.type === 'file_change' || item.type === 'mcp_tool_call' || item.type === 'web_search') {
        return [{ type: done ? 'tool_result' : 'tool_call', tool: String(item.type), input: item }]
      }
    }
    return [{ type: 'other' }]
  },
  open: info => `codex resume ${info.cliSessionId}`,
}

/** OpenCode `run --format json`: every event carries `sessionID`; a turn ends at the `step_finish` with reason `stop`. */
const opencode: Adapter = {
  commands: ['opencode'], session: 'reported',
  args: (config, turn) => ['run', '--format', 'json', ...(config.model ? ['-m', config.model] : []), ...(full(config.permissionMode) ? ['--auto'] : []),
    ...(turn.resumeId ? ['-s', turn.resumeId] : []), ...(config.extraArgs ?? [])],
  parse(data) {
    const type = str(data.type)
    const sessionId = str(data.sessionID)
    const part = obj(data.part)
    if (type === 'text' && str(part.text)) return [{ type: 'text', text: part.text as string, sessionId }]
    if (type === 'tool_use') {
      const state = obj(part.state)
      const tool = str(part.tool) ?? 'tool'
      const call: Parsed = { type: 'tool_call', tool, input: state.input, sessionId }
      if (state.status === 'completed') return [call, { type: 'tool_result', tool, output: state.output, isError: false }]
      if (state.status === 'error') return [call, { type: 'tool_result', tool, output: state.error ?? state.output ?? 'tool error', isError: true }]
      return [call]
    }
    if (type === 'step_finish') {
      const tokens = obj(part.tokens)
      const usage = { input: num(tokens.input), output: num(tokens.output) }
      const reason = str(part.reason)
      if (reason === 'stop') return [{ type: 'result', text: '', isError: false, sessionId, usage, costUsd: num(part.cost) }]
      if (reason === 'error' || reason === 'length') return [{ type: 'result', text: `stopped: ${reason}`, isError: true, sessionId, usage }]
      return [{ type: 'other', sessionId, usage }] // a tool-calling step; the turn continues
    }
    if (type === 'error') {
      const error = obj(data.error)
      const message = str(obj(error.data).message) ?? str(error.message)
      return [{ type: 'result', text: `${str(error.name) ?? 'Error'}${message ? `: ${message}` : ''}`, isError: true, sessionId }]
    }
    return [{ type: 'other', ...(sessionId ? { sessionId } : {}) }]
  },
  open: info => `opencode -s ${info.cliSessionId}`,
}

const piToolText = (result: unknown): unknown => {
  const content = obj(result).content
  if (!Array.isArray(content)) return result
  const text = content.map(block => str(obj(block).text)).filter(Boolean).join('\n')
  return text || result
}
/** Pi `--mode json`: it can fail with exit 0, so only the last assistant `stopReason` and `agent_settled` decide. */
const pi: Adapter = {
  commands: ['pi'], session: 'assigned',
  // `--session-id` creates the session when missing and reuses it otherwise: one flag for every turn.
  args: (config, turn) => ['-p', '--mode', 'json', '--session-id', turn.resumeId ?? turn.newId ?? turn.name,
    ...(config.model ? ['--model', config.model] : []), ...(config.extraArgs ?? [])],
  parse(data) {
    const type = str(data.type)
    if (type === 'session') return [{ type: 'session', sessionId: str(data.id) }]
    if (type === 'tool_execution_start') return [{ type: 'tool_call', tool: str(data.toolName) ?? 'tool', input: data.args }]
    if (type === 'tool_execution_end') return [{ type: 'tool_result', tool: str(data.toolName) ?? 'tool', output: piToolText(data.result), isError: data.isError === true }]
    if (type === 'message_end') {
      const message = obj(data.message)
      if (message.role !== 'assistant') return [{ type: 'other' }]
      const usageRaw = obj(message.usage)
      const usage = { input: num(usageRaw.input), output: num(usageRaw.output) }
      const stop = str(message.stopReason)
      const failed = stop === 'error' || stop === 'aborted' || stop === 'length'
      const content = Array.isArray(message.content) ? message.content : []
      const text = content.map(block => obj(block).type === 'text' ? str(obj(block).text) : undefined).filter(Boolean).join('\n')
      if (failed) return [{ type: 'text', text: str(message.errorMessage) ?? (text || `assistant stopped: ${stop}`), isError: true, usage }]
      return text ? [{ type: 'text', text, usage }] : [{ type: 'other', usage }]
    }
    if (type === 'agent_settled') return [{ type: 'result', text: '', isError: data.aborted === true }]
    return [{ type: 'other' }]
  },
  open: info => `pi --session ${info.cliSessionId}`,
}

/** CodeWhale (formerly DeepSeek TUI). Success events are NOT verified: that needs a DeepSeek key. */
const deepseek: Adapter = {
  commands: ['codewhale', 'deepseek'], session: 'reported',
  args: (config, turn) => ['exec', '--output-format', 'stream-json', '--permission-mode', config.permissionMode ?? 'accept-edits',
    ...(config.model ? ['--model', config.model] : []), ...(turn.resumeId ? ['--resume', turn.resumeId] : []), ...(config.extraArgs ?? [])],
  parse(data) {
    const type = str(data.type)
    if (type === 'provider_request_receipt') return [{ type: 'other', sessionId: str(obj(data.receipt).session_id) }]
    if (type === 'error') return [{ type: 'error', text: str(data.error) ?? 'error' }]
    if (type === 'metadata') {
      const meta = obj(data.meta)
      if (meta.receipt_kind !== 'terminal') return [{ type: 'other' }]
      const stop = str(meta.stop_reason) ?? ''
      return [{ type: 'result', text: '', isError: stop === 'failed' || /fail|error|abort|cancel/i.test(stop) }]
    }
    // Unverified: the success schema is undocumented, so accept the common answer-text shapes.
    if (type && /^(text|message|assistant|assistant_message|agent_message|answer|final)$/.test(type)) {
      const text = str(data.text) ?? str(data.content) ?? str(data.message)
      if (text) return [{ type: 'text', text }]
    }
    return [{ type: 'other' }]
  },
  open: info => `codewhale resume ${info.cliSessionId}`,
}

/** Hermes `chat --format stream-json`: a named session (create-if-missing) and a final `result` event with `exit_code`. */
const hermes: Adapter = {
  commands: ['hermes'], session: 'named',
  args: (config, turn) => ['chat', '--query-file', '-', '--format', 'stream-json', '-c', turn.name, '--create-if-missing',
    ...(full(config.permissionMode) ? ['--yolo'] : []), ...(config.model ? ['-m', config.model] : []), ...(config.extraArgs ?? [])],
  parse(data) {
    const type = str(data.type)
    if (type === 'system' && data.subtype === 'init') return [{ type: 'session', sessionId: str(data.session_id) }]
    if (type === 'assistant' || type === 'user') return claudeBlocks(data) // unverified: only init/result were captured
    if (type === 'result') {
      const tokens = obj(data.tokens)
      return [{ type: 'result', text: str(data.text) ?? '', isError: typeof data.exit_code === 'number' && data.exit_code !== 0, sessionId: str(data.session_id),
        usage: { input: num(tokens.input), output: num(tokens.output) } }]
    }
    return [{ type: 'other' }]
  },
  open: info => `hermes --resume ${info.cliSessionId ?? info.cliSessionName}`,
}

export const AGENT_CLI_ADAPTERS: Record<AgentCliKind, Adapter> = { claude, codex, opencode, hermes, deepseek, pi }

/** Argv for one headless turn. The prompt is not here: it arrives on stdin. */
export function agentCliArgs(config: AgentCliConfig, resumeId?: string, newId?: string, name = 'session'): string[] {
  return AGENT_CLI_ADAPTERS[config.kind].args(config, { resumeId, newId, name })
}

/** Normalize one CLI stream line. Unknown shapes become `other`; nothing is dropped. */
export function parseAgentCliLine(kind: AgentCliKind, line: string): Parsed[] {
  let data: Data
  try { data = obj(JSON.parse(line)) } catch { return [{ type: 'other', text: line.slice(0, 2000) }] }
  return AGENT_CLI_ADAPTERS[kind].parse(data)
}

/** The command that opens this exact conversation in the CLI's own interface. */
export function agentCliOpenCommand(info: AgentCliSessionInfo): string {
  if (!info.cliSessionId && !info.cliSessionName) throw new Error('this session never reported a CLI session id, so it cannot be opened yet')
  return AGENT_CLI_ADAPTERS[info.kind].open(info)
}

function agentEnv(parent: NodeJS.ProcessEnv, extra: readonly string[]): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const name of [...ENV_ALLOWLIST, ...extra]) {
    const value = parent[name]
    if (typeof value === 'string') env[name] = value
  }
  return env
}

function sessionEnv(parent: NodeJS.ProcessEnv, extra: readonly string[], folder: string): NodeJS.ProcessEnv {
  const env = agentEnv(parent, extra)
  // OpenCode persists its SQLite database under XDG data/state/cache. Keep
  // those stores private to the resumable session so an old host database
  // cannot make a fresh turn fail with a schema error.
  for (const name of ['XDG_DATA_HOME', 'XDG_STATE_HOME', 'XDG_CACHE_HOME']) {
    const dir = path.join(folder, '.opencode', name.slice(4).toLowerCase())
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
    env[name] = dir
  }
  return env
}
const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true } catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM' } }
function killGroup(pid: number | undefined, signal: NodeJS.Signals = 'SIGTERM'): void {
  if (pid === undefined) return
  try { process.kill(-pid, signal) } catch { try { process.kill(pid, signal) } catch { /* already gone */ } }
}

export interface AgentCliRunnerOptions {
  /** Directory that holds one folder per session. Created private. */
  dir: string
  env?: NodeJS.ProcessEnv
  onEvent?: (key: string, event: AgentCliEvent) => void
  /** Called once when a turn ends, however it ended. */
  onTurnEnd?: (info: AgentCliSessionInfo) => void
  log?: (line: string) => void
  /** Test seam: runs inside the window between appending events and committing the read offset. */
  beforeOffsetCommit?: (key: string) => void
}

export class AgentCliRunner {
  private readonly active = new Map<string, { timer: NodeJS.Timeout; waiters: Array<(info: AgentCliSessionInfo) => void>; lastText: string; polling: boolean }>()
  private readonly env: NodeJS.ProcessEnv
  constructor(private readonly options: AgentCliRunnerOptions) {
    this.env = options.env ?? process.env
    fs.mkdirSync(options.dir, { recursive: true, mode: 0o700 })
  }

  private folder(key: string): string {
    if (!KEY.test(key)) throw new UserError('invalid agent session key')
    return path.join(this.options.dir, key)
  }
  private read(key: string): Stored | undefined {
    try { return JSON.parse(fs.readFileSync(path.join(this.folder(key), 'session.json'), 'utf8')) as Stored } catch { return undefined }
  }
  private write(stored: Stored): void {
    stored.updatedAt = new Date().toISOString()
    const file = path.join(this.folder(stored.key), 'session.json')
    fs.writeFileSync(file + '.tmp', JSON.stringify(stored, null, 2), { mode: 0o600 })
    fs.renameSync(file + '.tmp', file)
  }
  private publicInfo(stored: Stored): AgentCliSessionInfo {
    const { config: _config, outOffset: _offset, seq: _seq, turnStartedAt: _started, ...info } = stored
    return info
  }

  info(key: string): AgentCliSessionInfo | undefined {
    this.reconcile(key)
    const stored = this.read(key)
    return stored ? this.publicInfo(stored) : undefined
  }
  list(): AgentCliSessionInfo[] {
    return fs.readdirSync(this.options.dir, { withFileTypes: true }).filter(entry => entry.isDirectory() && KEY.test(entry.name))
      .flatMap(entry => this.info(entry.name) ?? []).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
  }
  /** Every event so far, in order; pass `after` to read only newer ones. */
  events(key: string, after = 0): AgentCliEvent[] {
    let text: string
    try { text = fs.readFileSync(path.join(this.folder(key), 'events.jsonl'), 'utf8') } catch { return [] }
    return text.split('\n').flatMap(line => { try { const event = JSON.parse(line) as AgentCliEvent; return event.seq > after ? [event] : [] } catch { return [] } })
  }

  /** Begin a session and run its first turn in the background. */
  start(key: string, cwd: string, task: string, config: AgentCliConfig): AgentCliSessionInfo {
    const folder = this.folder(key)
    if (fs.existsSync(path.join(folder, 'session.json'))) throw new UserError(`agent session ${key} already exists; use continue`)
    if (!fs.statSync(cwd, { throwIfNoEntry: false })?.isDirectory()) throw new UserError('agent session working directory does not exist')
    fs.mkdirSync(folder, { recursive: true, mode: 0o700 })
    const now = new Date().toISOString()
    const stored: Stored = {
      key, kind: config.kind, cwd: fs.realpathSync(cwd), state: 'running', turns: 0, startedAt: now, updatedAt: now, config, outOffset: 0, seq: 0,
      // Where the CLI lets us choose, we do, so a restart before the first event still knows the session.
      ...(AGENT_CLI_ADAPTERS[config.kind].session === 'assigned' ? { cliSessionId: randomUUID() } : {}),
      // Named sessions share the CLI's own store, so the name includes this home to avoid resuming another LofiBot's session.
      ...(AGENT_CLI_ADAPTERS[config.kind].session === 'named' ? { cliSessionName: `lofibot-${createHash('sha1').update(this.options.dir).digest('hex').slice(0, 8)}-${key}` } : {}),
    }
    return this.turn(stored, task, false)
  }

  /** Send a follow-up to the same CLI conversation. */
  continue(key: string, text: string): AgentCliSessionInfo {
    const stored = this.read(key)
    if (!stored) throw new UserError(`unknown agent session ${key}`)
    if (stored.state === 'running') throw new UserError(`agent session ${key} is still running; wait for it or cancel it first`)
    if (!stored.cliSessionId && !stored.cliSessionName) throw new UserError(`agent session ${key} never reported a CLI session id, so it cannot be resumed`)
    return this.turn(stored, text, true)
  }

  private turn(stored: Stored, task: string, resume: boolean): AgentCliSessionInfo {
    const body = task.trim()
    if (!body) throw new UserError('agent task must not be empty')
    if (body.length > MAX_AGENT_CLI_TASK_CHARS) throw new UserError(`agent task is too long (max ${MAX_AGENT_CLI_TASK_CHARS} characters)`)
    if (stored.cliSessionId && !SESSION_ID.test(stored.cliSessionId)) throw new UserError('stored CLI session id is not a valid session id')
    const config = stored.config
    const adapter = AGENT_CLI_ADAPTERS[config.kind]
    const folder = this.folder(stored.key)
    const turn = stored.turns + 1
    const inFile = path.join(folder, `turn-${turn}.in`)
    const outFile = path.join(folder, `turn-${turn}.out`)
    const errFile = path.join(folder, `turn-${turn}.err`)
    const exitFile = path.join(folder, `turn-${turn}.exit`)
    fs.writeFileSync(inFile, body, { mode: 0o600 })
    const [inFd, outFd, errFd] = [fs.openSync(inFile, 'r'), fs.openSync(outFile, 'a', 0o600), fs.openSync(errFile, 'a', 0o600)]
    const assigned = adapter.session === 'assigned'
    const args = adapter.args(config, {
      name: stored.cliSessionName ?? stored.key,
      // A CLI whose id we chose gets it as `newId` on the first turn and `resumeId` afterwards.
      resumeId: resume ? stored.cliSessionId : undefined,
      newId: !resume && assigned ? stored.cliSessionId : undefined,
    })
    const command = config.command ?? resolveAgentCliCommand(config, this.env) ?? adapter.commands[0]!
    let child: ReturnType<typeof spawn>
    try {
      // The wrapper records the real exit status, which survives a LofiBot restart.
      child = spawn('/bin/sh', ['-c', '"$@"; printf %s "$?" > "$0"', exitFile, command, ...args], {
        cwd: stored.cwd, env: sessionEnv(this.env, config.env ?? [], folder), detached: true, stdio: [inFd, outFd, errFd],
      })
    } finally { for (const fd of [inFd, outFd, errFd]) fs.closeSync(fd) }
    child.unref()
    child.on('error', error => this.options.log?.(`[agent-cli] spawn failed key=${stored.key}: ${error.message}`))
    if (child.pid === undefined) {
      Object.assign(stored, { state: 'failed' as const, turns: turn, error: 'could not start the agent process', pid: undefined })
      this.write(stored)
      throw new UserError('could not start the agent process')
    }
    Object.assign(stored, { state: 'running' as const, turns: turn, pid: child.pid, outOffset: 0, error: undefined, exitCode: undefined, turnStartedAt: Date.now(), lastActivityAt: new Date().toISOString() })
    this.write(stored)
    this.options.log?.(`[agent-cli] turn start key=${stored.key} kind=${config.kind} turn=${turn} pid=${child.pid ?? '-'}`)
    this.watch(stored.key)
    return this.publicInfo(stored)
  }

  private watch(key: string): void {
    if (this.active.has(key)) return
    const stored = this.read(key)
    if (!stored) return
    const entry = { waiters: [] as Array<(info: AgentCliSessionInfo) => void>, lastText: '', polling: false, timer: undefined as unknown as NodeJS.Timeout }
    entry.timer = setInterval(() => this.poll(key), POLL_MS)
    this.active.set(key, entry)
  }

  private poll(key: string): void {
    const entry = this.active.get(key)
    if (!entry || entry.polling) return
    entry.polling = true
    try {
      this.reconcile(key)
      // `settle` removes the entry (and wakes its waiters) when this process ended the turn.
      // Otherwise another process may have ended it; its waiters here must still be woken.
      if (this.active.get(key) === entry) {
        const latest = this.read(key)
        if (!latest || latest.state !== 'running') {
          const waiters = entry.waiters.splice(0)
          this.release(key)
          if (latest) {
            const info = this.publicInfo(latest)
            try { this.options.onTurnEnd?.(info) } catch { /* observer failure never changes the session */ }
            for (const waiter of waiters) waiter(info)
          }
        }
      }
    } catch (error) {
      this.options.log?.(`[agent-cli] poll failed key=${key}: ${error instanceof Error ? error.message : String(error)}`)
    } finally { entry.polling = false }
  }

  /**
   * One advance of a session: read new output, then settle the turn if the CLI exited or
   * ran out of time. Safe with no watcher (a `lofibot agent status` after the starter
   * exited) and across processes: a per-session lock stops two readers from both
   * appending the same bytes or overwriting a cancel flag.
   */
  private reconcile(key: string): void {
    if (!fs.existsSync(path.join(this.folder(key), 'session.json'))) return
    this.locked(key, () => {
      const stored = this.read(key)
      if (!stored || stored.state !== 'running') return
      this.drain(stored)
      const fresh = this.read(key) ?? stored
      const exited = fs.existsSync(path.join(this.folder(key), `turn-${fresh.turns}.exit`)) || (fresh.pid !== undefined && !alive(fresh.pid))
      if (exited) {
        this.drain(this.read(key) ?? fresh) // lines written between the last read and exit
        this.finish(key)
        return
      }
      const limit = Math.min(MAX_AGENT_CLI_TIMEOUT_MS, fresh.config.timeoutMs ?? DEFAULT_AGENT_CLI_TIMEOUT_MS)
      if (fresh.turnStartedAt && Date.now() - fresh.turnStartedAt > limit) this.settle(key, 'failed', `agent turn timed out after ${Math.round(limit / 1000)}s`, true)
    })
  }

  /** Run `fn` holding the session lock, or return without running it if another process has it. */
  private locked<T>(key: string, fn: () => T, waitMs = 0): T | undefined {
    const lock = path.join(this.folder(key), 'lock')
    const deadline = Date.now() + waitMs
    for (;;) {
      try { fs.mkdirSync(lock, { mode: 0o700 }); break } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
        // A reader that died mid-turn must not wedge the session forever.
        try { if (Date.now() - fs.statSync(lock).mtimeMs > 10_000) { fs.rmdirSync(lock); continue } } catch { /* released meanwhile */ }
        if (Date.now() >= deadline) return undefined
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10)
      }
    }
    try { return fn() } finally { try { fs.rmdirSync(lock) } catch { /* already removed */ } }
  }

  /** Read newly written complete lines, persist their events, advance the offset. */
  private drain(stored: Stored): void {
    const file = path.join(this.folder(stored.key), `turn-${stored.turns}.out`)
    let size: number
    try { size = fs.statSync(file).size } catch { return }
    if (size <= stored.outOffset) return
    const fd = fs.openSync(file, 'r')
    let chunk: Buffer
    try { chunk = Buffer.alloc(size - stored.outOffset); fs.readSync(fd, chunk, 0, chunk.length, stored.outOffset) } finally { fs.closeSync(fd) }
    const cut = chunk.lastIndexOf(0x0a)
    if (cut < 0) return // wait for the rest of the line
    const lines = chunk.subarray(0, cut).toString('utf8').split('\n').filter(line => line.trim())
    const entry = this.active.get(stored.key)
    const log = path.join(this.folder(stored.key), 'events.jsonl')
    for (const line of lines) for (const parsed of parseAgentCliLine(stored.kind, line)) {
      const event: AgentCliEvent = { ...parsed, seq: ++stored.seq, at: new Date().toISOString(), turn: stored.turns, raw: line }
      fs.appendFileSync(log, JSON.stringify(event) + '\n', { mode: 0o600 })
      // A `session` event is authoritative; other events only fill an id that is still unknown.
      if (event.sessionId && (event.type === 'session' || !stored.cliSessionId) && SESSION_ID.test(event.sessionId)) stored.cliSessionId = event.sessionId
      // A failed assistant message (Pi) is an error report, never the answer.
      if (event.type === 'text' && event.text && !event.isError && entry) entry.lastText = event.text
      // Usage can arrive on any event (OpenCode and Pi report it per step or message).
      if (event.usage && (event.usage.input !== undefined || event.usage.output !== undefined)) {
        stored.usage = { input: (stored.usage?.input ?? 0) + (event.usage.input ?? 0), output: (stored.usage?.output ?? 0) + (event.usage.output ?? 0) }
      }
      if (event.type === 'result') {
        stored.result = event.text || entry?.lastText || stored.result
        if (event.costUsd !== undefined) stored.costUsd = (stored.costUsd ?? 0) + event.costUsd
        if (event.isError) stored.error = event.text || 'agent reported an error'
        else stored.error = undefined
      }
      try { this.options.onEvent?.(stored.key, event) } catch { /* observers must not break the stream */ }
    }
    this.options.beforeOffsetCommit?.(stored.key)
    stored.lastActivityAt = new Date().toISOString()
    stored.outOffset += cut + 1
    this.write(stored)
  }

  private finish(key: string): void {
    const stored = this.read(key)
    if (!stored || stored.state !== 'running') return void this.release(key)
    const folder = this.folder(key)
    let exitCode: number | undefined
    try { const raw = fs.readFileSync(path.join(folder, `turn-${stored.turns}.exit`), 'utf8').trim(); if (/^\d+$/.test(raw)) exitCode = Number(raw) } catch { /* killed before the wrapper wrote it */ }
    const turnEvents = this.events(key).filter(event => event.turn === stored.turns)
    const terminal = turnEvents.filter(event => event.type === 'result').at(-1)
    // Read from disk, not memory: after a restart the in-memory last message is gone.
    stored.result = terminal?.text || turnEvents.filter(event => event.type === 'text' && !event.isError).at(-1)?.text || stored.result
    stored.exitCode = exitCode
    let state: AgentCliState
    let error: string | undefined
    // The cancel mark is its own file: a flag inside session.json could be lost to a concurrent rewrite.
    if (fs.existsSync(path.join(folder, `turn-${stored.turns}.cancel`))) { state = 'cancelled'; error = 'cancelled by the owner' }
    else if (terminal) {
      // The CLI can exit 0 while reporting a failure (claude when not logged in, pi on a 401), so events decide.
      // Pi has no failing result event: its last assistant message carries the failure.
      const lastText = turnEvents.filter(event => event.type === 'text').at(-1)
      const failedLast = !terminal.isError && lastText?.isError === true
      const lastError = turnEvents.filter(event => event.type === 'error').at(-1)
      state = terminal.isError || failedLast ? 'failed' : 'completed'
      error = state === 'failed' ? (failedLast ? lastText!.text : terminal.text) || lastError?.text || 'agent reported an error' : undefined
      if (failedLast) stored.result = undefined
    } else {
      state = 'failed'
      let tail = ''
      try { tail = fs.readFileSync(path.join(folder, `turn-${stored.turns}.err`), 'utf8').trim().slice(-1500) } catch { /* no stderr */ }
      error = `agent exited ${exitCode ?? 'abnormally'} without a result${tail ? `: ${tail}` : ''}`
    }
    this.settle(key, state, error, false, stored)
  }

  private settle(key: string, state: AgentCliState, error: string | undefined, kill: boolean, loaded?: Stored): void {
    const stored = loaded ?? this.read(key)
    if (!stored || stored.state !== 'running') return void this.release(key)
    if (kill) killGroup(stored.pid, 'SIGKILL')
    stored.state = state
    stored.error = error
    stored.pid = undefined
    const entry = this.active.get(key)
    if (!stored.result && entry?.lastText) stored.result = entry.lastText
    this.write(stored)
    const info = this.publicInfo(stored)
    this.options.log?.(`[agent-cli] turn end key=${key} state=${state}${error ? ` error=${error.slice(0, 200)}` : ''}`)
    const waiters = entry?.waiters.splice(0) ?? []
    this.release(key)
    try { this.options.onTurnEnd?.(info) } catch { /* observer failure never changes the session */ }
    for (const waiter of waiters) waiter(info)
  }

  private release(key: string): void {
    const entry = this.active.get(key)
    if (!entry) return
    clearInterval(entry.timer)
    this.active.delete(key)
  }

  /** Stop the running turn (the whole process group) and mark the session cancelled. */
  cancel(key: string): AgentCliSessionInfo {
    const stored = this.read(key)
    if (!stored) throw new UserError(`unknown agent session ${key}`)
    if (stored.state !== 'running') return this.publicInfo(stored)
    fs.writeFileSync(path.join(this.folder(key), `turn-${stored.turns}.cancel`), new Date().toISOString(), { mode: 0o600 })
    killGroup(stored.pid)
    this.watch(key)
    // Escalate if the CLI ignores SIGTERM.
    const pid = stored.pid
    setTimeout(() => { if (pid !== undefined && alive(pid)) killGroup(pid, 'SIGKILL') }, 3000).unref()
    return this.publicInfo(stored)
  }

  /** Resolve when the current turn ends (immediately if none is running). */
  done(key: string): Promise<AgentCliSessionInfo> {
    const stored = this.read(key)
    if (!stored) return Promise.reject(new UserError(`unknown agent session ${key}`))
    if (stored.state !== 'running') return Promise.resolve(this.publicInfo(stored))
    this.watch(key)
    return new Promise(resolve => this.active.get(key)!.waiters.push(resolve))
  }

  /** After a LofiBot restart: re-attach to turns that were running, or settle them from disk. */
  recover(): AgentCliSessionInfo[] {
    const running = this.list().filter(info => info.state === 'running')
    for (const info of running) this.watch(info.key)
    return running
  }

  /** Stop watching without killing the CLIs; they keep running and `recover()` re-attaches. */
  detach(): void { for (const key of [...this.active.keys()]) this.release(key) }
}

/** The configured executable if it can be found; otherwise the first usual name for this CLI that is on PATH. */
export function resolveAgentCliCommand(config: AgentCliConfig, env: NodeJS.ProcessEnv): string | undefined {
  for (const command of config.command ? [config.command] : AGENT_CLI_ADAPTERS[config.kind].commands) {
    const found = resolveExecutable(command, env)
    if (found) return found
  }
  return undefined
}

export function oneOf<T extends string>(value: string | undefined, allowed: readonly T[], name: string): T | undefined {
  if (value === undefined) return undefined
  if (!(allowed as readonly string[]).includes(value)) throw new UserError(`${name} must be one of: ${allowed.join(', ')}`)
  return value as T
}

/** Owner configuration for the CLI that runs sessions. Claude Code is the default. */
export function agentCliConfig(env: NodeJS.ProcessEnv, overrides: Partial<AgentCliConfig> = {}): AgentCliConfig {
  const kind = overrides.kind ?? oneOf(env.LOFIBOT_AGENT_CLI, AGENT_CLI_KINDS, 'LOFIBOT_AGENT_CLI') ?? 'claude'
  const names = (env.LOFIBOT_AGENT_CLI_ENV ?? '').split(',').map(name => name.trim()).filter(name => /^[A-Z_][A-Z0-9_]*$/.test(name))
  return {
    kind,
    ...(env.LOFIBOT_AGENT_CLI_COMMAND ? { command: env.LOFIBOT_AGENT_CLI_COMMAND } : {}),
    ...(env.LOFIBOT_AGENT_CLI_MODEL ? { model: env.LOFIBOT_AGENT_CLI_MODEL } : {}),
    ...(env.LOFIBOT_AGENT_CLI_PERMISSION ? { permissionMode: env.LOFIBOT_AGENT_CLI_PERMISSION } : {}),
    ...(env.LOFIBOT_AGENT_CLI_SANDBOX ? { sandbox: oneOf(env.LOFIBOT_AGENT_CLI_SANDBOX, ['read-only', 'workspace-write', 'danger-full-access'] as const, 'LOFIBOT_AGENT_CLI_SANDBOX') } : {}),
    env: names,
    ...overrides,
  }
}

/**
 * The Worker backend is on when the owner configured a CLI (`LOFIBOT_AGENT_CLI`) or asked
 * for it (`LOFIBOT_WORKER_BACKEND=agent-cli`); `builtin` forces the framework Worker.
 */
export function agentCliWorkerEnabled(env: NodeJS.ProcessEnv): boolean {
  if (env.LOFIBOT_WORKER_BACKEND === 'builtin') return false
  return env.LOFIBOT_WORKER_BACKEND === 'agent-cli' || !!env.LOFIBOT_AGENT_CLI
}

/** Whether `command` (a bare name looked up on PATH, or an absolute path) can be executed. */
export function resolveExecutable(command: string, env: NodeJS.ProcessEnv): string | undefined {
  const candidates = path.isAbsolute(command) ? [command] : (env.PATH ?? '').split(path.delimiter).filter(Boolean).map(dir => path.join(dir, command))
  for (const file of candidates) {
    try { fs.accessSync(file, fs.constants.X_OK); if (fs.statSync(file).isFile()) return file } catch { /* next */ }
  }
  return undefined
}
