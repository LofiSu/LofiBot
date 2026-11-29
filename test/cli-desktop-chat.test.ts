import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import fs from 'node:fs'
import { createServer } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { createInterface } from 'node:readline'
import { describe, expect, it, vi } from 'vitest'
import { cliTrigger } from '../src/channels/cli.ts'
import { chatTurn } from '../src/cli/desktop-chat.ts'
import { readDesktopHistory } from '../src/cli/desktop-history.ts'
import { routeDesktopGroupMessage } from '../src/harness/desktop-bots.ts'
import { MockModel, type VisibleStreamRequest } from '../src/harness/model.ts'
import { Runtime } from '../src/runtime.ts'
import { threadKey, type Thread, type Ticket } from '../src/shared/types.ts'
import { Store } from '../src/store/sqlite.ts'

describe('desktop chat bridge', () => {
  it('reports missing model configuration without accepting chat input or creating state', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'lofibot-desktop-no-model-'))
    try {
      const result = spawnSync(process.execPath, ['--import', 'tsx', 'src/cli/main.ts', 'desktop-bridge'], {
        encoding: 'utf8',
        input: '{"text":"Please investigate a local note"}\n',
        env: { PATH: process.env.PATH, NODE_NO_WARNINGS: '1', LOFIBOT_HOME: home },
        timeout: 10_000,
      })
      expect(result.error).toBeUndefined()
      const events = result.stdout.trim().split('\n').map(line => JSON.parse(line))
      expect(events).toEqual([{ type: 'error', text: expect.stringContaining('lofibot setup') }])
      expect(fs.readdirSync(home)).toEqual([])
    } finally {
      fs.rmSync(home, { recursive: true, force: true })
    }
  })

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

  it('leaves due work owned by another thread untouched', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-desktop-chat-'))
    const runtime = Runtime.create({ home, model: new MockModel(), env: {} })
    try {
      const foreign = cliTrigger({ id: 'foreign-pending', text: 'Investigate the backlog' })
      const ref = foreign.threads[0]!
      const key = threadKey(ref)
      runtime.store.putDoc('trigger', foreign.id, foreign)
      const pending: Thread = {
        key, ref, createdAt: foreign.at, subscriptions: [], correlated: [], pending: [foreign.id], meta: {},
      }
      runtime.store.putDoc('thread', key, pending)
      const startDaemon = vi.spyOn(runtime.daemon, 'start')
      runtime.startForegroundChat(threadKey({ source: 'cli', id: 'desktop-test' }))
      await runtime.jobsSettled()
      expect(startDaemon).not.toHaveBeenCalled()
      expect(runtime.store.listDocs<Ticket>('ticket')).toHaveLength(0)
      expect(runtime.store.getDoc<Thread>('thread', key)?.pending).toEqual([foreign.id])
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
      const run = async (conversation: string, text: string): Promise<unknown> => {
        const child = spawn(process.execPath, ['--import', 'tsx', 'src/cli/main.ts', 'desktop-bridge'], {
          env: {
            PATH: process.env.PATH, NODE_NO_WARNINGS: '1', LOFIBOT_HOME: home,
            LOFIBOT_API_BASE: 'http://127.0.0.1:' + address.port + '/v1',
            LOFIBOT_API_KEY: 'fixture-secret-token', LOFIBOT_API_MODEL: 'desktop-fixture-model',
            LOFIBOT_AUTO_DREAM: '0', LOFIBOT_DESKTOP_CONVERSATION: conversation,
          },
          timeout: 10_000,
        })
        let stdout = ''
        let stderr = ''
        child.stdout.on('data', chunk => { stdout += String(chunk) })
        child.stderr.on('data', chunk => { stderr += String(chunk) })
        child.stdin.end(JSON.stringify({ text }) + '\n')
        const [code, signal] = await once(child, 'close')
        expect([code, signal], stderr).toEqual([0, null])
        const events = stdout.trim().split('\n').map(line => JSON.parse(line))
        expect(events[0]).toEqual({ type: 'model', text: 'desktop-fixture-model' })
        expect(stdout, stderr).toContain('"type":"reply"')
        expect(events[1]?.type).toBe('history')
        expect(events[2]).toEqual({
          type: 'catalog',
          text: expect.arrayContaining([expect.objectContaining({ id: conversation })]),
        })
        return events[1]?.text
      }
      expect(await run('local', source)).toEqual([])
      expect(await run('local', 'Please investigate the desktop inbox again and search for the original inbox evidence.'))
        .toEqual(expect.arrayContaining([
          expect.objectContaining({ role: 'user', text: source }),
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

  it('allows the desktop to request shutdown while a turn is running', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-desktop-chat-'))
    const child = spawn(process.execPath, ['--import', 'tsx', 'src/cli/main.ts', 'desktop-bridge'], {
      env: {
        PATH: process.env.PATH,
        NODE_NO_WARNINGS: '1',
        LOFIBOT_HOME: home,
        LOFIBOT_ALLOW_MOCK_FIXTURE: '1',
      },
      timeout: 10_000,
    })
    try {
      const stopped = once(child, 'close')
      const lines = createInterface({ input: child.stdout })
      let started = false
      lines.on('line', line => {
        const event = JSON.parse(line) as { type: string; text: string }
        if (event.type !== 'status') return
        if (event.text === 'Ready') child.stdin.write('{"text":"Please investigate a local note"}\n')
        if (event.text === 'Working…') {
          started = true
          child.stdin.end('{"shutdown":true}\n')
          child.stdout.destroy()
        }
      })
      const [code, signal] = await stopped
      expect(started).toBe(true)
      expect([code, signal]).toEqual([0, null])
    } finally {
      child.kill()
      fs.rmSync(home, { recursive: true, force: true })
    }
  }, 15_000)

  it('applies the saved bot identity to its model turns only', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'lofibot-desktop-identity-'))
    const id = 'bot-00000000-0000-4000-8000-000000000001'
    const directory = path.join(home, 'desktop', 'bots')
    fs.mkdirSync(directory, { recursive: true })
    const description = 'Review changes with the phrase PROFILE-REVIEW-811.'
    fs.writeFileSync(path.join(directory, id + '.json'), JSON.stringify({ id, name: 'Review', description }))
    const model = new MockModel()
    const complete = vi.spyOn(model, 'complete')
    const runtime = Runtime.create({ home, model, jobDelayMs: 1 })
    try {
      const botSession = 'desktop-' + id
      runtime.startForegroundChat(threadKey({ source: 'cli', id: botSession }))
      await chatTurn(runtime, botSession, 'Please investigate and write a note', () => {})
      expect(complete.mock.calls.some(([request]) =>
        request.messages.some(message => message.role === 'system' && message.content.includes(description)),
      )).toBe(true)
      complete.mockClear()
      const otherSession = 'desktop-unrelated'
      runtime.startForegroundChat(threadKey({ source: 'cli', id: otherSession }))
      await chatTurn(runtime, otherSession, 'Please investigate a separate note', () => {})
      expect(complete).toHaveBeenCalled()
      expect(complete.mock.calls.every(([request]) =>
        request.messages.every(message => !message.content.includes(description)),
      )).toBe(true)
    } finally {
      await runtime.finish()
      fs.rmSync(home, { recursive: true, force: true })
    }
  }, 30_000)

  it('routes a group mention to the selected member without changing the group history', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'lofibot-desktop-group-'))
    const bots = [
      { id: 'bot-00000000-0000-4000-8000-000000000001', name: 'Review', description: 'REVIEW-811' },
      { id: 'bot-00000000-0000-4000-8000-000000000002', name: 'Build', description: 'BUILD-811' },
    ]
    const group = { id: 'group-00000000-0000-4000-8000-000000000003', name: 'Team', members: bots.map(bot => bot.id) }
    for (const [collection, entries] of [['bots', bots], ['groups', [group]]] as const) {
      const directory = path.join(home, 'desktop', collection)
      fs.mkdirSync(directory, { recursive: true })
      for (const entry of entries) fs.writeFileSync(path.join(directory, entry.id + '.json'), JSON.stringify(entry))
    }
    const model = new MockModel()
    const complete = vi.spyOn(model, 'complete')
    const runtime = Runtime.create({ home, model, jobDelayMs: 1 })
    try {
      expect(() => routeDesktopGroupMessage(group, bots, '@Unknown hello')).toThrow('belongs to this group')
      const routed = routeDesktopGroupMessage(group, bots, '@Build: Please investigate a local note')
      expect(routed.botId).toBe(bots[1]!.id)
      expect(routeDesktopGroupMessage(group, bots, 'Hello', bots[1]!.id).botId).toBe(bots[1]!.id)
      expect(routeDesktopGroupMessage(group, bots, '@Review Hello', bots[1]!.id).botId).toBe(bots[0]!.id)
      expect(() => routeDesktopGroupMessage(group, bots, 'Hello', 'outside')).toThrow('belongs to this group')
      const session = 'desktop-' + group.id
      runtime.startForegroundChat(threadKey({ source: 'cli', id: session }))
      const results: string[] = []
      await chatTurn(runtime, session, routed.text, (type, text) => {
        if (type === 'reply') results.push(text)
      }, undefined, undefined, routed.botId)
      expect(results).toContain('ready: investigation recorded')
      const systemPrompts = complete.mock.calls.flatMap(([request]) =>
        request.messages.filter(message => message.role === 'system').map(message => message.content),
      )
      expect(systemPrompts.some(prompt => prompt.includes('BUILD-811'))).toBe(true)
      expect(systemPrompts.some(prompt => prompt.includes('REVIEW-811'))).toBe(false)
      expect(runtime.store.listReplies({ desktopThread: session })).toEqual(
        expect.arrayContaining([expect.objectContaining({ text: 'ready: investigation recorded' })]),
      )
      expect(runtime.store.listReplies({ desktopThread: 'desktop-' + bots[1]!.id })).toEqual([])
      const names = new Map(bots.map(bot => [bot.id, bot.name]))
      expect(readDesktopHistory(runtime.store, session, names)).toEqual(
        expect.arrayContaining([expect.objectContaining({ author: 'Build', text: 'ready: investigation recorded' })]),
      )
    } finally {
      await runtime.finish()
      fs.rmSync(home, { recursive: true, force: true })
    }
  }, 30_000)

  it('reads the active conversation history without opening a model', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'lofibot-desktop-read-only-'))
    try {
      const store = new Store(home)
      try {
        const turn = cliTrigger({ id: 'saved-turn', text: 'A saved desktop message' })
        turn.threads = [{ source: 'cli', id: 'desktop-local' }]
        turn.channel = { source: 'cli', thread: 'desktop-local', address: { desktop: '1' } }
        store.putDoc('trigger', turn.id, turn)
      } finally {
        store.close()
      }
      const result = spawnSync(process.execPath, ['--import', 'tsx', 'src/cli/main.ts', 'desktop-bridge'], {
        encoding: 'utf8',
        input: '',
        env: {
          PATH: process.env.PATH,
          NODE_NO_WARNINGS: '1',
          LOFIBOT_HOME: home,
          LOFIBOT_DESKTOP_PROTOCOL: '1',
        },
        timeout: 10_000,
      })
      expect(result.status, result.stderr).toBe(0)
      expect(result.stdout.trim().split('\n').map(line => JSON.parse(line))).toEqual([
        { type: 'catalog', text: [expect.objectContaining({ id: 'local', title: 'A saved desktop message' })] },
        { type: 'history', text: [expect.objectContaining({ id: 'saved-turn', text: 'A saved desktop message' })] },
        { type: 'error', text: expect.stringContaining('lofibot setup') },
      ])
    } finally {
      fs.rmSync(home, { recursive: true, force: true })
    }
  })

  it('lists saved bots in a negotiated connection when no model is configured', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'lofibot-desktop-no-model-catalog-'))
    const id = 'bot-00000000-0000-4000-8000-000000000001'
    try {
      const directory = path.join(home, 'desktop', 'bots')
      fs.mkdirSync(directory, { recursive: true })
      fs.writeFileSync(path.join(directory, id + '.json'), JSON.stringify({ id, name: 'Review', description: '' }))
      const result = spawnSync(process.execPath, ['--import', 'tsx', 'src/cli/main.ts', 'desktop-bridge'], {
        encoding: 'utf8',
        input: '',
        env: {
          PATH: process.env.PATH,
          NODE_NO_WARNINGS: '1',
          LOFIBOT_HOME: home,
          LOFIBOT_DESKTOP_PROTOCOL: '1',
        },
        timeout: 10_000,
      })
      expect(result.status, result.stderr).toBe(0)
      expect(result.stdout.trim().split('\n').map(line => JSON.parse(line))).toEqual([
        { type: 'catalog', text: [{ id, title: 'Review', lastAt: null }] },
        { type: 'error', text: expect.stringContaining('lofibot setup') },
      ])
    } finally {
      fs.rmSync(home, { recursive: true, force: true })
    }
  })

  it('keeps saved desktop bots visible before their first message', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'lofibot-desktop-bots-'))
    const id = 'bot-00000000-0000-4000-8000-000000000001'
    try {
      const directory = path.join(home, 'desktop', 'bots')
      fs.mkdirSync(directory, { recursive: true })
      fs.writeFileSync(path.join(directory, id + '.json'), JSON.stringify({ id, name: 'Review', description: 'Reviews changes', avatar: 2 }))
      const result = spawnSync(process.execPath, ['--import', 'tsx', 'src/cli/main.ts', 'desktop-bridge'], {
        encoding: 'utf8',
        input: '',
        env: {
          PATH: process.env.PATH,
          NODE_NO_WARNINGS: '1',
          LOFIBOT_HOME: home,
          LOFIBOT_ALLOW_MOCK_FIXTURE: '1',
        },
        timeout: 10_000,
      })
      expect(result.status, result.stderr).toBe(0)
      const events = result.stdout.trim().split('\n').map(line => JSON.parse(line))
      expect(events).toContainEqual({
        type: 'catalog',
        text: [
          { id: 'local', title: 'New conversation', lastAt: null },
          { id, title: 'Review', lastAt: null, avatar: 2 },
        ],
      })
    } finally {
      fs.rmSync(home, { recursive: true, force: true })
    }
  })

  it('emits protocol-only stdout and handles two turns after an invalid request', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-desktop-chat-'))
    try {
      const result = spawnSync(process.execPath, ['--import', 'tsx', 'src/cli/main.ts', 'desktop-bridge'], {
        encoding: 'utf8',
        input: ['invalid json', JSON.stringify({ text: 'Please investigate and write a note' }),
          JSON.stringify({ text: '请调查一下，再写一份报告' }), ''].join('\n'),
        env: {
          PATH: process.env.PATH,
          NODE_NO_WARNINGS: '1',
          LOFIBOT_HOME: home,
          LOFIBOT_ALLOW_MOCK_FIXTURE: '1',
        },
        timeout: 30_000,
      })
      expect(result.status, result.stderr).toBe(0)
      const events: { type: string; text: string }[] = result.stdout.trim().split('\n').map(line => JSON.parse(line))
      expect(events.slice(0, 4)).toEqual([
        { type: 'model', text: 'Offline fixture' },
        { type: 'history', text: [] },
        { type: 'catalog', text: [{ id: 'local', title: 'New conversation', lastAt: null }] },
        { type: 'status', text: 'Ready' },
      ])
      const catalogs = events.filter(event => event.type === 'catalog').map(event => event.text)
      expect(catalogs.slice(1)).toEqual([
        [{ id: 'local', title: 'Please investigate and write a note', lastAt: expect.any(String), lastAtMs: expect.any(Number), preview: expect.any(String) }],
        [{ id: 'local', title: 'Please investigate and write a note', lastAt: expect.any(String), lastAtMs: expect.any(Number), preview: expect.any(String) }],
      ])
      expect(events.filter(event => event.type === 'error')).toHaveLength(1)
      const statuses = events.filter(event => event.type === 'status').map(event => event.text)
      expect(statuses.filter(status => status === 'Working…')).toHaveLength(2)
      expect(statuses.filter(status => status.startsWith('Acknowledged'))).toHaveLength(2)
      expect(statuses.filter(status => status === 'Task ready')).toHaveLength(2)
      expect(events.filter(event => event.type === 'delta').length).toBeGreaterThanOrEqual(2)
      const replies = events.filter(event => event.type === 'reply')
      expect(replies).toHaveLength(2)
      for (const reply of replies) expect(reply.text).toContain('investigation recorded')
      let deltas = ''
      for (const event of events) {
        if (event.type === 'delta') deltas += event.text
        if (event.type === 'reply') {
          expect(event.text).toBe(deltas)
          deltas = ''
        }
      }
      expect(result.stderr).toContain('[harness]')
    } finally {
      fs.rmSync(home, { recursive: true, force: true })
    }
  })
})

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

