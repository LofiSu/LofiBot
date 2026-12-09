import { approvalActionId } from '../../core/collab.ts'
import {
fillAction,
sanitizeFillLabel,
type FillField,
type FillKind,
type FillTarget
} from '../../env/fill-vault.ts'
import { UserError } from '../../shared/errors.ts'
import type { ApprovalRequest,Ticket } from '../../shared/types.ts'
import type { Store } from '../../store/sqlite.ts'
import type { FillTools,ToolContext,ToolDef,WorkerToolDeps } from './types.ts'
import { guard,schema } from './types.ts'



const ALL_FILL_FIELDS: readonly FillField[] = ['username', 'password', 'number', 'expiry', 'cvc', 'holder']


function parseFillFields(raw: unknown, available: readonly FillField[]): FillField[] {
  let values: unknown[]
  if (raw == null || raw === '') values = []
  else if (Array.isArray(raw)) values = raw
  else {
    const text = String(raw).trim()
    if (text.startsWith('[')) {
      try {
        const parsed = JSON.parse(text) as unknown
        if (!Array.isArray(parsed)) throw new Error('not an array')
        values = parsed
      } catch {
        throw new UserError('fields must be a JSON array or comma-separated names')
      }
    } else {
      values = text.split(',').map(item => item.trim()).filter(Boolean)
    }
  }
  const fields: FillField[] = []
  for (const value of values) {
    const field = String(value).trim() as FillField
    if (!ALL_FILL_FIELDS.includes(field)) throw new UserError(`unknown fill field ${field}`)
    if (!available.includes(field)) throw new UserError(`this entry has no ${field} field`)
    if (!fields.includes(field)) fields.push(field)
  }
  return fields.length ? fields : [...available]
}


function ticketForWorker(store: Store, ctx: ToolContext & { role: 'worker' }): Ticket {
  if (!ctx.ticketId) throw new UserError('this tool needs a ticket')
  const ticket = store.getDoc<Ticket>('ticket', ctx.ticketId)
  if (!ticket) throw new UserError(`unknown ticket ${ctx.ticketId}`)
  if (ticket.ended) throw new UserError(`ticket ${ctx.ticketId} has ended (${ticket.ended.outcome})`)
  return ticket
}


/**
 * A fill only runs against the exact action the owner approved. The Worker
 * cannot name an approval it did not request, and a decision bound to another
 * action text does not match.
 */
function requireApprovedFillAction(
  ticket: Ticket,
  approvalId: string,
  action: string,
): ApprovalRequest {
  if (!approvalId.trim()) throw new UserError('fill needs the id of an approved request')
  const approval = ticket.collab?.approvals?.find(item => item.id === approvalId)
  if (!approval) throw new UserError(`unknown approval ${approvalId} on ticket ${ticket.id}`)
  if (approval.deferredClarification) throw new UserError('a clarification answer cannot authorize a fill')
  if (approval.status !== 'approved') {
    throw new UserError(`approval ${approvalId} is ${approval.status}; owner approval is required before a fill`)
  }
  if (approval.usedAt || approval.fillState === 'completed') {
    throw new UserError(`approval ${approvalId} was already used for a fill; request a new approval`)
  }
  if (approval.fillState === 'in_flight' || approval.fillState === 'unknown') {
    throw new UserError(`approval ${approvalId} has a ${approval.fillState} fill outcome; request a new owner approval before retrying`)
  }
  const storedActionId = approval.actionId || approvalActionId(approval.action)
  if (approval.action !== action || storedActionId !== approvalActionId(action)) {
    throw new UserError(`approval ${approvalId} does not match this fill; request approval for the exact action`)
  }
  return approval
}


/** Atomically consume an approved fill before any external field write starts. */
function claimApprovedFill(
  store: Store,
  ticketId: string,
  approvalId: string,
  action: string,
): ApprovalRequest {
  return store.atomic(() => {
    const fresh = store.getDoc<Ticket>('ticket', ticketId)
    if (!fresh || fresh.ended) throw new UserError(`ticket ${ticketId} is unavailable for a fill`)
    const approval = requireApprovedFillAction(fresh, approvalId, action)
    approval.fillState = 'in_flight'
    approval.fillClaimedAt = new Date().toISOString()
    store.putDoc('ticket', fresh.id, fresh)
    return approval
  })
}


function persistFillOutcome(
  store: Store,
  ticketId: string,
  approvalId: string,
  state: 'unknown' | 'completed',
): void {
  store.atomic(() => {
    const fresh = store.getDoc<Ticket>('ticket', ticketId)
    const current = fresh?.collab?.approvals?.find(item => item.id === approvalId)
    if (!fresh || !current || current.fillState !== 'in_flight') {
      throw new UserError(`fill claim ${approvalId} could not be finalized`)
    }
    current.fillState = state
    if (state === 'completed') current.usedAt = new Date().toISOString()
    store.putDoc('ticket', fresh.id, fresh)
  })
}


function fillEntryOf(fill: FillTools, entry: string): { kind: FillKind; fields: FillField[] } {
  const found = fill.vault.summary().find(item => item.name === entry)
  if (!found) throw new UserError(`unknown vault entry ${entry}`)
  return found
}


