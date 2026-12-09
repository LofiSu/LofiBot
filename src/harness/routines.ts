import fs from 'node:fs'
import path from 'node:path'
import { UserError } from '../shared/errors.ts'
import { latestZonedSlot, nextZonedSlot } from './routine-time.ts'
import type { ReceiveResult, Trigger } from '../shared/types.ts'

/**
 * Owner-defined routines: "every N minutes, do this". The owner writes
 * `routines.json` in the agent home; the daemon checks due routines on its
 * normal tick and injects the prompt through the regular ingress path.
 *
 * The model cannot create, change, or delete a routine. A routine is a
 * standing instruction from the owner, so it is admitted as an owner-authored
 * direct trigger on the configured channel and still passes the normal filter,
 * rules, sandbox, and approval boundaries. A route that cannot be delivered
 * (an unknown source) is rejected at load time rather than silently dropped.
 */
interface RoutineBase {
  /** Stable id, also the persisted last-run key. */
  id: string
  prompt: string
  /** Channel source the routine fires on. Default `cli`. */
  source: string
  /** Thread id inside that source. Default `local`. */
  thread: string
  /** Actor id the trigger carries. Default `you` (the CLI owner). */
  actor: string
  /**
   * Group id for `channel.address.group`. Needed when a group allowlist is
   * active, because admission rejects triggers without an address group.
   */
  group?: string
}

/** Fire every N minutes. Bounded: at least 5 minutes, at most 7 days. */
export interface IntervalRoutine extends RoutineBase {
  everyMinutes: number
}

/**
 * Fire once per selected UTC day at `at` (`HH:MM`). `days` uses
 * 0=Sunday..6=Saturday and defaults to every day. Times are UTC because the
 * scheduler must not depend on the host's local zone or DST rules.
 */
export interface DailyRoutine extends RoutineBase {
  at: string
  days: number[]
  /** IANA owner wall-clock zone. Omitted means UTC for existing configurations. */
  timezone?: string
}

/** Exactly one schedule: an interval or a daily time. */
export type RoutineSpec = IntervalRoutine | DailyRoutine

export interface RoutineSchedulerOptions {
  now: () => number
  /** Persisted time of the last fire (or arm) for this routine. */
  lastRun: (id: string) => number | undefined
  saveLastRun: (id: string, at: number) => void
  /** Ingress the trigger. Must be the Runtime path, not Engine.receive directly. */
  fire: (trigger: Trigger) => ReceiveResult | 'conflict'
  /** Host binding for persisted, revisioned managed occurrences. */
  trigger?: (spec: RoutineSpec, at: string) => Trigger
  /** Durable retry slot, kept separately from the last completed position. */
  pendingSlot?: {
    load: (id: string) => number | undefined
    save: (id: string, due: number | undefined) => void
  }
  atomic?: (work: () => void) => void
  log?: (line: string) => void
}

export const ROUTINES_FILE = 'routines.json'
export const ROUTINES_ENV = 'LOFIBOT_ROUTINES'
export const MAX_ROUTINES = 32
export const MIN_ROUTINE_MINUTES = 5
export const MAX_ROUTINE_MINUTES = 10_080
export const MAX_ROUTINE_PROMPT_CHARS = 4_000

/** Sources the ingress fast path admits. A routine cannot target anything else. */
const SOURCES = new Set(['im', 'github', 'cli', 'a2a', 'imessage'])
const ID = /^[a-z][a-z0-9_-]{0,31}$/
const SPEC_KEYS = new Set(['id', 'everyMinutes', 'at', 'days', 'timezone', 'prompt', 'source', 'thread', 'actor', 'group'])
const TIME = /^([01]\d|2[0-3]):([0-5]\d)$/
const DAY_MS = 86_400_000
const ALL_DAYS = [0, 1, 2, 3, 4, 5, 6]

/**
 * Read the owner's routines. A missing or blank config means none. A malformed
 * entry fails loudly: unlike a skill, a routine causes work on a schedule, so a
 * silent typo would mean the work never happens.
 */
