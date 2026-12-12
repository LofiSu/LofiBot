import { createCipheriv, createDecipheriv, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { chmodSync, lstatSync, mkdtempSync, rmSync } from 'node:fs'
import { createConnection, createServer, type Socket } from 'node:net'
import { dirname, join } from 'node:path'

const LIFETIME_MS = 30_000
const RESIDENT_PREVIEW_WAIT_MS = 120_000
const MAX_TEXT_BYTES = 2 * 1024 * 1024
const MAX_FRAME_BYTES = MAX_TEXT_BYTES * 2
const SOCKET_PATH = /^\/tmp\/lofibot-preview-[A-Za-z0-9]{6}\/stream$/

export interface DesktopPreviewIdentity {
  session: string
  triggerId: string
  workspaceRoot?: string
}

const APPLICATION_FORMAT = "reply-id-v1"

export interface DesktopPreviewLease {
  format: typeof APPLICATION_FORMAT
  socket: string
  proof: string
  expiresAt: number
}

type Challenges = readonly [server: string, sender: string]
const NONCE = /^[a-f0-9]{32}$/

function derive(role: 'claimant' | 'desktop' | 'frames', lease: DesktopPreviewLease, identity: DesktopPreviewIdentity, challenges: Challenges): Buffer {
  return createHmac('sha256', lease.proof)
    .update(JSON.stringify([role, lease.format, lease.socket, lease.expiresAt, identity.session, identity.triggerId, identity.workspaceRoot, challenges]))
    .digest()
}

function proofFrame(role: 'claimant' | 'desktop', lease: DesktopPreviewLease, identity: DesktopPreviewIdentity, challenges: Challenges): string {
  return derive(role, lease, identity, challenges).toString('hex') + '\n'
}

function frameNonce(sequence: number): Buffer {
  const nonce = Buffer.alloc(12)
  nonce.writeUInt32BE(sequence, 8)
  return nonce
}

function sealFrame(key: Buffer, sequence: number, text: string): string {
  const cipher = createCipheriv('aes-256-gcm', key, frameNonce(sequence))
  const body = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()])
  return JSON.stringify([sequence, cipher.getAuthTag().toString('base64'), body.toString('base64')]) + '\n'
}

function openFrame(key: Buffer, sequence: number, frame: string): string {
  const value: unknown = JSON.parse(frame)
  if (!Array.isArray(value) || value.length !== 3 || value[0] !== sequence
    || typeof value[1] !== 'string' || typeof value[2] !== 'string') throw new Error('invalid preview frame')
  const decipher = createDecipheriv('aes-256-gcm', key, frameNonce(sequence), { authTagLength: 16 })
  decipher.setAuthTag(Buffer.from(value[1], 'base64'))
  return Buffer.concat([decipher.update(Buffer.from(value[2], 'base64')), decipher.final()]).toString('utf8')
}

function validLease(value: unknown): value is DesktopPreviewLease {
  if (typeof value !== 'object' || value === null) return false
  const lease = value as Partial<DesktopPreviewLease>
  const now = Date.now()
  return lease.format === APPLICATION_FORMAT && typeof lease.socket === 'string' && SOCKET_PATH.test(lease.socket)
    && typeof lease.proof === 'string' && /^[a-f0-9-]{36}$/.test(lease.proof)
    && typeof lease.expiresAt === 'number' && Number.isSafeInteger(lease.expiresAt)
    && lease.expiresAt > now && lease.expiresAt <= now + LIFETIME_MS
}

