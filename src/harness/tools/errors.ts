import { UserError } from '../../shared/errors.ts'
export class ToolBoundaryError extends UserError {
 readonly retryable = false
 constructor(readonly code:'INVALID_ARGUMENTS'|'SCHEMA_UNSUPPORTED'|'NOT_AVAILABLE'|'TOOL_NAME_CONFLICT'|'OUTCOME_UNKNOWN'|'DUPLICATE_TOOL_CALL',detail:string) {
  super(`${code}: ${detail}`)
 }
}
