import fs from 'node:fs'
import path from 'node:path'
import { UserError } from '../shared/errors.ts'
import { Store, supportsReadOnlyDatabaseSync } from '../store/sqlite.ts'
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

const POLICY_KIND = 'runtime_policy'
const POLICY_ID = 'tool_permissions'

export function storedRestrictedToolPermissions(store: Store): boolean {
  const policy = store.getDoc<{ mode?: string }>(POLICY_KIND, POLICY_ID)
  if (policy === undefined) return false
  if (policy?.mode !== 'restricted') throw new UserError('invalid stored tool permissions')
  return true
}

export function preflightToolPermissions(home: string, env: NodeJS.ProcessEnv): boolean {
  if (restrictedToolPermissions(env)) return true
  if (!fs.existsSync(path.join(home, 'lofibot.db'))) return false
  const store = supportsReadOnlyDatabaseSync() ? Store.openReadOnly(home) : new Store(home)
  try {
    return store.schemaVersion > 0 && storedRestrictedToolPermissions(store)
  } finally {
    store.close()
  }
}

export function persistToolPermissions(store: Store, restricted: boolean): void {
  store.atomic(() => {
    const stored = storedRestrictedToolPermissions(store)
    if (stored && !restricted) throw new UserError('tool permissions changed during startup; restart this process')
    if (restricted && !stored) store.putDoc(POLICY_KIND, POLICY_ID, { mode: 'restricted' })
  })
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