function requireFillTarget(fill: FillTools): FillTarget {
  if (!fill.target) throw new UserError('no fill target is configured; the runtime cannot type into a form')
  return fill.target
}


/** Plan a fill without touching a secret. Safe for a tool result. */
function plannedFill(fill: FillTools, entry: string, fields: readonly FillField[]): {
  kind: FillKind
  target: string
  fields: FillField[]
  action: string
  actionId: string
} {
  const target = requireFillTarget(fill)
  const label = sanitizeFillLabel(target.label)
  if (!label) throw new UserError('fill target needs a label')
  const { kind, fields: available } = fillEntryOf(fill, entry)
  const chosen = fields.length ? [...fields] : [...available]
  const action = fillAction({ entry, kind, target: label, fields: chosen })
  return { kind, target: label, fields: chosen, action, actionId: approvalActionId(action) }
}


/**
 * Fill-only vault tools. They expose names, kinds, field names, and a receipt.
 * There is intentionally no read, export, or reveal tool. A fill requires an
 * owner-approved card whose exact action text matches the planned action.
 */
export function fillTools(
  fill: NonNullable<WorkerToolDeps['fill']>,
  store: Store,
  log: (line: string) => void,
): ToolDef[] {
  // A target may apply each field to a shared form as it arrives. Serialize the
  // whole approved sequence per target so two fills cannot interleave fields.
  const targetQueues = new Map<string, Promise<void>>()
  const withTargetQueue = <T>(key: string, run: () => Promise<T>): Promise<T> => {
    const previous = targetQueues.get(key) ?? Promise.resolve()
    const current = previous.catch(() => undefined).then(run)
    const tail = current.then(() => undefined, () => undefined)
    targetQueues.set(key, tail)
    void tail.then(() => {
      if (targetQueues.get(key) === tail) targetQueues.delete(key)
    })
    return current
  }
  return [
    {
      name: 'list_vault_entries',
      description: 'List fill-only vault entry names, kinds, and usable field names. Never returns values.',
      parameters: schema(),
      roles: ['worker'],
      run: guard('worker', 'list_vault_entries', async () => ({
        entries: fill.vault.summary(),
        target: fill.target?.label ?? null,
      })),
    },
    {
      name: 'prepare_fill',
      description: 'Plan one credential or card fill without touching a secret. Returns the exact action text to pass to request_approval.',
      parameters: schema({
        entry: { type: 'string', description: 'Vault entry name from list_vault_entries.' },
        fields: { type: 'string', description: 'Optional JSON array or comma-separated field names.' },
      }),
      roles: ['worker'],
      run: guard('worker', 'prepare_fill', async args => {
        const entry = String(args.entry ?? '').trim()
        if (!entry) throw new UserError('prepare_fill needs an entry')
        const { fields: available } = fillEntryOf(fill, entry)
        const fields = parseFillFields(args.fields, available)
        const plan = plannedFill(fill, entry, fields)
        log(`[fill] prepared entry=${entry} kind=${plan.kind} fields=${plan.fields.join(',')} target=${plan.target}`)
        return { entry, ...plan }
      }),
    },
    {
      name: 'fill_credential',
      description: 'Fill one approved vault entry into the configured form. Values are never returned. Requires an approved request for the exact action.',
      parameters: schema({
        entry: { type: 'string' },
        fields: { type: 'string', description: 'Optional JSON array or comma-separated field names.' },
        approvalId: { type: 'string', description: 'Approval id that the owner approved for this exact action.' },
      }),
      roles: ['worker'],
      run: guard('worker', 'fill_credential', async (args, ctx) => {
        const ticket = ticketForWorker(store, ctx)
        const entry = String(args.entry ?? '').trim()
        if (!entry) throw new UserError('fill_credential needs an entry')
        const { fields: available } = fillEntryOf(fill, entry)
        const fields = parseFillFields(args.fields, available)
        const plan = plannedFill(fill, entry, fields)
        const approvalId = String(args.approvalId ?? '')
        const target = requireFillTarget(fill)
        // Acquire the per-target queue before the claim so each claim sees the
        // outcome of earlier fills on this target. Release happens via the
        // queue wrapper even when the fill fails.
        return withTargetQueue(target.label, async () => {
          // Claim durably before calling a target that may apply a field and then
          // lose its response. A crash leaves in_flight, which remains consumed.
          const approval = claimApprovedFill(store, ticket.id, approvalId, plan.action)
          let receipt
          try {
            receipt = await fill.vault.fill({ entry, fields: plan.fields, target })
          } catch (error) {
            // The target may have applied some fields before failing. Mark the
            // result unknown and never make this approval replayable.
            persistFillOutcome(store, ticket.id, approval.id, 'unknown')
            throw error
          }
          persistFillOutcome(store, ticket.id, approval.id, 'completed')
          log(
            `[fill] filled entry=${receipt.entry} kind=${receipt.kind} fields=${receipt.fields.join(',')}`
            + ` target=${receipt.target} approvalId=${approval.id}`,
          )
          return { ...receipt, approvalId: approval.id, actionId: plan.actionId }
        })
      }),
    },
  ]
}
