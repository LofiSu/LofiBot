import type { Metrics } from '../../metrics/metrics.ts'
import type { EnvPort,RolePortFor } from '../../shared/ports.ts'
import { settleSpeculation } from '../../speculate/index.ts'
import { workerSessionId } from '../session.ts'
import type { ToolDef } from './types.ts'
import { guard,schema } from './types.ts'



/** Watchdog tools close over WatchdogPorts. They fail stuck work; they do not speak. */
export function watchdogTools(
  ports: RolePortFor<'watchdog'>,
  deps: {
    env: EnvPort
    log: (line: string) => void
    metrics: Metrics
    nudge?: (sessionId: string, ticketId: string) => void
  },
): ToolDef[] {
  const { env, log, metrics } = deps
  return [
    {
      name: 'nudge_worker',
      description: 'Nudge a worker that looks stuck. Appends a nudge to its session journal.',
      parameters: schema({ ticketId: { type: 'string' } }),
      roles: ['watchdog'],
      run: guard('watchdog', 'nudge_worker', async args => {
        const ticketId = String(args.ticketId ?? '')
        deps.nudge?.(workerSessionId(ticketId), ticketId)
        metrics.increment('watchdog.nudge')
        log(`[watchdog] nudge ticketId=${ticketId}`)
        return { nudged: ticketId }
      }),
    },
    {
      name: 'mark_task_failed',
      description: 'Fail a stuck task.',
      parameters: schema({ ticketId: { type: 'string' }, reason: { type: 'string' } }),
      roles: ['watchdog'],
      run: guard('watchdog', 'mark_task_failed', async args => {
        const ticketId = String(args.ticketId ?? '')
        const result = ports.fail(ticketId, String(args.reason ?? 'watchdog: stuck'))
        const sessionId = workerSessionId(ticketId)
        settleSpeculation(env, sessionId, result.verdict)
        if (result.verdict === 'discard') log(`[speculate] rollback workdir session=${sessionId}`)
        log(`[watchdog] mark_task_failed ticketId=${ticketId}`)
        return { failed: ticketId }
      }),
    },
  ]
}
