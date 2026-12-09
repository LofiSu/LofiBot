import { homedir } from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { Logger } from '../shared/log.ts'
import { createTraceViewerServer, TRACE_VIEWER_HOST, TRACE_VIEWER_PORT } from './server.ts'

export interface TraceViewerArgs { dbPath: string; port: number; rawDir?: string; host?: string; allowRemote?: true }
export function parseTraceViewerArgs(args: string[]): TraceViewerArgs {
  let host: string | undefined
  let allowRemote = false
  let dbPath = path.join(homedir(), '.local/share/lofibot-phoenix/data/phoenix.db')
  let port = TRACE_VIEWER_PORT
  let rawDir: string | undefined
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]
    if (arg === '--db' && args[index + 1]) dbPath = path.resolve(args[++index])
    else if (arg === '--raw-dir' && args[index + 1]) rawDir = path.resolve(args[++index])
    else if (arg === '--host' && args[index + 1]) host = args[++index]
    else if (arg === '--allow-remote') allowRemote = true
    else if (arg === '--port' && args[index + 1]) {
      const raw = args[++index]
      if (!/^\d+$/.test(raw) || !Number.isInteger(Number(raw)) || Number(raw) < 1 || Number(raw) > 65535) throw new Error('--port must be between 1 and 65535')
      port = Number(raw)
    } else throw new Error('Usage: pnpm trace:ui [--db /absolute/path/phoenix.db] [--raw-dir /absolute/path/traces] [--port 8768] [--host 0.0.0.0 --allow-remote]')
  }
  // Binding beyond loopback exposes private, unredacted traces; require an explicit second flag.
  if (host !== undefined && host !== TRACE_VIEWER_HOST && !allowRemote) throw new Error('--host other than 127.0.0.1 requires --allow-remote; only use it behind an authenticated proxy')
  if (allowRemote && host === undefined) throw new Error('--allow-remote requires --host')
  return { dbPath, port, ...(rawDir ? { rawDir } : {}), ...(host && host !== TRACE_VIEWER_HOST ? { host } : {}), ...(allowRemote ? { allowRemote: true as const } : {}) }
}

if (import.meta.url === pathToFileURL(path.resolve(process.argv[1] ?? '')).href) {
  try {
    const options = parseTraceViewerArgs(process.argv.slice(2))
    const rawDir = options.rawDir ?? process.env.LOFIBOT_TRACE_RAW_DIR ?? path.join(process.env.LOFIBOT_HOME ?? path.join(process.cwd(), '.lofibot'), 'traces')
    const server = createTraceViewerServer({ ...options, rawDir })
    server.on('error', () => { process.stderr.write('Trace viewer could not start. Check whether its local port is available.\n'); process.exitCode = 1 })
    const host = options.host ?? TRACE_VIEWER_HOST
    server.listen(options.port, host, () => new Logger().info(`LofiBot Trace: http://${host}:${options.port}${options.allowRemote ? ' (remote access allowed)' : ''}`))
    const close = () => server.close(() => { process.exitCode = 0 })
    process.once('SIGINT', close); process.once('SIGTERM', close)
  } catch (error) { process.stderr.write((error instanceof Error ? error.message : 'Trace viewer could not start') + '\n'); process.exitCode = 1 }
}