it('rejects a selected folder that is not a Git checkout root without creating Agent state', () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'lofibot-desktop-project-'))
  try {
    const home = path.join(temp, 'state')
    const result = spawnSync(process.execPath, ['--import', 'tsx', 'src/cli/main.ts', 'desktop-bridge'], {
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH,
        LOFIBOT_HOME: home,
        LOFIBOT_ALLOW_MOCK_FIXTURE: '1',
        LOFIBOT_DESKTOP_PROJECT_ROOT: fs.realpathSync(temp),
      },
      timeout: 15_000,
    })
    expect(result.status, result.stderr).toBe(0)
    expect(JSON.parse(result.stdout.trim())).toEqual({
      type: 'error',
      text: 'The desktop project must be an accessible Git repository root.',
    })
    expect(fs.existsSync(path.join(home, 'lofibot.db'))).toBe(false)
  } finally {
    fs.rmSync(temp, { recursive: true, force: true })
  }
})

it.each([false, true])('seeds the selected Git checkout even when another runtime drains the task (deferred=%s)', async deferred => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'lofibot-desktop-project-'))
  try {
    const checkout = path.join(temp, 'project with trailing space ')
    fs.mkdirSync(checkout)
    const project = fs.realpathSync(checkout)
    const home = path.join(temp, 'state')
    const git = (...args: string[]) => execFileSync('git', args, { cwd: project, stdio: 'ignore' })
    git('init', '-q')
    fs.writeFileSync(path.join(project, 'desktop-project-marker.txt'), 'selected checkout')
    git('add', 'desktop-project-marker.txt')
    git('-c', 'user.name=LofiBot Fixture', '-c', 'user.email=fixture@example.test',
      '-c', 'commit.gpgsign=false', 'commit', '-qm', 'fixture')

    const store = new Store(home)
    const now = Date.now()
    if (deferred) store.appendInboxEvent({
      inboxId: 'owner', source: 'fixture', sourceEventId: 'live', payload: '{}', readyAt: now,
    })
    const active = deferred ? store.claimInboxRun('owner', now, 1) : undefined
    store.close()

    const result = spawnSync(process.execPath, ['--import', 'tsx', 'src/cli/main.ts', 'desktop-bridge'], {
      encoding: 'utf8',
      input: JSON.stringify({ text: 'Please investigate and write a note' }) + '\n',
      env: {
        PATH: process.env.PATH,
        LOFIBOT_HOME: home,
        LOFIBOT_ALLOW_MOCK_FIXTURE: '1',
        LOFIBOT_DESKTOP_PROJECT_ROOT: project,
      },
      timeout: 42_000,
    })
    expect(result.status, result.stderr).toBe(0)
    if (active) {
      expect(result.stdout).toContain('Message queued')
      const resident = Runtime.create({
        home,
        model: new MockModel(),
        jobDelayMs: 20,
        meshCapacity: 1,
        env: { ...process.env, LOFIBOT_MESH_REQUIRED_CAPABILITIES: '' },
      })
      try {
        resident.placement.registerRemoteNode({
          id: 'fixture-remote', peerId: 'fixture-remote', url: 'http://127.0.0.1:9/a2a',
          secret: 'desktop-project-test-secret-0123456789', capacity: 1,
          capabilities: ['desktop-fixture-remote'],
        })
        expect(resident.store.finishInboxRun(active.id, Date.now())).toBe(true)
        expect(resident.placement.local.pickNode('fixture-held-capacity')).toBeDefined()
        const picks = vi.spyOn(resident.placement.local, 'pickNode')
        resident.start({ inbox: true, assessPending: false })
        const drained = resident.drainInbox()
        try {
          await vi.waitFor(() => expect(picks).toHaveBeenCalled(), { timeout: 5_000 })
          const ticketId = picks.mock.calls[0]![0]
          expect(resident.placement.remoteHasTicket(ticketId)).toBe(false)
        } finally {
          resident.placement.release('fixture-held-capacity')
          resident.harness.pumpQueue()
        }
        await drained
      } finally {
        await resident.finish()
      }
    } else {
      expect(result.stdout).toContain('investigation recorded')
    }
    const workspaces = path.join(home, 'workspaces')
    expect(fs.readdirSync(workspaces).some(entry => {
      const marker = path.join(workspaces, entry, 'desktop-project-marker.txt')
      return fs.existsSync(marker) && fs.readFileSync(marker, 'utf8') === 'selected checkout'
    })).toBe(true)
    expect(fs.readFileSync(path.join(project, 'desktop-project-marker.txt'), 'utf8')).toBe('selected checkout')
    expect(fs.existsSync(path.join(project, 'notes.txt'))).toBe(false)
  } finally {
    fs.rmSync(temp, { recursive: true, force: true })
  }
}, 55_000)

