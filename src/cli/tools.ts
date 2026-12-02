import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { ToolRegistry } from '../harness/tools.ts'
import { McpToolSource, type McpToolSourceLike } from '../harness/mcp.ts'
import { parseMcpServers } from '../harness/mcp-config.ts'
import { restrictedToolPermissions, storedRestrictedToolPermissions } from '../harness/tool-permissions.ts'
import { TeamRegistry } from '../harness/team.ts'
import { Store } from '../store/sqlite.ts'
import { SessionMemory } from '../memory/tools.ts'
import { Metrics } from '../metrics/metrics.ts'
import { loadLocalAgents, LocalAgentRegistry } from '../env/local-agents.ts'
import { SkillRegistry } from '../env/skills.ts'
import { BrowserErrands, loadBrowserErrands } from '../env/browser-errands.ts'
import { FillVault, fillVaultPath } from '../env/fill-vault.ts'
import { FeaturePrPublisher } from '../env/git-publish.ts'
import { githubRepoFromEnv } from '../channels/github-source.ts'
import { redactSecrets, secretValues } from '../env/sanitize.ts'
import type { EnvPort, RolePorts } from '../shared/ports.ts'
import type { Role } from '../shared/types.ts'

const USAGE = 'usage: lofibot tools [--role router|worker|watchdog] [--session <id>] [--json] [--discover] [--executions]'
interface Options { role: Role; session?: string; json: boolean; discover: boolean; executions: boolean }
interface Diagnostic { source: string; code: string }
const deny = (): never => { throw new Error('Tool diagnostics cannot execute tools') }
const denyAsync = async (): Promise<never> => deny()

function parseOptions(args: readonly string[]): Options {
  const options: Options = { role: 'worker', json: false, discover: false, executions: false }
  for (let i = 0; i < args.length; i++) {
    const flag = args[i]
    if (flag === '--json') options.json = true
    else if (flag === '--executions') options.executions = true
    else if (flag === '--discover') options.discover = true
    else if (flag === '--role') {
      const role = args[++i]
      if (role !== 'router' && role !== 'worker' && role !== 'watchdog') throw new Error(USAGE)
      options.role = role
    } else if (flag === '--session') {
      const session = args[++i]
      if (!session || session.startsWith('--') || session.length > 512 || /[\u0000-\u001f]/.test(session)) throw new Error(USAGE)
      options.session = session
    } else throw new Error(USAGE)
  }
  if (options.executions && (options.discover || options.session || options.role !== 'worker')) throw new Error(USAGE)
  return options
}

/** Configuration preview, never a claim that a running session can execute a tool.
 * The shared registry produces all tool names/schemas/role restrictions. Its
 * handlers are never called; host ports are deliberately non-executing. */
