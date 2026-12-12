import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { expect, it } from 'vitest'
import { Runtime } from '../src/runtime.ts'
import { cliTrigger } from '../src/channels/cli.ts'
import { LocalTraceReader } from '../src/trace-viewer/local-reader.ts'
import { field, lastPrompt, ScriptedModel } from './scripted-model.ts'

it('joins direct ingress, decision, Worker report and Router delivery in one task tree', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'lofibot-direct-trace-'))
  const model = new ScriptedModel(request => {
    if (request.tools.length === 0 && request.messages.at(-1)?.content.startsWith('MAIN_ASSESSMENT')) {
      return { text: JSON.stringify({ kind: 'accept', title: 'trace task', scope: 'report receipt', strength: 'explicit', reason: 'owner request' }) }
    }
    if (request.role === 'worker') {
      if (request.messages.some(message => message.role === 'tool' && message.name === 'report_to_router')) return { text: 'done' }
      return { toolCalls: [{ id: 'report', name: 'report_to_router', args: { text: 'verified receipt', deliver: true, kind: 'ready' } }] }
    }
    return { text: 'router observed' }
  })
  const runtime = Runtime.create({ home, model, env: { LOFIBOT_TRACE_ENABLED: '1', LOFIBOT_TRACE_RAW_DIR: path.join(home, 'traces'),
    LOFIBOT_AUTO_DREAM: '0', LOFIBOT_ALLOW_MOCK_FIXTURE: '1' } })
  try {
    runtime.ingest(cliTrigger({ id: 'trace-direct-owner', text: 'Please produce a verified receipt' }))
    await runtime.jobsSettled()
    await runtime['tracing']?.flush()
    const reader = new LocalTraceReader(path.join(home, 'traces'))
    const trees = reader.list().traces.map(item => reader.detail(item.id)!)
    const names = ['ingress.receive', 'domain.trigger.received', 'domain.decision.recorded', 'agent.turn', 'reply_user']
    const task = trees.find(tree => names.every(name => tree.spans.some(span => span.name === name || span.attributes['tool.name'] === name)))
    expect(task?.spans.map(span => span.name)).toContain('ingress.receive')
    expect(task?.trace.errorCount).toBe(0)
    expect(runtime.store.listReplies().filter(reply => reply.purpose === 'result').map(reply => reply.text)).toEqual(['verified receipt'])
  } finally { await runtime.finish(); fs.rmSync(home, { recursive: true, force: true }) }
})

it('starts one Worker when Router dispatches an already accepted ticket', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'lofibot-duplicate-launch-'))
  const model = new ScriptedModel(request => {
    if (request.tools.length === 0 && request.messages.at(-1)?.content.startsWith('MAIN_ASSESSMENT')) {
      return { text: JSON.stringify({ kind: 'accept', title: 'single worker', scope: 'single worker', strength: 'explicit', reason: 'owner request' }) }
    }
    if (request.role === 'worker') return { text: 'worker done' }
    const prompt = lastPrompt(request)
    if (prompt.startsWith('TICKET_CREATED') && !request.messages.some(message => message.role === 'tool' && message.name === 'dispatch_work')) {
      return { toolCalls: [{ id: 'dispatch', name: 'dispatch_work', args: {
        triggerId: field(prompt, 'triggerId'), conversationTicketId: field(prompt, 'ticketId'), title: 'single worker', scope: 'single worker',
      } }] }
    }
    return { text: 'router done' }
  })
  const runtime = Runtime.create({ home, model, env: { LOFIBOT_ALLOW_MOCK_FIXTURE: '1' } })
  try {
    runtime.ingest(cliTrigger({ id: 'duplicate-launch-owner', text: 'Please run one worker' }))
    await runtime.jobsSettled()
    const starts = runtime.log.text().split('\n').filter(line => line.includes('ExecutorSession start') && line.includes('ticketId=ticket_1'))
    expect(starts).toHaveLength(1)
  } finally { await runtime.finish(); fs.rmSync(home, { recursive: true, force: true }) }
})

it('does not launch a Worker after a Router directly answers a simple question', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'lofibot-direct-answer-'))
  const model = new ScriptedModel(request => {
    const prompt = lastPrompt(request)
    if (request.tools.length === 0 && prompt.startsWith('MAIN_ASSESSMENT')) {
      return { text: JSON.stringify({ kind: 'accept', title: 'simple answer', scope: 'answer', strength: 'explicit', reason: 'owner question' }) }
    }
    if (request.role === 'router' && prompt.startsWith('TICKET_CREATED')) {
      return { toolCalls: [{ id: 'answer', name: 'reply_user', args: { ticketId: field(prompt, 'ticketId'), text: '4', purpose: 'answer' } }] }
    }
    return { text: 'done' }
  })
  const runtime = Runtime.create({ home, model, env: { LOFIBOT_ALLOW_MOCK_FIXTURE: '1' } })
  try {
    runtime.ingest(cliTrigger({ id: 'direct-answer-owner', text: 'What is 2+2?' }))
    await runtime.jobsSettled()
    const ticket = runtime.store.listDocs<any>('ticket')[0]
    expect(ticket?.ended).toBeTruthy()
    expect(runtime.log.text()).not.toContain('ExecutorSession start')
    expect(runtime.store.listReplies().some(reply => reply.text === '4')).toBe(true)
  } finally { await runtime.finish(); fs.rmSync(home, { recursive: true, force: true }) }
})
