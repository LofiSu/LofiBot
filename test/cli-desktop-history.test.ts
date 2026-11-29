import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { cliTrigger } from '../src/channels/cli.ts'
import {
  listDesktopConversations,
  readDesktopHistory,
  readDesktopHistoryPage,
  validDesktopConversationId,
} from '../src/cli/desktop-history.ts'
import type { ChannelRef, ReplyRow, Ticket } from '../src/shared/types.ts'
import { Store } from '../src/store/sqlite.ts'

const at = '2026-01-01T00:00:00.000Z'
const local = 'desktop-local'
const other = 'desktop-other'

function withStore(test: (store: Store) => void): void {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'lofibot-desktop-history-'))
  const store = new Store(home)
  try {
    test(store)
  } finally {
    store.close()
    fs.rmSync(home, { recursive: true, force: true })
  }
}

function desktopChannel(thread: string): ChannelRef {
  return { source: 'cli', thread, address: { desktop: '1' } }
}

describe('desktop conversation history', () => {
  it('includes only user messages and delivered replies scoped to the requested conversation', () => {
    withStore(store => {
      const localChannel = desktopChannel(local)
      const otherChannel = desktopChannel(other)
      const externalChannel: ChannelRef = { source: 'im', thread: 'external', address: { chat_id: 'chat' } }

      for (const [id, channel, human] of [
        ['local-prompt', localChannel, true],
        ['other-prompt', otherChannel, true],
        ['job-prompt', localChannel, false],
        ['foreign-prompt', externalChannel, true],
        ['plain-cli-prompt', { source: 'cli', thread: local }, true],
      ] as const) {
        const trigger = { ...cliTrigger({ id, text: id }), at, channel, human }
        trigger.threads = [{ source: 'cli', id: local }]
        store.putDoc('trigger', id, trigger)
      }

      for (const [id, channels] of [
        ['local-ticket', [localChannel, externalChannel]],
        ['other-ticket', [otherChannel]],
        ['ambiguous-ticket', [localChannel, otherChannel]],
        ['unmarked-ticket', [{ source: 'cli', thread: local }]],
        ['no-cli-ticket', [externalChannel]],
      ] satisfies [string, ChannelRef[]][]) {
        const ticket: Pick<Ticket, 'id' | 'channels'> = { id, channels }
        store.putDoc('ticket', id, ticket)
      }

      const sent: Omit<ReplyRow, 'id' | 'text'> = {
        ticketId: 'local-ticket', channel: 'cli', purpose: 'result', status: 'sent', createdAt: at,
      }
      const addReply = (id: string, overrides: Partial<ReplyRow> = {}): void => {
        store.addReply({ ...sent, id, text: id, ...overrides })
      }
      addReply('local-response')
      addReply('other-response', { ticketId: 'other-ticket' })
      addReply('ambiguous-response', { ticketId: 'ambiguous-ticket' })
      addReply('unmarked-response', { ticketId: 'unmarked-ticket' })
      addReply('no-cli-response', { ticketId: 'no-cli-ticket' })
      addReply('remote-response', { channel: 'im' })
      addReply('pending-response', { status: 'pending' })
      addReply('dropped-response', { status: 'dropped' })
      addReply('acknowledgement', { purpose: 'acknowledgement' })
      addReply('split-acknowledgement', { purpose: 'acknowledgement part=1/2' })
      addReply('orphan-response', { ticketId: 'missing-ticket' })

      expect(readDesktopHistory(store, local)).toEqual([
        { id: 'local-prompt', role: 'user', text: 'local-prompt', at },
        { id: 'local-response', role: 'assistant', text: 'local-response', at },
      ])
      expect(readDesktopHistory(store, 'desktop-absent')).toEqual([])
    })
  })

  it('keeps insertion order across same-time sequential reply IDs', () => {
    withStore(store => {
      store.putDoc('ticket', 'ticket_1', { id: 'ticket_1', channels: [desktopChannel(local)] })
      for (const id of ['reply_9', 'reply_10']) {
        store.addReply({ id, ticketId: 'ticket_1', channel: 'cli', purpose: 'result', text: id, status: 'sent', createdAt: at })
      }
      expect(readDesktopHistory(store, local).map(entry => entry.id)).toEqual(['reply_9', 'reply_10'])
    })
  })

  it('keeps the newest hundred entries in chronological order with stable ties', () => {
    withStore(store => {
      for (let index = 0; index <= 104; index++) {
        const id = 'prompt-' + String(index).padStart(3, '0')
        const trigger = cliTrigger({ id, text: id, at: index === 0 ? '2025-12-31T23:59:59.000Z' : at })
        trigger.channel = desktopChannel(local)
        trigger.threads = [{ source: 'cli', id: local }]
        store.putDoc('trigger', id, trigger)
      }

      expect(readDesktopHistory(store, local).map(entry => entry.id)).toEqual(
        Array.from({ length: 100 }, (_, index) => 'prompt-' + String(index + 5).padStart(3, '0')),
      )
    })
  })
})
it('keeps the saved page boundary after a second connection appends a message', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'lofibot-desktop-history-append-'))
  const reader = new Store(home)
  const writer = new Store(home)
  const append = (id: string): void => {
    const trigger = cliTrigger({ id, text: id, at })
    trigger.channel = desktopChannel(local)
    trigger.threads = [{ source: 'cli', id: local }]
    writer.putDoc('trigger', id, trigger)
  }
  try {
    const ids = Array.from({ length: 105 }, (_, index) => 'prompt-' + index)
    ids.forEach(append)
    const latest = readDesktopHistory(reader, local)
    expect(latest.map(entry => entry.id)).toEqual(ids.slice(5))
    append('concurrent-prompt')
    const page = readDesktopHistoryPage(reader, local, latest[0].id)
    expect(page?.entries.map(entry => entry.id)).toEqual(ids.slice(0, 5))
    expect(readDesktopHistory(reader, local).at(-1)?.id).toBe('concurrent-prompt')
  } finally {
    writer.close()
    reader.close()
    fs.rmSync(home, { recursive: true, force: true })
  }
})