export function loadRoutines(
  home: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): RoutineSpec[] {
  const file = path.join(home, ROUTINES_FILE)
  let content: string | undefined
  try {
    content = fs.readFileSync(file, 'utf8')
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code !== 'ENOENT') {
      throw new UserError(`${ROUTINES_FILE} could not be read: ${messageOf(error)}`)
    }
  }
  let raw: unknown
  if (content !== undefined) {
    // A blank file means "no routines", and it suppresses the environment
    // seed: the file wins, including when the owner blanks it.
    if (!content.trim()) return []
    try {
      raw = JSON.parse(content)
    } catch (error) {
      throw new UserError(`${ROUTINES_FILE} is not valid JSON: ${messageOf(error)}`)
    }
  } else {
    const seed = env[ROUTINES_ENV]?.trim()
    if (!seed) return []
    try {
      raw = JSON.parse(seed)
    } catch (seedError) {
      throw new UserError(`${ROUTINES_ENV} is not valid JSON: ${messageOf(seedError)}`)
    }
  }
  const list = Array.isArray(raw)
    ? raw
    : raw && typeof raw === 'object' && Array.isArray((raw as { routines?: unknown }).routines)
      ? (raw as { routines: unknown[] }).routines
      : undefined
  if (!list) throw new UserError(`${ROUTINES_FILE} must be an array or {"routines": [...]}`)
  return normalizeRoutines(list)
}

export function normalizeRoutines(list: readonly unknown[]): RoutineSpec[] {
  if (list.length > MAX_ROUTINES) {
    throw new UserError(`at most ${MAX_ROUTINES} routines may be configured`)
  }
  const seen = new Set<string>()
  return list.map((entry, index) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new UserError(`routine #${index + 1} must be an object`)
    }
    const raw = entry as Record<string, unknown>
    for (const key of Object.keys(raw)) {
      if (!SPEC_KEYS.has(key)) throw new UserError(`routine #${index + 1} has unknown key ${key}`)
    }
    const id = typeof raw.id === 'string' ? raw.id.trim() : ''
    if (!ID.test(id)) throw new UserError(`routine id ${JSON.stringify(raw.id)} is invalid`)
    if (seen.has(id)) throw new UserError(`duplicate routine id ${id}`)
    seen.add(id)

    const hasInterval = raw.everyMinutes !== undefined
    const hasDaily = raw.at !== undefined
    if (hasInterval === hasDaily) {
      throw new UserError(`routine ${id} needs exactly one of everyMinutes or at`)
    }
    let everyMinutes: number | undefined
    let at: string | undefined
    let days: number[] | undefined
    let timezone: string | undefined
    if (hasInterval) {
      const value = raw.everyMinutes
      if (
        typeof value !== 'number'
        || !Number.isInteger(value)
        || value < MIN_ROUTINE_MINUTES
        || value > MAX_ROUTINE_MINUTES
      ) {
        throw new UserError(
          `routine ${id} everyMinutes must be an integer between ${MIN_ROUTINE_MINUTES} and ${MAX_ROUTINE_MINUTES}`,
        )
      }
      if (raw.days !== undefined) {
        throw new UserError(`routine ${id} days only applies to an at schedule`)
      }
      if (raw.timezone !== undefined) throw new UserError(`routine ${id} timezone only applies to an at schedule`)
      everyMinutes = value
    } else {
      at = parseTime(raw.at, id)
      days = parseDays(raw.days, id)
      if (raw.timezone !== undefined) {
        if (typeof raw.timezone !== 'string' || raw.timezone.length > 80 || /[\r\n\0]/.test(raw.timezone)) throw new UserError(`routine ${id} timezone must be an IANA zone`)
        try { new Intl.DateTimeFormat('en-US', { timeZone: raw.timezone }).format(0) } catch { throw new UserError(`routine ${id} timezone is invalid`) }
        timezone = raw.timezone
      }
    }

    const prompt = typeof raw.prompt === 'string' ? raw.prompt.trim() : ''
    if (!prompt) throw new UserError(`routine ${id} needs a prompt`)
    if (prompt.length > MAX_ROUTINE_PROMPT_CHARS) {
      throw new UserError(`routine ${id} prompt is longer than ${MAX_ROUTINE_PROMPT_CHARS} characters`)
    }

    const source = raw.source === undefined ? 'cli' : raw.source
    if (typeof source !== 'string' || !SOURCES.has(source)) {
      throw new UserError(`routine ${id} source must be one of ${[...SOURCES].join(', ')}`)
    }
    const thread = oneLine(raw.thread, id, 'thread', 'local')
    const actor = oneLine(raw.actor, id, 'actor', 'you')
    const group = raw.group === undefined ? undefined : oneLine(raw.group, id, 'group', '')
    const base = { id, prompt, source, thread, actor, ...(group ? { group } : {}) }
    return everyMinutes !== undefined
      ? { ...base, everyMinutes }
      : { ...base, at: at!, days: days!, ...(timezone ? { timezone } : {}) }
  })
}

