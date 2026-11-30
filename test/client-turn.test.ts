import { spawnSync } from 'node:child_process'
import { once } from 'node:events'
import fs from 'node:fs'
import { createServer } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { chatTurn } from '../src/client/turn.ts'
import { readDesktopHistory } from '../src/cli/desktop-history.ts'
import { MockModel, createModelFromEnv, type VisibleStreamRequest } from '../src/harness/model.ts'
import { Runtime } from '../src/runtime.ts'
import { threadKey, type Ticket } from '../src/shared/types.ts'
import { Store } from '../src/store/sqlite.ts'

describe('shared client turn',()=>{
it.each(['match', 'disconnect', 'unexpected text'])('streams only the approved desktop reply (%s)', async scenario => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'lofibot-desktop-stream-'))
    const frames: { type: string; text: string; previewId?: string }[] = []
    const controller = new AbortController()
    const final = 'The investigation is complete and the final result is ready to review in LofiBot.'
    const model = Object.assign(new MockModel(), {
      async complete(request: Parameters<MockModel['complete']>[0]) {
        const reply = await MockModel.prototype.complete.call(this, request)
        for (const tool of reply.toolCalls ?? []) {
          if (tool.name === 'reply_user' && tool.args.text === 'ready: investigation recorded') tool.args.text = final
        }
        return reply
      },
      async streamVisible(request: VisibleStreamRequest) {
        request.onText(final.slice(0, 57))
        expect(frames.some(frame => frame.type === 'preview' && frame.text.includes('investigation is complete'))).toBe(true)
        expect(frames.some(frame => frame.type === 'reply')).toBe(false)
        if (scenario === 'disconnect') controller.abort()
        request.signal?.throwIfAborted()
        request.onText(scenario === 'unexpected text' ? 'I will do the work now.' : final.slice(57))
      },
    })
    const runtime = Runtime.create({ home, model, env: {} })
    try {
      const session = 'desktop-preview'
      runtime.startForegroundChat(threadKey({ source: 'cli', id: session }))
      await chatTurn(runtime, session, 'Please investigate and write a note', (type, text, previewId) => {
        frames.push({ type, text, ...(previewId ? { previewId } : {}) })
      }, undefined, controller.signal)
      const committed = final
      expect(frames.some(frame => frame.text.includes('I will do the work now.'))).toBe(false)
      expect(frames.filter(frame => frame.type === 'reply')).toEqual([{ type: 'reply', text: committed }])
      const previewId = frames.find(frame => frame.type === 'preview')?.previewId
      expect(previewId).toMatch(/^[0-9a-f-]{36}$/)
      expect(frames.find(frame => frame.type === 'delta' && frame.text === committed)).toMatchObject({ previewId })
      expect(runtime.store.listReplies({ desktopThread: session }).filter(reply => reply.text === committed))
        .toEqual([expect.objectContaining({ previewId })])
    } finally {
      await runtime.finish()
      fs.rmSync(home, { recursive: true, force: true })
    }
  })

it('returns one durable receipt when a desktop send is retried before history is available', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'lofibot-desktop-request-retry-'))
    const runtime = Runtime.create({ home, model: new MockModel(), env: {} })
    const clientRequestId = '0ab9061f-40c3-4be7-b52c-ea4c18eaf166'
    const frames: { type: string; text: string }[] = []
    const record = (type: string, text: string): void => { frames.push({ type, text }) }
    const submit = runtime.submitInboxTrigger.bind(runtime)
    const observer = vi.spyOn(runtime, 'submitInboxTrigger')
      .mockImplementation((trigger, _wait, options) => submit(trigger, 0, options))
    try {
      runtime.store.setInboxClaimsPaused(true)
      await chatTurn(runtime, 'desktop-first', 'Please investigate and write a note', record, undefined, undefined, clientRequestId)
      expect(runtime.store.alwaysOnStatus().queued).toBe(1)
      expect(readDesktopHistory(runtime.store, 'desktop-first')).toEqual([])
      expect(frames.at(-1)).toEqual({ type: 'reply', text: expect.stringContaining('Message queued') })

      // A new timestamp and preview listener must not make the retry a second delivery.
      await new Promise(resolve => setTimeout(resolve, 5))
      await chatTurn(runtime, 'desktop-first', 'Please investigate and write a note', record, undefined,
        new AbortController().signal, clientRequestId)
      expect(frames.at(-1)).toEqual({ type: 'receipt', text: 'queued' })
      expect(observer).toHaveBeenCalledTimes(1)
      expect(runtime.store.alwaysOnStatus().queued).toBe(1)

      await chatTurn(runtime, 'desktop-second', 'Please investigate and write a note', record, undefined, undefined, clientRequestId)
      expect(runtime.store.alwaysOnStatus().queued).toBe(2)
      expect(observer.mock.calls[0][0].id).not.toEqual(observer.mock.calls[1][0].id)
    } finally {
      observer.mockRestore()
      await runtime.finish()
      fs.rmSync(home, { recursive: true, force: true })
    }
  })

