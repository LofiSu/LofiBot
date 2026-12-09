import { UserError } from '../shared/errors.ts'
import { workerSessionId } from './session.ts'
import type { ToolDef } from './tools.ts'

export type RoutineRequest =
  | { action: 'list' }
  | { action: 'create_market_close'; chinaPrompt: string; usPrompt: string }
  | { action: 'create'; spec: Record<string, unknown> }
  | { action: 'update'; id: string; spec: Record<string, unknown> }
  | { action: 'pause' | 'resume' | 'cancel'; id: string }
export type RoutineManager = (ticketId: string, request: RoutineRequest) => unknown

export function routineManagementTool(manage: RoutineManager, authorizeRouter: (sessionId: string, ticketId: string) => void): ToolDef {
  return {
    name: 'manage_routine',
    description: 'Manage owner-requested standing tasks in this conversation: list, create, create_market_close, update, pause, resume, cancel. For an owner request covering both A-share and US closes including US early closes, use create_market_close with chinaPrompt and usPrompt: the host atomically saves three guarded wakeups at A-share 15:20 Asia/Shanghai, US early 13:20 America/New_York, and US regular 16:20 America/New_York. A managed daily schedule otherwise requires at HH:MM and an explicit IANA timezone. Days 0..6 are optional. An interval uses everyMinutes 5..10080. Create requires spec.id and prompt. Update requires outer id and a complete schedule/prompt; spec.id may be omitted, or must match outer id. In a current Router or Worker ticket turn, omit ticketId and the host binds it; an explicit ID must still pass owner and shard checks. Destination is fixed by the host. Do not create recurring tasks without an owner request.',
    roles: ['router', 'worker'],
    parameters: { type: 'object', additionalProperties: false, required: ['action'], properties: {
      action: { type: 'string', enum: ['list', 'create', 'create_market_close', 'update', 'pause', 'resume', 'cancel'] },
      ticketId: { type: 'string', description: 'Omit in the current ticket turn; the host binds it. Outside a ticket turn, Router must supply an owned ticket ID. Worker may use current.' },
      chinaPrompt: { type: 'string', description: 'Instructions for the A-share report, including required indices, sector data, source freshness and output.' },
      usPrompt: { type: 'string', description: 'Instructions for the US report. Host prefixes separate early and regular close guards and duplicate prevention instructions.' },
      id: { type: 'string' },
      spec: { type: 'object', additionalProperties: false, required: ['prompt'], properties: {
        id: { type: 'string' }, prompt: { type: 'string' }, everyMinutes: { type: 'integer' }, at: { type: 'string' },
        days: { type: 'array', items: { type: 'integer' } }, timezone: { type: 'string', description: 'Required whenever at is supplied; use an IANA zone such as Asia/Shanghai, America/New_York, or UTC.' },
      } },
    } },
    async run(args, ctx) {
      const requested = typeof args.ticketId === 'string' ? args.ticketId : undefined
      let ticketId: string
      if (ctx.role === 'worker') {
        if (!ctx.ticketId || ctx.sessionId !== workerSessionId(ctx.ticketId)
          || (requested && requested !== 'current' && requested !== ctx.ticketId)) {
          throw new UserError('routine management must belong to the current worker ticket')
        }
        ticketId = ctx.ticketId
      } else if (ctx.role === 'router') {
        ticketId = requested ?? ctx.ticketId ?? ''
        if (!ticketId) throw new UserError('Router routine management requires ticketId')
        authorizeRouter(ctx.sessionId, ticketId)
      } else throw new UserError('routine management is unavailable to Watchdog')
      if (args.action === 'list') return manage(ticketId, { action: 'list' })
      if (args.action === 'create_market_close') {
        if (typeof args.chinaPrompt !== 'string' || !args.chinaPrompt.trim() || typeof args.usPrompt !== 'string' || !args.usPrompt.trim()) throw new UserError('market close setup requires chinaPrompt and usPrompt')
        return manage(ticketId, { action: 'create_market_close', chinaPrompt: args.chinaPrompt, usPrompt: args.usPrompt })
      }
      if (args.action === 'create' || args.action === 'update') {
        if (!args.spec || typeof args.spec !== 'object' || Array.isArray(args.spec)) throw new UserError('routine requires a complete spec')
        const spec = args.spec as Record<string, unknown>
        if (args.action === 'create') return manage(ticketId, { action: 'create', spec })
        if (typeof args.id !== 'string' || !args.id || (spec.id !== undefined && args.id !== spec.id)) throw new UserError('update id must match spec.id when supplied')
        return manage(ticketId, { action: 'update', id: args.id, spec: { ...spec, id: args.id } })
      }
      if (!['pause', 'resume', 'cancel'].includes(String(args.action)) || typeof args.id !== 'string' || !args.id) throw new UserError('routine requires a valid action and actual routine id')
      return manage(ticketId, { action: args.action as 'pause' | 'resume' | 'cancel', id: args.id })
    },
  }
}
