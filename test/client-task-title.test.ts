import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import { Store } from '../src/store/sqlite.ts'
import { runDesktopTasksRequest } from '../src/cli/desktop-tasks.ts'

test('task titles use the original owner message from a bound Bot turn, not executor context', () => {
  const home = mkdtempSync(join(tmpdir(), 'client-task-title-')), store = new Store(home)
  try {
    const session = 'desktop-local', requestId = 'a'.repeat(36)
    store.putDoc('trigger', 'trigger', { channel: { source: 'cli', thread: session, address: { desktop: '1', desktopRequestId: requestId } } })
    store.putDoc('ticket', 'task', { id: 'task', title: 'Bot name: internal context', createdAt: '2026-12-01T00:00:00Z',
      originTriggerId: 'trigger', channels: [{ source: 'cli', thread: session, address: { desktop: '1' } }], assignments: [] })
    store.putDoc('client_bot_turn_v1', 'turn', { id: 'turn', botId: 'bot', prompt: 'Fix the login bug' })
    store.putDoc('client_bot_request_v1', JSON.stringify([session, requestId]), { botId: 'bot', turnId: 'turn' })
    const frames: object[] = []
    runDesktopTasksRequest(store, { requestId: 'read', type: 'tasks.list' }, frame => frames.push(frame))
    expect(frames).toContainEqual(expect.objectContaining({ type: 'tasks.snapshot', tasks: [expect.objectContaining({ title: 'Fix the login bug' })] }))
    store.putDoc('client_bot_request_v1', JSON.stringify([session, requestId]), { botId: 'other', turnId: 'turn' })
    const invalid: object[] = []
    runDesktopTasksRequest(store, { requestId: 'read', type: 'tasks.list' }, frame => invalid.push(frame))
    expect(invalid).toContainEqual(expect.objectContaining({ tasks: [expect.objectContaining({ title: 'Bot name: internal context' })] }))
  } finally { store.close(); rmSync(home, { recursive: true, force: true }) }
})
