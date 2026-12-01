import { createHash, randomUUID } from 'node:crypto'
import type { ToolCall, ToolSpec } from '../model.ts'
import type { AgentTracing } from '../tracing.ts'
import type { Store } from '../../store/sqlite.ts'
import { ToolBoundaryError } from './errors.ts'
import { validateToolInput } from './validation.ts'

export interface ExecutionScope {
 sessionId: string
 role: string
 ticketId?: string
 turnId?: string
 step?: number
}

export function controlledToolError(error: unknown): { code: string; retryable: boolean } {
 const code = error && typeof error === 'object' ? Object.getOwnPropertyDescriptor(error, 'code')?.value : undefined
 const allowed = ['OUTCOME_UNKNOWN','INVALID_ARGUMENTS','SCHEMA_UNSUPPORTED','NOT_AVAILABLE','DUPLICATE_TOOL_CALL','INVALID_TOOL_CALLS']
 return { code: allowed.includes(code) ? code : 'EXECUTION_FAILED', retryable: false }
}

/** Every invocation, including host-driven resumes, crosses this boundary. */
export class ToolExecutor {
  async execute<T>(input: {
    call: ToolCall
    resolve: () => Promise<ToolSpec>
    authorize: () => void
    invoke: () => Promise<T>
    tracing?: AgentTracing
    store?: Store
    scope?: ExecutionScope
    trustedName?: string
  }): Promise<T> {
    const executionId = randomUUID()
    const started = performance.now()
    const attributes: Record<string,string> = {
      'lofibot.execution_id': executionId,
      ...(input.scope ? {'session.id':input.scope.sessionId,'lofibot.role':input.scope.role} : {}),
      ...(input.scope?.ticketId ? {'lofibot.ticket_id':input.scope.ticketId} : {}),
      ...(input.scope?.turnId ? {'lofibot.turn_id':input.scope.turnId} : {}),
      ...(input.scope?.step !== undefined ? {'lofibot.step':String(input.scope.step)} : {}),
      ...(typeof input.call?.id === 'string' ? {'lofibot.tool_call_id':input.call.id} : {}),
      'tool.name': input.trustedName ?? 'unresolved',
    }
    const operation = async (): Promise<{outcome:string;data:T}> => {
      input.authorize()
      const call = input.call
      if (!call || typeof call.id !== 'string' || !call.id.trim() || typeof call.name !== 'string' || !call.name.trim()
        || !call.args || typeof call.args !== 'object' || Array.isArray(call.args)
        || ![Object.prototype, null].includes(Object.getPrototypeOf(call.args))) {
        throw new ToolBoundaryError('INVALID_ARGUMENTS', 'malformed tool call envelope')
      }
      const spec = await input.resolve()
      input.authorize()
      validateToolInput(spec, call.args)
      const receipt = { version:1,executionId,tool:spec.name,...input.scope,
        callId:call.id,argsDigest:createHash('sha256').update(JSON.stringify(call.args)).digest('hex'),
        startedAt:new Date().toISOString(),outcome:'running' }
      // Claim before side effects. Keep arguments and raw error text out of durable receipts.
      if (input.store?.isOpen) input.store.putDoc('tool_execution',executionId,receipt)
      try {
        const data = await input.invoke()
        const record = data && typeof data === 'object' ? data as Record<string,unknown> : undefined
        const outcome = typeof record?.code === 'number' && record.code !== 0 ? 'execution_failed'
          : record?.held === true || record?.status === 'pending' ? 'approval_wait' : 'succeeded'
        if (input.store?.isOpen) input.store.putDoc('tool_execution',executionId,{...receipt,outcome,durationMs:performance.now()-started,finishedAt:new Date().toISOString()})
        return {outcome,data}
      } catch (error) {
        const safe = controlledToolError(error)
        if (input.store?.isOpen) input.store.putDoc('tool_execution',executionId,{...receipt,outcome:safe.code==='OUTCOME_UNKNOWN'?'unknown':'failed',errorCode:safe.code,durationMs:performance.now()-started,finishedAt:new Date().toISOString()})
        throw error
      }
    }
    const result = input.tracing
      ? await input.tracing.run(`tool.${input.trustedName ?? 'rejected'}`,'TOOL',attributes,input.call?.args,operation)
      : await operation()
    return result.data
  }
}
