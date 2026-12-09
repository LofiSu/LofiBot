import { createHash } from 'node:crypto'
import { UserError } from '../shared/errors.ts'
import type { Store } from '../store/sqlite.ts'
import type { Trigger } from '../shared/types.ts'
import { normalizeTraceCarrier, type TraceCarrier } from '../shared/trace.ts'
import { MAX_ROUTINES, nextRoutineDue, normalizeRoutines, routineTrigger, type RoutineSpec } from './routines.ts'

export interface RoutineOwner { source: string; thread: string; actor: string; group?: string; address?: Record<string, string> }
export interface ManagedRoutine {
  id: string
  owner: RoutineOwner
  spec: RoutineSpec
  revision: number
  state: 'active' | 'paused' | 'canceled'
  createdAt: number
  updatedAt: number
  traceParent?: TraceCarrier
}
const KIND = 'managed_routine'
const INPUT_KEYS = new Set(['id', 'prompt', 'everyMinutes', 'at', 'days', 'timezone'])

/** Persistent standing instructions. Destination is supplied by the host, never the model. */
export class ManagedRoutines {
  constructor(private readonly store: Store, private readonly configured: readonly RoutineSpec[], private readonly captureParent?: () => TraceCarrier | undefined) {
    for (const spec of configured) {
      if (store.getDoc(KIND, spec.id)) throw new UserError(`configured routine id conflicts with persisted managed routine ${spec.id}; choose a different configured id`)
    }
  }

  list(owner: RoutineOwner): ManagedRoutine[] {
    return this.records().filter(record => sameOwner(record.owner, owner))
  }

  active(): RoutineSpec[] {
    return this.records().filter(record => record.state === 'active').map(record => record.spec)
  }

  current(id: string, revision: number): boolean {
    const record = this.store.getDoc<ManagedRoutine>(KIND, id)
    return record?.state === 'active' && record.revision === revision
  }

  parent(id: string): TraceCarrier | undefined {
    return normalizeTraceCarrier(this.store.getDoc<ManagedRoutine>(KIND, id)?.traceParent)
  }

  private hostParent(): TraceCarrier | undefined {
    try { return normalizeTraceCarrier(this.captureParent?.()) } catch { return undefined }
  }

  occurrence(spec: RoutineSpec, at: string): Trigger {
    const trigger = routineTrigger(spec, at)
    const record = this.store.getDoc<ManagedRoutine>(KIND, spec.id)
    if (!record) {
      this.store.putDoc('scheduled_routine_origin', trigger.id, { routineId: spec.id })
      return trigger
    }
    if (record.state !== 'active' || JSON.stringify(record.spec) !== JSON.stringify(spec)) throw new UserError('routine changed before scheduling')
    if (record.owner.address) trigger.channel = { source: record.owner.source, thread: record.owner.thread, address: { ...record.owner.address } }
    trigger.id += `_v${record.revision}`
    this.store.putDoc('scheduled_routine_origin', trigger.id, { routineId: spec.id, revision: record.revision })
    this.store.putDoc('managed_routine_occurrence', trigger.id, { routineId: spec.id, revision: record.revision, trigger })
    return trigger
  }

  /** A queued event must still match the host-recorded instruction and current revision. */
  admits(trigger: Trigger): boolean {
    const occurrence = this.store.getDoc<{ routineId: string; revision: number; trigger: Trigger }>('managed_routine_occurrence', trigger.id)
    if (!occurrence) return !/^trg_routine_.*_v\d+$/.test(trigger.id)
    const { meta: _savedMeta, ...saved } = occurrence.trigger
    const { meta: _incomingMeta, ...incoming } = trigger
    return this.current(occurrence.routineId, occurrence.revision) && JSON.stringify(saved) === JSON.stringify(incoming)
  }

  create(owner: RoutineOwner, input: Record<string, unknown>, now: number): ManagedRoutine {
    return this.store.atomic(() => {
      this.checkTime(now)
      const spec = this.normalize(owner, input)
      if (this.configured.some(item => item.id === spec.id)) throw new UserError('routine id is reserved by owner configuration')
      if (this.store.getDoc(KIND, spec.id)) throw new UserError('routine id already exists; use update')
      if (this.configured.length + this.records().filter(item => item.state !== 'canceled').length >= MAX_ROUTINES) throw new UserError(`at most ${MAX_ROUTINES} routines may be configured`)
      const parent = this.hostParent()
      const record: ManagedRoutine = { id: spec.id, owner: { ...owner }, spec, revision: 1, state: 'active', createdAt: now, updatedAt: now, ...(parent ? { traceParent: parent } : {}) }
      this.save(record, now)
      return record
    }, 'immediate')
  }

