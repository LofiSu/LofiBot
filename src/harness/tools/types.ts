import { type BrowserErrands } from '../../env/browser-errands.ts'
import {
type FillTarget,
type FillVault
} from '../../env/fill-vault.ts'
import type { FeaturePrPublisher } from '../../env/git-publish.ts'
import type { LocalAgentRegistry } from '../../env/local-agents.ts'
import type { SkillRegistry } from '../../env/skills.ts'
import { type SessionMemory } from '../../memory/tools.ts'
import { type VerificationRecord } from '../../memory/verification.ts'
import type { Metrics } from '../../metrics/metrics.ts'
import { UserError } from '../../shared/errors.ts'
import type { EnvPort,EnvRunOptions,RolePortFor,RolePorts } from '../../shared/ports.ts'
import type { Role,Ticket } from '../../shared/types.ts'
import type { Store } from '../../store/sqlite.ts'
import { cancelOwnedJob } from '../jobs.ts'
import type { McpToolSourceLike } from '../mcp.ts'
import type { ToolSpec } from '../model.ts'
import { type TeamRegistry } from '../team.ts'
import type { AgentTracing } from '../tracing.ts'


export interface ToolSession {
  mcpCatalogVersion?: string
  tracing?: AgentTracing
  turnId?: string
  step?: number
  sessionId: string
  role: Role
  ticketId?: string
  captureVerification?: (record: VerificationRecord) => void
  deferredApprovalId?: string
}


/** Role-discriminated tool context. Workers receive WorkerPorts, never the Engine. */
export type ToolContext = {
  [R in Role]: {
    sessionId: string
    role: R
    ticketId?: string
    captureVerification?: ToolSession['captureVerification']
    callId?: string
    deferredApprovalId?: string
    ports: RolePortFor<R>
  }
}[Role]


export interface ToolDeps {
  tracing?: AgentTracing
  memory?: SessionMemory
  /** Runtime derives the scope; model arguments never supply source ticket grants. */
  recallContext?: (session: ToolSession, query: string) => readonly string[]
  /** Current-session original journal lookup; the model cannot supply a session ID. */
  readContextEntry?: (session: ToolSession, entryId: string, offset: number) => unknown
  restrictedToolPermissions?: boolean
  assertCurrentToolPermissions?: () => void
  store: Store
  ports: RolePorts
  env: EnvPort
  metrics: Metrics
  redact: (text: string) => string
  log: (line: string) => void
  cancelJob?: (jobId: string, owner: { sessionId: string; ticketId?: string }) => ReturnType<typeof cancelOwnedJob>
  childJobsEnabled?: boolean
  scheduleJob: (job: { id: string; sessionId: string; ticketId: string }) => void
  routerTurn: (prompt: string) => Promise<void>
  finalizeDesktopReply?: (ticketId: string, draft: string, thread: string | undefined) =>
    Promise<{ text: string; eligible: () => boolean; previewId?: string } | { held: true } | undefined>
  /** Start a Worker for a ticket the Router just opened. */
  launchWork?: (ticketId: string) => void
  /** Append a nudge to the worker session journal (same effect as Watchdog.nudge). */
  nudge?: (sessionId: string, ticketId: string) => void
  teams?: TeamRegistry
  /** External MCP servers. Worker-only: the Router and Watchdog keep their surface. */
  mcp?: McpToolSourceLike
  /** Owner-configured local specialist agents. Absent means delegation is unavailable. */
  localAgents?: LocalAgentRegistry
  /** Owner-authored playbooks. Absent means read_skill is unavailable. */
  skills?: SkillRegistry
  /** Host-side peanut/ PR publisher; absent means publish_feature_pr is unavailable. */
  publishFeaturePr?: FeaturePrPublisher
  /**
   * Fill-only vault and form adapter. Absent means the vault tools do not
   * exist; a vault without a target can list entries but cannot fill.
   */
  fill?: { vault: FillVault; target?: FillTarget }
  /** Owner-configured browser errands. Absent means the browser tools are off. */
  browserErrands?: BrowserErrands
  scheduleFollowUp?: (ticketId: string, dueAt: number, instruction: string) => unknown
}


export interface ToolDef extends ToolSpec {
  roles: Role[]
  run: (args: Record<string, unknown>, ctx: ToolContext) => Promise<unknown>
}


export type ToolRun<R extends Role> = (
  args: Record<string, unknown>,
  ctx: Extract<ToolContext, { role: R }>,
) => Promise<unknown>


export const schema = (properties: Record<string, { type: string; description?: string }> = {}): ToolSpec['parameters'] => ({
  type: 'object',
  properties,
  additionalProperties: true,
})


export function guard<R extends Role>(role: R, name: string, run: ToolRun<R>): ToolDef['run'] {
  return (args, ctx) => {
    if (ctx.role !== role) throw new UserError(`tool ${name} is not available to ${ctx.role}`)
    return run(args, ctx as Extract<ToolContext, { role: R }>)
  }
}


export interface WorkerToolDeps {
  store: Store
  env: EnvPort
  log: (line: string) => void
  redact: (text: string) => string
  cancelJob?: (jobId: string, owner: { sessionId: string; ticketId?: string }) => ReturnType<typeof cancelOwnedJob>
  childJobsEnabled?: boolean
  scheduleJob: (job: { id: string; sessionId: string; ticketId: string }) => void
  routerTurn: (prompt: string) => Promise<void>
  teams?: TeamRegistry
  publishFeaturePr?: FeaturePrPublisher
  fill?: { vault: FillVault; target?: FillTarget }
}


export type FillTools = NonNullable<WorkerToolDeps['fill']>


export function ticketOf(store: Store, ctx: { ticketId?: string }): Ticket | undefined {
  if (!ctx.ticketId) return undefined
  return store.getDoc<Ticket>('ticket', ctx.ticketId)
}


/** Speculative mutations stay in a scratch workdir, or are refused when isolation is unavailable. */
export function mutableMode(store: Store, env: EnvPort, ctx: { ticketId?: string }): EnvRunOptions {
  const ticket = ticketOf(store, ctx)
  // A worker turn can outlive its ticket (watchdog failure, human stop, discard).
  // It must not keep mutating the durable workspace after that.
  if (ticket?.ended) throw new UserError(`ticket ${ticket.id} has ended (${ticket.ended.outcome})`)
  if (!ticket?.speculative) return { isolated: false }
  // Delivery is only safe when scratch can be promoted as well as discarded.
  if (!env.discardIsolated || !env.promoteIsolated) {
    throw new UserError('speculative workers are read-only without an isolated workdir')
  }
  return { isolated: true }
}


export function readMode(store: Store, env: EnvPort, ctx: { ticketId?: string }): EnvRunOptions {
  const ticket = ticketOf(store, ctx)
  return { isolated: ticket?.speculative === true && Boolean(env.discardIsolated) }
}
