import { createServer } from 'node:http'
import { timingSafeEqual } from 'node:crypto'
import { MAX_CLIENT_BODY_BYTES, validateClientRequest, type ClientService } from './protocol.ts'

/** Authenticated loopback transport only. It serves no files or profile secrets. */
export async function startClientServer({ service, token, port = 0 }: { service: ClientService; token: string; port?: number }): Promise<{ address: string; close(): Promise<void> }> {
  if (Buffer.byteLength(token) < 32 || !/^[\x21-\x7e]+$/.test(token)) throw new Error('A strong bearer token is required.')
  const expected = Buffer.from('Bearer ' + token)
  let address = ''
  const server = createServer(async (req, res) => {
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
      try {
        await service.dispatch(route[1], request, frame => { if (!res.destroyed) res.write(JSON.stringify(frame) + '\n') })
      } catch { if (!res.destroyed) res.write(JSON.stringify({ version: 1, conversationId: route[1], requestId: request.requestId, type: 'request.error', code: 'request_failed', message: 'Client request failed.' }) + '\n') }
      res.end()
    } catch { if (!res.headersSent) fail(400); else res.end() }
  })
  server.requestTimeout = 15_000
  server.headersTimeout = 10_000
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', () => { server.removeListener('error', reject); resolve() }) })
  const bound = server.address()
  if (!bound || typeof bound === 'string') throw new Error('Missing loopback address.')
  address = 'http://127.0.0.1:' + bound.port
  return { address, close: () => new Promise<void>((resolve, reject) => { server.close(error => error ? reject(error) : resolve()); server.closeIdleConnections() }) }
}
