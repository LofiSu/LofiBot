import fs from 'node:fs'
import path from 'node:path'
import { UserError } from '../shared/errors.ts'
import { AgentCliRunner, type AgentCliConfig, type AgentCliEvent, type AgentCliKind, type AgentCliSessionInfo } from '../env/agent-cli.ts'

export const AGENT_USAGE = `lofibot agent start <key> [--dir <path>] [--kind claude|codex] [--model <m>] [--permission-mode <m>]
                     [--sandbox read-only|workspace-write|danger-full-access] [--timeout-min <n>] [--wait] <task...|->
lofibot agent continue <key> [--wait] <text...|->   send a follow-up to the same CLI session
lofibot agent status [key] [--json]                  one session, or all of them
lofibot agent events <key> [--after <seq>] [--raw]   what the agent did, step by step
lofibot agent cancel <key>
lofibot agent open <key>                             print the command that opens this session in the native CLI`

export interface AgentCommandIo {
  home: string
  env: NodeJS.ProcessEnv
  out: (line: string) => void
  stdin?: () => string
}

function parse(args: string[], valueFlags: readonly string[], boolFlags: readonly string[]): { positional: string[]; values: Map<string, string>; flags: Set<string> } {
  const positional: string[] = []
  const values = new Map<string, string>()
  const flags = new Set<string>()
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!
    if (valueFlags.includes(arg)) {
      const value = args[++index]
      if (value === undefined) throw new UserError(`${arg} needs a value`)
      values.set(arg, value)
    } else if (boolFlags.includes(arg)) flags.add(arg)
    else if (arg.startsWith('--')) throw new UserError(`unknown option ${arg}\n${AGENT_USAGE}`)
    else positional.push(arg)
  }
  return { positional, values, flags }
}

function oneOf<T extends string>(value: string | undefined, allowed: readonly T[], name: string): T | undefined {
  if (value === undefined) return undefined
  if (!(allowed as readonly string[]).includes(value)) throw new UserError(`${name} must be one of: ${allowed.join(', ')}`)
  return value as T
}

