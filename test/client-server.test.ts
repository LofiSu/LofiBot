import { request as httpRequest } from 'node:http'
import { expect, test } from 'vitest'
import { ClientOverloadError } from '../src/client/protocol.ts'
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

test('bounds stalled dispatch lifetime and shutdown without cancelling the action', async () => {
  let finish!: () => void
  let completed = false
  const action = new Promise<void>(resolve => { finish = resolve })
  const server = await startClientServer({ token: 'a'.repeat(32), streamTimeoutMs: 40, closeTimeoutMs: 40, service: { async dispatch(_id, _request, emit) { emit({ version: 1, conversationId: 'shared', requestId: 'one', type: 'started' }); await action; completed = true } } })
  try {
    const response = await fetch(server.address + '/v1/conversations/shared/requests', { method: 'POST', headers: { authorization: 'Bearer ' + 'a'.repeat(32) }, body: JSON.stringify({ version: 1, type: 'history.list', requestId: 'one' }) })
    await expect(response.text()).rejects.toThrow()
    expect(completed).toBe(false)
    const start = Date.now()
    await server.close()
    expect(Date.now() - start).toBeLessThan(1000)
  } finally { finish(); await server.close() }
  await action
  await new Promise(resolve => setImmediate(resolve))
  expect(completed).toBe(true)
})

test('closes active connections within shutdown grace even with an unfinished dispatch', async () => {
  let finish!: () => void
  const action = new Promise<void>(resolve => { finish = resolve })
  const server = await startClientServer({ token: 'a'.repeat(32), streamTimeoutMs: 5000, closeTimeoutMs: 40, service: { async dispatch(_id, _request, emit) { emit({ version: 1, conversationId: 'shared', requestId: 'one', type: 'started' }); await action } } })
  const response = await fetch(server.address + '/v1/conversations/shared/requests', { method: 'POST', headers: { authorization: 'Bearer ' + 'a'.repeat(32) }, body: JSON.stringify({ version: 1, type: 'history.list', requestId: 'one' }) })
  const body = response.text()
  const rejected = expect(body).rejects.toThrow()
  const start = Date.now()
  await server.close()
  await rejected
  expect(Date.now() - start).toBeLessThan(1000)
  finish()
})

test('drops buffered output from a slow reader and ignores later emits', async () => {
  let emitted = 0
  const server = await startClientServer({ token: 'a'.repeat(32), maxBufferedBytes: 1024, service: { async dispatch(_id, _request, emit) { for (let i = 0; i < 100; i++) { emit({ version: 1, conversationId: 'shared', requestId: 'one', type: 'delta', text: 'x'.repeat(512) }); emitted++ } } } })
  try {
    await new Promise<void>((resolve, reject) => {
      const req = httpRequest(server.address + '/v1/conversations/shared/requests', { method: 'POST', headers: { authorization: 'Bearer ' + 'a'.repeat(32) } }, res => { res.pause(); res.on('close', resolve); res.on('error', resolve) })
      req.on('error', () => resolve()); req.setTimeout(1000, () => { req.destroy(); reject(new Error('output did not terminate')) }); req.end(JSON.stringify({ version: 1, type: 'history.list', requestId: 'one' }))
    })
    expect(emitted).toBe(100)
  } finally { await server.close() }
})

test('rejects an oversized chunked body before dispatch', async () => {
  let dispatched = false
  const server = await startClientServer({ token: 'a'.repeat(32), service: { async dispatch() { dispatched = true } } })
  try {
    expect(await new Promise<number | undefined>((resolve, reject) => {
      const req = httpRequest(server.address + '/v1/conversations/shared/requests', { method: 'POST', headers: { authorization: 'Bearer ' + 'a'.repeat(32), 'transfer-encoding': 'chunked' } }, res => { res.resume(); resolve(res.statusCode) })
      req.on('error', reject); req.write('x'.repeat(150000)); req.end('x'.repeat(150000))
    })).toBe(413)
    expect(dispatched).toBe(false)
  } finally { await server.close() }
})


test('maps admission overload to a stable retryable request error frame', async () => {
  const server = await startClientServer({ token: 'a'.repeat(32), service: { async dispatch() { throw new ClientOverloadError() } } })
  try {
    const response = await fetch(server.address + '/v1/conversations/shared/requests', { method: 'POST', headers: { authorization: 'Bearer ' + 'a'.repeat(32) }, body: JSON.stringify({ version: 1, type: 'history.list', requestId: 'one' }) })
    expect(response.status).toBe(200)
    expect(JSON.parse(await response.text())).toMatchObject({ version: 1, conversationId: 'shared', requestId: 'one', type: 'request.error', code: 'client_overloaded', retryable: true })
  } finally { await server.close() }
})
