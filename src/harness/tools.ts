import { redactUnknown } from '../env/sanitize.ts'
import { grantTicketSpill } from '../memory/acl.ts'
import type { MemoryImage } from '../memory/image.ts'
import { memorySpec,supportsSessionMemory,transcriptSpec,type SessionMemory } from '../memory/tools.ts'
import { UserError } from '../shared/errors.ts'
import type { Role } from '../shared/types.ts'
import type { ToolCall,ToolSpec } from './model.ts'
import { workerSessionId } from './session.ts'
import { assertRestrictedToolCall,restrictedToolVisible } from './tool-permissions.ts'
import { browserErrandTools } from './tools/browser.ts'
import { artifactTools } from './tools/artifacts.ts'
import { ToolCatalog,type CatalogTool } from './tools/catalog.ts'
import { contextEntryTool,scheduleFollowUpTool } from './tools/context.ts'
import { localAgentTools,skillTools } from './tools/delegation.ts'
import { ToolExecutor } from './tools/executor.ts'
import { builtinInputSchema } from './tools/input-schema.ts'
import { listTasks,mainAgentTools } from './tools/router.ts'
import type { ToolContext,ToolDef,ToolDeps,ToolSession } from './tools/types.ts'
import { watchdogTools } from './tools/watchdog.ts'
import { executorTools } from './tools/worker.ts'
export type { ToolContext,ToolDeps,ToolSession } from './tools/types.ts'


export class ToolRegistry {
  private readonly tools: ToolDef[]
  private readonly redact: (text: string) => string
  private readonly executor = new ToolExecutor()

  constructor(private readonly deps: ToolDeps) {
    this.redact = deps.redact
    const { store, log, metrics } = deps
    this.tools = [
      listTasks(store),
      ...(deps.readContextEntry ? [contextEntryTool(deps.readContextEntry)] : []),
      ...mainAgentTools(deps.ports.router, deps, store, log),
      ...executorTools(deps.ports.worker, {
        store,
        env: deps.env,
        log,
        scheduleJob: deps.scheduleJob,
        childJobsEnabled: deps.childJobsEnabled,
        cancelJob: deps.cancelJob,
        redact: deps.redact,
        routerTurn: deps.routerTurn,
        teams: deps.teams,
        publishFeaturePr: deps.publishFeaturePr,
        fill: deps.fill,
      }),
      ...watchdogTools(deps.ports.watchdog, { env: deps.env, log, metrics, nudge: deps.nudge }),
      ...(deps.mcp?.readArtifact && deps.mcp.releaseArtifact ? artifactTools(deps.mcp) : []),
      ...(deps.localAgents ? localAgentTools(deps.localAgents, store, log) : []),
      ...(deps.skills ? skillTools(deps.skills) : []),
      ...(deps.browserErrands ? browserErrandTools(deps.browserErrands, store) : []),
      ...(deps.scheduleFollowUp ? [scheduleFollowUpTool(deps.scheduleFollowUp)] : []),
    ].map(tool => ({ ...tool, parameters: builtinInputSchema(tool) }))
  }

  async memoryIndexAsync(session: ToolSession, query?: string): Promise<string | undefined> {
    try { await this.memoryFor(session.role, session.sessionId)?.indexAsync(session, query) } catch { /* Fail soft. */ }
    return this.memoryIndex(session, query)
  }

  memoryIndex(session: ToolSession, query?: string): string | undefined {
    let index: string | undefined
    try { index = this.memoryFor(session.role, session.sessionId)?.index(session, query) } catch { /* Fail soft. */ }
    let recalled: readonly string[] = []
    if (session.role === 'worker' && query?.trim()) {
      try { recalled = this.deps.recallContext?.(session, query) ?? [] } catch { /* Keep curated navigation. */ }
    }
    const combined = [index, ...recalled].filter(Boolean).join('\n')
    return combined ? this.redact(combined) : undefined
  }

