import http from 'node:http'
import { once } from 'node:events'
import { afterEach, expect, it, vi } from 'vitest'
vi.mock('../src/trace-viewer/view.ts', () => ({ renderTraceViewer: () => '<!doctype html><title>Trace</title>' }))
import { createTraceViewerServer } from '../src/trace-viewer/server.ts'
import { parseTraceViewerArgs } from '../src/trace-viewer/main.ts'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { InMemorySpanExporter } from '@opentelemetry/sdk-trace'
import { createAgentTracing } from '../src/harness/tracing.ts'
const servers: http.Server[]=[]
afterEach(async()=>{for(const server of servers.splice(0)){server.close();await once(server,'close')}})
async function fixture(){const server=createTraceViewerServer({dbPath:'/nonexistent/trace.db'});servers.push(server);server.listen(0,'127.0.0.1');await once(server,'listening');const address=server.address();if(!address||typeof address==='string')throw Error('missing address');return `http://127.0.0.1:${address.port}`}
it('serves local markup with strict headers and useful unavailable data',async()=>{const url=await fixture();const page=await fetch(url);expect(page.status).toBe(200);expect(page.headers.get('content-security-policy')).toContain("connect-src 'self'");expect(page.headers.get('cache-control')).toBe('no-store');expect(await page.text()).toContain('Trace');const missing=await fetch(url+'/api/traces');expect(missing.status).toBe(503);expect((await missing.json()).error).not.toContain('/nonexistent')})
it('rejects writes, cross-origin access, rebinding hosts and arbitrary file paths', async () => {
  const url = await fixture()
  expect((await fetch(url, { method: 'POST' })).status).toBe(405)
  expect((await fetch(url + '/api/traces', { headers: { Origin: 'https://evil.example' } })).status).toBe(403)
  // Undici normalizes Host; use the actual HTTP client to exercise a rebinding header.
  const foreignHost = await new Promise<number | undefined>((resolve, reject) => {
    http.get(url + '/api/traces', { headers: { Host: 'evil.example' } }, response => {
      response.resume(); resolve(response.statusCode)
    }).on('error', reject)
  })
  expect(foreignHost).toBe(403)
  expect((await fetch(url + '/api/traces/not-a-trace')).status).toBe(400)
  expect((await fetch(url + '/etc/passwd')).status).toBe(404)
})
it('parses only an explicit database and valid local port',()=>{expect(parseTraceViewerArgs(['--db','/tmp/traces.db','--port','8900'])).toEqual({dbPath:'/tmp/traces.db',port:8900});expect(()=>parseTraceViewerArgs(['--port','-1'])).toThrow();expect(()=>parseTraceViewerArgs(['--host','0.0.0.0'])).toThrow()})
it('binds beyond loopback only with an explicit second flag', () => {
  expect(() => parseTraceViewerArgs(['--allow-remote'])).toThrow('--allow-remote requires --host')
  expect(parseTraceViewerArgs(['--host', '127.0.0.1'])).not.toHaveProperty('host')
  expect(parseTraceViewerArgs(['--host', '0.0.0.0', '--allow-remote'])).toMatchObject({ host: '0.0.0.0', allowRemote: true })
})
it('accepts a proxy Host only in remote mode and still refuses writes and cross-site reads', async () => {
  const server = createTraceViewerServer({ dbPath: '/nonexistent/trace.db', allowRemote: true })
  servers.push(server); server.listen(0, '127.0.0.1'); await once(server, 'listening')
  const address = server.address(); if (!address || typeof address === 'string') throw Error('missing address')
  const status = (headers: Record<string, string>, method = 'GET') => new Promise<number | undefined>((resolve, reject) => {
    http.request(`http://127.0.0.1:${address.port}/`, { method, headers }, response => { response.resume(); resolve(response.statusCode) }).on('error', reject).end()
  })
  expect(await status({ Host: 'preview.example' })).toBe(200)
  expect(await status({ Host: 'preview.example' }, 'POST')).toBe(405)
  expect(await status({ Host: 'preview.example', 'Sec-Fetch-Site': 'cross-site' })).toBe(403)
})

it('serves original local JSONL without a collector database and preserves a long raw payload', async () => {
  const rawDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lofibot-trace-server-'))
  const tracer = createAgentTracing({ LOFIBOT_TRACE_ENABLED: '1' }, String, new InMemorySpanExporter(), { rawDir })!
  try {
    let id = ''
    const text = 'full input '.repeat(20_000)
    await tracer.run('agent.turn', 'CHAIN', {}, { text }, async () => { id = tracer.carrier()!.traceId; return { text } })
    await tracer.flush()
    const server = createTraceViewerServer({ dbPath: '/nonexistent/trace.db', rawDir })
    servers.push(server)
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const address = server.address()
    if (!address || typeof address === 'string') throw Error('missing address')
    const url = `http://127.0.0.1:${address.port}`
    const list = await fetch(url + '/api/traces')
    expect(list.status).toBe(200)
    expect((await list.json()).traces[0].id).toBe(id)
    const detail = await fetch(url + '/api/traces/' + id)
    expect(detail.status).toBe(200)
    const data = await detail.json()
    expect(data.spans[0].input.text).toBe(text)
    expect(data.spans[0].output.text).toBe(text)
    // Raw rows duplicate input/output, so the detail only counts them and the page fetches them per step.
    expect(data.spans[0].rawRecords).toBeUndefined()
    expect(data.spans[0].rawRecordCount).toBe(2)
    const raw = await (await fetch(`${url}/api/traces/${id}/spans/${data.spans[0].id}/raw`)).json()
    expect(raw.rawRecords.map((record: { phase: string }) => record.phase)).toEqual(['start', 'end'])
    expect(raw.rawRecords[0].input.text).toBe(text)
    expect(raw.rawRecords[1].output.text).toBe(text)
    expect((await fetch(`${url}/api/traces/${id}/spans/${'0'.repeat(16)}/raw`)).status).toBe(404)
    const compressed = await new Promise<{ encoding?: string; size: number }>((resolve, reject) => {
      http.get(`${url}/api/traces/${id}`, { headers: { 'accept-encoding': 'gzip' } }, response => {
        let size = 0; response.on('data', chunk => { size += chunk.length }); response.on('end', () => resolve({ encoding: response.headers['content-encoding'], size }))
      }).on('error', reject)
    })
    expect(compressed.encoding).toBe('gzip')
    expect(compressed.size).toBeLessThan(text.length / 10)
    expect(data.truncated).toBe(false)
    const jsonl = await fetch(url + '/api/traces/' + id + '/jsonl')
    expect(jsonl.status).toBe(200)
    expect(jsonl.headers.get('content-type')).toContain('application/x-ndjson')
    const downloaded = await jsonl.text()
    const rawFile = fs.readdirSync(rawDir).find(name => name.endsWith('.jsonl'))!
    expect(downloaded).toBe(fs.readFileSync(path.join(rawDir, rawFile), 'utf8'))
    const events = downloaded.trim().split('\n').map(line => JSON.parse(line))
    expect(events.map(event => event.phase)).toEqual(['start', 'end'])
    expect(events[0].input.text).toBe(text)
    expect(events[1].output.text).toBe(text)
    expect(events.every(event => event.trace_id === id)).toBe(true)
    expect(parseTraceViewerArgs(['--raw-dir', rawDir]).rawDir).toBe(rawDir)
  } finally {
    await tracer.shutdown()
    fs.rmSync(rawDir, { recursive: true, force: true })
  }
})
