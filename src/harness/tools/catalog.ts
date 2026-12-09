import { prepareToolSchema } from './validation.ts'
import type { ToolSpec } from '../model.ts'
import type { Role } from '../../shared/types.ts'
import { ToolBoundaryError } from './errors.ts'

export type ToolAvailability = 'available' | 'unconfigured' | 'restricted' | 'disabled' | 'unsupported'
const READ_TOOLS = new Set(['list_tasks','read_file','read_object','read_context_entry','memory_transcript','list_vault_entries','read_skill','list_local_agents','browser_read','browser_extract','team_status','read_job_result','read_artifact'])
const EXTERNAL_TOOLS = new Set(['reply_user','browser_navigate','browser_fill','fill_credential','publish_feature_pr','delegate_agent'])
function executionPolicy(tool: CatalogTool): NonNullable<ToolSpec['execution']> {
 if (tool.source === 'mcp' || tool.name === 'bash') return {effect:'unknown',supportsAbort:false,idempotency:'none'}
 if (READ_TOOLS.has(tool.name)) return {effect:'read',supportsAbort:false,idempotency:'repeatable'}
 if (tool.name === 'write_file') return {effect:'local_write',supportsAbort:false,idempotency:'none'}
 return {effect:EXTERNAL_TOOLS.has(tool.name)?'external':'domain_change',supportsAbort:false,
   idempotency:['fill_credential','publish_feature_pr'].includes(tool.name)?'bound_approval':'none'}
}
export interface CatalogTool extends ToolSpec {
 roles: readonly Role[]
 availability: ToolAvailability
 reason?: string
 source: 'builtin' | 'memory' | 'mcp'
 module: 'M1' | 'M6' | 'M9'
}
/** A snapshot is used for both advertising and resolving the exact tool surface. */
export class ToolCatalog {
 private readonly definitions = new Map<string, CatalogTool>()
 constructor(definitions: CatalogTool[]) {
  for (const tool of definitions) {
   if (this.definitions.has(tool.name)) throw new ToolBoundaryError('TOOL_NAME_CONFLICT', 'duplicate tool definition')
   let entry = {...tool,execution:executionPolicy(tool)}
   if (tool.availability === 'available') {
    try { prepareToolSchema(tool) }
    catch { entry = {...entry,availability:'unsupported',reason:'SCHEMA_UNSUPPORTED'} }
   }
   this.definitions.set(tool.name, entry)
  }
 }
 entries(): CatalogTool[] { return [...this.definitions.values()] }
 specs(): ToolSpec[] {
  return this.entries().filter(t=>t.availability === 'available').map(({name,description,parameters,anthropicType,execution})=>({name,description,parameters,execution,...(anthropicType?{anthropicType}:{})}))
 }
 resolve(name: string, role?: Role): CatalogTool {
  const tool=this.definitions.get(name)
  if (tool?.availability === 'unsupported') throw new ToolBoundaryError('SCHEMA_UNSUPPORTED','tool schema is not supported')
  if (!tool || tool.availability !== 'available') throw new ToolBoundaryError('NOT_AVAILABLE', `tool${tool?.source === 'builtin' ? ` ${tool.name}` : ''} is not available to ${role ?? 'this session'}`)
  return tool
 }
}
