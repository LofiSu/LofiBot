import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { expect, it, vi } from 'vitest'
import { approvalActionId } from '../src/core/collab.ts'
import { runDesktopApprovalRequest } from '../src/cli/desktop-approvals.ts'
import { Runtime } from '../src/runtime.ts'
import type { Disposition, Ticket } from '../src/shared/types.ts'
import { approvalInboxEventKey, OWNER_INBOX_ID, Store } from '../src/store/sqlite.ts'
import { lastPrompt, ScriptedModel } from './scripted-model.ts'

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
      type: 'approvals.snapshot', requestId: 'list', continuations: [],
      approvals: [{
        taskId: 'ticket_local', taskTitle: 'ticket_local', approvalId: 'ap_fixture',
        action, question: action, actionId, requestedAt: at, paused: false, requiresNote: false,
      }],
    })
    for (const [frame, requestId] of [[foreign, 'foreign'], [ambiguous, 'ambiguous']]) {
      expect(frame).toMatchObject({ type: 'request.error', requestId, code: 'approval_not_found' })
    }
    expect(stale).toMatchObject({ type: 'request.error', requestId: 'stale', code: 'approval_stale' })
    const retrying = {
      taskId: 'ticket_local', approvalId: 'ap_fixture', decision: 'approved', state: 'retrying', replies: [],
    }
    expect(approved).toEqual({
      type: 'approval.decided', requestId: 'approve', taskId: 'ticket_local',
      approvalId: 'ap_fixture', decision: 'approved', approvals: [], resumeFailed: false, continuations: [retrying],
    })
    expect(after).toEqual({
      type: 'approvals.snapshot', requestId: 'after', approvals: [], continuations: [retrying],
    })

    const [retried, conflict] = run('local',
      decide('retry', 'ticket_local', 'approved'), decide('conflict', 'ticket_local', 'denied'),
    )
    expect(retried).toEqual({ ...approved, requestId: 'retry' })
    expect(conflict).toMatchObject({ type: 'request.error', requestId: 'conflict', code: 'approval_already_decided' })
    const [other, denied] = run('other', list('other'), decide('deny', 'ticket_other', 'denied'))
    expect(other).toMatchObject({
      type: 'approvals.snapshot', requestId: 'other', approvals: [{ taskId: 'ticket_other' }],
    })
    expect(denied).toEqual({
      ...approved, requestId: 'deny', taskId: 'ticket_other', decision: 'denied',
      continuations: [{ ...retrying, taskId: 'ticket_other', decision: 'denied' }],
    })
    const inspect = new Store(home)
    try {
      const collaboration = inspect.getDoc<Ticket>('ticket', 'ticket_local')?.collab
      expect(collaboration?.approvals?.[0]?.status).toBe('approved')
      expect(collaboration?.guidance.filter(item => item.text.includes('ap_fixture approved'))).toHaveLength(1)
      expect(inspect.getDoc<Ticket>('ticket', 'ticket_other')?.collab?.approvals?.[0]?.status).toBe('denied')
      expect(inspect.getDoc<Ticket>('ticket', 'ticket_shared')?.collab?.approvals?.[0]?.status).toBe('pending')
      const ready = task('ticket_ready', 'desktop-ready')
      ready.assignments.push({ id: 'asg_ready', state: 'running', speculative: false, startedAt: at })
      inspect.putDoc('ticket', ready.id, ready)
      inspect.putDoc('disposition', ready.originTriggerId, { fanout: [ready.id], shards: ['default'], at } satisfies Disposition)

      inspect.addReply({
        id: 'reply_prior', ticketId: ready.id, channel: 'cli', purpose: 'result',
        text: 'A previously sent reply.', status: 'sent', createdAt: at,
      })
      inspect.setInboxClaimsPaused(true)
      inspect.putDoc('ticket', 'ticket_queued', task('ticket_queued', 'desktop-queued'))
    } finally {
      inspect.close()
    }
    const [queued] = run('queued', decide('queued', 'ticket_queued', 'approved'))
    expect(queued).toMatchObject({
      type: 'approval.decided',
      continuations: [{
        taskId: 'ticket_queued', approvalId: 'ap_fixture', decision: 'approved', state: 'queued', replies: [],
      }],
    })
    const competing = new Store(home)
    try {
      competing.setInboxClaimsPaused(false)
      const held = competing.claimInboxRun(OWNER_INBOX_ID, Date.now(), 1, process.pid,
        approvalInboxEventKey('ticket_queued', 'ap_fixture'))
      expect(held).toBeDefined()
      const [blocked] = run('ready', decide('ready', 'ticket_ready', 'approved'))
      expect(blocked).toMatchObject({
        type: 'approval.decided',
        continuations: [{ taskId: 'ticket_ready', approvalId: 'ap_fixture', state: 'queued' }],
      })
      expect(competing.finishInboxRun(held!.id, Date.now())).toBe(true)
    } finally {
      competing.close()
    }
    const [foreignList] = run('other', list('foreign-after-contention'))
    expect(foreignList.continuations).not.toContainEqual(expect.objectContaining({ taskId: 'ticket_ready' }))
    const afterContention = new Store(home)
    try {
      expect(afterContention.inboxEventProgress(OWNER_INBOX_ID, approvalInboxEventKey('ticket_ready', 'ap_fixture')))
        .toBe('queued')
    } finally {
      afterContention.close()
    }
    const [completed] = run('ready', list('recovered-after-contention'))
    expect(completed).toMatchObject({
      type: 'approvals.snapshot',
      requestId: 'recovered-after-contention',
      continuations: [{
        taskId: 'ticket_ready', approvalId: 'ap_fixture', decision: 'approved', state: 'completed',
        replies: [{ id: expect.any(String), text: 'ready: investigation recorded', createdAt: expect.any(String) }],
      }],
    })
    const unrelated = new Store(home)
    try {
      unrelated.addReply({
        id: 'reply_later', ticketId: 'ticket_ready', channel: 'cli', purpose: 'result',
        text: 'An independently sent reply.', status: 'sent', createdAt: new Date().toISOString(),
      })
    } finally {
      unrelated.close()
    }
    const [afterRestart] = run('ready', list('after-restart'))
    expect(afterRestart).toMatchObject({
      type: 'approvals.snapshot', requestId: 'after-restart', continuations: completed.continuations,
    })
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
}, 60_000)

