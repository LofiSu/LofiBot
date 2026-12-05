import { APPROVAL_ANSWERS } from '../../core/approval-card.ts'
import { pendingApproval } from '../../core/collab.ts'
import { readObjectFor } from '../../memory/acl.ts'
import { memoryVerification } from '../../memory/verification.ts'
import { UserError } from '../../shared/errors.ts'
import type { RolePortFor } from '../../shared/ports.ts'
import type { PublishApprovalBinding,Ticket } from '../../shared/types.ts'
import { settleSpeculation } from '../../speculate/index.ts'
import { assertChildJobOwner,cancelOwnedJob,createChildJob,parseChildJobInput,readOwnedJobResult } from '../jobs.ts'
import { workerSessionId } from '../session.ts'
import { MAX_TEAM_MEMBERS,type TeamRegistry } from '../team.ts'
import type { ToolDef,WorkerToolDeps } from './types.ts'
import { guard,mutableMode,readMode,schema,ticketOf } from './types.ts'
import { fillTools } from './vault.ts'



/** Executor tools close over ExecutorPorts. reply, decide, and receive are not in this scope. */
export function executorTools(ports: RolePortFor<'worker'>, deps: WorkerToolDeps): ToolDef[] {
  const { store, env, log } = deps
  return [
    {
      name: 'bash',
      description: 'Run a shell command in the worker workspace.',
      parameters: schema({ command: { type: 'string' } }),
      roles: ['worker'],
      run: guard('worker', 'bash', async (args, ctx) => {
        const mode = mutableMode(store, env, ctx)
        const command = String(args.command ?? '')
        const result = await env.bash(ctx.sessionId, command, mode)
        const verification = mode.isolated ? undefined : memoryVerification(command, result.code)
        if (verification) ctx.captureVerification?.(verification)
        log(`[env] bash session=${ctx.sessionId} isolated=${mode.isolated} code=${result.code}`)
        return { code: result.code, stdout: result.stdout.trim(), stderr: result.stderr.trim() }
      }),
    },
    {
      name: 'write_file',
      description: 'Write a file in the worker workspace.',
      parameters: schema({ path: { type: 'string' }, body: { type: 'string' } }),
      roles: ['worker'],
      run: guard('worker', 'write_file', async (args, ctx) => {
        const relativePath = String(args.path ?? 'notes.txt')
        const mode = mutableMode(store, env, ctx)
        const full = await env.writeFile(ctx.sessionId, relativePath, String(args.body ?? ''), mode)
        if (ctx.ticketId && !mode.isolated) store.addArtifact(ctx.ticketId, full)
        log(`[env] write_file session=${ctx.sessionId} isolated=${mode.isolated} path=${relativePath}`)
        return { path: relativePath, isolated: mode.isolated }
      }),
    },
    {
      name: 'read_file',
      description: 'Read a file in the worker workspace.',
      parameters: schema({ path: { type: 'string' } }),
      roles: ['worker'],
      run: guard('worker', 'read_file', async (args, ctx) => ({
        text: await env.readFile(ctx.sessionId, String(args.path ?? ''), readMode(store, env, ctx)),
      })),
    },
    {
      name: 'read_object',
      description: 'Recall one page of a spilled object or follow a ref from Chain of Recall. The caller ticket or session must be granted.',
      parameters: schema({
        id: { type: 'string' },
        offset: { type: 'number' },
        limit: { type: 'number' },
      }),
      roles: ['worker'],
      run: guard('worker', 'read_object', async (args, ctx) => {
        const offset = Number(args.offset ?? 0)
        const limit = args.limit == null ? undefined : Number(args.limit)
        const page = readObjectFor(store, String(args.id ?? ''), {
          ticketId: ctx.ticketId,
          sessionId: ctx.sessionId,
        }, {
          offset: Number.isFinite(offset) ? offset : 0,
          limit: limit != null && Number.isFinite(limit) ? limit : undefined,
        })
        log(`[memory] read_object id=${page.id} bytes=${page.text.length} total=${page.total} refs=${page.refs.length}`)
        return page
      }),
    },
    {
      name: 'report_to_router',
      description: 'Report progress. deliver=true lets the router speak.',
      parameters: schema({
        ticketId: { type: 'string' },
        text: { type: 'string' },
        deliver: { type: 'boolean' },
        kind: { type: 'string' },
      }),
      roles: ['worker'],
      run: guard('worker', 'report_to_router', async (args, ctx) => {
        // A worker may only report on the ticket its session owns. Never trust
        // the model-supplied id over the harness context.
        if (!ctx.ticketId) throw new UserError('report_to_router needs a ticket')
        const requested = args.ticketId == null ? '' : String(args.ticketId)
        if (requested && requested !== ctx.ticketId) {
          throw new UserError(`report_to_router ticketId ${requested} does not match this session`)
        }
        const ticketId = ctx.ticketId
        const deliver = args.deliver === true
        const text = String(args.text ?? '').replace(/\n/g, ' ')
        const kind = String(args.kind ?? (deliver ? 'ready' : 'progress'))
        const result = ports.report(ticketId, { kind, text, deliver })
        settleSpeculation(env, ctx.sessionId, result.verdict)
        if (result.verdict === 'discard') log(`[speculate] rollback workdir session=${ctx.sessionId}`)
        // The gate, not the model, decides whether the router may speak.
        const announced = result.verdict === 'deliver'
        const prompt = ['REPORT', `deliver=${announced ? 'true' : 'false'}`, `ticketId=${ticketId}`, `reportText=${text}`].join('\n')
        await deps.routerTurn(prompt)
        return { ...result, deliver: announced }
      }),
    },
    {
      name: 'request_approval',
      description: 'Ask the owner to approve one exact outward, destructive, or expensive action. For PR publication, pass publish with title/body/branch; the host binds approval to the configured repo and current commit. Stops this ticket until the owner decides.',
      parameters: schema({
        action: { type: 'string', description: 'One line with the proposed action or, in clarification mode, the owner question.' },
        reason: { type: 'string', description: 'Why it needs the owner, one short line.' },
        publish: { type: 'object', description: 'Optional exact PR publish intent; the host binds the approval to the current commit and configured repository.' },
        clarification: { type: 'boolean', description: 'Treat action as a question and wait for an owner answer in --note. Grants no permission to act.' },
        resume_publish: { type: 'boolean', description: 'Run the exact bound publish operation when the owner approves.' },
      }),
      roles: ['worker'],
      run: guard('worker', 'request_approval', async (args, ctx) => {
        if (!ctx.ticketId) throw new UserError('request_approval needs a ticket')
        const clarification = args.clarification === true
        if (clarification && (args.publish != null || args.resume_publish === true || !ctx.callId
          || ctx.sessionId !== workerSessionId(ctx.ticketId))) {
          throw new UserError('clarification requires a question from the current worker without a publish action')
        }
        const oneLine = (value: string): string => value.replace(/\s+/g, ' ').trim()
        let publish: PublishApprovalBinding | undefined
        let action: string
        if (args.publish != null) {
          if (!deps.publishFeaturePr) throw new UserError('publish approval needs a configured publisher')
          const intent = args.publish as Record<string, unknown>
          publish = await deps.publishFeaturePr.prepare({
            workerId: ctx.sessionId,
            title: String(intent.title ?? ''),
            body: intent.body == null ? undefined : String(intent.body),
            branch: intent.branch == null ? undefined : String(intent.branch),
          })
          // Show the owner what is actually in the commit, not just metadata
          // supplied by the worker. Bounded and secret-free by construction.
          let summary = ''
          try {
            summary = await deps.publishFeaturePr.describeCommit(ctx.sessionId, publish)
          } catch {
            summary = '(commit summary unavailable)'
          }
          action = `publish_feature_pr ${JSON.stringify(publish)} | ${summary}`
        } else {
          action = oneLine(String(args.action ?? ''))
          if (!action) throw new UserError('request_approval needs the exact action')
        }
        const reason = args.reason == null ? undefined : oneLine(String(args.reason)).slice(0, 300)
        const resumePublish = args.resume_publish === true
        if (resumePublish) {
          if (!publish || !ctx.callId || ctx.sessionId !== workerSessionId(ctx.ticketId)) {
            throw new UserError('resume_publish requires a bound publish request from the current worker')
          }
          action += ' | Host executes this exact publish after approval.'
        }
        const result = ctx.ports.requestApproval(ctx.ticketId, {
          action,
          ...(reason ? { reason } : {}),
          ...(publish ? { publish } : {}),
          ...(clarification ? {
            deferredClarification: { toolName: 'request_approval' as const, sessionId: ctx.sessionId, requestCallId: ctx.callId! },
          } : {}),
          ...(resumePublish ? {
            deferredPublish: { toolName: 'publish_feature_pr' as const, sessionId: ctx.sessionId, requestCallId: ctx.callId! },
          } : {}),
        })
        const prompt = [
          'APPROVAL',
          `ticketId=${ctx.ticketId}`,
          `approvalId=${result.approvalId}`,
          `actionId=${result.actionId}`,
          `action=${action}`,
          ...(reason ? [`reason=${reason}`] : []),
          `answers=${APPROVAL_ANSWERS.join(',')}`,
          clarification
            ? 'The Worker stopped with a question. Tell the owner to answer it using approve with --note, or deny or dismiss to continue without an answer. Answering grants no permission for any action.'
            : 'The Worker stopped. Tell the owner the exact action and action id in one short message and wait. The card is bound to that exact action text; if it changes, a new approval is required. You cannot answer the card yourself; the owner runs lofibot approve, deny, or dismiss.',
        ].join('\n')
        try {
          await deps.routerTurn(prompt)
        } catch (error) {
          // The approval is already persisted, and the Worker stops on it. A
          // failed question must not turn the tool result into an error; the
          // owner can still find the request with `lofibot approvals`.
          deps.log(
            `[approval] owner question not delivered approvalId=${result.approvalId}:`
            + ` ${error instanceof Error ? error.message : String(error)}`,
          )
        }
        return {
          approvalId: result.approvalId,
          actionId: result.actionId,
          status: result.status,
          note: clarification
            ? 'The ticket is waiting for the owner to answer. Stop this turn.'
            : 'The ticket is waiting for the owner. Do not perform the action; stop this turn.',
        }
      }),
    },
    ...(deps.fill ? fillTools(deps.fill, store, log) : []),
    {
      name: 'subscribe_thread',
      description: 'Subscribe this ticket to another thread. contextOnly means read but do not wake.',
      parameters: schema({
        thread: { type: 'string' },
        contextOnly: { type: 'boolean', description: 'Read for context; never a follow-up wake-up.' },
      }),
      roles: ['worker'],
      run: guard('worker', 'subscribe_thread', async (args, ctx) => {
        if (!ctx.ticketId) throw new UserError('subscribe_thread needs a ticket')
        ports.subscribe(ctx.ticketId, String(args.thread ?? ''), { contextOnly: args.contextOnly === true })
        return { subscribed: true, contextOnly: args.contextOnly === true }
      }),
    },
    {
      name: 'unsubscribe_thread',
      description: 'Stop this ticket from following a thread. Does not requeue a trigger; use handback for that.',
      parameters: schema({ thread: { type: 'string' }, reason: { type: 'string' } }),
      roles: ['worker'],
      run: guard('worker', 'unsubscribe_thread', async (args, ctx) => {
        if (!ctx.ticketId) throw new UserError('unsubscribe_thread needs a ticket')
        const thread = String(args.thread ?? '')
        const removed = ports.unsubscribe(ctx.ticketId, thread, String(args.reason ?? 'worker-unsubscribe'))
        return { removed, ticketId: ctx.ticketId, thread }
      }),
    },
    {
      name: 'start_job',
      description: 'Start a bounded local-text child task with independent read_file/write_file workspace. No shell, network, memory or delegation. Read its actual result with read_job_result.',
      parameters: { type: 'object', required: ['name','task'], additionalProperties: false, properties: {name:{type:'string',minLength:1,maxLength:80},task:{type:'string',minLength:1,maxLength:8000},inputs:{type:'array',maxItems:16,items:{type:'string'}}} },
      roles: ['worker'],
      run: guard('worker', 'start_job', async (args, ctx) => {
        const input = parseChildJobInput(args)
        if (!deps.childJobsEnabled) throw new UserError('child job executor is not configured')
        const job = createChildJob(store, ctx, {...input, name:deps.redact(input.name), task:deps.redact(input.task)})
        const ticketId = job.ticketId
        log(`[job] async job started jobId=${job.id} status=started`)
        deps.scheduleJob({ id: job.id, sessionId: ctx.sessionId, ticketId })
        return { status: 'started', jobId: job.id }
      }),
    },
    {
      name: 'spawn_team',
      description: 'Run a bounded team of local-text child tasks. Each member needs name and task; role is descriptive, never a permission. No shell/network or parent actions.',
      parameters: {type:'object',required:['members'],additionalProperties:false,properties:{members:{type:'array',minItems:1,maxItems:MAX_TEAM_MEMBERS,items:{type:'object',required:['name','task'],additionalProperties:false,properties:{name:{type:'string'},task:{type:'string'},role:{type:'string'},inputs:{type:'array',maxItems:16,items:{type:'string'}}}}}}},
      roles: ['worker'],
      run: guard('worker', 'spawn_team', async (args, ctx) => {
        if (!deps.teams) throw new UserError('team registry not configured')
        const members = parseTeamMembers(args.members)
        if (!deps.childJobsEnabled) throw new UserError('child job executor is not configured')
        const ticketId = assertChildJobOwner(store,ctx).id
        const safeMembers = members.map(member => ({...member, name:deps.redact(member.name), task:deps.redact(member.task),
          ...(member.role === undefined ? {} : {role:deps.redact(member.role)})}))
        const team = deps.teams.spawnTeam({ parentSessionId: ctx.sessionId, ticketId, members:safeMembers })
        for (const m of team.members) {
          deps.scheduleJob({ id: m.jobId, sessionId: ctx.sessionId, ticketId })
        }
        log(`[team] spawned teamId=${team.id} members=${team.members.length}`)
        return { teamId: team.id, members: team.members.map(m => ({ jobId: m.jobId, name: m.name, role: m.role })) }
      }),
    },
    {
      name: 'team_status',
      description: 'Status of a Worker-internal team.',
      parameters: schema({ teamId: { type: 'string' } }),
      roles: ['worker'],
      run: guard('worker', 'team_status', async (args, ctx) => {
        if (!deps.teams) throw new UserError('team registry not configured')
        const teamId = String(args.teamId ?? '')
        const team = ownedTeam(deps.teams, teamId, ctx)
        if (!team) return { found: false, teamId }
        return {
          found: true,
          teamId,
          completed: Boolean(team.completedAt),
          members: team.members,
          aggregate: deps.teams.aggregateReport(teamId),
        }
      }),
    },
    {
      name: 'complete_team',
      description: 'Finish aggregation only after all team members have real terminal outcomes. Running work is never marked successful by this call.',
      parameters: schema({ teamId: { type: 'string' } }),
      roles: ['worker'],
      run: guard('worker', 'complete_team', async (args, ctx) => {
        if (!deps.teams) throw new UserError('team registry not configured')
        const teamId = String(args.teamId ?? '')
        // Never let a worker settle another worker's team.
        if (!ownedTeam(deps.teams, teamId, ctx)) return { found: false, teamId }
        const team = deps.teams.completeTeam(teamId)
        if (!team) return { found: false, teamId }
        return {
          found: true,
          teamId,
          completed: Boolean(team.completedAt),
          members: team.members,
          aggregate: deps.teams.aggregateReport(teamId),
        }
      }),
    },

    {
      name: 'read_job_result',
      description: 'Read the actual outcome, summary and bounded text artifacts from a child job owned by this parent worker. Outputs are proposals; apply them explicitly using write_file.',
      parameters: {type:'object',required:['jobId'],additionalProperties:false,properties:{jobId:{type:'string'}}},
      roles: ['worker'],
      run: guard('worker','read_job_result',async(args,ctx)=>readOwnedJobResult(store,String(args.jobId ?? ''),ctx)),
    },
    {
      name: 'stop_job',
      description: 'Stop a running job.',
      parameters: schema({ jobId: { type: 'string' } }),
      roles: ['worker'],
      run: guard('worker', 'stop_job', async (args, ctx) => (deps.cancelJob ?? ((id, owner) => cancelOwnedJob(store,id,owner)))(String(args.jobId ?? ''), ctx)),
    },
    {
      name: 'publish_feature_pr',
      description:
        'Publish only with a matching owner-approved approvalId for the exact commit and PR metadata, to the configured GitHub repo on a peanut/ branch targeting main. '
        + 'Does not merge, force-push, or push tags.',
      parameters: schema({
        approvalId: { type: 'string', description: 'Owner-approved publish request id for this exact repository, commit, branch, and PR metadata.' },
        title: { type: 'string' },
        body: { type: 'string' },
        branch: { type: 'string', description: 'Optional slug under peanut/; omit when already on a peanut/ branch.' },
      }),
      roles: ['worker'],
      run: guard('worker', 'publish_feature_pr', async (args, ctx) => {
        if (!deps.publishFeaturePr) {
          throw new UserError('publish_feature_pr is not configured on this runtime')
        }
        const assertTicketCanPublish = (): Ticket => {
          const current = ticketOf(store, ctx)
          if (!current) throw new UserError('publish_feature_pr needs an active ticket')
          if (current.ended) {
            throw new UserError(`ticket ${current.id} has ended (${current.ended.outcome}); cannot publish`)
          }
          if (current.collab?.paused || pendingApproval(current)) throw new UserError('ticket is held; cannot publish')
          return current
        }
        const ticket = ticketOf(store, ctx)
        if (ticket?.ended) {
          throw new UserError(`ticket ${ticket.id} has ended (${ticket.ended.outcome}); cannot publish`)
        }
        if (ticket?.speculative) {
          throw new UserError('publish_feature_pr is not available in isolated/speculative mode')
        }
        const title = String(args.title ?? '')
        const body = args.body == null ? undefined : String(args.body)
        const branch = args.branch == null ? undefined : String(args.branch)
        const approvalId = String(args.approvalId ?? '')
        if (!approvalId) throw new UserError('publish_feature_pr needs an owner approval id')
        const approval = ticket?.collab?.approvals?.find(item => item.id === approvalId)
        if (!approval || approval.status !== 'approved' || approval.decidedBy !== 'human' || !approval.publish) {
          throw new UserError('publish_feature_pr needs a matching owner-approved publish request')
        }
        if (ctx.deferredApprovalId && !approval.deferredPublish) {
          throw new UserError('deferred publish needs a bound continuation')
        }
        if (approval.deferredPublish && (
          ctx.deferredApprovalId !== approval.id || ctx.callId !== approval.deferredPublish.requestCallId
          || ctx.sessionId !== approval.deferredPublish.sessionId
        )) throw new UserError('deferred publish is owned by the approval worker')
        const requested = await deps.publishFeaturePr.prepare({
          workerId: ctx.sessionId,
          title,
          body,
          branch,
        })
        if (JSON.stringify(requested) !== JSON.stringify(approval.publish)) {
          throw new UserError('publish_feature_pr approval does not match this repository, commit, branch, or PR metadata')
        }
        const currentTicket = assertTicketCanPublish()
        const admitted = store.admitPublishApprovalOnce({
          ticketId: currentTicket.id,
          approvalId: approval.id,
          binding: approval.publish,
        })
        if (!admitted && !approval.deferredPublish) {
          throw new UserError('publish_feature_pr approval has already been used')
        }
        // For a bound deferred call, the matching admitted row proves that
        // publisher entry has not happened. Its transition is single-use.
        store.markPublishAttemptStarted(currentTicket.id, approval.id, approval.publish)
        let result
        try {
          result = await deps.publishFeaturePr.publish({
            workerId: ctx.sessionId,
            title,
            body,
            branch,
          }, approval.publish, assertTicketCanPublish)
        } catch (error) {
          // Keep only the fact of an exception. Its text cannot establish that
          // Git or GitHub had no effect and may contain provider-sensitive data.
          try {
            store.recordPublishUnconfirmed(currentTicket.id, approval.id)
          } catch {
            // attempt_started remains the durable, honest uncertainty marker.
          }
          throw error
        }
        store.recordPublishReturned(currentTicket.id, approval.id, {
          number: result.number,
          branch: result.branch,
          remote: result.remote,
        })
        log(`[publish] session=${ctx.sessionId} branch=${result.branch} pr=${result.number}`)
        return result
      }),
    },
  ]
}


/** Parse model-supplied team members and fail with a clear error, never a raw TypeError. */
function parseTeamMembers(raw: unknown): { name: string; task: string; role?: string; inputs?: string[] }[] {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_TEAM_MEMBERS) throw new UserError('spawn_team members must be a nonempty array of task objects')
  return raw.map(value => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new UserError('spawn_team members must be task objects')
    const member = value as Record<string, unknown>
    const input = parseChildJobInput(member)
    if (member.role !== undefined && typeof member.role !== 'string') throw new UserError('spawn_team role must be a string')
    return { ...input, ...(member.role === undefined ? {} : {role:member.role as string}) }
  })
}


/** A worker session may only inspect or settle teams it spawned for its own ticket. */
function ownedTeam(
  teams: TeamRegistry,
  teamId: string,
  ctx: { sessionId: string; ticketId?: string },
) {
  const team = teams.getTeam(teamId)
  if (!team || team.parentSessionId !== ctx.sessionId) return undefined
  if (ctx.ticketId && team.ticketId !== ctx.ticketId) return undefined
  return team
}
