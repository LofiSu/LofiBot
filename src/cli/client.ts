import { runClientBridge } from './client-bridge.ts'
import { runNativeRequest } from './native-client.ts'
import { spawn } from 'node:child_process'
import { closeSync, mkdirSync, openSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { startClientBackend } from '../client/backend.ts'
import { discoverClientProfile, type ClientConnection } from '../client/discovery.ts'

/** The same connector is used by native desktop and plugin server adapters. */
export async function connectClient(home: string, { entryPath = process.argv[1], timeoutMs = 15_000 }: { entryPath?: string; timeoutMs?: number } = {}): Promise<ClientConnection> {
  mkdirSync(home, { recursive: true, mode: 0o700 })
  try { return await discoverClientProfile(home, { timeoutMs: 500 }) } catch (error) {
    if (!['ENOENT', 'ECONNREFUSED'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error
  }
  if (!entryPath || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1) throw new Error('Invalid client launcher.')
  const entry = resolve(entryPath)
  const output = openSync(join(home, 'client-runtime.log'), 'a', 0o600)
  try {
    const child = spawn(process.execPath, [...(entry.endsWith('.ts') ? ['--import', 'tsx'] : []), entry, 'client', '--daemon'], {
      detached: true, stdio: ['ignore', output, output], env: { ...process.env, LOFIBOT_HOME: home },
    })
    child.on('error', () => {})
    child.unref()
  } finally { closeSync(output) }
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    await delay(100)
    try { return await discoverClientProfile(home, { timeoutMs: Math.max(1, Math.min(1_000, deadline - Date.now())) }) }
    catch (error) {
      if (!['ENOENT', 'ECONNREFUSED', 'ECONNRESET'].includes((error as NodeJS.ErrnoException).code ?? '')
        && !/Incomplete|timed out/.test((error as Error).message)) throw error
    }
  }
  throw new Error('The shared client backend did not start. Check client-runtime.log in the selected profile and model configuration.')
}

export async function runClientCommand(home: string, args: string[]): Promise<void> {
  if (args.length === 1 && args[0] === '--profile-home') { console.log(JSON.stringify({ home })); return }
  if (args.length === 1 && args[0] === '--native-request') { await runNativeRequest({ home }); return }
  if (args.length === 1 && args[0] === '--bridge') { await runClientBridge({ home }); return }
  if (args.length === 0 || (args.length === 1 && args[0] === '--connect')) {
    console.log(JSON.stringify(await connectClient(home)))
    return
  }
  if (args.length === 1 && args[0] === '--stop') {
    let connection: ClientConnection
    try { connection = await discoverClientProfile(home) } catch (error) {
      if (['ENOENT', 'ECONNREFUSED'].includes((error as NodeJS.ErrnoException).code ?? '')) return
      throw error
    }
    const response = await fetch(connection.address + '/v1/control/shutdown', {
      method: 'POST', headers: { authorization: 'Bearer ' + connection.token }, signal: AbortSignal.timeout(5_000),
    })
    if (response.status !== 202) throw new Error('The shared client backend did not accept shutdown.')
    return
  }
  if (args.length !== 1 || args[0] !== '--daemon') throw new Error('Usage: lofibot client [--connect|--daemon|--stop]')
  await new Promise<void>((resolve, reject) => {
    let stopping = false
    const shutdown = (signal: NodeJS.Signals) => {
      if (stopping) { console.log(`[serve] second signal=${signal}; force exit`); process.exitCode = 1; process.exit(1) }
      stopping = true
      console.log(`[serve] shutdown signal=${signal}; draining (send again to force exit)`)
      void backend.then(value => value.close()).then(() => { cleanup(); resolve() }, error => { cleanup(); reject(error) })
    }
    const cleanup = () => { process.off('SIGINT', shutdown); process.off('SIGTERM', shutdown) }
    process.on('SIGINT', shutdown)
    process.on('SIGTERM', shutdown)
    // Install signal ownership before startup can publish its ready line. A
    // signal during startup drains the same backend once it finishes opening.
    const backend = startClientBackend({ home })
    void backend.then(value => value.closed).then(() => { console.log('[serve] stopped'); cleanup(); resolve() }, error => { cleanup(); reject(error) })
  })
}
