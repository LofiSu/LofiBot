import { AsyncLocalStorage } from 'node:async_hooks'
import { redactCredentialPatterns } from '../env/sanitize.ts'

export type ToolProgressOutcome = 'running' | 'succeeded' | 'execution_failed' | 'failed' | 'unknown' | 'cancelled' | 'approval_wait' | 'blocked'
export interface ToolProgressEvent {
  version: 1
  executionId: string
  toolName: string
  ticketId?: string
  phase: 'start' | 'result' | 'hold'
  outcome: ToolProgressOutcome
}
interface Observer { active: boolean; observe: (event: ToolProgressEvent) => void }
const scope = new AsyncLocalStorage<Observer>()
const ID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i

/** Whitelisted metadata only: never inspect, stringify or forward args/results/errors. */
export function normalizeToolEvent(input: unknown): ToolProgressEvent | undefined {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return undefined
  const field = (name: string): unknown => Object.getOwnPropertyDescriptor(input, name)?.value
  const version = field('version'), executionId = field('executionId'), toolName = field('toolName')
  const ticketId = field('ticketId'), phase = field('phase'), outcome = field('outcome')
  if (version !== 1 || typeof executionId !== 'string' || !ID.test(executionId)
    || typeof toolName !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(toolName)
    || redactCredentialPatterns(toolName) !== toolName
    || (ticketId !== undefined && (typeof ticketId !== 'string' || !/^[A-Za-z0-9_.:-]{1,256}$/.test(ticketId)
      || redactCredentialPatterns(ticketId) !== ticketId))) return undefined
  if (!(phase === 'start' && outcome === 'running')
    && !(phase === 'hold' && (outcome === 'approval_wait' || outcome === 'blocked'))
    && !(phase === 'result' && ['succeeded', 'execution_failed', 'failed', 'unknown', 'cancelled'].includes(outcome as string))) return undefined
  return { version: 1, executionId, toolName, ...(ticketId ? { ticketId: ticketId as string } : {}), phase, outcome } as ToolProgressEvent
}

/** Host executor observation is advisory; it cannot block or fail tool execution. */
export function emitToolEvent(input: unknown): void {
  const observer = scope.getStore()
  if (!observer?.active) return
  try {
    const event = normalizeToolEvent(input)
    if (event) {
      const pending: unknown = observer.observe(event)
      if (pending && (typeof pending === 'object' || typeof pending === 'function')) {
        void Promise.resolve(pending).catch(() => {})
      }
    }
  } catch { /* UI observation never changes execution. */ }
}

/** Async-local only; separate resident processes are observed through durable receipts. */
export async function withToolEvents<T>(observe: (event: ToolProgressEvent) => void, operation: () => Promise<T>): Promise<T> {
  const observer: Observer = { active: true, observe }
  try { return await scope.run(observer, operation) } finally { observer.active = false }
}

export function toolEventStatus(event: ToolProgressEvent): string {
  const label: Record<ToolProgressOutcome, string> = {
    running: 'started', succeeded: 'completed', execution_failed: 'failed', failed: 'failed',
    unknown: 'result unknown', cancelled: 'cancelled', approval_wait: 'needs approval', blocked: 'held',
  }
  return `${event.toolName}: ${label[event.outcome]}`
}