/** The endpoint holds no conversation data on disk. It accepts at most one claimant. */
export async function receiveResidentPreview(
  identity: DesktopPreviewIdentity,
  signal: AbortSignal,
  onText: (text: string) => void,
): Promise<{ lease: DesktopPreviewLease; authenticatedUntil: () => number | undefined; close: () => void } | undefined> {
  if (!process.getuid || signal.aborted) return
  let dir: string
  try {
    dir = mkdtempSync('/tmp/lofibot-preview-')
  } catch {
    return
  }
  const lease: DesktopPreviewLease = { format: APPLICATION_FORMAT, socket: join(dir, 'stream'), proof: randomUUID(), expiresAt: Date.now() + LIFETIME_MS }
  let peer: Socket | undefined
  const connecting = new Set<Socket>()
  let closed = false
  let finishListen: (() => void) | undefined
  let received = 0
  let sequence = 0
  let active = false
  let authenticatedUntil: number | undefined
  const server = createServer(socket => {
    if (closed || peer || connecting.size >= 8) {
      socket.destroy()
      return
    }
    connecting.add(socket)
    let buffered = ''
    const serverNonce = randomBytes(16).toString('hex')
    let frameKey: Buffer | undefined
    socket.setEncoding('utf8')
    socket.setTimeout(500, () => socket.destroy())
    socket.on('error', () => socket.destroy())
    socket.write(serverNonce + '\n')
    socket.on('close', () => {
      connecting.delete(socket)
      if (!closed && peer === socket && active) onText('')
    })
    socket.on('data', (data: string) => {
      if (closed) return
      buffered += data
      if (peer !== socket) {
        if (peer || buffered.length > 98) {
          socket.destroy()
          return
        }
        if (!buffered.endsWith('\n')) return
        const senderNonce = buffered.slice(0, 32)
        const proof = Buffer.from(buffered.slice(33))
        const challenges: Challenges = [serverNonce, senderNonce]
        const expected = Buffer.from(proofFrame('claimant', lease, identity, challenges))
        if (!NONCE.test(senderNonce) || buffered[32] !== ' ' || proof.length !== expected.length
          || !timingSafeEqual(proof, expected)) {
          socket.destroy()
          return
        }
        frameKey = derive('frames', lease, identity, challenges)
        peer = socket
        connecting.delete(socket)
        for (const other of connecting) other.destroy()
        socket.setTimeout(0)
        clearTimeout(timer)
        authenticatedUntil = Date.now() + RESIDENT_PREVIEW_WAIT_MS
        timer = setTimeout(expire, RESIDENT_PREVIEW_WAIT_MS).unref()
        buffered = ''
        socket.write(proofFrame('desktop', lease, identity, challenges))
        return
      }
      if (Buffer.byteLength(buffered) > MAX_FRAME_BYTES) {
        socket.destroy()
        return
      }
      let newline = buffered.indexOf('\n')
      while (!closed && newline >= 0) {
        const frame = buffered.slice(0, newline)
        buffered = buffered.slice(newline + 1)
        try {
          if (!frameKey) throw new Error('preview handshake incomplete')
          const text = openFrame(frameKey, sequence, frame)
          sequence += 1
          received += Buffer.byteLength(text)
          if (received > MAX_TEXT_BYTES) throw new Error('preview limit')
          active = text !== ''
          onText(text)
        } catch {
          socket.destroy()
          return
        }
        newline = buffered.indexOf('\n')
      }
    })
  })
  const close = (): void => {
    if (closed) return
    closed = true
    signal.removeEventListener('abort', close)
    clearTimeout(timer)
    peer?.destroy()
    for (const socket of connecting) socket.destroy()
    server.close()
    finishListen?.()
    try { rmSync(dir, { recursive: true, force: true }) } catch { /* Expired endpoints cannot be replayed. */ }
  }
  const expire = (): void => {
    try {
      if (active) onText('')
    } finally {
      close()
    }
  }
  let timer = setTimeout(expire, LIFETIME_MS).unref()
  signal.addEventListener('abort', close, { once: true })
  try {
    await new Promise<void>((resolve, reject) => {
      finishListen = resolve
      server.once('error', reject)
      server.listen(lease.socket, () => {
        if (closed) {
          server.close()
          return resolve()
        }
        try {
          chmodSync(lease.socket, 0o600)
          resolve()
        } catch (error) {
          reject(error)
        }
      })
    })
    finishListen = undefined
    server.on('error', close)
    if (closed || signal.aborted) {
      close()
      return
    }
    return { lease, authenticatedUntil: () => authenticatedUntil, close }
  } catch {
    close()
  }
}