it('only delivers replies written after a turn starts on an existing ticket', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-desktop-chat-'))
    const runtime = Runtime.create({ home, model: new MockModel(), env: {} })
    try {
      const ticketId = 'ticket_shared'
      const at = '2026-01-01T00:00:00.000Z'
      const persistReply = (id: string, text: string): void => {
        runtime.store.addReply({
          id, text, ticketId, channel: 'cli', purpose: 'result', status: 'sent', createdAt: at,
        })
      }
      const ticket: Pick<Ticket, 'id' | 'originTriggerId' | 'inputs' | 'channels'> = {
        id: ticketId, originTriggerId: 'prior_trigger', inputs: [],
        channels: [{ source: 'cli', thread: 'desktop-test', address: { desktop: '1' } }],
      }
      runtime.store.putDoc('ticket', ticketId, ticket)
      persistReply('prior_reply', 'Prior reply')
      const events: { type: string; text: string }[] = []
      vi.spyOn(runtime, 'submitInboxTrigger').mockImplementation(async trigger => {
        runtime.store.putDoc('ticket', ticketId, { ...ticket, inputs: [{ kind: 'trigger', triggerId: trigger.id }] })
        runtime.store.withApprovalContinuation(ticketId, 'ap_fixture', () => {
          persistReply('continuation_reply', 'Approval continuation reply')
        })
        runtime.store.atomic(() => {
          persistReply('foreign_reply', 'Different conversation')
          runtime.store.markDesktopReplySent('foreign_reply', 'desktop-other')
          persistReply('current_reply', 'Current reply')
          runtime.store.markDesktopReplySent('current_reply', 'desktop-test', 'preview-current')
          expect(events.some(event => event.type === 'delta')).toBe(false)
        })
        await Promise.resolve()
        expect(events).toContainEqual({ type: 'delta', text: 'Current reply' })
        return 'stored'
      })

      await chatTurn(runtime, 'desktop-test', 'Continue', (type, text) => { events.push({ type, text }) })

      expect(events.filter(event => event.type !== 'status')).toEqual([
        { type: 'task', text: ticketId },
        { type: 'delta', text: 'Current reply' },
        { type: 'reply', text: 'Current reply' },
      ])
      expect(runtime.store.listReplies({ desktopThread: 'desktop-test' }).find(reply => reply.id === 'current_reply'))
        .toMatchObject({ previewId: 'preview-current' })
      expect(runtime.store.listReplies({ desktopThread: 'desktop-other' }).find(reply => reply.id === 'current_reply'))
        .toBeUndefined()
      expect(runtime.store.listApprovalContinuationReplies(ticketId, 'ap_fixture')).toEqual([
        { id: 'continuation_reply', text: 'Approval continuation reply', createdAt: at },
      ])
    } finally {
      await runtime.finish()
      fs.rmSync(home, { recursive: true, force: true })
    }
  })