  createMarketClose(owner: RoutineOwner, chinaPrompt: string, usPrompt: string, now: number): { routines: ManagedRoutine[] } {
    const text = (value: string, label: string): string => {
      if (!value.trim()) throw new UserError(`${label} is required`)
      return value.trim()
    }
    const china = text(chinaPrompt, 'chinaPrompt')
    const us = text(usPrompt, 'usPrompt')
    const scope = createHash('sha256').update(JSON.stringify([owner.source, owner.thread, owner.actor, owner.group ?? null])).digest('hex').slice(0, 8)
    const guard = 'Check the official exchange calendar, actual market close, and source freshness before reporting. Use fetch_market_sources for registered public data; the Worker shell may have no DNS, so do not retry sources through curl. For time arithmetic use Node.js Intl, not GNU date flags or system Python. Include clickable original source URLs in any HTML report, including failed sources, and distinguish retrieval time from market date. Give the owner absolute paths to any report files. On a closed day or a time that is not this session’s close, finish with report_to_router deliver=false. For a verified report, call report_to_router with deliver=true, marketOutcome=report and marketDate=YYYY-MM-DD in this market’s local timezone. For an owner-visible source failure use marketOutcome=source-failure. The host suppresses a second report for this market and local trading date.'
    const specs = [
      { id: `market-cn-close-${scope}`, at: '15:20', timezone: 'Asia/Shanghai', prompt: `A-share close check. ${guard} If sse_calendar fails, fetch sse_calendar_reprint as secondary holiday context; label it a Sina republication of 新华财经, never official direct verification. If china_sectors fails, fetch china_sectors_aimeto as a fallback only when its tradingDay matches the target date; label it Tencent industry board taxonomy, not Shenwan or an official ranking.\n${china}` },
      { id: `market-us-early-${scope}`, at: '13:20', timezone: 'America/New_York', prompt: `US early-close check. Report only if the exchange calendar confirms a 13:00 America/New_York close today. ${guard}\n${us}` },
      { id: `market-us-regular-${scope}`, at: '16:20', timezone: 'America/New_York', prompt: `US regular-close check. Report only if the exchange calendar confirms a 16:00 America/New_York close today. ${guard}\n${us}` },
    ].map(spec => ({ ...spec, days: [1, 2, 3, 4, 5] }))
    return this.store.atomic(() => {
      const routines = specs.map(spec => this.create(owner, spec, now))
      for (const [index, routine] of routines.entries()) {
        this.store.putDoc('market_close_preset', routine.id, { market: index === 0 ? 'cn' : 'us' })
      }
      return { routines }
    }, 'immediate')
  }

  change(owner: RoutineOwner, id: string, action: 'update' | 'pause' | 'resume' | 'cancel', now: number, input?: Record<string, unknown>): ManagedRoutine {
    return this.store.atomic(() => {
      this.checkTime(now)
      const previous = this.store.getDoc<ManagedRoutine>(KIND, id)
      if (!previous || !sameOwner(previous.owner, owner)) throw new UserError('routine is unavailable to this owner and conversation')
      if (previous.state === 'canceled') {
        if (action === 'cancel') return previous
        throw new UserError('canceled routine cannot be resumed or updated; create a new id')
      }
      const spec = action === 'update' ? this.normalize(previous.owner, { ...input, id }) : previous.spec
      const state = action === 'pause' ? 'paused' : action === 'resume' ? 'active' : action === 'cancel' ? 'canceled' : previous.state
      if (state === previous.state && JSON.stringify(spec) === JSON.stringify(previous.spec)) return previous
      const parent = this.hostParent()
      const record: ManagedRoutine = { ...previous, spec, state, revision: previous.revision + 1, updatedAt: now, ...(parent ? { traceParent: parent } : {}) }
      this.save(record, now)
      return record
    }, 'immediate')
  }

  private records(): ManagedRoutine[] { return this.store.listDocs<ManagedRoutine>(KIND) }

  private save(record: ManagedRoutine, now: number): void {
    this.store.putDoc(KIND, record.id, record)
    this.store.deleteDoc('routine_pending_slot', record.id)
    if (record.state === 'active') this.store.saveRoutineTimer(record.id, now, nextRoutineDue(now, record.spec), JSON.stringify(record.spec))
    this.store.reconcileRoutineTimers([...this.configured.map(spec => spec.id), ...this.active().map(spec => spec.id)])
  }

  private normalize(owner: RoutineOwner, input: Record<string, unknown>): RoutineSpec {
    for (const key of Object.keys(input)) if (!INPUT_KEYS.has(key)) throw new UserError(`routine has unknown key ${key}`)
    if (input.at !== undefined && (typeof input.timezone !== 'string' || !input.timezone.trim())) {
      throw new UserError('managed daily routine timezone is required; provide an explicit IANA zone such as UTC or America/New_York')
    }
    const { address: _address, ...route } = owner
    return normalizeRoutines([{ ...input, ...route }])[0]!
  }

  private checkTime(now: number): void {
    if (!Number.isFinite(new Date(now).getTime())) throw new UserError('routine clock is invalid')
  }
}

function sameOwner(left: RoutineOwner, right: RoutineOwner): boolean {
  return left.source === right.source && left.thread === right.thread && left.actor === right.actor && left.group === right.group
}
