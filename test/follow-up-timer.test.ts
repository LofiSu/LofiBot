import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { Store } from '../src/store/sqlite.ts'

it('commits a follow-up and its inbox event together', () => {
  const home = mkdtempSync(join(tmpdir(), 'lofibot-follow-up-'))
  const store = new Store(home)
  const timer = { id: 'check', ticketId: 'ticket_1', dueAt: 100, instruction: 'Check status' }
  try {
    expect(store.scheduleFollowUp(timer)).toBe(true)
    expect(store.scheduleFollowUp(timer)).toBe(false)
    expect(store.fireDueFollowUps(99, () => true)).toBe(0)
    expect(() => store.fireDueFollowUps(100, () => { throw new Error('interrupted') })).toThrow('interrupted')
    expect(store.claimInboxRun('owner', 100, 1)).toBeUndefined()
    expect(store.fireDueFollowUps(100, () => true)).toBe(1)
    expect(store.fireDueFollowUps(101, () => true)).toBe(0)
    const event = store.claimInboxRun('owner', 101, 1)?.events[0]
    expect(event?.source).toBe('follow-up')
    expect(JSON.parse(event!.payload)).toMatchObject({ ticketId: 'ticket_1', instruction: 'Check status' })
  } finally {
    store.close()
    rmSync(home, { force: true, recursive: true })
  }
})

it('cancels due follow-ups for closed tickets', () => {
  const home = mkdtempSync(join(tmpdir(), 'lofibot-follow-up-'))
  const store = new Store(home)
  try {
    store.scheduleFollowUp({ id: 'check', ticketId: 'closed', dueAt: 100, instruction: 'Check' })
    expect(store.fireDueFollowUps(100, () => false)).toBe(0)
    expect(store.fireDueFollowUps(101, () => true)).toBe(0)
    expect(store.claimInboxRun('owner', 101, 1)).toBeUndefined()
  } finally {
    store.close()
    rmSync(home, { force: true, recursive: true })
  }
})

it('keeps held tickets on their original timer slot until the hold clears', () => {
  const home = mkdtempSync(join(tmpdir(), 'lofibot-follow-up-'))
  const store = new Store(home)
  try {
    store.scheduleFollowUp({ id: 'check', ticketId: 'held', dueAt: 100, instruction: 'Check' })
    expect(store.fireDueFollowUps(100, () => 'held')).toBe(0)
    expect(store.fireDueFollowUps(101, () => true)).toBe(0)
    expect(store.fireDueFollowUps(15100, () => true)).toBe(1)
    const event = store.claimInboxRun('owner', 15100, 1)?.events[0]
    expect(JSON.parse(event!.payload)).toMatchObject({ dueAt: 100 })
  } finally {
    store.close()
    rmSync(home, { force: true, recursive: true })
  }
})