it('recovers approval reply provenance for a pending Inbox job after reopen', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'lofibot-approval-job-'))
  const at = '2026-01-01T00:00:00.000Z'
  const ticketId = 'ticket_recovered'
  const approvalId = 'ap_recovered'
  const action = 'Check the local release fixture'
  const actionId = approvalActionId(action)
  let runtime: Runtime | undefined
  try {
    const original = new Store(home)
    try {
      const ticket = {
        id: ticketId, title: action, brief: action,
        mandate: {
          strength: 'explicit', policyVersion: 'policy-v1', scope: action,
          actor: { source: 'cli', id: 'you' }, basis: 'addressed',
        },
        threadKeys: ['cli:desktop-local'],
        channels: [{ source: 'cli', thread: 'desktop-local', address: { desktop: '1' } }],
        inputs: [],
        assignments: [{ id: 'asg_recovered', state: 'ended', speculative: false }],
        speculative: false, originTriggerId: 'trg_recovered', createdAt: at,
        collab: {
          guidance: [], resumes: [],
          approvals: [{ id: approvalId, at, action, actionId, requestedBy: 'worker', status: 'approved' }],
        },
      } satisfies Ticket
      original.putDoc('ticket', ticketId, ticket)
      original.appendInboxEvent({
        ...approvalInboxEventKey(ticketId, approvalId), inboxId: OWNER_INBOX_ID,
        route: JSON.stringify(['ticket', ticketId]), readyAt: Date.now(),
        payload: JSON.stringify({ version: 1, ticketId, approvalId, actionId, decision: 'approved' }),
      })
      const abandoned = original.claimInboxRun(OWNER_INBOX_ID, Date.now(), 1)!
      const input = { sessionId: 'worker_' + ticketId, ticketId, name: 'Fixture' }
      original.withInboxRun(abandoned.id, () => {
        const ordinary = original.createJob(input)
        const approved = original.withApprovalContinuation(ticketId, approvalId, () => original.createJob(input))
        for (const [job, marker] of [[ordinary, 'ordinary'], [approved, 'approval']] as const) {
          original.completeJob(job.id)
          original.putDoc('job_completion', job.id, { prompt: `JOB_DONE\nmarker=${marker}` })
        }
      })
      expect(original.recoverInboxRuns(() => false, Date.now())).toBe(1)
    } finally {
      original.close()
    }

    const model = new ScriptedModel(request => {
      const marker = /^JOB_DONE\nmarker=(ordinary|approval)$/.exec(lastPrompt(request))?.[1]
      if (marker && runtime) {
        runtime.store.addReply({
          id: 'reply_' + marker, ticketId, channel: 'cli', purpose: 'result',
          text: marker, status: 'sent', createdAt: at,
        })
      }
      return { text: 'Done.' }
    })
    runtime = Runtime.create({ home, model, env: {}, jobDelayMs: 0 })
    runtime.start({ inbox: true })
    await runtime.drainInbox()
    await runtime.jobsSettled() // recovered job completions are Worker-phase work, not inbox work
    expect(runtime.store.listReplies().map(reply => reply.id).sort()).toEqual(['reply_approval', 'reply_ordinary'])
    expect(runtime.store.listApprovalContinuationReplies(ticketId, approvalId)).toEqual([
      { id: 'reply_approval', text: 'approval', createdAt: at },
    ])
  } finally {
    await runtime?.finish()
    fs.rmSync(home, { recursive: true, force: true })
  }
})

