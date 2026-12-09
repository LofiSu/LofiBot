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

it('lists and cancels individual pending or queued follow-ups without touching another ticket', () => {
  const home = mkdtempSync(join(tmpdir(), 'lofibot-follow-up-manage-'))
  const store = new Store(home)
  try {
    store.scheduleFollowUp({ id: 'pending', ticketId: 'one', dueAt: 200, instruction: 'later' })
    store.scheduleFollowUp({ id: 'queued', ticketId: 'one', dueAt: 100, instruction: 'due' })
    store.scheduleFollowUp({ id: 'pending', ticketId: 'two', dueAt: 200, instruction: 'other owner scope' })
    expect(store.listFollowUps('one').map(timer => timer.id)).toEqual(['queued', 'pending'])
    expect(store.fireDueFollowUps(100, () => true)).toBe(1)
    expect(store.cancelFollowUp('one', 'queued')).toBe(true)
    expect(store.getFollowUp('one', 'queued')?.state).toBe('canceled')
    expect(store.cancelFollowUp('one', 'pending')).toBe(true)
    expect(store.cancelFollowUp('one', 'pending')).toBe(false)
    expect(store.getFollowUp('two', 'pending')?.state).toBe('pending')
    expect(store.cancelFollowUp('one', 'unknown')).toBe(false)
  } finally { store.close(); rmSync(home, { recursive: true, force: true }) }
})

it('does not claim that canceling a started follow-up can undo execution', () => {
  const home = mkdtempSync(join(tmpdir(), 'lofibot-follow-up-claimed-'))
  const store = new Store(home)
  try {
    store.scheduleFollowUp({ id: 'started', ticketId: 'one', dueAt: 100, instruction: 'due' })
    store.fireDueFollowUps(100, () => true)
    expect(store.claimInboxRun('owner', 100, 1)?.events).toHaveLength(1)
    expect(() => store.cancelFollowUp('one', 'started')).toThrow(/already claimed/)
    expect(store.getFollowUp('one', 'started')?.state).toBe('fired')
  } finally { store.close(); rmSync(home, { recursive: true, force: true }) }
})

it('lists a current pending reminder before more than 100 completed historical firings', () => {
  const home = mkdtempSync(join(tmpdir(), 'lofibot-follow-up-history-'))
  const store = new Store(home)
  try {
    for (let index = 0; index < 105; index++) {
      store.scheduleFollowUp({ id: `history-${index}`, ticketId: 'one', dueAt: index + 1, instruction: 'old check' })
      store.fireDueFollowUps(index + 1, () => true)
      const run = store.claimInboxRun('owner', index + 1, 1)!
      store.finishInboxRun(run.id, index + 1)
    }
    store.scheduleFollowUp({ id: 'current', ticketId: 'one', dueAt: 1000, instruction: 'current check' })
    expect(store.listFollowUps('one')[0]?.id).toBe('current')
    expect(store.hasOutstandingFollowUp('one')).toBe(true)
  } finally { store.close(); rmSync(home, { recursive: true, force: true }) }
})
