import { createServer } from 'node:http'
import type { Socket } from 'node:net'
import { timingSafeEqual } from 'node:crypto'
import { ClientOverloadError, MAX_CLIENT_BODY_BYTES, validateClientRequest, type ClientService } from './protocol.ts'

export interface ClientServerOptions {
  service: ClientService
  token: string
  port?: number
  maxBufferedBytes?: number
  streamTimeoutMs?: number
  closeTimeoutMs?: number
  assets?: ReadonlyMap<string, { body: string | Buffer; contentType: string }>
  handleRequest?: (request: Request) => Promise<Response | undefined>
  onShutdown?: () => Promise<void>
}

/** One authenticated loopback transport for the shared UI and business API. */
export async function startClientServer({ service, token, port = 0, maxBufferedBytes = 1_048_576, streamTimeoutMs = 120_000, closeTimeoutMs = 1_000, assets, handleRequest, onShutdown }: ClientServerOptions): Promise<{ address: string; close(): Promise<void> }> {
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
    const asset = req.method === 'GET' ? assets?.get(req.url ?? '/') : undefined
    if (asset) {
      res.writeHead(200, { 'content-type': asset.contentType, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff',
        'referrer-policy': 'no-referrer', 'content-security-policy': "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; connect-src 'self'; media-src blob:; frame-ancestors 'none'; base-uri 'none'" })
      res.end(asset.body)
      return
    }
    // Browser preflights carry no bearer credentials. They grant only this route,
    // method and header set; the actual POST still requires authentication.
    if (req.method === 'OPTIONS') {
      if ((!/^\/v1\/conversations\/[A-Za-z0-9][A-Za-z0-9_-]{0,63}\/requests$/.test(req.url ?? '') && !/^\/api\/(bots|workspace|client-remote|integrations)(?:[/?]|$)/.test(req.url ?? '')) || !req.headers.origin || !['GET', 'POST', 'DELETE'].includes(String(req.headers['access-control-request-method']))
        || String(req.headers['access-control-request-headers'] ?? '').split(',').some(header => !['authorization', 'content-type'].includes(header.trim().toLowerCase()))) { fail(403); return }
      res.writeHead(204, { 'access-control-allow-origin': req.headers.origin, 'access-control-allow-methods': 'GET,POST,DELETE', 'access-control-allow-headers': 'authorization,content-type', vary: 'Origin' }); res.end(); return
    }
    const supplied = Buffer.from(req.headers.authorization ?? '')
    if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) { fail(401); return }
    if (req.url === '/v1/control/shutdown' && req.method === 'POST' && onShutdown) {
      req.resume()
      res.writeHead(202, { 'cache-control': 'no-store' })
      res.end()
      setImmediate(() => { void onShutdown().catch(() => {}) })
      return
    }
    if (handleRequest && /^\/api\/(bots|workspace|client-remote|integrations)(?:[/?]|$)/.test(req.url ?? '') && ['GET', 'POST', 'DELETE'].includes(req.method ?? '')) {
      if (Number(req.headers['content-length']) > MAX_CLIENT_BODY_BYTES) { fail(413); return }
      const body: Buffer[] = []
      let bytes = 0
      try {
        for await (const chunk of req) {
          const part = Buffer.from(chunk)
          bytes += part.length
          if (bytes > MAX_CLIENT_BODY_BYTES) { fail(413); return }
          body.push(part)
        }
        const headers = new Headers()
        for (const [name, value] of Object.entries(req.headers)) if (value !== undefined) headers.set(name, Array.isArray(value) ? value.join(',') : value)
        const response = await handleRequest(new Request(address + req.url, { method: req.method, headers,
          ...(req.method === 'POST' ? { body: Buffer.concat(body).toString('utf8') } : {}) }))
        if (!response) { fail(404); return }
        const text = await response.text()
        if (Buffer.byteLength(text) > maxBufferedBytes) { fail(413); return }
        const responseHeaders: Record<string, string> = { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' }
        response.headers.forEach((value, name) => { if (!['access-control-allow-origin', 'set-cookie', 'location'].includes(name)) responseHeaders[name] = value })
        if (req.headers.origin) { responseHeaders['access-control-allow-origin'] = req.headers.origin; responseHeaders.vary = 'Origin' }
        if (!res.destroyed) { res.writeHead(response.status, responseHeaders); res.end(text) }
      } catch { if (!res.destroyed && !res.headersSent) fail(400) }
      return
    }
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