it('loads older pages through the negotiated bridge without crossing conversation boundaries', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'lofibot-desktop-pages-'))
  const ids = Array.from({ length: 205 }, (_, index) => 'entry-' + index)
  const longPrompt = '长消息'.repeat(8_000)
  try {
    const store = new Store(home)
    try {
      const addPrompt = (id: string, session: string): void => {
        const trigger = cliTrigger({ id, text: id, at })
        trigger.channel = desktopChannel(session)
        trigger.threads = [{ source: 'cli', id: session }]
        if (id === ids[0]) {
          const ref = { kind: 'trigger' as const, id: 'trigger:' + id }
          const spillId = store.putSpill(longPrompt, [ref])
          store.replaceSpill(spillId, longPrompt, [{ ...ref, spillId }])
          trigger.meta.spillId = spillId
          trigger.refs = [{ ...ref, spillId }]
        }
        store.putDoc('trigger', id, trigger)
      }
      for (const id of ids.slice(0, 203)) addPrompt(id, local)
      addPrompt('foreign-cursor', other)
      store.putDoc('ticket', 'same-time', { id: 'same-time', channels: [desktopChannel(local)] })
      for (const id of ids.slice(203)) {
        store.addReply({
          id, ticketId: 'same-time', channel: 'cli', purpose: 'result', text: id, status: 'sent', createdAt: at,
        })
      }
    } finally {
      store.close()
    }

    const run = (requests: object[], protocol?: string) => {
      const result = spawnSync(process.execPath, ['--import', 'tsx', 'src/cli/main.ts', 'desktop-bridge'], {
        encoding: 'utf8',
        input: requests.map(request => JSON.stringify(request) + '\n').join(''),
        env: {
          PATH: process.env.PATH, LOFIBOT_HOME: home, LOFIBOT_ALLOW_MOCK_FIXTURE: '1',
          ...(protocol ? { LOFIBOT_DESKTOP_PROTOCOL: protocol } : {}),
        },
        timeout: 15_000,
      })
      expect(result.error).toBeUndefined()
      expect(result.status, result.stderr).toBe(0)
      return result.stdout.trim().split('\n').map(line => JSON.parse(line))
    }
    const request = (requestId: string, before: unknown) => ({ type: 'history.page', requestId, before })
    const frames = run([
      request('page-1', ids[105]), request('page-2', ids[5]), request('at-start', ids[0]),
      request('cross-session', 'foreign-cursor'), request('missing', 'unknown-cursor'), request('bad', 42),
    ], '1')
    expect(frames[0].text.capabilities).toContain('history.page')
    const startup = frames[2]
    expect(startup.type).toBe('history')
    expect(startup.text.map((entry: { id: string }) => entry.id)).toEqual(ids.slice(105))
    const [first, second, boundary, foreign, missing, bad] = frames.slice(5)
    expect(first).toMatchObject({ type: 'history.page', requestId: 'page-1', hasMore: true, before: ids[5] })
    expect(first.entries.map((entry: { id: string }) => entry.id)).toEqual(ids.slice(5, 105))
    expect(second).toMatchObject({ type: 'history.page', requestId: 'page-2', hasMore: false, before: null })
    expect(second.entries.map((entry: { id: string }) => entry.id)).toEqual(ids.slice(0, 5))
    expect(second.entries[0].text).toBe(longPrompt)
    expect(boundary).toEqual({ type: 'history.page', requestId: 'at-start', entries: [], hasMore: false, before: null })
    for (const [frame, requestId] of [[foreign, 'cross-session'], [missing, 'missing']]) {
      expect(frame).toMatchObject({ type: 'request.error', requestId, code: 'history_cursor_invalid' })
      expect(frame).not.toHaveProperty('entries')
    }
    expect(bad).toMatchObject({ type: 'request.error', requestId: 'bad', code: 'invalid_request' })

    const legacy = run([request('legacy', ids[105])])
    expect(legacy.slice(0, 4).map(frame => frame.type)).toEqual(['model', 'history', 'catalog', 'status'])
    expect(legacy[1]).toEqual(startup)
    expect(legacy[4]).toMatchObject({ type: 'request.error', requestId: 'legacy', code: 'invalid_request' })
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})



