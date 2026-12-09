import { receiveDesktopPreviewFrames } from '../src/harness/desktop-reply-preview.ts'
import { createCipheriv, createHmac } from 'node:crypto'
import { once } from 'node:events'
import fs from 'node:fs'
import { createConnection } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { chatTurn } from '../src/cli/desktop-chat.ts'
import { MockModel, type VisibleStreamRequest } from '../src/harness/model.ts'
import { receiveResidentPreview, sendResidentPreview, type DesktopPreviewIdentity, type DesktopPreviewLease } from '../src/harness/resident-desktop-preview.ts'
import { Runtime } from '../src/runtime.ts'
import { threadKey } from '../src/shared/types.ts'

describe.skipIf(!process.getuid)('resident desktop reply preview', () => {
  it('validates the endpoint type, permissions, proof and expiry', async () => {
    const signal = new AbortController()
    const identity = { session: 'desktop-test', triggerId: 'trigger-id', workspaceRoot: '/selected' }
    const receiver = await receiveResidentPreview(identity, signal.signal, () => undefined)
    expect(receiver).toBeDefined()
    const lease = receiver!.lease
    try {
      expect(await sendResidentPreview({ ...lease, socket: '/tmp/arbitrary.sock' }, identity)).toBeUndefined()
      expect(await sendResidentPreview({ ...lease, expiresAt: Date.now() - 1 }, identity)).toBeUndefined()
      fs.chmodSync(lease.socket, 0o666)
      expect(await sendResidentPreview(lease, identity)).toBeUndefined()
      fs.chmodSync(lease.socket, 0o600)
      expect(await sendResidentPreview({ ...lease, proof: '0'.repeat(36) }, identity)).toBeUndefined()
      const claimant = await sendResidentPreview(lease, identity)
      expect(claimant).toBeDefined()
      claimant?.close()
    } finally {
      signal.abort()
    }
    expect(fs.existsSync(path.dirname(lease.socket))).toBe(false)
  })

  it('rejects a valid lease replayed with another conversation, trigger or workspace', async () => {
    const identity = { session: 'desktop-test', triggerId: 'trigger-id', workspaceRoot: '/selected' }
    for (const mismatched of [
      { ...identity, session: 'desktop-other' },
      { ...identity, triggerId: 'another-trigger' },
      { ...identity, workspaceRoot: '/elsewhere' },
    ]) {
      const signal = new AbortController()
      const receiver = await receiveResidentPreview(identity, signal.signal, () => undefined)
      try {
        expect(receiver).toBeDefined()
        expect(await sendResidentPreview(receiver!.lease, mismatched)).toBeUndefined()
      } finally {
        signal.abort()
      }
    }
  })

  it('rejects an unauthenticated frame without consuming the legitimate connection', async () => {
    const abort = new AbortController()
    const onText = vi.fn()
    const identity = { session: 'desktop-test', triggerId: 'authenticated' }
    const receiver = await receiveResidentPreview(identity, abort.signal, onText)
    expect(receiver).toBeDefined()
    const socket = createConnection(receiver!.lease.socket)
    try {
      await once(socket, 'data')
      const closed = new Promise<void>(resolve => socket.once('close', () => resolve()))
      socket.on('error', () => undefined)
      socket.write(JSON.stringify('untrusted preview text') + '\n')
      await closed
      expect(onText).not.toHaveBeenCalled()
      const sender = await sendResidentPreview(receiver!.lease, identity)
      expect(sender).toBeDefined()
      sender?.write('accepted preview')
      await vi.waitFor(() => expect(onText).toHaveBeenCalledWith('accepted preview'))
      sender?.close()
    } finally {
      socket.destroy()
      abort.abort()
    }
  })

  function fixtureProof(lease: DesktopPreviewLease, identity: DesktopPreviewIdentity, serverNonce: string, role: string): Buffer {
    return createHmac('sha256', lease.proof)
      .update(JSON.stringify([role, lease.format, lease.socket, lease.expiresAt, identity.session, identity.triggerId,
        identity.workspaceRoot, [serverNonce, 'a'.repeat(32)]]))
      .digest()
  }

  it('requires a new lease proof after connecting again', async () => {
    const abort = new AbortController()
    const identity = { session: 'desktop-test', triggerId: 'reconnect' }
    const receiver = (await receiveResidentPreview(identity, abort.signal, vi.fn()))!
    const initial = createConnection(receiver.lease.socket)
    const replay = createConnection(receiver.lease.socket)
    try {
      const [old, fresh] = await Promise.all([once(initial, 'data'), once(replay, 'data')])
      const oldNonce = old[0].toString().trim()
      expect(fresh[0].toString().trim()).not.toBe(oldNonce)
      initial.destroy()
      const closed = once(replay, 'close')
      replay.write('a'.repeat(32) + ' ' + fixtureProof(receiver.lease, identity, oldNonce, 'claimant').toString('hex') + '\n')
      await closed
      const legitimate = await sendResidentPreview(receiver.lease, identity)
      expect(legitimate).toBeDefined()
      legitimate?.close()
    } finally {
      initial.destroy()
      replay.destroy()
      abort.abort()
    }
  })

  it.each(['oversized partial frame', 'invalid tag', 'wrong sequence', 'valid truncated tag'])(
    'rejects a frame with %s from an authenticated socket', async variant => {
      const abort = new AbortController()
      const onText = vi.fn()
      const identity = { session: 'desktop-test', triggerId: 'bounded' }
      const receiver = (await receiveResidentPreview(identity, abort.signal, onText))!
      const socket = createConnection(receiver.lease.socket)
      try {
        const [challenge] = await once(socket, 'data')
        const serverNonce = challenge.toString().trim()
        const ready = once(socket, 'data')
        socket.write('a'.repeat(32) + ' ' + fixtureProof(receiver.lease, identity, serverNonce, 'claimant').toString('hex') + '\n')
        await ready
        const closed = new Promise<void>(resolve => socket.once('close', () => resolve()))
        socket.on('error', () => undefined)
        const cipher = createCipheriv('aes-256-gcm', fixtureProof(receiver.lease, identity, serverNonce, 'frames'), Buffer.alloc(12))
        const encrypted = Buffer.concat([cipher.update('synthetic text'), cipher.final()]).toString('base64')
        const tag = cipher.getAuthTag()
        const frame = variant === 'oversized partial frame' ? 'x'.repeat(5 * 1024 * 1024)
          : JSON.stringify([
              variant === 'wrong sequence' ? 1 : 0,
              (variant === 'valid truncated tag' ? tag.subarray(0, 12)
                : variant === 'invalid tag' ? Buffer.alloc(16) : tag).toString('base64'),
              encrypted,
            ]) + '\n'
        socket.write(frame)
        await closed
        expect(onText).not.toHaveBeenCalled()
      } finally {
        socket.destroy()
        abort.abort()
      }
    },
  )

  it.each([false, true])('streams a resident-owned turn and preserves a durable fallback on disconnect (%s)', async disconnect => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'lofibot-resident-preview-test-'))
    const frames: { type: string; text: string }[] = []
    const abort = new AbortController()
    const secret = 'fixture-resident-secret-1234'
    const draft = 'The investigation is complete and the result is ready to review.'
    const result = draft + ' [redacted]'
    const stream = vi.fn(async (request: VisibleStreamRequest) => {
      expect(request.messages.at(-1)?.content).toBe(result)
      request.onText(draft)
      await vi.waitFor(() => expect(frames.some(frame => frame.type === 'preview' && frame.text.includes('investigation is complete'))).toBe(true))
      expect(frames.some(frame => frame.type === 'reply')).toBe(false)
      if (disconnect) {
        abort.abort()
        await vi.waitFor(() => expect(request.signal?.aborted).toBe(true))
        request.signal?.throwIfAborted()
      }
      request.onText(' [redacted]')
    })
    const resident = Runtime.create({
      home,
      model: Object.assign(new MockModel(), {
        async complete(request: Parameters<MockModel['complete']>[0]) {
          const reply = await MockModel.prototype.complete.call(this, request)
          for (const tool of reply.toolCalls ?? []) {
            if (['reply_user', 'report_to_router'].includes(tool.name) && tool.args.text === 'ready: investigation recorded') {
              tool.args.text = draft + ' ' + secret
            }
          }
          return reply
        },
        streamVisible: stream,
      }),
      env: { FIXTURE_TOKEN: secret },
    })
    const foreground = Runtime.create({ home, model: new MockModel(), env: {} })
    let turn: Promise<void> | undefined
    try {
      const session = 'desktop-resident-preview'
      foreground.startForegroundChat(threadKey({ source: 'cli', id: session }))
      const now = Date.now()
      resident.store.appendInboxEvent({
        inboxId: 'owner', source: 'fixture', sourceEventId: 'block', payload: '{}', readyAt: now,
      })
      const active = resident.store.claimInboxRun('owner', now, 1)
      expect(active).toBeDefined()
      turn = chatTurn(foreground, session, 'Please investigate and write a note', (type, text) => {
        frames.push({ type, text })
        if (disconnect && type === 'preview') abort.abort()
      }, undefined, abort.signal)
      await vi.waitFor(() => expect(resident.store.alwaysOnStatus().queued).toBe(1))
      resident.store.finishInboxRun(active!.id, Date.now())
      resident.start({ inbox: true, assessPending: false })
      await resident.drainInbox()
      await turn

      expect(stream).not.toHaveBeenCalled()
      const preview = frames.filter(frame => frame.type === 'preview').map(frame => frame.text).join('')
      expect(preview).toContain('investigation is complete')
      expect(preview).not.toContain(secret.slice(0, 12))
      expect(frames.filter(frame => frame.type === 'reply')).toEqual([{ type: 'reply', text: result }])
      expect(frames.at(-1)?.type).toBe('reply')
      expect(resident.store.listReplies({ desktopThread: session }).filter(reply => reply.text === result)).toHaveLength(1)
    } finally {
      abort.abort()
      await turn?.catch(() => undefined)
      await foreground.finish()
      await resident.finish()
      fs.rmSync(home, { recursive: true, force: true })
    }
  }, 12_000)
})

it('rejects a legacy lease and clears a keyed preview when the resident disconnects', async () => {
  const identity = { session: 'desktop-reset', triggerId: 'fixture-reset' }
  const abort = new AbortController()
  const write = vi.fn()
  const receiver = (await receiveResidentPreview(identity, abort.signal, receiveDesktopPreviewFrames(write)))!
  try {
    expect(receiver.authenticatedUntil()).toBeUndefined()
    const { format: _format, ...legacy } = receiver.lease
    expect(await sendResidentPreview(legacy, identity)).toBeUndefined()
    expect(receiver.authenticatedUntil()).toBeUndefined()
    const sender = (await sendResidentPreview(receiver.lease, identity))!
    expect(receiver.authenticatedUntil()).toBeGreaterThan(receiver.lease.expiresAt)
    const previewId = '01234567-89ab-cdef-0123-456789abcdef'
    sender.write(JSON.stringify({ previewId, text: 'A partial reply' }) + '\n')
    await vi.waitFor(() => expect(write).toHaveBeenCalledWith('A partial reply', previewId))
    sender.close()
    await vi.waitFor(() => expect(write).toHaveBeenLastCalledWith('', previewId))
  } finally {
    abort.abort()
    receiver.close()
  }
})
