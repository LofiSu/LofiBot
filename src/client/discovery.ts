import { createServer, createConnection, type Socket } from 'node:net'
import { chmodSync, lstatSync, mkdirSync, realpathSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'

export interface ClientConnection { version: 1; address: string; token: string }

/** The socket is only an OS-owned discovery lease, never a business store. */
export function clientDiscoveryPath(home: string): string {
  const file = join(realpathSync(home), '.client.sock')
  if (Buffer.byteLength(file) > 100) throw new Error('Client profile path is too long for a private Unix socket.')
  return file
}

export function validateClientConnection(value: unknown): ClientConnection {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid client discovery response.')
  const item = value as Record<string, unknown>
  if (item.version !== 1 || typeof item.address !== 'string' || typeof item.token !== 'string'
    || item.token.length < 32 || item.token.length > 256 || !/^[\x21-\x7e]+$/.test(item.token)) throw new Error('Invalid client discovery response.')
  const url = new URL(item.address)
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port || url.origin !== item.address
    || url.username || url.password || url.pathname !== '/' || url.search || url.hash) throw new Error('Invalid client discovery address.')
  return { version: 1, address: item.address, token: item.token }
}

export async function discoverClientProfile(home: string, { timeoutMs = 5_000 }: { timeoutMs?: number } = {}): Promise<ClientConnection> {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) throw new Error('Invalid discovery timeout.')
  const socketPath = clientDiscoveryPath(home)
  return new Promise((resolve, reject) => {
    const socket = createConnection(socketPath)
    let received = ''
    let settled = false
    const done = (error?: Error, value?: ClientConnection) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      socket.destroy()
      if (error) reject(error)
      else resolve(value!)
    }
    const timer = setTimeout(() => done(new Error('Client discovery timed out.')), timeoutMs)
    socket.on('error', error => done(error))
    socket.on('end', () => done(new Error('Incomplete client discovery response.')))
    socket.setEncoding('utf8')
    socket.on('data', chunk => {
      received += chunk
      if (Buffer.byteLength(received) > 4_096) { done(new Error('Client discovery response too large.')); return }
      const end = received.indexOf('\n')
      if (end < 0) return
      try { done(undefined, validateClientConnection(JSON.parse(received.slice(0, end)))) }
      catch { done(new Error('Invalid client discovery response.')) }
    })
  })
}

/** Bind before constructing Runtime. Kernel socket ownership prevents duplicate
 * backends. A stale pathname is removed only after ECONNREFUSED and identity
 * verification; timeouts and startup handshakes never permit stealing a lease.
 */
export async function claimClientProfile(home: string, describe: () => Promise<ClientConnection>): Promise<{ close(): Promise<void> }> {
  mkdirSync(home, { recursive: true, mode: 0o700 })
  const canonicalHome = realpathSync(home)
  const metadata = lstatSync(canonicalHome)
  if (!metadata.isDirectory() || (process.getuid && metadata.uid !== process.getuid())) throw new Error('Client profile must be owned by the current user.')
  chmodSync(canonicalHome, 0o700)
  const socketPath = clientDiscoveryPath(canonicalHome)
  const sockets = new Set<Socket>()
  const server = createServer(socket => {
    if (sockets.size >= 16) { socket.destroy(); return }
    sockets.add(socket)
    socket.setTimeout(5_000, () => socket.destroy())
    socket.on('error', () => {})
    socket.once('close', () => sockets.delete(socket))
    void describe().then(value => {
      if (!socket.destroyed) socket.end(JSON.stringify(validateClientConnection(value)) + '\n')
    }).catch(() => socket.destroy())
  })
  const bind = () => new Promise<void>((resolve, reject) => {
    const failed = (error: Error) => { server.off('listening', listening); reject(error) }
    const listening = () => { server.off('error', failed); resolve() }
    server.once('error', failed)
    server.once('listening', listening)
    server.listen(socketPath)
  })
  try { await bind() } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw error
    const before = lstatSync(socketPath)
    if (!before.isSocket() || (process.getuid && before.uid !== process.getuid())) throw error
    try { await discoverClientProfile(canonicalHome, { timeoutMs: 500 }); throw error }
    catch (probe) {
      if (!['ECONNREFUSED', 'ENOENT'].includes((probe as NodeJS.ErrnoException).code ?? '')) throw error
    }
    const after = lstatSync(socketPath)
    if (!after.isSocket() || before.dev !== after.dev || before.ino !== after.ino) throw error
    unlinkSync(socketPath)
    await bind()
  }
  chmodSync(socketPath, 0o600)
  // Once bound, operational errors are consumed by the owner rather than
  // becoming an unhandled event that could leave cleanup unobserved.
  server.on('error', () => {})
  let closing: Promise<void> | undefined
  return { close: () => closing ??= new Promise((resolve, reject) => {
    for (const socket of sockets) socket.destroy()
    server.close(error => error ? reject(error) : resolve())
  }) }
}