  /** Preserve full results in the existing spill store; only Workers can recall them.
   * The caller persists raw journal content separately from this context preview. */
  spillContext(content: string, session: ToolSession, limitChars = 16_000): { content: string; spillId?: string } {
    if (!Number.isSafeInteger(limitChars) || limitChars < 1) throw new UserError('Invalid context spill limit')
    const safe = this.redact(content)
    if (safe.length <= limitChars || session.role !== 'worker') return { content: safe }
    return this.deps.store.atomic(() => {
      const spillId = this.deps.store.putSpill(safe)
      this.deps.store.grantSpill(spillId, `session:${session.sessionId}`)
      if (session.ticketId && session.sessionId === workerSessionId(session.ticketId)) {
        grantTicketSpill(this.deps.store, spillId, session.ticketId)
      }
      return { spillId, content: JSON.stringify({
        type: 'context-spill', spillId, preview: safe.slice(0, 500), totalChars: safe.length,
        read: { tool: 'read_object', id: spillId, offset: 0 },
      }) }
    })
  }

  async catalogFor(role: Role, sessionId?: string, mcpSpecs?: ToolSpec[]): Promise<ToolCatalog> {
    this.deps.assertCurrentToolPermissions?.()
    const definitions: CatalogTool[] = this.tools.map(tool => {
      let reason: string | undefined
      if (['start_job','spawn_team'].includes(tool.name) && this.deps.childJobsEnabled !== true) reason = 'CHILD_EXECUTOR_UNCONFIGURED'
      if (tool.name === 'create_worker') reason = 'REPLACED_BY_DISPATCH_WORK'
      if (['spawn_team','team_status','complete_team'].includes(tool.name) && !this.deps.teams) reason = 'TEAM_EXECUTOR_UNCONFIGURED'
      if (tool.name === 'publish_feature_pr' && !this.deps.publishFeaturePr) reason = 'PUBLISHER_UNCONFIGURED'
      if (tool.name === 'dispatch_work' && !this.deps.launchWork) reason = 'WORK_LAUNCHER_UNCONFIGURED'
      if (tool.name === 'nudge_worker' && !this.deps.nudge) reason = 'NUDGE_UNCONFIGURED'
      const restricted = this.deps.restrictedToolPermissions && !restrictedToolVisible(tool.name)
      return { ...tool, source: 'builtin', module: ['bash','read_file','write_file'].includes(tool.name) ? 'M9' : 'M1',
        availability: !tool.roles.includes(role) ? 'disabled' : restricted ? 'restricted' : reason ? 'unconfigured' : 'available',
        ...(reason ? {reason} : {}),
        description: this.deps.restrictedToolPermissions && tool.name === 'request_approval'
          ? 'Ask an owner question with clarification: true, or request an exact deferred publish with publish and resume_publish: true.' : tool.description,
      }
    })
    if (this.memoryFor(role, sessionId)) {
      const memory = this.deps.restrictedToolPermissions ? { ...memorySpec, anthropicType: undefined,
        description: 'Read persistent notes available to this session.',
        parameters: { type: 'object' as const, required: ['command'], additionalProperties: false,
          properties: { command: {type:'string',enum:['view']},path:{type:'string'},view_range:{type:'array',items:{type:'integer'},minItems:2,maxItems:2} } },
      } : memorySpec
      for (const spec of [memory, transcriptSpec]) definitions.push({ ...spec, roles:[role],source:'memory',module:'M6',availability:'available' })
    }
    if (!this.deps.restrictedToolPermissions && role === 'worker' && this.deps.mcp) {
      for (const spec of mcpSpecs ?? await this.deps.mcp.specs()) definitions.push({ ...spec,roles:['worker'],source:'mcp',module:'M1',availability:'available' })
    }
    return new ToolCatalog(definitions)
  }

  async specsFor(role: Role, sessionId?: string): Promise<ToolSpec[]> {
    return (await this.catalogFor(role, sessionId)).specs()
  }

