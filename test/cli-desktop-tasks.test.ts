import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { runDesktopCancelRequest, runDesktopTasksRequest } from '../src/cli/desktop-tasks.ts'
import { MockModel } from '../src/harness/model.ts'
import { Runtime } from '../src/runtime.ts'
import type { Ticket } from '../src/shared/types.ts'
import { Store } from '../src/store/sqlite.ts'

it('lists desktop tasks across conversations without exposing shared or non-desktop records', () => {
  const home = mkdtempSync(join(tmpdir(), 'lofibot-desktop-tasks-'))
  const store = new Store(home)
  try {
    const destination = (thread: string) => ({ source: 'cli', thread, address: { desktop: '1' } })
    const base = {
      title: 'Fixture task',
      createdAt: '2026-01-01T00:00:00.000Z',
      assignments: [],
      speculative: false,
    }
    const put = (id: string, extra: object) => store.putDoc('ticket', id, { ...base, id, ...extra })
    put('queued', { channels: [destination('desktop-main')], originTriggerId: 'owned-origin' })
    store.putDoc('trigger', 'owned-origin', { channel: {
      ...destination('desktop-main'), address: { desktop: '1', workspaceRoot: home },
    } })
    store.putDoc('trigger', 'foreign-origin', { channel: {
      ...destination('desktop-main'), address: { desktop: '1', workspaceRoot: home },
    } })
    put('approval', {
      channels: [destination('desktop-other')], originTriggerId: 'foreign-origin',
      createdAt: '2026-01-02T00:00:00.000Z',
      collab: { approvals: [{ status: 'pending', action: 'Do not expose action in catalog' }] },
    })
    put('done', { channels: [destination('desktop-other')], ended: { outcome: 'ready' } })
    put('shared', { channels: [destination('desktop-main'), destination('desktop-other')] })
    put('ordinary', { channels: [destination('main')] })
    put('speculative', { channels: [destination('desktop-main')], speculative: true })
    put('silent', { channels: [destination('desktop-main')], ended: { outcome: 'discard', silent: true } })

    const frames: object[] = []
    runDesktopTasksRequest(store, { requestId: 'tasks-1' }, frame => frames.push(frame))
    expect(frames).toEqual([{
      type: 'tasks.snapshot', requestId: 'tasks-1', hasMore: false, tasks: [
        { id: 'approval', conversationId: 'other', title: base.title, createdAt: '2026-01-02T00:00:00.000Z',
          state: 'approval', pendingApprovals: 1, outcome: null },
        { id: 'queued', conversationId: 'main', title: base.title, createdAt: base.createdAt,
          state: 'queued', pendingApprovals: 0, outcome: null, workspaceProject: home },
        { id: 'done', conversationId: 'other', title: base.title, createdAt: base.createdAt,
          state: 'finished', pendingApprovals: 0, outcome: 'ready' },
      ],
    }])
    runDesktopTasksRequest(store, { requestId: 'invalid id' }, frame => frames.push(frame))
    expect(frames.at(-1)).toMatchObject({ type: 'request.error', requestId: null, code: 'invalid_request' })
  } finally {
    store.close()
    rmSync(home, { recursive: true, force: true })
  }
})

it('cancels only the selected conversation task and records the owner decision once', async () => {
  const home = mkdtempSync(join(tmpdir(), 'lofibot-desktop-stop-'))
  const runtime = Runtime.create({ home, model: new MockModel(), env: {} })
  try {
    const makeTicket = (id: string, threads: string[]): Ticket => ({
      id, title: 'Fixture task', brief: 'Fixture task',
      originTriggerId: 'fixture-trigger-' + id, createdAt: new Date().toISOString(),
      inputs: [],
      mandate: {
        strength: 'explicit', policyVersion: 'fixture', scope: 'Fixture task',
        actor: { source: 'cli', id: 'you' }, basis: 'addressed',
      },
      assignments: [{ id: 'assignment', state: 'running', speculative: false }],
      channels: threads.map(thread => ({ source: 'cli', thread, address: { desktop: '1' } })),
      speculative: false,
      threadKeys: threads.map(thread => 'cli:' + thread),
    })
    for (const [id, threads] of [
      ['owned', ['desktop-main']],
      ['foreign', ['desktop-other']],
      ['shared', ['desktop-main', 'desktop-other']],
    ] as const) runtime.store.putDoc('ticket', id, makeTicket(id, [...threads]))

    const frames: object[] = []
    const cancel = (taskId: string) => runDesktopCancelRequest(runtime, 'desktop-main', {
      taskId, requestId: 'cancel-' + taskId,
    }, frame => frames.push(frame))
    cancel('foreign')
    cancel('shared')
    cancel('owned')
    cancel('owned')
    expect(frames).toMatchObject([
      { type: 'request.error', requestId: 'cancel-foreign', code: 'task_not_found' },
      { type: 'request.error', requestId: 'cancel-shared', code: 'task_not_found' },
      { type: 'task.cancelled', requestId: 'cancel-owned', taskId: 'owned', state: 'stopped' },
      { type: 'task.cancelled', requestId: 'cancel-owned', taskId: 'owned', state: 'already_finished' },
    ])
    const owned = runtime.store.getDoc<Ticket>('ticket', 'owned')
    expect(owned?.ended).toMatchObject({ outcome: 'stopped', by: 'human' })
    expect(owned?.assignments[0]?.state).toBe('ended')
    for (const id of ['foreign', 'shared']) {
      expect(runtime.store.getDoc<Ticket>('ticket', id)?.ended).toBeUndefined()
    }
  } finally {
    await runtime.finish()
    rmSync(home, { recursive: true, force: true })
  }
})
