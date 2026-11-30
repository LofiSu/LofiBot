import { rmSync } from 'node:fs'
import { expect, it } from 'vitest'
import { cliTrigger } from '../src/channels/cli.ts'
import { Runtime } from '../src/runtime.ts'
import type { Ticket } from '../src/shared/types.ts'
import { tempHome } from './fixtures.ts'
import { field, lastPrompt, ScriptedModel } from './scripted-model.ts'

it.each([
  { routerMode: 'router tool', stopJob: false },
  { routerMode: 'router plaintext', stopJob: false },
  { routerMode: 'router tool', stopJob: true },
])('delivers an unreported plaintext answer once with $routerMode (stopped job: $stopJob)', async ({ routerMode, stopJob }) => {
  const home = tempHome()
  const trigger = cliTrigger({ id: 'plain-worker', text: 'Please only reply READY_SMOKE.' })
  let workerTurns = 0
  const model = new ScriptedModel(request => {
    const prompt = lastPrompt(request)
    if (request.role === 'worker') {
      workerTurns += 1
      if (stopJob && workerTurns === 1) {
        return { toolCalls: [{ id: 'start', name: 'start_job', args: { name: 'probe' } }] }
      }
      if (stopJob && workerTurns === 2) {
        const [job] = runtime.store.listJobs()
        expect(job?.status).toBe('running')
        return { toolCalls: [{ id: 'stop', name: 'stop_job', args: { jobId: job!.id } }] }
      }
      if (workerTurns === (stopJob ? 3 : 1)) return { text: 'READY_SMOKE' }
      expect(workerTurns).toBe(stopJob ? 4 : 2)
      expect(prompt).toContain('Do not perform or repeat any other action')
      expect(request.tools.map(tool => tool.name)).toEqual(['report_to_router'])
      return { toolCalls: [
        { id: 'forbidden', name: 'bash', args: { cmd: 'never execute' } },
        { id: 'recovered', name: 'report_to_router', args: { kind: 'ready', text: 'READY_SMOKE', deliver: true } },
        { id: 'duplicate', name: 'report_to_router', args: { kind: 'ready', text: 'READY_SMOKE', deliver: true } },
      ] }
    }
    if (prompt.startsWith('REPORT') && routerMode === 'router plaintext') return { text: 'READY_SMOKE' }
    if (prompt.startsWith('REPORT') && !request.messages.some(message =>
      message.toolCallId === 'reply_plain')) {
      return { toolCalls: [{
        id: 'reply_plain', name: 'reply_user',
        args: { ticketId: field(prompt, 'ticketId'), text: 'READY_SMOKE', purpose: 'result' },
      }] }
    }
    return { text: 'ok' }
  })
  const runtime = Runtime.create({ home, model, jobDelayMs: stopJob ? 500 : 0 })
  try {
    runtime.start({ inbox: true })
    expect(runtime.acceptInboxTrigger(trigger)).toBe('accepted')
    await runtime.drainInbox()
    expect(runtime.acceptInboxTrigger(trigger)).toBe('duplicate')
    await runtime.drainInbox()
    expect(workerTurns).toBe(stopJob ? 4 : 2)
    if (stopJob) expect(runtime.store.listJobs()).toMatchObject([{ status: 'stopped' }])
    const [ticket] = runtime.store.listDocs<Ticket>('ticket')
    expect(ticket?.assignments[0]).toMatchObject({ state: 'ended', report: { kind: 'ready' } })
    const [reply] = runtime.store.listReplies().filter(row => row.purpose === 'result')
    expect(reply).toMatchObject({ text: 'READY_SMOKE', channel: 'cli' })
    expect(runtime.store.listReplies().filter(row => row.purpose === 'result')).toHaveLength(1)
    const journal = runtime.store.listMessages(ticket!.assignments[0]!.workerSessionId!)
    expect(journal.filter(row =>
      row.body.includes('only the pending report is allowed during report recovery'))).toHaveLength(1)
    expect(journal.some(row => row.body.includes('paused before tool report_to_router'))).toBe(true)
    expect(runtime.store.inboxEventState('owner', { source: 'cli', sourceEventId: trigger.id })).toBe('finished')
  } finally {
    await runtime.finish()
    rmSync(home, { recursive: true, force: true })
  }
})

it.each(['provider error', 'another plaintext answer', 'default progress report'])('records an unverified failure for %s', async mode => {
  const home = tempHome()
  const trigger = cliTrigger({ id: 'worker-failure', text: 'Please check the deployment.' })
  let workerTurns = 0
  const reports: string[] = []
  const runtime = Runtime.create({
    home, jobDelayMs: 0, model: new ScriptedModel(request => {
      if (request.role === 'worker') {
        workerTurns += 1
        if (mode === 'provider error') throw new Error('provider failure')
        if (mode === 'default progress report' && workerTurns === 2) {
          return { toolCalls: [{ id: 'progress', name: 'report_to_router', args: { text: 'Ready-looking text' } }] }
        }
        return { text: 'Unreported text' }
      }
      const prompt = lastPrompt(request)
      if (prompt.startsWith('REPORT')) reports.push(prompt)
      return { text: 'ok' }
    }),
  })
  try {
    runtime.start({ inbox: true })
    expect(runtime.acceptInboxTrigger(trigger)).toBe('accepted')
    await runtime.drainInbox()
    const [ticket] = runtime.store.listDocs<Ticket>('ticket')
    expect(ticket?.assignments[0]).toMatchObject({
      state: 'ended', report: { kind: 'failed', text: expect.stringContaining('unverified') },
    })
    expect(ticket?.ended).toBeUndefined()
    expect(reports).toEqual([expect.stringContaining('The result is unverified')])
    expect(workerTurns).toBe(mode === 'provider error' ? 1 : 2)
  } finally {
    await runtime.finish()
    rmSync(home, { recursive: true, force: true })
  }
})

it('does not nudge or fail a direct Worker paused during its model call', async () => {
  const home = tempHome()
  const trigger = cliTrigger({ id: 'held-worker', text: 'Please check the deployment.' })
  let workerTurns = 0
  const runtime = Runtime.create({
    home, jobDelayMs: 0, model: new ScriptedModel(request => {
      if (request.role === 'worker') {
        workerTurns += 1
        runtime.pause(field(lastPrompt(request), 'ticketId'), { reason: 'owner review' })
        return { text: 'Unreported answer' }
      }
      return { text: 'ok' }
    }),
  })
  try {
    runtime.start({ inbox: true })
    expect(runtime.acceptInboxTrigger(trigger)).toBe('accepted')
    await runtime.drainInbox()
    const [ticket] = runtime.store.listDocs<Ticket>('ticket')
    expect(workerTurns).toBe(1)
    expect(ticket?.collab?.paused).toBeDefined()
    expect(ticket?.assignments[0]).toMatchObject({ state: 'running' })
    expect(ticket?.assignments[0]?.report).toBeUndefined()
  } finally {
    await runtime.finish()
    rmSync(home, { recursive: true, force: true })
  }
})