it('negotiates the desktop protocol and rejects an unknown version before creating state', () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'lofibot-desktop-protocol-'))
  try {
    const home = path.join(temp, 'state')
    const run = (version: string) => spawnSync(process.execPath, ['--import', 'tsx', 'src/cli/main.ts', 'desktop-bridge'], {
      encoding: 'utf8',
      input: '',
      env: {
        PATH: process.env.PATH, LOFIBOT_HOME: home, LOFIBOT_ALLOW_MOCK_FIXTURE: '1',
        LOFIBOT_DESKTOP_PROTOCOL: version,
      },
      timeout: 15_000,
    })
    const rejected = run('2')
    expect(rejected.status, rejected.stderr).toBe(0)
    expect(JSON.parse(rejected.stdout.trim())).toMatchObject({ type: 'error' })
    expect(fs.existsSync(path.join(home, 'lofibot.db'))).toBe(false)

    const current = run('1')
    expect(current.status, current.stderr).toBe(0)
    const frames = current.stdout.trim().split('\n').map(line => JSON.parse(line))
    expect(frames.map(frame => frame.type)).toEqual(['hello', 'model', 'history', 'catalog', 'status'])
    expect(frames[0]).toEqual({
      type: 'hello',
      text: { version: 1, capabilities: ['chat', 'history', 'catalog', 'approvals', 'project.workspace', 'tasks.catalog', 'history.page', 'task.cancel'] },
    })
  } finally {
    fs.rmSync(temp, { recursive: true, force: true })
  }
})