it.each(['stored', 'queued'] as const)('emits a stopped event when a resident turn returns %s', async result => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-desktop-chat-'))
    const runtime = Runtime.create({ home, model: new MockModel(), env: {} })
    try {
      const task = {
        id: 'task_resident', originTriggerId: 'canonical_trigger', inputs: [],
        channels: [{ source: 'cli', thread: 'desktop-test', address: { desktop: '1' } }],
      }
      let settle: (() => void) | undefined
      vi.spyOn(runtime, 'submitInboxTrigger').mockImplementation(async trigger => {
        runtime.store.putDoc('inbox_trigger_identity', JSON.stringify([trigger.source, trigger.id]), {
          id: task.originTriggerId,
        })
        runtime.store.putDoc('ticket', 'task_unrelated', {
          ...task, id: 'task_unrelated', originTriggerId: 'unrelated_trigger',
          inputs: [{ kind: 'context', triggerId: task.originTriggerId }],
        })
        runtime.store.putDoc('ticket', task.id, task)
        await new Promise<void>(resolve => {
          const timeout = setTimeout(resolve, 1000)
          settle = () => { clearTimeout(timeout); resolve() }
        })
        return result
      })
      const events: { type: string; text: string }[] = []
      await chatTurn(runtime, 'desktop-test', 'Stop after starting', (type, text) => {
        events.push({ type, text })
        if (type === 'task' && text === task.id) {
          runtime.store.putDoc('ticket', task.id, {
            ...task,
            ended: { outcome: 'stopped' },
            collab: { approvals: [{ id: 'approval-raced-with-stop', status: 'pending' }] },
          })
          settle?.()
        }
      })
      expect(events.filter(event => event.type === 'task' || event.type === 'stopped' || event.type === 'reply')).toEqual([
        { type: 'task', text: task.id },
        { type: 'stopped', text: '' },
      ])
    } finally {
      await runtime.finish()
      fs.rmSync(home, { recursive: true, force: true })
    }
  })

it('does not stream replies or approval IDs from a ticket shared with another desktop conversation', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-desktop-chat-'))
    const runtime = Runtime.create({ home, model: new MockModel(), env: {} })
    const at = '2026-01-01T00:00:00.000Z'
    try {
      vi.spyOn(runtime, 'submitInboxTrigger').mockImplementation(async trigger => {
        const id = 'ticket_shared'
        runtime.store.putDoc('ticket', id, {
          id, originTriggerId: trigger.id, inputs: [],
          channels: ['desktop-test', 'desktop-other'].map(thread => ({
            source: 'cli', thread, address: { desktop: '1' },
          })),
          collab: { approvals: [{ status: 'pending' }] },
        })
        runtime.store.addReply({
          id: 'foreign_reply', text: 'other conversation content', ticketId: id,
          channel: 'cli', purpose: 'result', status: 'sent', createdAt: at,
        })
        return 'stored'
      })
      const events: string[] = []
      await expect(chatTurn(runtime, 'desktop-test', 'Continue', (_, text) => events.push(text)))
        .rejects.toThrow('The Agent finished without a reply.')
      expect(events).toEqual(['Working…'])
    } finally {
      await runtime.finish()
      fs.rmSync(home, { recursive: true, force: true })
    }
  })

