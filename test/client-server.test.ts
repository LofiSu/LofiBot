import { request as httpRequest } from 'node:http'
import { expect, test } from 'vitest'
import { startClientServer } from '../src/client/server.ts'

test('loopback transport authenticates, validates origins/host and bounds JSON bodies', async () => {
  const server = await startClientServer({ token: 'a'.repeat(32), service: { async dispatch(conversationId, _request, emit) { emit({ version: 1, conversationId, requestId: 'one', type: 'ready' }) } } })
  const send = (headers: Record<string, string> = {}, body = JSON.stringify({ version: 1, type: 'history.list', requestId: 'one' }), path = '/v1/conversations/shared/requests') => fetch(server.address + path, { method: 'POST', headers: { authorization: 'Bearer ' + 'a'.repeat(32), ...headers }, body })
  try {
    const preflight = await fetch(server.address + '/v1/conversations/shared/requests', { method: 'OPTIONS', headers: { origin: 'dsh-app://app', 'access-control-request-method': 'POST', 'access-control-request-headers': 'authorization,content-type' } })
    expect(preflight.status).toBe(204)
    for (const origin of ['dsh-app://app', server.address]) {
      const response = await send({ origin })
      expect(response.status).toBe(200)
      expect(response.headers.get('content-type')).toContain('application/x-ndjson')
      expect(await response.text()).toContain('ready')
    }
    expect((await send({ authorization: '' })).status).toBe(401)
    expect((await send({ authorization: 'Bearer wrong' })).status).toBe(401)
    expect((await send({ origin: 'https://evil.example' })).status).toBe(403)
    expect(await new Promise<number | undefined>((resolve, reject) => {
      const req = httpRequest(server.address + '/v1/conversations/shared/requests', { method: 'POST', headers: { host: 'evil.example', authorization: 'Bearer ' + 'a'.repeat(32) } }, res => { res.resume(); resolve(res.statusCode) })
      req.on('error', reject); req.end('{}')
    })).toBe(403)
    expect((await send({}, '{')).status).toBe(400)
    expect((await send({}, 'x'.repeat(300000))).status).toBe(413)
    expect((await send({}, '{}', '/secrets')).status).toBe(404)
    expect((await send({}, JSON.stringify({ version: 2, type: 'oops', requestId: 'one' }))).status).toBe(400)
  } finally { await server.close() }
})