it('reads a scoped cancel control while a chat turn is waiting for the owner inbox', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'lofibot-desktop-control-'))
  const store = new Store(home)
  const now = Date.now()
  store.appendInboxEvent({
    inboxId: 'owner', source: 'fixture', sourceEventId: 'hold', payload: '{}', readyAt: now,
  })
  const hold = store.claimInboxRun('owner', now, 1)!
  store.putDoc('ticket', 'fixture-stoppable', {
    id: 'fixture-stoppable', title: 'Pending fixture task', brief: 'Pending fixture task', speculative: false,
    originTriggerId: 'fixture-origin', createdAt: new Date(now).toISOString(), inputs: [],
    mandate: {
      strength: 'explicit', policyVersion: 'fixture', scope: 'Pending fixture task',
      actor: { source: 'cli', id: 'you' }, basis: 'addressed',
    },
    assignments: [{ id: 'assignment', state: 'running', speculative: false }],
    channels: [{ source: 'cli', thread: 'desktop-local', address: { desktop: '1' } }],
    threadKeys: ['cli:desktop-local'],
  })
  const child = spawn(process.execPath, ['--import', 'tsx', 'src/cli/main.ts', 'desktop-bridge'], {
    env: {
      PATH: process.env.PATH, LOFIBOT_HOME: home, LOFIBOT_ALLOW_MOCK_FIXTURE: '1',
      LOFIBOT_DESKTOP_PROTOCOL: '1',
    },
    timeout: 15_000,
  })
  const exited = once(child, 'close')
  const lines = createInterface({ input: child.stdout })
  let cancelled = false
  try {
    for await (const line of lines) {
      const event = JSON.parse(line)
      if (event.type === 'status' && event.text === 'Ready') {
        child.stdin.write(JSON.stringify({ text: 'Please investigate a small fixture note' }) + '\n')
      } else if (event.type === 'status' && event.text === 'Working…') {
        child.stdin.write(JSON.stringify({
          type: 'task.cancel', requestId: 'cancel-fixture', taskId: 'fixture-stoppable',
        }) + '\n')
      } else if (event.type === 'task.cancelled') {
        expect(event).toEqual({
          type: 'task.cancelled', requestId: 'cancel-fixture', taskId: 'fixture-stoppable', state: 'stopped',
        })
        expect(store.getDoc<Ticket>('ticket', 'fixture-stoppable')?.ended).toMatchObject({
          by: 'human', outcome: 'stopped',
        })
        expect(store.finishInboxRun(hold.id, Date.now())).toBe(true)
        cancelled = true
        child.stdin.end()
      } else if (event.type === 'reply') {
        expect(cancelled).toBe(true)
      }
    }
    expect(await exited).toEqual([0, null])
    expect(cancelled).toBe(true)
  } finally {
    lines.close()
    child.kill()
    await exited
    store.close()
    fs.rmSync(home, { recursive: true, force: true })
  }
}, 20_000)