it('recalls notes and long source evidence after a bridge restart with conversation isolation', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-desktop-chat-'))
    const learned = 'The desktop inbox project uses pnpm.'
    const source = 'Please investigate and remember the desktop inbox.\n'
      + 'This detailed configuration was approved by the operator for every release.\n'.repeat(3)
      + 'The original evidence code is INBOX-SOURCE-811.'
    const evidence = new Map<string, string>()
    const indexes = new Map<string, string>()
    const call = (name: string, args: Record<string, unknown>) => ({
      tool_calls: [{ id: 'call_' + name, type: 'function', function: { name, arguments: JSON.stringify(args) } }],
    })
    const model = createServer(async (request, response) => {
      const chunks: Buffer[] = []
      for await (const chunk of request) chunks.push(Buffer.from(chunk))
      const input = JSON.parse(Buffer.concat(chunks).toString()) as {
        messages: { role: string; content?: string }[]
        tools: { function: { name: string } }[]
      }
      const newestFirst = [...input.messages].reverse()
      const prompt = newestFirst.find(message => message.role === 'user')?.content ?? ''
      const previous = input.messages.at(-1)?.role
      const ticketId = /^ticketId=(.+)$/m.exec(prompt)?.[1]
      const tools = input.tools.map(tool => tool.function.name)
      let message: Record<string, unknown> = { content: 'Done.' }
      if (tools.includes('report_to_router')) {
        if (previous === 'user') {
          const index = newestFirst.find(row => row.content?.startsWith('Session memory index (reference data)'))
          indexes.set(prompt, index?.content ?? '')
        }
        if (previous === 'user' && prompt.includes('remember the desktop inbox')) {
          message = call('memory', { command: 'create', path: '/memories/MEMORY.md', file_text: learned })
        } else if (previous === 'user' && prompt.includes('search for the original inbox evidence')) {
          message = call('memory_transcript', { scope: 'memory', query: 'INBOX-SOURCE-811' })
        } else if (previous === 'tool' && input.messages.at(-1)?.content?.startsWith('{"entries":')) {
          evidence.set(prompt, input.messages.at(-1)!.content!)
          message = call('report_to_router', { ticketId, text: 'Recorded.', deliver: true, kind: 'ready' })
        } else if (previous === 'user' || input.messages.at(-1)?.content?.includes('/memories/MEMORY.md')) {
          message = call('report_to_router', { ticketId, text: 'Recorded.', deliver: true, kind: 'ready' })
        }
      } else if (tools.includes('reply_user') && previous === 'user' && prompt.includes('deliver=true')) {
        message = call('reply_user', { ticketId, text: 'Recorded.', purpose: 'result' })
      }
      response.setHeader('Content-Type', 'application/json')
      response.end(JSON.stringify({ choices: [{ message }] }))
    })
    try {
      model.listen(0, '127.0.0.1')
      await once(model, 'listening')
      const address = model.address()
      if (!address || typeof address === 'string') throw new Error('Model fixture has no port')
      const run = async (conversation: string, text: string, requestId?: string): Promise<unknown> => {
        const runtime = Runtime.create({ home, model: createModelFromEnv({
          LOFIBOT_API_BASE: 'http://127.0.0.1:' + address.port + '/v1',
          LOFIBOT_API_KEY: 'fixture-secret-token', LOFIBOT_API_MODEL: 'desktop-fixture-model',
        }), env: { LOFIBOT_AUTO_DREAM: '0' }, jobDelayMs: 20 });
        const session = 'desktop-' + conversation;
        const previous = readDesktopHistory(runtime.store, session);
        const events: {type:string; text:string}[] = [];
        try {
          runtime.startForegroundChat(threadKey({source:'cli',id:session}));
          await chatTurn(runtime,session,text,(type,text)=>events.push({type,text}),undefined,undefined,requestId);
          expect(events.some(event=>event.type==='reply')).toBe(true);
          return previous;
        } finally { await runtime.finish(); }
      }
      const clientRequestId = '56f06d92-4dac-4da3-82b6-0b361da93b87'
      expect(await run('local', source, clientRequestId)).toEqual([])
      expect(await run('local', 'Please investigate the desktop inbox again and search for the original inbox evidence.'))
        .toEqual(expect.arrayContaining([
          expect.objectContaining({ role: 'user', text: source, requestId: clientRequestId }),
          expect.objectContaining({ role: 'assistant', text: 'Recorded.' }),
        ]))
      expect(await run('new-chat', 'Please investigate this isolated desktop inbox and search for the original inbox evidence.'))
        .toEqual([])
      const observed = (phrase: string): string | undefined =>
        [...indexes].find(([prompt]) => prompt.includes(phrase))?.[1]
      expect(observed('desktop inbox again')).toContain(learned)
      expect(observed('isolated desktop inbox')).toBe('')
      const result = (phrase: string) => [...evidence].find(([prompt]) => prompt.includes(phrase))?.[1]
      expect(JSON.parse(result('desktop inbox again') ?? '{}')).toMatchObject({ entries: [{ text: source }] })
      expect(JSON.parse(result('isolated desktop inbox') ?? '{}')).toEqual({ entries: [] })
    } finally {
      model.close()
      fs.rmSync(home, { recursive: true, force: true })
    }
  }, 35_000)
});

it('queues CLI chat beside a live owner run without writing a startup recovery boundary', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'lofibot-chat-owner-'))
  const store = new Store(home)
  try {
    const now = Date.now()
    store.appendInboxEvent({
      inboxId: 'owner', source: 'fixture', sourceEventId: 'live', payload: '{}', readyAt: now,
    })
    const active = store.claimInboxRun('owner', now, 1)!
    const result = spawnSync(process.execPath, ['--import', 'tsx', 'src/cli/main.ts', 'chat', 'Check the release'], {
      env: { ...process.env, LOFIBOT_HOME: home, LOFIBOT_API_BASE: '', LOFIBOT_API_KEY: '', LOFIBOT_PROVIDER: '' },
      encoding: 'utf8',
      timeout: 10_000,
    })
    expect(result.status, result.stderr).toBe(0)
    expect(result.stdout).toContain('Message queued in the owner inbox.')
    expect(store.listDocs('recovery')).toEqual([])
    expect(store.alwaysOnStatus()).toMatchObject({ activeRuns: 1, queued: 1 })
    expect(store.finishInboxRun(active.id, Date.now())).toBe(true)
  } finally {
    store.close()
    fs.rmSync(home, { recursive: true, force: true })
  }
})
