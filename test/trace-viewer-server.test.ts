import http from 'node:http'
import { once } from 'node:events'
import { afterEach, expect, it, vi } from 'vitest'
vi.mock('../src/trace-viewer/view.ts', () => ({ renderTraceViewer: () => '<!doctype html><title>Trace</title>' }))
import { createTraceViewerServer } from '../src/trace-viewer/server.ts'
import { parseTraceViewerArgs } from '../src/trace-viewer/main.ts'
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