  async snapshotFor(role: Role, sessionId?: string): Promise<{tools:ToolSpec[];mcpCatalogVersion?:string}> {
    this.deps.assertCurrentToolPermissions?.()
    const snapshot = role === 'worker' && !this.deps.restrictedToolPermissions
      ? await this.deps.mcp?.snapshot?.() : undefined
    return {tools:(await this.catalogFor(role,sessionId,snapshot?.tools)).specs(),
      ...(snapshot?{mcpCatalogVersion:snapshot.version}:{})}
  }

  async invoke(call: ToolCall, session: ToolSession, captureImage?: (read: () => MemoryImage | undefined) => void): Promise<unknown> {
    const trustedName = this.tools.find(tool => tool.name === call?.name)?.name
      ?? ([memorySpec.name,transcriptSpec.name].includes(call?.name) ? call.name : undefined)
    return this.executor.execute({ call, tracing:session.tracing ?? this.deps.tracing, store:this.deps.store,
      scope:{sessionId:session.sessionId,role:session.role,ticketId:session.ticketId,turnId:session.turnId,step:session.step},trustedName,
      authorize: () => {
        this.deps.assertCurrentToolPermissions?.()
        // Envelope validation must precede argument-dependent restricted checks.
      },
      resolve: async () => {
        if (this.deps.restrictedToolPermissions) assertRestrictedToolCall(call, session.deferredApprovalId)
        const catalog = await this.catalogFor(session.role, session.sessionId)
        const deferred = call.name === 'publish_feature_pr' && session.deferredApprovalId
          && call.args.approvalId === session.deferredApprovalId && this.deps.publishFeaturePr
        return deferred ? this.tools.find(tool => tool.name === call.name)! : catalog.resolve(call.name, session.role)
      },
      invoke: () => this.dispatch(call, session, captureImage),
    })
  }

  private async dispatch(call: ToolCall, session: ToolSession, captureImage?: (read: () => MemoryImage | undefined) => void): Promise<unknown> {
    if (call.name === memorySpec.name || call.name === transcriptSpec.name) {
      const memory = this.memoryFor(session.role, session.sessionId)
      if (!memory) throw new UserError(`tool ${call.name} is not available to ${session.role} in this session`)
      const result = call.name === memorySpec.name
        ? memory.execute(session, call.args, captureImage && (initial => captureImage(() => {
          let authorized: MemoryImage | undefined
          try {
            memory.execute(session, call.args, current => {
              if (current.mediaType === initial.mediaType && current.data === initial.data) authorized = current
            })
          } catch {
            // The image may have been removed or its scope revoked since the tool call.
          }
          return authorized
        })))
        : memory.transcript(session.sessionId, call.args)
      return redactUnknown(result, this.redact)
    }
    if (call.name.startsWith('mcp__')) {
      if (session.role !== 'worker' || !this.deps.mcp) {
        throw new UserError(`tool ${call.name} is not available to ${session.role}`)
      }
      return redactUnknown(await this.deps.mcp.invoke(call.name, call.args, session.mcpCatalogVersion, {sessionId:session.sessionId,...(session.ticketId?{ticketId:session.ticketId}:{})}), this.redact)
    }
    const tool = this.tools.find(item => item.name === call.name)
    if (!tool || !tool.roles.includes(session.role)) {
      throw new UserError(`tool ${call.name} is not available to ${session.role}`)
    }
    return redactUnknown(await tool.run(call.args, { ...this.context(session), callId: call.id }), this.redact)
  }

  /** Release external MCP server processes. Safe when none are configured. */
  async close(): Promise<void> {
    await this.deps.mcp?.close()
  }

  private context(session: ToolSession): ToolContext {
    if (session.role === 'router') return { ...session, role: 'router', ports: this.deps.ports.router }
    if (session.role === 'worker') return { ...session, role: 'worker', ports: this.deps.ports.worker }
    return { ...session, role: 'watchdog', ports: this.deps.ports.watchdog }
  }

  private memoryFor(role: Role, sessionId?: string): SessionMemory | undefined {
    return supportsSessionMemory(role, sessionId) ? this.deps.memory : undefined
  }
}
