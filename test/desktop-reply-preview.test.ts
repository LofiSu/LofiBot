import { expect, it } from 'vitest'
import { desktopPreviewScope, streamDesktopReply } from '../src/harness/desktop-reply-preview.ts'
import { MockModel, type VisibleStreamRequest } from '../src/harness/model.ts'
import { redactKnownSecrets } from '../src/env/sanitize.ts'

it('publishes partial text before completion only for the scoped desktop ticket', async () => {
  const frames: string[] = []
  const secret = 'fixture secret'
  const prefix = 'The work is ready to review and the result is ready. '
  const model = Object.assign(new MockModel(), {
    async streamVisible(request: VisibleStreamRequest) {
      request.onText(prefix + 'fixture ')
      expect(frames[0]).toContain('The work is ready')
      request.onText('secret')
    },
  })
  const input = {
    model, session: 'desktop-local', ticketId: 'ticket-one', messages: [], expectedText: prefix + secret,
    explicitSecrets: [secret], discoveredSecrets: [], eligible: () => true,
    redact: (text: string) => redactKnownSecrets(text, [secret], []),
  }
  const scope = {
    session: input.session, signal: new AbortController().signal,
    write: (text: string) => { frames.push(text) }, ownsTicket: (id: string) => id === input.ticketId,
  }
  await expect(desktopPreviewScope.run(scope, () => streamDesktopReply({ ...input, session: 'desktop-other' })))
    .resolves.toBeUndefined()
  expect(frames).toEqual([])
  await expect(desktopPreviewScope.run(scope, () => streamDesktopReply(input)))
    .resolves.toBe(prefix + '[redacted]')
  expect(frames.join('')).not.toContain('fixture')
})

it('clears a visible preview and drops the result when delivery eligibility changes', async () => {
  const frames: string[] = []
  let allowed = true
  const model = Object.assign(new MockModel(), {
    async streamVisible(request: VisibleStreamRequest) {
      request.onText('The reply has enough ordinary words to show a partial preview before the task is paused.')
      allowed = false
      request.onText('This appeared after the task was paused.')
    },
  })
  await expect(desktopPreviewScope.run({
    session: 'desktop-local', signal: new AbortController().signal, ownsTicket: () => true,
    write: (text: string) => { frames.push(text) },
  }, () => streamDesktopReply({
    session: 'desktop-local', ticketId: 'ticket-paused', messages: [], model,
    expectedText: 'The reply has enough ordinary words to show a partial preview before the task is paused.',
    explicitSecrets: [], discoveredSecrets: [], redact: text => text, eligible: () => allowed,
  }))).resolves.toBeUndefined()
  expect(frames).toHaveLength(2)
  expect(frames[0]).toContain('The reply has enough')
  expect(frames[1]).toBe('')
})

it('aborts a silent provider after the ticket loses delivery permission', async () => {
  const frames: string[] = []
  let allowed = true
  let aborted = false
  const model = Object.assign(new MockModel(), {
    async streamVisible(request: VisibleStreamRequest) {
      request.onText('The reply contains enough text to show while the stream is active.')
      allowed = false
      const signal = request.signal
      if (!signal) throw new Error('Expected the desktop preview abort signal')
      await new Promise<void>(resolve => {
        signal.addEventListener('abort', () => {
          aborted = true
          resolve()
        }, { once: true })
      })
    },
  })
  await expect(desktopPreviewScope.run({
    session: 'desktop-local', signal: new AbortController().signal, ownsTicket: () => true,
    write: text => { frames.push(text) },
  }, () => streamDesktopReply({
    session: 'desktop-local', ticketId: 'ticket-stopped', messages: [], model,
    expectedText: 'The reply contains enough text to show while the stream is active.',
    explicitSecrets: [], discoveredSecrets: [], redact: text => text, eligible: () => allowed,
  }))).resolves.toBeUndefined()
  expect(aborted).toBe(true)
  expect(frames).toHaveLength(2)
  expect(frames[1]).toBe('')
})


it('clears an accepted prefix when a provider inserts another sentence into the draft', async () => {
  const frames: string[] = []
  const prefix = 'The Worker copied the project file and verified the contents.'
  const expectedText = prefix + ' The result is available.'
  const model = Object.assign(new MockModel(), {
    async streamVisible(request: VisibleStreamRequest) {
      request.onText(prefix)
      request.onText('I will copy it now.')
    },
  })
  await expect(desktopPreviewScope.run({
    session: 'desktop-local', signal: new AbortController().signal, ownsTicket: () => true,
    write: text => { frames.push(text) },
  }, () => streamDesktopReply({
    session: 'desktop-local', ticketId: 'ticket-one', messages: [], model, expectedText,
    explicitSecrets: [], discoveredSecrets: [], redact: text => text, eligible: () => true,
  }))).resolves.toBeUndefined()
  expect(frames[0]).toContain('The Worker copied')
  expect(frames.at(-1)).toBe('')
  expect(frames.join('')).not.toContain('I will copy')
})
