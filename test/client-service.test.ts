import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { expect, test } from 'vitest'
import { Runtime } from '../src/runtime.ts'
import { MockModel } from '../src/harness/model.ts'
import { startClientServer } from '../src/client/server.ts'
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

test('bounds conversation and global admissions, preserves controls, and recovers after failure', async () => {
  const home = mkdtempSync(join(tmpdir(), 'client-admission-'))
  const runtime = Runtime.create({ home, model: new MockModel(), env: {} })
  let release!: () => void
  const blocked = new Promise<void>(resolve => { release = resolve })
  const original = runtime.submitInboxTrigger
  runtime.submitInboxTrigger = async () => { await blocked; return 'failed' }
  try {
    const service = createClientService({ runtime, home, maxPendingTurns: 3, maxConversationTurns: 2 })
    const chat = () => ({ version: 1, type: 'chat.send', requestId: randomUUID(), text: 'hello' })
    const first = service.dispatch('one', chat(), () => {}).catch(error => error)
    const queued = service.dispatch('one', chat(), () => {}).catch(error => error)
    await expect(service.dispatch('one', chat(), () => {})).rejects.toMatchObject({ code: 'client_overloaded' })
    const second = service.dispatch('two', chat(), () => {}).catch(error => error)
    await expect(service.dispatch('three', chat(), () => {})).rejects.toMatchObject({ code: 'client_overloaded' })
    const frames: object[] = []
    await service.dispatch('one', { version: 1, type: 'approvals.list', requestId: 'approvals' }, f => frames.push(f))
    await service.dispatch('one', { version: 1, type: 'task.cancel', taskId: 'absent', requestId: 'cancel' }, f => frames.push(f))
    expect(frames).toContainEqual(expect.objectContaining({ type: 'approvals.snapshot' }))
    expect(frames).toContainEqual(expect.objectContaining({ code: 'task_not_found' }))
    release()
    expect(await first).toBeInstanceOf(Error)
    expect(await second).toBeInstanceOf(Error)
    expect(await queued).toBeInstanceOf(Error)
    await expect(service.dispatch('three', chat(), () => {})).rejects.toThrow('did not accept')
  } finally { release(); runtime.submitInboxTrigger = original; await runtime.finish(); rmSync(home, { recursive: true, force: true }) }
})


test('two authenticated HTTP host origins share one Runtime and durable retry identity', async () => {
  const home = mkdtempSync(join(tmpdir(), 'client-hosts-'))
  const runtime = Runtime.create({ home, model: new MockModel(), env: {} })
  const token = 'b'.repeat(32)
  const server = await startClientServer({ service: createClientService({ runtime, home }), token })
  const send = async (origin: string, conversation: string, request: object) => {
    const response = await fetch(server.address + '/v1/conversations/' + conversation + '/requests', { method: 'POST', headers: { origin, authorization: 'Bearer ' + token, 'content-type': 'application/json' }, body: JSON.stringify(request) })
    expect(response.status).toBe(200)
    return (await response.text()).trim().split('\n').map(line => JSON.parse(line) as Record<string, unknown>)
  }
  try {
    const request = { version: 1, type: 'chat.send', requestId: randomUUID(), text: 'Shared host message' }
    const [plugin, desktop] = await Promise.all([send('dsh-app://app', 'shared', request), send(server.address, 'shared', request)])
    expect([...plugin, ...desktop]).toContainEqual(expect.objectContaining({ type: 'receipt' }))
    expect(runtime.store.listDocs('trigger')).toHaveLength(1)
    const history = { version: 1, type: 'history.list', requestId: 'history' }
    const pluginHistory = await send('dsh-app://app', 'shared', history)
    expect(await send(server.address, 'shared', history)).toEqual(pluginHistory)
    expect(JSON.stringify(pluginHistory)).toContain('Shared host message')
    expect(await send(server.address, 'other', history)).toContainEqual(expect.objectContaining({ type: 'history', text: [] }))
    const tasks = { version: 1, type: 'tasks.list', requestId: 'tasks' }
    expect(await send('dsh-app://app', 'shared', tasks)).toEqual(await send(server.address, 'shared', tasks))
  } finally { await server.close(); await runtime.finish(); rmSync(home, { recursive: true, force: true }) }
})
