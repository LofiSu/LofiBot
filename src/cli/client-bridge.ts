import type { Readable, Writable } from 'node:stream'
import { validateClientConnection, type ClientConnection } from '../client/discovery.ts'
import { MAX_REMOTE_REQUEST_BYTES, MAX_REMOTE_RESPONSE_BYTES, readRemoteBody, validateRemoteReply, validateRemoteRequest, type RemoteReply } from '../client/remote.ts'

async function connectExisting(home: string): Promise<ClientConnection> {
  const url = new URL('./client' + (import.meta.url.endsWith('.ts') ? '.ts' : '.js'), import.meta.url)
  const module = await import(url.href) as { connectClient(home: string): Promise<ClientConnection> }
  return module.connectClient(home)
}
/** SSH capability bridge only. Home comes from the standard CLI resolver; no
 * profile paths or credentials are accepted in protocol frames. The existing
 * connector attaches the shared OS-owned backend. Exactly one bounded command
 * is relayed, then the bridge exits; remote Runtime lifetime is independent.
 */
export async function runClientBridge({ home, connect = connectExisting, input = process.stdin, output = process.stdout, timeoutMs = 120_000 }: { home: string; connect?: (home: string) => Promise<ClientConnection>; input?: Readable; output?: Writable; timeoutMs?: number }): Promise<void> {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 600_000) throw new Error('Invalid bridge lifetime.')
  const lifetime = new AbortController()
  const timer = setTimeout(() => { lifetime.abort(); input.destroy(new Error('Bridge lifetime exceeded.')); output.destroy() }, timeoutMs)
  const bounded = <T>(work: Promise<T>): Promise<T> => new Promise((resolve, reject) => {
    const abort = () => { lifetime.signal.removeEventListener('abort', abort); reject(new Error('Bridge lifetime exceeded.')) }
    lifetime.signal.addEventListener('abort', abort, { once: true })
    work.then(value => { lifetime.signal.removeEventListener('abort', abort); resolve(value) }, error => { lifetime.signal.removeEventListener('abort', abort); reject(error) })
    if (lifetime.signal.aborted) abort()
  })
  let reply: RemoteReply = { version: 1, type: 'error', code: 'unavailable' }
  try {
    const chunks: Buffer[] = []; let size = 0
    for await (const chunk of input) { const bytes = Buffer.from(chunk as Uint8Array); size += bytes.length; if (size > MAX_REMOTE_REQUEST_BYTES) throw new Error('Bridge frame too large.'); chunks.push(bytes) }
    const lines = Buffer.concat(chunks).toString('utf8').trim().split('\n')
    if (lines.length !== 1) throw new Error('Expected one bridge command.')
    const frame = validateRemoteRequest(JSON.parse(lines[0]))
    const connection = validateClientConnection(await bounded(connect(home)))
    const response = await fetch(connection.address + '/api/client-remote', { method: 'POST', headers: { authorization: 'Bearer ' + connection.token, 'content-type': 'application/json' }, body: JSON.stringify(frame), signal: lifetime.signal })
    // Never forward HTTP errors, discovery values, stderr or exception messages.
    const projected = validateRemoteReply(await readRemoteBody(response.body, MAX_REMOTE_RESPONSE_BYTES))
    const redacted: unknown = JSON.parse(JSON.stringify(projected), (_key, value: unknown) => typeof value === 'string' ? value.replaceAll(connection.token, '[redacted]') : value)
    reply = validateRemoteReply(redacted)
  } catch { /* A stable error is the only diagnostic allowed on SSH stdout. */ }
  try { await bounded(new Promise<void>((resolve, reject) => output.write(JSON.stringify(reply) + '\n', error => error ? reject(error) : resolve()))) }
  finally { clearTimeout(timer) }
}
