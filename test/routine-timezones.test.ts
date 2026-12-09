import { expect, it } from 'vitest'
import { latestDailySlot, nextRoutineDue, normalizeRoutines, type DailyRoutine } from '../src/harness/routines.ts'

function daily(at: string, timezone: string, days = [0, 1, 2, 3, 4, 5, 6]): DailyRoutine {
  return { id: 'daily', at, timezone, days, prompt: 'Report', source: 'cli', thread: 'local', actor: 'you' }
}
const iso = (value: number | undefined) => value === undefined ? undefined : new Date(value).toISOString()

it('keeps the owner local weekday and time across the UTC date boundary', () => {
  const spec = daily('09:00', 'Asia/Shanghai', [1])
  expect(iso(latestDailySlot(Date.parse('2026-12-07T01:01:00Z'), spec))).toBe('2026-12-07T01:00:00.000Z')
  expect(iso(nextRoutineDue(Date.parse('2026-12-06T12:00:00Z'), spec))).toBe('2026-12-07T01:00:00.000Z')
  expect(iso(nextRoutineDue(Date.parse('2026-12-07T01:00:00Z'), spec))).toBe('2026-12-14T01:00:00.000Z')
})

it('keeps New York 16:00 fixed while the UTC close changes with DST', () => {
  const spec = daily('16:00', 'America/New_York')
  expect(iso(nextRoutineDue(Date.parse('2026-03-06T21:00:00Z'), spec))).toBe('2026-03-07T21:00:00.000Z')
  expect(iso(nextRoutineDue(Date.parse('2026-03-07T21:00:00Z'), spec))).toBe('2026-03-08T20:00:00.000Z')
  expect(iso(nextRoutineDue(Date.parse('2026-10-31T20:00:00Z'), spec))).toBe('2026-11-01T21:00:00.000Z')
})

it('skips a nonexistent local time, including a weekly DST-gap occurrence', () => {
  const spec = daily('02:30', 'America/New_York', [0])
  expect(iso(nextRoutineDue(Date.parse('2026-03-01T07:30:00Z'), spec))).toBe('2026-03-15T06:30:00.000Z')
  expect(iso(latestDailySlot(Date.parse('2026-03-15T06:00:00Z'), spec))).toBe('2026-03-01T07:30:00.000Z')
})

it('selects only the first occurrence of an ambiguous repeated local time', () => {
  const spec = daily('01:30', 'America/New_York')
  expect(iso(latestDailySlot(Date.parse('2026-11-01T06:45:00Z'), spec))).toBe('2026-11-01T05:30:00.000Z')
  expect(iso(nextRoutineDue(Date.parse('2026-11-01T05:30:00Z'), spec))).toBe('2026-11-02T06:30:00.000Z')
})

it('validates explicit IANA zones and keeps UTC defaults compatible', () => {
  expect(normalizeRoutines([{ id: 'daily', at: '22:00', timezone: 'Asia/Shanghai', prompt: 'Report' }])[0]).toMatchObject({ at: '22:00', timezone: 'Asia/Shanghai' })
  expect(normalizeRoutines([{ id: 'daily', at: '22:00', prompt: 'Report' }])[0]).not.toHaveProperty('timezone')
  expect(() => normalizeRoutines([{ id: 'daily', at: '22:00', timezone: 'Mars/Unknown', prompt: 'Report' }])).toThrow(/timezone/)
  expect(() => normalizeRoutines([{ id: 'daily', everyMinutes: 5, timezone: 'Asia/Shanghai', prompt: 'Report' }])).toThrow(/timezone/)
})
