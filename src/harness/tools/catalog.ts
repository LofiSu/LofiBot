import { prepareToolSchema } from './validation.ts'
import type { ToolSpec } from '../model.ts'
import type { Role } from '../../shared/types.ts'
import { ToolBoundaryError } from './errors.ts'

export type ToolAvailability = 'available' | 'unconfigured' | 'restricted' | 'disabled' | 'unsupported'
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
   let entry = tool
   if (tool.availability === 'available') {
    try { prepareToolSchema(tool) }
    catch { entry = {...tool,availability:'unsupported',reason:'SCHEMA_UNSUPPORTED'} }
   }
   this.definitions.set(tool.name, entry)
  }
 }
 entries(): CatalogTool[] { return [...this.definitions.values()] }
 specs(): ToolSpec[] {
  return this.entries().filter(t=>t.availability === 'available').map(({name,description,parameters,anthropicType})=>({name,description,parameters,...(anthropicType?{anthropicType}:{})}))
 }
 resolve(name: string, role?: Role): CatalogTool {
  const tool=this.definitions.get(name)
  if (tool?.availability === 'unsupported') throw new ToolBoundaryError('SCHEMA_UNSUPPORTED','tool schema is not supported')
  if (!tool || tool.availability !== 'available') throw new ToolBoundaryError('NOT_AVAILABLE', `tool${tool?.source === 'builtin' ? ` ${tool.name}` : ''} is not available to ${role ?? 'this session'}`)
  return tool
 }
}
