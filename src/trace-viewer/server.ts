import http from 'node:http'
import { gzipSync } from 'node:zlib'
import { TraceReader, traceJsonl } from './reader.ts'
import { LocalTraceReader } from './local-reader.ts'
import { renderTraceViewer } from './view.ts'

export const TRACE_VIEWER_HOST = '127.0.0.1'
export const TRACE_VIEWER_PORT = 8768
export interface TraceViewerServerOptions { dbPath: string; rawDir?: string; render?: () => string; allowRemote?: boolean }
const HEADERS = {
  'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer',
  'content-security-policy': "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
}

/** Only serves viewer markup and read-only JSON, never local files or Agent actions. */
export function createTraceViewerServer(options: TraceViewerServerOptions): http.Server {
  const reader = new TraceReader(options.dbPath)
  const local = options.rawDir ? new LocalTraceReader(options.rawDir) : undefined
  const collected = <T>(read: () => T, fallback: T): T => {
    try { return read() } catch (error) { if (!local) throw error; return fallback }
  }
  return http.createServer((req, res) => {
    for (const [name, value] of Object.entries(HEADERS)) res.setHeader(name, value)
    const gzip = /\bgzip\b/.test(String(req.headers['accept-encoding'] ?? ''))
    const send = (code: number, type: string, body: string, extra: Record<string, string> = {}) => {
      // Model inputs repeat heavily; compressing keeps multi-MB traces usable through a remote preview proxy.
      if (gzip && body.length > 4096) { res.writeHead(code, { 'content-type': type, 'content-encoding': 'gzip', vary: 'accept-encoding', ...extra }); res.end(gzipSync(body)); return }
      res.writeHead(code, { 'content-type': type, ...extra }); res.end(body)
    }
    const json = (code: number, value: unknown) => send(code, 'application/json; charset=utf-8', JSON.stringify(value))
    const host = req.headers.host ?? ''
    const address = req.socket.localAddress
    const expectedPort = req.socket.localPort
    if (!options.allowRemote && (!['127.0.0.1', '::ffff:127.0.0.1', '::1'].includes(address ?? '')
      || !new Set([`127.0.0.1:${expectedPort}`, `localhost:${expectedPort}`, `[::1]:${expectedPort}`]).has(host))) {
      json(403, { error: '仅允许本机访问。' }); return
    }
    // Behind an authenticated proxy the Host/Origin are the proxy's; still refuse cross-site reads.
    if (!options.allowRemote && req.headers.origin && req.headers.origin !== `http://${host}` || req.headers['sec-fetch-site'] === 'cross-site') {
      json(403, { error: '拒绝跨站请求。' }); return
    }
    if (req.method !== 'GET') { res.setHeader('allow', 'GET'); json(405, { error: '只读接口，仅支持 GET。' }); return }
    let pathname: string
    try { pathname = new URL(req.url ?? '/', `http://${host}`).pathname } catch { json(400, { error: '无效地址。' }); return }
    if (pathname === '/') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); res.end((options.render ?? renderTraceViewer)()); return
    }
    try {
      if (pathname === '/api/traces') {
        const original = local?.list()
        const exported = collected(() => reader.list(), { traces: [], projects: [] })
        const ids = new Set(original?.traces.map(trace => trace.id))
        const traces = [...original?.traces ?? [], ...exported.traces.filter(trace => !ids.has(trace.id))]
          .sort((a, b) => b.startedAt.localeCompare(a.startedAt)).slice(0, 100)
        json(200, { traces, projects: [...new Set(traces.map(trace => trace.project))] }); return
      }
      if (pathname.startsWith('/api/traces/')) {
        const route = pathname.slice('/api/traces/'.length)
        const raw = /^([a-f0-9]{32})\/spans\/([a-f0-9]{16})\/raw$/i.exec(route)
        if (raw) {
          const span = (local?.detail(raw[1]!) ?? collected(() => reader.detail(raw[1]!), undefined))?.spans.find(item => item.id === raw[2]!.toLowerCase())
          json(span ? 200 : 404, span ? { rawRecords: span.rawRecords ?? null } : { error: '未找到这一步。' }); return
        }
        const download = route.endsWith('/jsonl')
        const id = download ? route.slice(0, -'/jsonl'.length) : route
        if (!/^[a-f0-9]{32}$/i.test(id)) { json(400, { error: '无效 Trace ID。' }); return }
        const detail = local?.detail(id) ?? collected(() => reader.detail(id), undefined)
        if (detail && download) {
          send(200, 'application/x-ndjson; charset=utf-8', local?.rawJsonl(id) ?? traceJsonl(detail), {
            'content-disposition': `attachment; filename="${id.toLowerCase()}.jsonl"`, 'x-trace-incomplete': String(detail.truncated) }); return
        }
        // Raw start/end rows duplicate input/output; the page fetches them per step on demand.
        json(detail ? 200 : 404, detail ? { ...detail, spans: detail.spans.map(({ rawRecords, ...span }) => ({ ...span, rawRecordCount: rawRecords?.length ?? 0 })) } : { error: '未找到这次执行。' }); return
      }
      json(404, { error: '未找到此页面。' })
    } catch {
      json(503, { error: 'Trace 数据暂不可用。请确认所选数据库存在且是受支持的 Phoenix 数据库。' })
    }
  })
}
