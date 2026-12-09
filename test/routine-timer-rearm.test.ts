import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { expect, test } from 'vitest'
import { Store } from '../src/store/sqlite.ts'

test('saving a resumed routine re-arms its canceled persisted timer across restart', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'lofibot-routine-rearm-'))
  let store = new Store(home)
  try {
    store.saveRoutineTimer('daily', 100, 200, '{}')
    store.reconcileRoutineTimers([])
    expect(store.alwaysOnStatus().nextTimerDueAt).toBeNull()
    store.close()
    store = new Store(home)
    store.saveRoutineTimer('daily', 300, 400, '{}')
    expect(store.alwaysOnStatus().nextTimerDueAt).toBe(400)
    expect(store.routineLastRun('daily')).toBe(300)
  } finally {
    store.close()
    fs.rmSync(home, { recursive: true, force: true })
  }
})