function privateSocket(lease: DesktopPreviewLease): boolean {
  const uid = process.getuid?.()
  if (uid === undefined) return false
  try {
    const directory = lstatSync(dirname(lease.socket))
    const socket = lstatSync(lease.socket)
    return directory.isDirectory() && directory.uid === uid && (directory.mode & 0o777) === 0o700
      && socket.isSocket() && socket.uid === uid && (socket.mode & 0o777) === 0o600
  } catch {
    return false
  }
}

export async function sendResidentPreview(
  lease: unknown,
  identity: DesktopPreviewIdentity,
): Promise<{ signal: AbortSignal; write: (text: string) => void; close: () => void } | undefined> {
  if (!validLease(lease) || !privateSocket(lease)) return
  const controller = new AbortController()
  const socket = createConnection(lease.socket)
  let pending = ''
  let reset = false
  let bytes = 0
  let flushTimer: ReturnType<typeof setTimeout> | undefined
  const close = (): void => {
    if (controller.signal.aborted) return
    controller.abort()
    clearTimeout(expiry)
    clearTimeout(flushTimer)
    socket.destroy()
  }
  let expiry = setTimeout(close, Math.max(0, lease.expiresAt - Date.now())).unref()
  socket.on('error', close)
  socket.on('close', close)
  socket.on('end', close)
  const challenges = await new Promise<Challenges | undefined>(resolve => {
    const handshakeDeadline = setTimeout(close, 500).unref()
    let handshake: Challenges | undefined
    let buffered = ''
    const read = (data: Buffer): void => {
      buffered += data.toString('ascii')
      if (buffered.length > 65) return close()
      if (!buffered.endsWith('\n')) return
      if (!handshake) {
        const serverNonce = buffered.slice(0, -1)
        if (!NONCE.test(serverNonce)) return close()
        const senderNonce = randomBytes(16).toString('hex')
        handshake = [serverNonce, senderNonce]
        socket.write(senderNonce + ' ' + proofFrame('claimant', lease, identity, handshake))
        buffered = ''
        return
      }
      const expected = Buffer.from(proofFrame('desktop', lease, identity, handshake))
      const proof = Buffer.from(buffered)
      if (proof.length !== expected.length || !timingSafeEqual(proof, expected)) return close()
      finish(handshake)
    }
    const fail = (): void => finish()
    const finish = (result?: Challenges): void => {
      clearTimeout(handshakeDeadline)
      socket.off('data', read)
      controller.signal.removeEventListener('abort', fail)
      resolve(result)
    }
    socket.on('data', read)
    controller.signal.addEventListener('abort', fail, { once: true })
  })
  if (!challenges || controller.signal.aborted) return
  clearTimeout(expiry)
  expiry = setTimeout(close, RESIDENT_PREVIEW_WAIT_MS).unref()

  const frameKey = derive('frames', lease, identity, challenges)
  let sequence = 0
  const flush = (): void => {
    flushTimer = undefined
    const frames = (reset ? sealFrame(frameKey, sequence++, '') : '')
      + (pending ? sealFrame(frameKey, sequence++, pending) : '')
    pending = ''
    reset = false
    if (frames && !socket.write(frames) && socket.writableLength >= MAX_FRAME_BYTES) close()
  }
  return {
    signal: controller.signal,
    close,
    write(text) {
      if (controller.signal.aborted) return
      bytes += Buffer.byteLength(text)
      if (bytes > MAX_TEXT_BYTES) {
        close()
        return
      }
      if (sequence >= 0xFFFF_FFFE) {
        close()
        return
      }
      if (!text) {
        pending = ''
        reset = true
      } else pending += text
      flushTimer ??= setTimeout(flush, 16).unref()
    },
  }
}
