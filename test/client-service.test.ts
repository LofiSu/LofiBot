import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { expect, test } from 'vitest'
import { Runtime } from '../src/runtime.ts'
import { MockModel } from '../src/harness/model.ts'
import { createClientService } from '../src/client/service.ts'

test('hosts share durable history, tasks and request receipts without crossing conversations', async () => {
  const home = mkdtempSync(join(tmpdir(), 'client-service-'))
  const runtime = Runtime.create({ home, model: new MockModel(), env: {} })
  try {
    const service = createClientService({ runtime, home })
    const request = { version: 1, type: 'chat.send', requestId: randomUUID(), text: 'Hello' }
    const frames: object[] = []
    await Promise.all([service.dispatch('shared', request, f => frames.push(f)), service.dispatch('shared', request, f => frames.push(f))])
    expect(frames).toContainEqual(expect.objectContaining({ type: 'receipt' }))
    const history: object[] = []
    await service.dispatch('shared', { version: 1, type: 'history.list', requestId: 'history' }, f => history.push(f))
    expect(JSON.stringify(history)).toContain('Hello')
    const retryFrames: object[] = []
    await createClientService({ runtime, home }).dispatch('shared', request, f => retryFrames.push(f))
    expect(retryFrames).toContainEqual(expect.objectContaining({ type: 'receipt' }))
    expect(runtime.store.listDocs('trigger')).toHaveLength(1)
    const other: object[] = []
    await service.dispatch('other', { version: 1, type: 'history.list', requestId: 'other' }, f => other.push(f))
    expect(other).toContainEqual(expect.objectContaining({ type: 'history', text: [] }))
    await service.dispatch('shared', { version: 1, type: 'tasks.list', requestId: 'tasks' }, f => frames.push(f))
    expect(frames).toContainEqual(expect.objectContaining({ type: 'tasks.snapshot' }))
    for (const bad of [{ ...request, workspaceRoot: '/tmp' }, { ...request, version: 2 }, { ...request, type: 'shell' }, { ...request, text: 'x'.repeat(65537) }]) {
      await expect(service.dispatch('shared', bad, () => {})).rejects.toThrow()
    }
    await expect(service.dispatch('../other', request, () => {})).rejects.toThrow()
    const cancelled: object[] = []
    const ticket = runtime.store.listDocs<{ id: string }>('ticket')[0]
    if (ticket) {
      await service.dispatch('other', { version: 1, type: 'task.cancel', requestId: 'cancel', taskId: ticket.id }, f => cancelled.push(f))
      expect(cancelled).toContainEqual(expect.objectContaining({ code: 'task_not_found' }))
    }
  } finally { await runtime.finish(); rmSync(home, { recursive: true, force: true }) }
})
