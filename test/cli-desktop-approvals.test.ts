import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { expect, it } from 'vitest'
import { approvalActionId } from '../src/core/collab.ts'
import type { Ticket } from '../src/shared/types.ts'
import { Store } from '../src/store/sqlite.ts'

it('scopes desktop decisions, requires the displayed action and deduplicates after a bridge restart', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'lofibot-desktop-approvals-'))
  const at = '2026-01-01T00:00:00.000Z'
  const action = 'Persist the approved fixture note'
  const actionId = approvalActionId(action)
  const task = (id: string, thread: string): Ticket => ({
    id,
    title: id,
    brief: action,
    mandate: {
      strength: 'explicit', policyVersion: 'policy-v1', scope: action,
      actor: { source: 'cli', id: 'you' }, basis: 'addressed',
    },
    threadKeys: ['cli:' + thread],
    channels: [{ source: 'cli', thread, address: { desktop: '1' } }],
    inputs: [],
    assignments: [],
    speculative: false,
    originTriggerId: 'trg_fixture',
    createdAt: at,
    collab: {
      guidance: [],
      resumes: [],
      approvals: [{ id: 'ap_fixture', at, action, actionId, requestedBy: 'worker', status: 'pending' }],
    },
  })
  const list = (requestId: string) => ({ type: 'approvals.list', requestId })
  const decide = (requestId: string, taskId: string, decision: 'approved' | 'denied') => ({
    type: 'approval.decide', requestId, taskId, approvalId: 'ap_fixture', actionId, decision,
  })
  const run = (conversation: string, ...requests: object[]) => {
    const result = spawnSync(process.execPath, ['--import', 'tsx', 'src/cli/main.ts', 'desktop-bridge'], {
      encoding: 'utf8',
      input: requests.map(request => JSON.stringify(request)).join('\n') + '\n',
      env: {
        PATH: process.env.PATH, NODE_NO_WARNINGS: '1', LOFIBOT_HOME: home,
        LOFIBOT_ALLOW_MOCK_FIXTURE: '1', LOFIBOT_AUTO_DREAM: '0', LOFIBOT_DESKTOP_CONVERSATION: conversation,
      },
      timeout: 30_000,
    })
    expect(result.status, result.stderr).toBe(0)
    const frames = result.stdout.trim().split('\n').map(line => JSON.parse(line))
    expect(frames.slice(0, 4).map(frame => frame.type)).toEqual(['model', 'history', 'catalog', 'status'])
    return frames.slice(4)
  }

  try {
    const store = new Store(home)
    try {
      store.putDoc('ticket', 'ticket_local', task('ticket_local', 'desktop-local'))
      store.putDoc('ticket', 'ticket_other', task('ticket_other', 'desktop-other'))
      const shared = task('ticket_shared', 'desktop-local')
      shared.channels.push({ source: 'cli', thread: 'desktop-other', address: { desktop: '1' } })
      store.putDoc('ticket', shared.id, shared)
    } finally {
      store.close()
    }
    const [listed, foreign, ambiguous, stale, approved, after] = run('local',
      list('list'),
      decide('foreign', 'ticket_other', 'approved'),
      decide('ambiguous', 'ticket_shared', 'approved'),
      { ...decide('stale', 'ticket_local', 'approved'), actionId: approvalActionId('Different action') },
      decide('approve', 'ticket_local', 'approved'),
      list('after'),
    )
    expect(listed).toEqual({
      type: 'approvals.snapshot', requestId: 'list',
      approvals: [{
        taskId: 'ticket_local', taskTitle: 'ticket_local', approvalId: 'ap_fixture',
        action, question: action, actionId, requestedAt: at, paused: false, requiresNote: false,
      }],
    })
    for (const [frame, requestId] of [[foreign, 'foreign'], [ambiguous, 'ambiguous']]) {
      expect(frame).toMatchObject({ type: 'request.error', requestId, code: 'approval_not_found' })
    }
    expect(stale).toMatchObject({ type: 'request.error', requestId: 'stale', code: 'approval_stale' })
    expect(approved).toEqual({
      type: 'approval.decided', requestId: 'approve', taskId: 'ticket_local',
      approvalId: 'ap_fixture', decision: 'approved', approvals: [], resumeFailed: false,
    })
    expect(after).toEqual({ type: 'approvals.snapshot', requestId: 'after', approvals: [] })

    const [retried, conflict] = run('local',
      decide('retry', 'ticket_local', 'approved'), decide('conflict', 'ticket_local', 'denied'),
    )
    expect(retried).toEqual({ ...approved, requestId: 'retry' })
    expect(conflict).toMatchObject({ type: 'request.error', requestId: 'conflict', code: 'approval_already_decided' })
    const [other, denied] = run('other', list('other'), decide('deny', 'ticket_other', 'denied'))
    expect(other).toMatchObject({
      type: 'approvals.snapshot', requestId: 'other', approvals: [{ taskId: 'ticket_other' }],
    })
    expect(denied).toEqual({ ...approved, requestId: 'deny', taskId: 'ticket_other', decision: 'denied' })
    const inspect = new Store(home)
    try {
      const collaboration = inspect.getDoc<Ticket>('ticket', 'ticket_local')?.collab
      expect(collaboration?.approvals?.[0]?.status).toBe('approved')
      expect(collaboration?.guidance.filter(item => item.text.includes('ap_fixture approved'))).toHaveLength(1)
      expect(inspect.getDoc<Ticket>('ticket', 'ticket_other')?.collab?.approvals?.[0]?.status).toBe('denied')
      expect(inspect.getDoc<Ticket>('ticket', 'ticket_shared')?.collab?.approvals?.[0]?.status).toBe('pending')
    } finally {
      inspect.close()
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
}, 35_000)
