/** Calendar arithmetic for daily wall times. Gaps skip; folds choose the first instant. */
interface Day { year: number; month: number; day: number }
interface WallSchedule { at: string; days: number[]; timezone?: string }
const formatters = new Map<string, Intl.DateTimeFormat>()
function formatter(zone: string): Intl.DateTimeFormat {
  let value = formatters.get(zone)
  if (!value) {
    value = new Intl.DateTimeFormat('en-US', { timeZone: zone, calendar: 'iso8601', numberingSystem: 'latn', hourCycle: 'h23',
      year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' })
    if (formatters.size >= 64) formatters.clear()
    formatters.set(zone, value)
  }
  return value
}
function parts(at: number, zone: string): Day & { hour: number; minute: number; second: number } {
  const values = Object.fromEntries(formatter(zone).formatToParts(at).map(part => [part.type, Number(part.value)]))
  return { year: values.year!, month: values.month!, day: values.day!, hour: values.hour!, minute: values.minute!, second: values.second! }
}
function shift(day: Day, count: number): Day {
  const date = new Date(Date.UTC(day.year, day.month - 1, day.day + count))
  return { year: date.getUTCFullYear(), month: date.getUTCMonth() + 1, day: date.getUTCDate() }
}
function instant(day: Day, spec: WallSchedule): number | undefined {
  const [hour, minute] = spec.at.split(':').map(Number)
  const naive = Date.UTC(day.year, day.month - 1, day.day, hour, minute)
  const zone = spec.timezone ?? 'UTC'
  const offsets = new Set<number>()
  for (const hours of [-36, -24, -12, 0, 12, 24, 36]) {
    const sample = naive + hours * 3_600_000
    const wall = parts(sample, zone)
    offsets.add(Date.UTC(wall.year, wall.month - 1, wall.day, wall.hour, wall.minute, wall.second) - sample)
  }
  const candidates = [...offsets].map(offset => naive - offset).filter(candidate => {
    const wall = parts(candidate, zone)
    return wall.year === day.year && wall.month === day.month && wall.day === day.day && wall.hour === hour && wall.minute === minute && wall.second === 0
  })
  return candidates.length ? Math.min(...candidates) : undefined
}
function selected(day: Day, spec: WallSchedule): boolean { return spec.days.includes(new Date(Date.UTC(day.year, day.month - 1, day.day)).getUTCDay()) }

export function latestZonedSlot(now: number, spec: WallSchedule): number | undefined {
  if (!Number.isFinite(now)) return undefined
  const local = parts(now, spec.timezone ?? 'UTC')
  // A selected weekly time can disappear for one DST week.
  for (let back = 0; back <= 21; back++) {
    const day = shift(local, -back)
    if (!selected(day, spec)) continue
    const candidate = instant(day, spec)
    if (candidate !== undefined && candidate <= now) return candidate
  }
  return undefined
}

export function nextZonedSlot(last: number, spec: WallSchedule): number {
  const local = parts(last, spec.timezone ?? 'UTC')
  for (let ahead = 0; ahead <= 21; ahead++) {
    const day = shift(local, ahead)
    if (!selected(day, spec)) continue
    const candidate = instant(day, spec)
    if (candidate !== undefined && candidate > last) return candidate
  }
  throw new Error('No next eligible local routine time')
}
