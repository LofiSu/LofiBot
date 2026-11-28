import { UserError } from '../shared/errors.ts'
import type { ToolCall } from './model.ts'

const restrictedTools = new Set([
  'assess_trigger', 'create_worker', 'dispatch_work', 'list_tasks', 'mark_task_failed',
  'memory', 'memory_transcript', 'nudge_worker', 'read_file', 'read_object', 'read_skill',
  'report_to_router', 'request_approval', 'schedule_follow_up', 'stop_worker',
  'subscribe_thread', 'subscribe_worker', 'unsubscribe_thread', 'unsubscribe_worker',
])

export function restrictedToolPermissions(env: NodeJS.ProcessEnv): boolean {
  const mode = env.LOFIBOT_TOOL_PERMISSIONS?.trim()
  if (!mode) return false
  if (mode === 'restricted') return true
  throw new UserError('LOFIBOT_TOOL_PERMISSIONS must be unset or restricted')
}

export function restrictedToolVisible(name: string): boolean {
  return restrictedTools.has(name)
}

export function assertRestrictedToolCall(call: ToolCall, deferredApprovalId?: string): void {
  // This path is invoked by the inbox host with an exact approval binding.
  // The publisher independently verifies the ticket, session, call and admission.
  if (call.name === 'publish_feature_pr' && deferredApprovalId && call.args.approvalId === deferredApprovalId) return
  if (restrictedTools.has(call.name)) {
    if (call.name === 'memory') {
      if (call.args.command === 'view') return
    } else if (call.name === 'request_approval') {
      if (call.args.clarification === true || (call.args.resume_publish === true && call.args.publish != null)) return
    } else {
      return
    }
  }
  const name = call.name.replace(/[^a-z0-9_]/gi, '').slice(0, 80) || 'unknown'
  throw new UserError(`tool ${name} is blocked by restricted tool permissions`)
}