export async function runToolsCommand(home: string, args: readonly string[], env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const options = parseOptions(args)
  if (options.executions) {
    let executions: Array<Record<string, unknown>> = []
    if (fs.existsSync(path.join(home, 'lofibot.db'))) {
      const saved = Store.openReadOnly(home)
      try { executions = saved.listToolExecutionSummaries() }
      finally { saved.close() }
    }
    if (options.json) console.log(JSON.stringify({ mode: 'saved-executions', executions }, null, 2))
    else {
      console.log(`Saved tool executions: ${executions.length}`)
      for (const item of executions) console.log(`${item.startedAt ?? ''}\t${item.tool ?? ''}\t${item.outcome ?? ''}\t${item.errorCode ?? ''}\t${item.executionId ?? ''}`)
    }
    return
  }
  const diagnostics: Diagnostic[] = []
  const inspect = <T>(source: string, read: () => T, fallback: T): T => {
    try { return read() } catch { diagnostics.push({ source, code: 'INVALID_CONFIG' }); return fallback }
  }
  let restricted = restrictedToolPermissions(env)
  if (fs.existsSync(path.join(home, 'lofibot.db'))) {
    let saved: Store | undefined
    try {
      saved = Store.openReadOnly(home)
      restricted ||= storedRestrictedToolPermissions(saved)
    } catch { throw new Error('Tool diagnostics cannot read saved tool policy safely') }
    finally { saved?.close() }
  }
  const mcpConfigs = inspect('mcp', () => parseMcpServers(env.LOFIBOT_MCP_SERVERS?.trim() ? JSON.parse(env.LOFIBOT_MCP_SERVERS) : undefined), [])
  const agents = inspect('local-agents', () => loadLocalAgents(home, env), [])
  const skills = inspect('skills', () => SkillRegistry.fromHome(home, () => diagnostics.push({ source: 'skills', code: 'INVALID_CONFIG' })), new SkillRegistry([]))
  const browser = inspect('browser', () => loadBrowserErrands(home, env), undefined)
  const repo = inspect('publisher', () => githubRepoFromEnv(env), undefined)
  const secrets = [...secretValues(env), ...mcpConfigs.flatMap(config => secretValues(config.env))]
  const redact = (value: string): string => redactSecrets(value, secrets)
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'lofibot-tool-preview-'))
  let store: Store | undefined
  let mcp: McpToolSourceLike | undefined
  let discovery = 'not-requested'
  // Do not read vault values merely to print a directory. A private file is
  // only evidence of presence; its contents and sandbox viability stay unknown.
  const vaultPresent = inspect('vault', () => {
    const file = fillVaultPath(home, env)
    if (!fs.existsSync(file)) return false
    const stat = fs.lstatSync(file)
    if (!stat.isFile() || (stat.mode & 0o077) !== 0) throw new Error('unsafe vault')
    return true
  }, false)
  try {
    store = new Store(temporary)
    if (options.discover) {
      if (restricted) discovery = 'restricted'
      else if (options.role !== 'worker') discovery = 'not-applicable'
      else {
        discovery = 'requested'
        mcp = new McpToolSource(mcpConfigs, {
          workspaceDir: path.join(temporary, 'mcp'), baseEnv: env,
          redact, metrics: { increment: () => {} }, spill: { put: deny },
          log: line => { if (/skipping|failed/.test(line)) diagnostics.push({ source: 'mcp', code: 'DISCOVERY_FAILED' }) },
        })
      }
    }
    const ports = new Proxy({}, { get: () => new Proxy({}, { get: () => deny }) }) as RolePorts
    const blockedEnv: EnvPort = { bash: denyAsync, readFile: denyAsync, writeFile: denyAsync }
    const registry = new ToolRegistry({
      store, ports, env: blockedEnv, memory: new SessionMemory(store, redact),
      metrics: new Metrics(temporary), redact, log: () => {}, restrictedToolPermissions: restricted,
      scheduleJob: deny, routerTurn: denyAsync, launchWork: deny, nudge: deny,
      scheduleFollowUp: deny, readContextEntry: deny,
      teams: new TeamRegistry(store), mcp,
      ...(agents.length ? { localAgents: new LocalAgentRegistry(agents, { env, workspace: deny }) } : {}),
      ...(skills.size ? { skills } : {}),
      ...(browser ? { browserErrands: new BrowserErrands({ kind: browser.driver.kind, run: denyAsync }, browser) } : {}),
      ...(repo ? { publishFeaturePr: new FeaturePrPublisher({ repo, workspace: deny, git: denyAsync, gh: denyAsync, assertCredentialsHidden: deny }) } : {}),
      ...(vaultPresent ? { fill: { vault: FillVault.fromDocument({}) } } : {}),
    })
    const catalog = await registry.catalogFor(options.role, options.session)
    const tools = catalog.entries().map(tool => ({
      name: redact(tool.name), source: tool.source, provider: tool.source, module: tool.module, roles: tool.roles,
      availability: vaultPresent && ['list_vault_entries','prepare_fill','fill_credential'].includes(tool.name) && tool.availability === 'available' ? 'unverified' : tool.availability,
      reason: !tool.roles.includes(options.role) ? 'ROLE_NOT_ALLOWED' : tool.availability === 'restricted' ? 'TOOL_PERMISSIONS_RESTRICTED' : tool.reason ?? 'CONFIGURED_NOT_EXECUTION_VERIFIED',
      ...(vaultPresent && ['list_vault_entries','prepare_fill','fill_credential'].includes(tool.name) ? { reason: 'VAULT_CONTENT_NOT_INSPECTED' } : {}),
      execution: 'unverified',
      executionPolicy: tool.execution,
    }))
    const report = { mode: 'configuration-preview', role: options.role,
      sessionScope: options.session ? 'specified-session-identity-only' : 'no-session-selected',
      restricted, discovery, mcp: { configuredServers: mcpConfigs.length, discovery },
      tools, diagnostics,
      limitations: ['No running session, ticket authorization, sandbox, executable, or credentials were verified.',
        'MCP discovery starts configured servers only with --discover; no tool is invoked.',
        'Vault contents are not inspected. Available means the configuration catalog exposes a tool, not that execution will succeed.'],
    }
    if (options.json) console.log(JSON.stringify(report, null, 2))
    else {
      console.log(`Tool configuration preview · role=${options.role} · MCP discovery=${discovery}`)
      for (const tool of tools) console.log(`${tool.name}\t${tool.availability}\t${tool.module}/${tool.source}${tool.reason ? `\t${tool.reason}` : ''}`)
      for (const diagnostic of diagnostics) console.log(`${diagnostic.source}: ${diagnostic.code}`)
      console.log(report.limitations.join('\n'))
    }
  } finally {
    try { await mcp?.close() } finally {
      store?.close()
      fs.rmSync(temporary, { recursive: true, force: true })
    }
  }
}
