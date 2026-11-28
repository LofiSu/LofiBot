import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { cliTrigger } from '../src/channels/cli.ts'
import { readDesktopHistory } from '../src/cli/desktop-history.ts'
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
