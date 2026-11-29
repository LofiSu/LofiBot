import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { runDesktopTasksRequest } from '../src/cli/desktop-tasks.ts'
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
    put('queued', { channels: [destination('desktop-main')] })
    put('approval', {
      channels: [destination('desktop-other')],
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
          state: 'queued', pendingApprovals: 0, outcome: null },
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
