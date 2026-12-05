import {
activeAssignmentId,
beginDelegateOperation,
finishDelegateOperation,
} from '../../core/external-effects.ts'
import type { LocalAgentRegistry } from '../../env/local-agents.ts'
import type { SkillRegistry } from '../../env/skills.ts'
import { UserError } from '../../shared/errors.ts'
import type { Store } from '../../store/sqlite.ts'
import type { ToolDef } from './types.ts'
import { guard,schema,ticketOf } from './types.ts'



/**
 * Owner-authored playbooks. The index is already in the system prompt; this
 * tool loads one body by id. It reads documentation only: the skill cannot
 * grant a tool or widen the caller's role.
 */
export function skillTools(registry: SkillRegistry): ToolDef[] {
  return [
    {
      name: 'read_skill',
      description: 'Load the full instructions for one owner-authored skill by id.',
      parameters: schema({
        skill: { type: 'string', description: 'Skill id from the Skills section of the system prompt.' },
      }),
      roles: ['router', 'worker'],
      run: async args => {
        const skill = String(args.skill ?? '').trim()
        if (!skill) throw new UserError('read_skill needs a skill id')
        return registry.read(skill)
      },
    },
  ]
}


/**
 * Owner-configured local specialist agents. The model can only name an agent
 * and supply a task; the command, argv, cwd, environment, and limits come from
 * the owner's configuration. Workers delegate; the Router may only list.
 */
export function localAgentTools(
  registry: LocalAgentRegistry,
  store: Store,
  log: (line: string) => void,
): ToolDef[] {
  return [
    {
      name: 'list_local_agents',
      description: 'List local specialist agents configured on this machine.',
      parameters: schema(),
      roles: ['router', 'worker'],
      run: async () => ({ agents: registry.list() }),
    },
    {
      name: 'delegate_agent',
      description: 'Run a configured local specialist agent on one self-contained task. Verify its output before reporting.',
      parameters: schema({
        agent: { type: 'string', description: 'Configured agent id; see list_local_agents.' },
        task: {
          type: 'string',
          description: 'Complete task with all context the agent needs. Must not start with "-": it is one argv entry and would be read as an option.',
        },
      }),
      roles: ['worker'],
      run: guard('worker', 'delegate_agent', async (args, ctx) => {
        const agent = String(args.agent ?? '').trim()
        const task = String(args.task ?? '')
        if (!agent) throw new UserError('delegate_agent needs an agent id')
        // A local agent runs outside the EnvPort sandbox, so it cannot be
        // isolated for speculation, and an ended ticket must not start one.
        // Like mutableMode, this is a start-time check: a run already in
        // flight is bounded by its own timeout, not cancelled on ticket end.
        const ticket = ticketOf(store, ctx)
        if (!ticket) throw new UserError('delegate_agent needs an active ticket')
        if (ticket.ended) throw new UserError(`ticket ${ticket.id} has ended (${ticket.ended.outcome})`)
        if (ticket.speculative) {
          throw new UserError('delegate_agent is unavailable to speculative workers (local agents run unsandboxed)')
        }
        const assignmentId = activeAssignmentId(ticket)
        if (!assignmentId) throw new UserError('delegate_agent needs a running assignment on the ticket')
        const now = new Date().toISOString()
        const op = beginDelegateOperation({
          store,
          ticketId: ticket.id,
          assignmentId,
          sessionId: ctx.sessionId,
          agent,
          task,
          now,
        })
        let result
        try {
          result = await registry.run(agent, task, ctx.sessionId)
        } catch (error) {
          finishDelegateOperation(store, op.id, 'failed', now, error instanceof Error ? error.message : String(error))
          throw error
        }
        finishDelegateOperation(
          store,
          op.id,
          result.code === 0 ? 'completed' : 'failed',
          now,
        )
        log(
          `[local-agent] agent=${agent} session=${ctx.sessionId} code=${result.code}`
          + ` timedOut=${result.timedOut} truncated=${result.truncated}`,
        )
        return result
      }),
    },
  ]
}