it('records a failed approval continuation when the resumed worker model fails', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'lofibot-approval-worker-fail-'))
  const at = new Date().toISOString()
  const action = 'Continue the fixture task'
  const actionId = approvalActionId(action)
  const id = 'ticket_failed_resume'
  const approvalId = 'ap_fixture'
  const runtime = Runtime.create({ home, env: {}, model: new ScriptedModel(async request => {
    if (request.role === 'worker') throw new Error('fixture provider unavailable')
    return { text: '' }
  }) })
  try {
    const ticket: Ticket = {
      id, title: action, brief: action,
      mandate: {
        strength: 'explicit', policyVersion: 'policy-v1', scope: action,
        actor: { source: 'cli', id: 'you' }, basis: 'addressed',
      },
      threadKeys: ['cli:desktop-local'], inputs: [],
      channels: [{ source: 'cli', thread: 'desktop-local', address: { desktop: '1' } }],
      assignments: [{ id: 'asg_fixture', state: 'running', speculative: false, startedAt: at }],
      speculative: false, originTriggerId: 'trg_fixture', createdAt: at,
      collab: {
        guidance: [], resumes: [],
        approvals: [{ id: approvalId, at, action, actionId, requestedBy: 'worker', status: 'pending' }],
      },
    }
    runtime.store.putDoc('ticket', id, ticket)
    runtime.store.putDoc('disposition', ticket.originTriggerId, { fanout: [id], shards: ['default'], at } satisfies Disposition)
    const frames: object[] = []
    const drain = vi.spyOn(runtime.harness, 'routingSettled').mockRejectedValueOnce(new Error('fixture drain interrupted'))
    await runDesktopApprovalRequest(runtime, 'desktop-local', {
      type: 'approval.decide', requestId: 'decide', taskId: id, approvalId, actionId, decision: 'approved',
    }, frame => frames.push(frame))
    expect(drain).toHaveBeenCalled()
    expect(frames).toEqual([expect.objectContaining({
      type: 'approval.decided',
      continuations: [expect.objectContaining({ approvalId, state: 'failed', replies: [expect.objectContaining({
        text: expect.stringContaining('fixture provider unavailable'),
      })] })],
    })])
    expect(runtime.store.getDoc<Ticket>('ticket', id)?.collab?.approvals?.[0]?.status).toBe('approved')
  } finally {
    await runtime.finish()
    fs.rmSync(home, { recursive: true, force: true })
  }
})