/** Owner configuration for the CLI that runs sessions. Claude Code is the default. */
export function agentCliConfig(env: NodeJS.ProcessEnv, overrides: Partial<AgentCliConfig> = {}): AgentCliConfig {
  const kind = overrides.kind ?? oneOf(env.LOFIBOT_AGENT_CLI, ['claude', 'codex'] as const, 'LOFIBOT_AGENT_CLI') ?? 'claude'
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

export function agentSessionsDir(home: string): string { return path.join(home, 'agent-sessions') }

/** The command that continues this exact conversation in the CLI's own interface. */
export function agentOpenCommand(info: AgentCliSessionInfo): string {
  if (!info.cliSessionId) throw new UserError('this session never reported a CLI session id, so it cannot be opened yet')
  const quoted = `'${info.cwd.replace(/'/g, `'\\''`)}'`
  return `cd ${quoted} && ${info.kind === 'claude' ? 'claude --resume' : 'codex resume'} ${info.cliSessionId}`
}

function describe(info: AgentCliSessionInfo): string {
  const detail = info.state === 'failed' || info.state === 'cancelled' ? info.error : info.result
  return `${info.key}\t${info.kind}\t${info.state}\tturns=${info.turns}\t${info.cliSessionId ?? '-'}${detail ? `\t${detail.replace(/\s+/g, ' ').slice(0, 120)}` : ''}`
}

function eventLine(event: AgentCliEvent): string {
  const head = `#${event.seq} t${event.turn} ${event.type}`
  if (event.type === 'tool_call') return `${head} ${event.tool ?? ''} ${JSON.stringify(event.input ?? {}).slice(0, 200)}`
  if (event.type === 'tool_result') return `${head}${event.isError ? ' (error)' : ''} ${typeof event.output === 'string' ? event.output.slice(0, 200) : JSON.stringify(event.output ?? '').slice(0, 200)}`
  if (event.type === 'text' || event.type === 'result' || event.type === 'error') return `${head}${event.isError ? ' (error)' : ''} ${(event.text ?? '').replace(/\s+/g, ' ').slice(0, 300)}`
  return head
}

/** Returns the process exit code. Throws UserError for bad input. */
export async function runAgentCommand(args: string[], io: AgentCommandIo): Promise<number> {
  const [sub, ...rest] = args
  const runner = new AgentCliRunner({ dir: agentSessionsDir(io.home), env: io.env })
  const taskText = (words: string[]): string => words.length === 1 && words[0] === '-' ? (io.stdin?.() ?? fs.readFileSync(0, 'utf8')) : words.join(' ')
  const finish = async (key: string, wait: boolean): Promise<number> => {
    if (!wait) { runner.detach(); return 0 } // the CLI keeps running; `status` and `events` read it later
    const info = await runner.done(key)
    io.out(describe(info))
    if (info.result) io.out(info.result)
    return info.state === 'completed' ? 0 : 1
  }
  switch (sub) {
    case 'start': {
      const { positional, values, flags } = parse(rest, ['--dir', '--kind', '--model', '--permission-mode', '--sandbox', '--timeout-min'], ['--wait'])
      const [key, ...words] = positional
      if (!key || !words.length) throw new UserError(`usage:\n${AGENT_USAGE}`)
      const timeoutMin = values.has('--timeout-min') ? Number(values.get('--timeout-min')) : undefined
      if (timeoutMin !== undefined && (!Number.isFinite(timeoutMin) || timeoutMin <= 0)) throw new UserError('--timeout-min must be a positive number')
      const config = agentCliConfig(io.env, {
        ...(values.has('--kind') ? { kind: oneOf(values.get('--kind'), ['claude', 'codex'] as const, '--kind') as AgentCliKind } : {}),
        ...(values.has('--model') ? { model: values.get('--model') } : {}),
        ...(values.has('--permission-mode') ? { permissionMode: values.get('--permission-mode') } : {}),
        ...(values.has('--sandbox') ? { sandbox: oneOf(values.get('--sandbox'), ['read-only', 'workspace-write', 'danger-full-access'] as const, '--sandbox') } : {}),
        ...(timeoutMin !== undefined ? { timeoutMs: Math.round(timeoutMin * 60_000) } : {}),
      })
      const cwd = values.get('--dir') ? path.resolve(values.get('--dir')!) : path.join(io.home, 'agent-workspaces', key)
      if (!values.has('--dir')) fs.mkdirSync(cwd, { recursive: true, mode: 0o700 })
      const info = runner.start(key, cwd, taskText(words), config)
      io.out(`started ${info.key} (${info.kind}) in ${info.cwd}`)
      return finish(key, flags.has('--wait'))
    }
    case 'continue': {
      const { positional, flags } = parse(rest, [], ['--wait'])
      const [key, ...words] = positional
      if (!key || !words.length) throw new UserError(`usage:\n${AGENT_USAGE}`)
      const info = runner.continue(key, taskText(words))
      io.out(`continuing ${info.key} (turn ${info.turns})`)
      return finish(key, flags.has('--wait'))
    }
    case 'status': {
      const { positional, flags } = parse(rest, [], ['--json'])
      const [key] = positional
      const list = key ? [runner.info(key)].filter((info): info is AgentCliSessionInfo => !!info) : runner.list()
      if (key && !list.length) throw new UserError(`unknown agent session ${key}`)
      if (flags.has('--json')) io.out(JSON.stringify(key ? list[0] : list, null, 2))
      else if (!list.length) io.out('no agent sessions')
      else for (const info of list) io.out(describe(info))
      return 0
    }
    case 'events': {
      const { positional, values, flags } = parse(rest, ['--after'], ['--raw'])
      const [key] = positional
      if (!key) throw new UserError(`usage:\n${AGENT_USAGE}`)
      if (!runner.info(key)) throw new UserError(`unknown agent session ${key}`)
      const after = values.has('--after') ? Number(values.get('--after')) : 0
      if (!Number.isInteger(after) || after < 0) throw new UserError('--after must be a non-negative integer')
      for (const event of runner.events(key, after)) io.out(flags.has('--raw') ? event.raw : eventLine(event))
      return 0
    }
    case 'cancel': {
      const [key] = parse(rest, [], []).positional
      if (!key) throw new UserError(`usage:\n${AGENT_USAGE}`)
      const info = runner.cancel(key)
      runner.detach()
      io.out(info.state === 'running' ? `cancelling ${key}` : describe(info))
      return 0
    }
    case 'open': {
      const [key] = parse(rest, [], []).positional
      const info = key ? runner.info(key) : undefined
      if (!info) throw new UserError(key ? `unknown agent session ${key}` : `usage:\n${AGENT_USAGE}`)
      if (info.state === 'running') io.out('# still running: wait for it to finish (or cancel it) before opening it interactively')
      io.out(agentOpenCommand(info))
      return 0
    }
    default:
      io.out(AGENT_USAGE)
      return sub ? 1 : 0
  }
}