describe('desktop conversation catalog', () => {
  it('titles a conversation from its first prompt and sorts by latest desktop activity', () => {
    withStore(store => {
      const earlier = '2025-12-31T23:59:59.000Z'
      const later = '2026-01-01T00:00:01.000Z'
      const add = (id: string, session: string, text: string, timestamp = at): void => {
        const trigger = cliTrigger({ id, text, at: timestamp })
        trigger.channel = desktopChannel(session)
        trigger.threads = [{ source: 'cli', id: session }]
        store.putDoc('trigger', id, trigger)
      }
      add('local-latest', local, 'Latest prompt', later)
      add('local-first', local, '  First\n prompt  ', earlier)
      add('other-first', other, 'Other conversation')
      add('invalid-selector', 'desktop--wrong', 'Invalid selector')
      add('no-desktop-prefix', 'outside', 'Reserved for normal CLI')

      for (const [id, channel, human, thread] of [
        ['foreign-source', desktopChannel('desktop-foreign'), true, 'desktop-foreign'],
        ['plain-cli', { source: 'cli', thread: 'desktop-unmarked' }, true, 'desktop-unmarked'],
        ['background', desktopChannel('desktop-background'), false, 'desktop-background'],
        ['mismatched', desktopChannel('desktop-mismatch'), true, local],
      ] as const) {
        const trigger = { ...cliTrigger({ id, text: id }), at: later, channel, human }
        trigger.threads = [{ source: 'cli', id: thread }]
        if (id === 'foreign-source') trigger.source = 'im'
        store.putDoc('trigger', id, trigger)
      }

      expect(listDesktopConversations(store, 'empty')).toEqual([
        { id: 'local', title: 'First prompt', lastAt: later, lastAtMs: Date.parse(later), preview: 'Latest prompt' },
        { id: 'other', title: 'Other conversation', lastAt: at, lastAtMs: Date.parse(at), preview: 'Other conversation' },
        { id: 'empty', title: 'New conversation', lastAt: null },
      ])
    })
  })

  it('uses only a delivered reply addressed to the desktop conversation', () => {
    withStore(store => {
      const prompt = cliTrigger({ id: 'prompt', text: 'Check the project', at })
      prompt.channel = desktopChannel(local)
      prompt.threads = [{ source: 'cli', id: local }]
      store.putDoc('trigger', prompt.id, prompt)
      const sent = (id: string, text: string, destination: string, purpose = 'result') => {
        store.addReply({
          id, ticketId: 'review', text, channel: 'cli', purpose, status: 'pending',
          createdAt: '2026-01-01T00:01:00.000Z',
        })
        store.markDesktopReplySent(id, destination)
      }
      sent('visible', 'Review finished', local)
      sent('foreign', 'Private to another conversation', other)
      sent('ack', 'Working on it', local, 'acknowledgement')
      expect(listDesktopConversations(store, 'local')[0]?.preview).toBe('Review finished')
    })
  })

  it('keeps the current selector within the hundred-entry cap and uses stable ties', () => {
    withStore(store => {
      for (let index = 104; index >= 0; index--) {
        const id = 'chat-' + String(index).padStart(3, '0')
        const session = 'desktop-' + id
        const trigger = cliTrigger({ id, text: 'Prompt ' + id, at })
        trigger.channel = desktopChannel(session)
        trigger.threads = [{ source: 'cli', id: session }]
        store.putDoc('trigger', id, trigger)
      }
      const entries = listDesktopConversations(store, 'chat-104')
      expect(entries).toHaveLength(100)
      expect(entries.map(entry => entry.id)).toEqual([
        ...Array.from({ length: 99 }, (_, index) => 'chat-' + String(index).padStart(3, '0')),
        'chat-104',
      ])
      expect(listDesktopConversations(store, 'empty').at(-1)).toEqual({
        id: 'empty', title: 'New conversation', lastAt: null,
      })
    })
  })

  it('summarizes the stored prompt preview to eighty characters without reading a spill', () => {
    withStore(store => {
      const spillId = store.putSpill('Full prompt in spill')
      const trigger = cliTrigger({ id: 'title', text: '  ' + '😀'.repeat(100), at })
      trigger.channel = desktopChannel(local)
      trigger.threads = [{ source: 'cli', id: local }]
      trigger.meta.spillId = spillId
      store.putDoc('trigger', trigger.id, trigger)

      expect(listDesktopConversations(store, 'local')).toEqual([
        { id: 'local', title: '😀'.repeat(79) + '…', lastAt: at, lastAtMs: Date.parse(at), preview: '😀'.repeat(100) },
      ])
    })
  })

  it('validates bare desktop selectors at the bridge boundary', () => {
    for (const id of ['local', 'Work_2', 'a'.repeat(64)]) expect(validDesktopConversationId(id)).toBe(true)
    for (const id of ['', 'a'.repeat(65), '../local', '-local', 'x\n']) {
      expect(validDesktopConversationId(id)).toBe(false)
    }
  })
})
