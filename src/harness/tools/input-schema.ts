import type { ToolSpec } from '../model.ts'

/** Input contracts for builtins; optional fields retain documented defaults. */
const required: Record<string, string[]> = {
 read_context_entry: ['entryId'], list_tasks: [], create_worker: ['title'], stop_worker: ['ticketId'], reply_user: ['ticketId','text'],
 subscribe_worker: ['ticketId','thread'], unsubscribe_worker: ['ticketId','thread'], assess_trigger: ['triggerId','kind'],
 dispatch_work: ['triggerId','conversationTicketId','title'], bash: ['command'], write_file: ['path','body'], read_file: ['path'],
 read_object: ['id'], report_to_router: ['text'], request_approval: [], subscribe_thread: ['thread'], unsubscribe_thread: ['thread'],
 start_job: ['name'], spawn_team: ['members'], team_status: ['teamId'], complete_team: ['teamId'], stop_job: ['jobId'],
 publish_feature_pr: ['approvalId','title'], list_vault_entries: [], prepare_fill: ['entry'], fill_credential: ['entry','approvalId'],
 read_skill: ['skill'], list_local_agents: [], delegate_agent: ['agent','task'], browser_navigate: ['url'], browser_read: [],
 read_artifact: ['server','id'], release_artifact: ['server','id'],
 browser_fill: ['fields'], browser_extract: [], nudge_worker: ['ticketId'], mark_task_failed: ['ticketId'], schedule_follow_up: ['due_at','instruction'],
}
export function builtinInputSchema(spec: ToolSpec): ToolSpec['parameters'] {
 if (['start_job','spawn_team','read_job_result'].includes(spec.name)) return spec.parameters
 const fields = required[spec.name]
 if (!fields) throw new Error(`Missing builtin input contract: ${spec.name}`)
 const properties: Record<string, unknown> = { ...spec.parameters.properties }
 for (const name of fields) {
  const property = properties[name] as Record<string, unknown> | undefined
  if (property?.type === 'string' && name !== 'body' && name !== 'text') properties[name] = { ...property, minLength: 1 }
 }
 if (spec.name === 'read_object') {
  properties.offset = {type:'integer',minimum:0}
  properties.limit = {type:'integer',minimum:1}
 }
 if (spec.name === 'assess_trigger') properties.kind = {type:'string',enum:['stop','unavailable']}

 if (spec.name === 'request_approval') properties.publish = {
  type: 'object', required: ['title'], additionalProperties: false,
  properties: { title: { type:'string' }, body: { type:'string' }, branch: { type:'string' } },
 }
 if (spec.name === 'spawn_team') properties.members = { anyOf: [
  { type:'string', minLength:1 },
  { type:'array', minItems:1, maxItems:8, items:{type:'object',required:['name'],additionalProperties:false,properties:{name:{type:'string'},role:{type:'string'}}} },
 ] }
 return { ...spec.parameters, properties, required: fields, additionalProperties: false }
}
