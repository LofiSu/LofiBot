import { createServer } from 'node:http'
import type { Socket } from 'node:net'
import { timingSafeEqual } from 'node:crypto'
import { ClientOverloadError, MAX_CLIENT_BODY_BYTES, validateClientRequest, type ClientService } from './protocol.ts'

/** Authenticated loopback transport only. It serves no files or profile secrets. */
export async function startClientServer({ service, token, port = 0, maxBufferedBytes = 1_048_576, streamTimeoutMs = 120_000, closeTimeoutMs = 1_000 }: { service: ClientService; token: string; port?: number; maxBufferedBytes?: number; streamTimeoutMs?: number; closeTimeoutMs?: number }): Promise<{ address: string; close(): Promise<void> }> {
  if (Buffer.byteLength(token) < 32 || !/^[\x21-\x7e]+$/.test(token)) throw new Error('A strong bearer token is required.')
  if (![maxBufferedBytes, streamTimeoutMs, closeTimeoutMs].every(value => Number.isSafeInteger(value) && value > 0)) throw new Error('Invalid transport limits.')
  const sockets = new Set<Socket>()
  const expected = Buffer.from('Bearer ' + token)
  let address = ''
  const server = createServer(async (req, res) => {
    // Terminate only the transport. Durable actions keep their identity and run
    // to completion; a reconnect may retry the same UUID for its receipt.
    let acceptingFrames = true
    const lifetime = setTimeout(() => { acceptingFrames = false; res.destroy() }, streamTimeoutMs).unref()
    res.once('close', () => { acceptingFrames = false; clearTimeout(lifetime) })
    res.once('finish', () => clearTimeout(lifetime))
    const writeFrame = (frame: object): void => {
      if (!acceptingFrames || res.destroyed || res.writableEnded) return
      const line = JSON.stringify(frame) + '\n'
      if (Buffer.byteLength(line) + res.writableLength > maxBufferedBytes) {
        acceptingFrames = false
        res.destroy()
        return
      }
      res.write(line)
    }
    const fail = (status: number) => { res.writeHead(status); res.end() }
    if (req.headers.host !== new URL(address).host || (req.headers.origin !== undefined && req.headers.origin !== address && req.headers.origin !== 'dsh-app://app')) { fail(403); return }
    // Browser preflights carry no bearer credentials. They grant only this route,
    // method and header set; the actual POST still requires authentication.
    if (req.method === 'OPTIONS') {
      if (!/^\/v1\/conversations\/[A-Za-z0-9][A-Za-z0-9_-]{0,63}\/requests$/.test(req.url ?? '') || !req.headers.origin || req.headers['access-control-request-method'] !== 'POST'
        || String(req.headers['access-control-request-headers'] ?? '').split(',').some(header => !['authorization', 'content-type'].includes(header.trim().toLowerCase()))) { fail(403); return }
      res.writeHead(204, { 'access-control-allow-origin': req.headers.origin, 'access-control-allow-methods': 'POST', 'access-control-allow-headers': 'authorization,content-type', vary: 'Origin' }); res.end(); return
    }
    const supplied = Buffer.from(req.headers.authorization ?? '')
    if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) { fail(401); return }
    const route = /^\/v1\/conversations\/([A-Za-z0-9][A-Za-z0-9_-]{0,63})\/requests$/.exec(req.url ?? '')
    if (req.method !== 'POST' || !route) { fail(404); return }
    if (Number(req.headers['content-length']) > MAX_CLIENT_BODY_BYTES) { fail(413); return }
    const chunks: Buffer[] = []
    let size = 0
    try {
      for await (const chunk of req) {
        const bytes = Buffer.from(chunk)
        size += bytes.length
        if (size > MAX_CLIENT_BODY_BYTES) { fail(413); return }
        chunks.push(bytes)
      }
      const request = validateClientRequest(route[1], JSON.parse(Buffer.concat(chunks).toString('utf8')))
      res.writeHead(200, { 'content-type': 'application/x-ndjson; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', ...(req.headers.origin ? { 'access-control-allow-origin': req.headers.origin, vary: 'Origin' } : {}) })
      res.flushHeaders()
      try {
        await service.dispatch(route[1], request, writeFrame)
      } catch (error) {
        const overloaded = error instanceof ClientOverloadError
        writeFrame({ version: 1, conversationId: route[1], requestId: request.requestId, type: 'request.error', code: overloaded ? error.code : 'request_failed', message: overloaded ? error.message : 'Client request failed.', ...(overloaded ? { retryable: true } : {}) })
      }
      res.end()
    } catch { if (!res.headersSent) fail(400); else res.end() }
  })
  server.on('connection', socket => { sockets.add(socket); socket.once('close', () => sockets.delete(socket)) })
  server.requestTimeout = 15_000
  server.headersTimeout = 10_000
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', () => { server.removeListener('error', reject); resolve() }) })
  const bound = server.address()
  if (!bound || typeof bound === 'string') throw new Error('Missing loopback address.')
  address = 'http://127.0.0.1:' + bound.port
  let closing: Promise<void> | undefined
  return { address, close: () => closing ??= new Promise<void>((resolve, reject) => {
    const deadline = setTimeout(() => { for (const socket of sockets) socket.destroy() }, closeTimeoutMs).unref()
    server.close(error => { clearTimeout(deadline); if (error) reject(error); else resolve() })
    server.closeIdleConnections()
  }) }
}