function parseTime(value: unknown, id: string): string {
  if (typeof value !== 'string' || !TIME.test(value)) {
    throw new UserError(`routine ${id} at must be an HH:MM time (timezone defaults to UTC)`)
  }
  return value
}

function parseDays(value: unknown, id: string): number[] {
  if (value === undefined) return [...ALL_DAYS]
  if (!Array.isArray(value) || value.length === 0) {
    throw new UserError(`routine ${id} days must be a non-empty array of 0..6`)
  }
  const days: number[] = []
  for (const day of value) {
    if (!Number.isInteger(day) || day < 0 || day > 6) {
      throw new UserError(`routine ${id} days must contain integers 0..6`)
    }
    if (days.includes(day)) throw new UserError(`routine ${id} days has a duplicate`)
    days.push(day)
  }
  return days.sort((a, b) => a - b)
}

function oneLine(value: unknown, id: string, field: string, fallback: string): string {
  if (value === undefined) return fallback
  if (typeof value !== 'string' || !value.trim() || /[\r\n\0]/.test(value)) {
    throw new UserError(`routine ${id} ${field} must be one non-empty line`)
  }
  return value.trim()
}

/**
 * Due-checking over persisted last-run times. No timers of its own: the Daemon
 * tick drives it, so tests use a fake clock and the process has one scheduler.
 *
 * First sight of a routine arms it at `now` instead of firing immediately.
 * After that a due routine fires once per tick, even after a long gap; missed
 * slots are not replayed. An attempted slot stays pinned while ingestion is
 * incomplete. Its stable trigger id lets ingress deduplicate retries.
 */
export class RoutineScheduler {
  private readonly pendingSlots = new Map<string, number>()

  constructor(
    private readonly specs: readonly RoutineSpec[] | (() => readonly RoutineSpec[]),
    private readonly opts: RoutineSchedulerOptions,
  ) {}

  list(): RoutineSpec[] {
    return [...(typeof this.specs === 'function' ? this.specs() : this.specs)]
  }

  /** Check every routine once. Returns the ids whose ingestion was attempted. */
  tick(at = this.opts.now()): string[] {
    const fired: string[] = []
    for (const spec of this.list()) {
      // One corrupt last-run row, a clock anomaly, or a store error must not
      // escape this loop: an exception in the daemon timer would kill the
      // process, and skipping the try would also stop later routines.
      try {
        const attempt = () => this.tickRoutine(spec, at, fired)
        if (this.opts.atomic) this.opts.atomic(attempt)
        else attempt()
      } catch (error) {
        this.opts.log?.(`[routine] failed id=${spec.id}: ${messageOf(error)}`)
      }
    }
    return fired
  }

  private tickRoutine(spec: RoutineSpec, at: number, fired: string[]): void {
    const last = this.opts.lastRun(spec.id)
    const checkpoint = this.opts.pendingSlot
    const pending = checkpoint ? checkpoint.load(spec.id) : this.pendingSlots.get(spec.id)
    const retry = typeof pending === 'number' && Number.isFinite(new Date(pending).getTime())
    const due = retry ? pending : this.findDue(spec, at, last)
    if (due === undefined) return

    const trigger = (this.opts.trigger ?? routineTrigger)(spec, new Date(due).toISOString())
    fired.push(spec.id)
    const outcome = this.opts.fire(trigger)
    if (outcome === 'incomplete') {
      if (!retry) {
        if (checkpoint) checkpoint.save(spec.id, due)
        else this.pendingSlots.set(spec.id, due)
      }
      this.opts.log?.(`[routine] ingress incomplete id=${spec.id} triggerId=${trigger.id}`)
      return
    }

    // Catch up intervals only once. A backward wall clock cannot put the
    // accepted retry slot back into the interval's future schedule.
    this.opts.saveLastRun(spec.id, isDaily(spec) ? due : Math.max(due, at))
    if (retry) {
      if (checkpoint) checkpoint.save(spec.id, undefined)
      else this.pendingSlots.delete(spec.id)
    }
    if (outcome === 'conflict') {
      this.opts.log?.(`[routine] inbox conflict id=${spec.id} triggerId=${trigger.id}`)
    } else {
      this.opts.log?.(`[routine] fired id=${spec.id} at=${trigger.at} source=${spec.source}`)
    }
  }

