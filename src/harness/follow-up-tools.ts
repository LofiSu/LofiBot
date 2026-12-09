import { UserError } from '../shared/errors.ts'
import { workerSessionId } from './session.ts'
import type { ToolContext, ToolDef } from './tools.ts'

export type FollowUpManagementRequest =
  | { action: 'list' }
  | { action: 'cancel'; id: string }
  | { action: 'update'; id: string; dueAt: number; instruction?: string }
export type FollowUpManager = (ticketId: string, request: FollowUpManagementRequest) => unknown

/** Task-scoped reminder management; all persistence stays in the Runtime. */
export function followUpManagementTool(manage: FollowUpManager, authorizeRouter: (sessionId: string, ticketId: string) => void): ToolDef {
  return {
    name: 'manage_follow_up',
    description: 'List, cancel, or correct this ticket’s persisted one-shot follow-ups. Use actual timer IDs from list. Workers can only manage their own ticket. Cancellation cannot undo work already claimed. For update, provide a future UTC due_at; omitted instruction preserves the previous one.',
    roles: ['router', 'worker'],
    parameters: { type: 'object', additionalProperties: false, required: ['action'], properties: {
      action: { type: 'string', enum: ['list', 'cancel', 'update'] },
      ticketId: { type: 'string', description: 'Required for Router; Worker defaults to its own ticket.' },
      id: { type: 'string' }, due_at: { type: 'string' }, instruction: { type: 'string' },
    } },
    async run(args, ctx: ToolContext) {
      const requested = typeof args.ticketId === 'string' ? args.ticketId : undefined
      let ticketId: string
      if (ctx.role === 'worker') {
        if (!ctx.ticketId || ctx.sessionId !== workerSessionId(ctx.ticketId) || (requested && requested !== ctx.ticketId)) throw new UserError('follow-up management must belong to the current worker ticket')
        ticketId = ctx.ticketId
      } else if (ctx.role === 'router') {
        if (!requested) throw new UserError('Router follow-up management needs ticketId')
        ticketId = requested
        authorizeRouter(ctx.sessionId, ticketId)
      } else throw new UserError('follow-up management is unavailable to Watchdog')
      if (args.action === 'list') return manage(ticketId, { action: 'list' })
      if (typeof args.id !== 'string' || !args.id || args.id.length > 256) throw new UserError('Use an actual timer id from manage_follow_up list')
      if (args.action === 'cancel') return manage(ticketId, { action: 'cancel', id: args.id })
      if (args.action !== 'update') throw new UserError('follow-up action must be list, cancel, or update')
      if (typeof args.due_at !== 'string' || !args.due_at.endsWith('Z')) throw new UserError('update needs a future UTC due_at')
      if (args.instruction !== undefined && typeof args.instruction !== 'string') throw new UserError('instruction must be text')
      return manage(ticketId, { action: 'update', id: args.id, dueAt: Date.parse(args.due_at), ...(args.instruction === undefined ? {} : { instruction: args.instruction }) })
    },
  }
}
