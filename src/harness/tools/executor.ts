import { emitToolEvent, type ToolProgressOutcome } from '../tool-events.ts'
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
    let spec: ToolSpec
    try {
      input.authorize()
      const call = input.call
      if (!call || typeof call.id !== 'string' || !call.id.trim() || typeof call.name !== 'string' || !call.name.trim()
        || !call.args || typeof call.args !== 'object' || Array.isArray(call.args)
        || ![Object.prototype, null].includes(Object.getPrototypeOf(call.args))) {
        throw new ToolBoundaryError('INVALID_ARGUMENTS', 'malformed tool call envelope')
      }
      spec = await input.resolve()
      input.authorize()
      if (input.store && !input.store.isOpen) throw new ToolBoundaryError('NOT_AVAILABLE', 'execution receipt store is closed')
      validateToolInput(spec, call.args)
    } catch (error) {
      if (input.tracing) return input.tracing.run('tool.rejected','TOOL',attributes,input.call?.args,async()=>{throw error})
      throw error
    }
    attributes['tool.name'] = spec.name
    const progressToolName = spec.name
    const progressTicketId = input.scope?.ticketId
    let progressStarted = false
    let progressFinished = false
    let progressOutcome: ToolProgressOutcome = 'unknown'
    const progress = (phase: 'start' | 'result' | 'hold', outcome: ToolProgressOutcome): void => {
      emitToolEvent({version:1,executionId,toolName:progressToolName,ticketId:progressTicketId,phase,outcome})
    }
    const operation = async (): Promise<{outcome:string;result:T}> => {
      const call = input.call
      const receipt = { version:1,executionId,tool:spec.name,...input.scope,processId:process.pid,
        callId:call.id,argsDigest:createHash('sha256').update(JSON.stringify(call.args)).digest('hex'),
        startedAt:new Date().toISOString(),outcome:'running' }
      if (input.store?.isOpen) input.store.atomic(() => {
        if (input.scope?.turnId) {
          const identity = JSON.stringify([input.scope.sessionId,input.scope.turnId,call.id])
          if (input.store!.getDoc('tool_call_claim',identity)) throw new ToolBoundaryError('DUPLICATE_TOOL_CALL','call identity was already claimed in this turn')
          input.store!.putDoc('tool_call_claim',identity,{executionId})
        }
        input.store!.putDoc('tool_execution',executionId,receipt)
      })
      progressStarted = true
      progress('start', 'running')
      let data: T
      try { data = await input.invoke() }
      catch (error) {
        if (input.store && !input.store.isOpen) throw new ToolBoundaryError('OUTCOME_UNKNOWN','execution receipt store closed during execution; verify before retry')
        const safe = controlledToolError(error)
        if (input.store?.isOpen) {
          try { input.store.putDoc('tool_execution',executionId,{...receipt,outcome:safe.code==='OUTCOME_UNKNOWN'?'unknown':'failed',errorCode:safe.code,durationMs:performance.now()-started,finishedAt:new Date().toISOString()}) }
          catch { throw new ToolBoundaryError('OUTCOME_UNKNOWN','execution outcome could not be recorded; verify before retry') }
        }
        progressOutcome = safe.code === 'OUTCOME_UNKNOWN' ? 'unknown' : 'failed'
        throw error
      }
      const record = data && typeof data === 'object' ? data as Record<string,unknown> : undefined
      const outcome = typeof record?.code === 'number' && record.code !== 0 ? 'execution_failed'
        : record?.held === true ? 'blocked' : record?.status === 'pending' ? 'approval_wait' : 'succeeded'
      if (input.store && !input.store.isOpen) throw new ToolBoundaryError('OUTCOME_UNKNOWN','execution returned after its receipt store closed; verify before retry')
      if (input.store?.isOpen) {
        try { input.store.putDoc('tool_execution',executionId,{...receipt,outcome,durationMs:performance.now()-started,finishedAt:new Date().toISOString()}) }
        catch {
          // The handler already returned. A ledger failure cannot undo or
          // relabel its effects as an execution failure.
          try { input.store.putDoc('tool_execution',executionId,{...receipt,outcome:'unknown',executionOutcome:outcome,errorCode:'RECEIPT_WRITE_FAILED'}) } catch { /* Preserve the claimed running receipt for reconciliation. */ }
          throw new ToolBoundaryError('OUTCOME_UNKNOWN','execution returned but its durable outcome could not be saved; verify before retry')
        }
      }
      progressOutcome = outcome
      progress(outcome === 'approval_wait' || outcome === 'blocked' ? 'hold' : 'result', outcome)
      progressFinished = true
      return {outcome,result:data}
    }
    const spanName = /^[A-Za-z0-9_-]{1,64}$/.test(spec.name) ? `tool.${spec.name}` : 'tool.external'
    try {
      const result = input.tracing
        ? await input.tracing.run(spanName,'TOOL',attributes,input.call.args,operation)
        : await operation()
      return result.result
    } catch (error) {
      if (progressStarted && !progressFinished) progress('result', progressOutcome)
      throw error
    }
  }
}