  private findDue(spec: RoutineSpec, at: number, last: number | undefined): number | undefined {
    const daily = isDaily(spec)
    const arm = (): number => daily ? latestDailySlot(at, spec) ?? at : at
    if (last === undefined) {
      // Arm at the latest due slot, so a first tick after 08:00 does not
      // fire immediately and a first tick before it still catches 08:00.
      this.opts.saveLastRun(spec.id, arm())
      this.opts.log?.(`[routine] armed id=${spec.id} ${scheduleLabel(spec)}`)
      return
    }
    if (typeof last !== 'number' || !Number.isFinite(last)) {
      this.opts.saveLastRun(spec.id, arm())
      this.opts.log?.(`[routine] invalid lastRun id=${spec.id}; re-armed`)
      return
    }
    if (at < last) {
      // A small backward step is usually NTP settling; keep the schedule.
      // A large one (bad RTC, restored snapshot) would otherwise stall the
      // routine until wall time re-reached the bogus value.
      const interval = daily ? DAY_MS : spec.everyMinutes * 60_000
      if (last - at > Math.max(2 * interval, 10 * 60_000)) {
        this.opts.saveLastRun(spec.id, arm())
        this.opts.log?.(`[routine] clock moved backwards id=${spec.id} by=${last - at}ms; re-armed`)
      } else {
        this.opts.log?.(`[routine] clock moved backwards id=${spec.id}; skipping`)
      }
      return
    }
    const due = daily ? latestDailySlot(at, spec) : last + spec.everyMinutes * 60_000
    if (due === undefined || due <= last || due > at) return
    if (Number.isFinite(new Date(due).getTime())) return due
    this.opts.saveLastRun(spec.id, at)
    this.opts.log?.(`[routine] invalid due slot id=${spec.id}; re-armed`)
    return
  }
}

function isDaily(spec: RoutineSpec): spec is DailyRoutine {
  return 'at' in spec
}

function scheduleLabel(spec: RoutineSpec): string {
  return isDaily(spec)
    ? `at=${spec.at} days=${spec.days.join(',')}`
    : `everyMinutes=${spec.everyMinutes}`
}

/**
 * Most recent UTC slot at or before `now`, walking back up to a week so a
 * selected weekday is always found. Pure: no local timezone, no DST.
 */
export function latestDailySlot(now: number, spec: DailyRoutine): number | undefined {
  if (spec.timezone) return latestZonedSlot(now, spec)
  const [hours, minutes] = spec.at.split(':').map(Number) as [number, number]
  const sinceMidnight = ((now % DAY_MS) + DAY_MS) % DAY_MS
  let candidate = now - sinceMidnight + hours * 3_600_000 + minutes * 60_000
  if (candidate > now) candidate -= DAY_MS
  for (let back = 0; back <= 7; back += 1) {
    if (spec.days.includes(new Date(candidate).getUTCDay())) return candidate
    candidate -= DAY_MS
  }
  return undefined
}

/** Next eligible slot after the last armed/fired position. */
export function nextRoutineDue(last: number, spec: RoutineSpec): number {
  if (!isDaily(spec)) return last + spec.everyMinutes * 60_000
  if (spec.timezone) return nextZonedSlot(last, spec)
  for (let days = 1; days <= 7; days += 1) {
    const candidate = latestDailySlot(last + days * DAY_MS, spec)
    if (candidate !== undefined && candidate > last) return candidate
  }
  throw new Error(`no next slot for routine ${spec.id}`)
}

/** The owner-authored trigger one due slot produces. */
export function routineTrigger(spec: RoutineSpec, at: string): Trigger {
  const due = Date.parse(at)
  return {
    id: `trg_routine_${spec.id}_${Number.isFinite(due) ? due : at}`,
    source: spec.source,
    threads: [{ source: spec.source, id: spec.thread }],
    actor: { source: spec.source, id: spec.actor },
    human: true,
    addressed: 'direct',
    at,
    text: spec.prompt,
    channel: {
      source: spec.source,
      thread: spec.thread,
      ...(spec.group ? { address: { group: spec.group } } : {}),
    },
    meta: { routine: spec.id },
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
