import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process'
import { createHash } from 'node:crypto'
import { ENV_ALLOWLIST } from '../env/sanitize.ts'
import type { Store } from '../store/sqlite.ts'
import type { createClientRoutes, ClientRouteOptions, ClientCancelOutcome } from './routes.ts'
import { remoteTurnReceiptId, type ClientBotRegistry } from './registry.ts'
export { remoteTurnReceiptId } from './registry.ts'

export const MAX_REMOTE_REQUEST_BYTES = 131_072
export const MAX_REMOTE_RESPONSE_BYTES = 1_048_576
interface RemoteIdentity { clientId: string; botId: string; turnId: string; engine: string }
export type RemoteRequest = { version: 1; type: 'hello' } | { version: 1; type: 'inventory' }
  | ({ version: 1; type: 'status' | 'cancel' } & RemoteIdentity)
  | ({ version: 1; type: 'run'; name: string; purpose: string; prompt: string; history: Array<{ prompt: string; reply?: string | null; status: string }> } & RemoteIdentity)
export type RemoteReply = { version: 1; type: 'inventory'; engines: string[] }
  | { version: 1; type: 'turn'; turn: { id: string; status: 'running' | 'completed' | 'failed' | 'interrupted'; reply?: string | null; truncated?: boolean } | null; cancellation?: ClientCancelOutcome }
  | { version: 1; type: 'error'; code: 'invalid_request' | 'unavailable' | 'not_found' | 'conflict' | 'overloaded' }
export interface RemoteTransport { request(alias: string, frame: RemoteRequest): Promise<RemoteReply>; close(): Promise<void> }
const id = (value: unknown): value is string => typeof value === 'string' && /^(?:[A-Za-z0-9][A-Za-z0-9._-]{0,127}|legacy:[a-f0-9]{64})$/.test(value)
const engineId = (value: unknown): value is string => typeof value === 'string' && /^[a-z][a-z0-9_-]{0,31}$/.test(value)
function fields(value: Record<string, unknown>, keys: string[]) { if (Object.keys(value).some(key => !keys.includes(key))) throw new Error('Unknown remote protocol field.') }
function object(value: unknown): Record<string, unknown> { if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Expected a protocol object.'); return value as Record<string, unknown> }
function text(value: unknown, max: number): value is string { return typeof value === 'string' && value.trim().length > 0 && value.length <= max }
export function validateRemoteRequest(value: unknown): RemoteRequest {
  const frame = object(value)
  if (frame.version !== 1) throw new Error('Unsupported remote protocol.')
  if (frame.type === 'hello' || frame.type === 'inventory') { fields(frame, ['version', 'type']); return frame as RemoteRequest }
  if (!['run', 'status', 'cancel'].includes(String(frame.type)) || typeof frame.clientId !== 'string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(frame.clientId) || !id(frame.botId) || typeof frame.turnId !== 'string' || !/^[A-Za-z0-9-]{1,80}$/.test(frame.turnId) || !engineId(frame.engine)) throw new Error('Invalid remote execution identity.')
  const base = ['version', 'type', 'clientId', 'botId', 'turnId', 'engine']
  if (frame.type === 'run') {
    fields(frame, [...base, 'name', 'purpose', 'prompt', 'history'])
    if (!text(frame.name, 80) || !text(frame.purpose, 1000) || !text(frame.prompt, 6000) || !Array.isArray(frame.history) || frame.history.length > 10) throw new Error('Invalid remote context.')
    for (const entry of frame.history) { const row = object(entry); fields(row, ['prompt', 'reply', 'status']); if (!text(row.prompt, 2000) || row.status !== 'completed' || (row.reply != null && (typeof row.reply !== 'string' || row.reply.length > 2000))) throw new Error('Invalid remote history.') }
  } else fields(frame, base)
  if (Buffer.byteLength(JSON.stringify(frame)) > MAX_REMOTE_REQUEST_BYTES) throw new Error('Remote request too large.')
  return frame as RemoteRequest
}
/** Project only protocol fields. Backend credentials and diagnostic payloads are
 * never copied to SSH stdout, even if an upstream response contains extras. */
export function validateRemoteReply(value: unknown): RemoteReply {
  const frame = object(value)
  if (frame.version !== 1) throw new Error('Unsupported remote response.')
  if (frame.type === 'inventory') {
    if (!Array.isArray(frame.engines) || frame.engines.length > 17 || frame.engines.some(engine => !engineId(engine)) || new Set(frame.engines).size !== frame.engines.length) throw new Error('Invalid remote inventory.')
    return { version: 1, type: 'inventory', engines: [...frame.engines] as string[] }
  }
  if (frame.type === 'error' && ['invalid_request', 'unavailable', 'not_found', 'conflict', 'overloaded'].includes(String(frame.code))) return { version: 1, type: 'error', code: frame.code as Extract<RemoteReply, { type: 'error' }>['code'] }
  if (frame.type !== 'turn') throw new Error('Invalid remote response.')
  let turn: Extract<RemoteReply, { type: 'turn' }>['turn'] = null
  if (frame.turn !== null) {
    const row = object(frame.turn)
    if (!id(row.id) || !['running', 'completed', 'failed', 'interrupted'].includes(String(row.status)) || (row.reply != null && (typeof row.reply !== 'string' || Buffer.byteLength(row.reply) > 131_072)) || (row.truncated !== undefined && typeof row.truncated !== 'boolean')) throw new Error('Invalid remote turn.')
    turn = { id: row.id, status: row.status as NonNullable<typeof turn>['status'], ...(row.reply !== undefined ? { reply: row.reply as string | null } : {}), ...(row.truncated ? { truncated: true } : {}) }
  }
  let cancellation: ClientCancelOutcome | undefined
  if (frame.cancellation !== undefined) {
    const outcome = object(frame.cancellation)
    if (['cancelledBeforeAdmission', 'uncertainEffects', 'alreadyFinished'].some(key => typeof outcome[key] !== 'boolean')) throw new Error('Invalid cancellation acknowledgement.')
    cancellation = { cancelledBeforeAdmission: outcome.cancelledBeforeAdmission as boolean, uncertainEffects: outcome.uncertainEffects as boolean, alreadyFinished: outcome.alreadyFinished as boolean }
  }
  return { version: 1, type: 'turn', turn, ...(cancellation ? { cancellation } : {}) }
}
export async function readRemoteBody(body: ReadableStream<Uint8Array> | null, max: number): Promise<unknown> {
  if (!body) throw new Error('Missing protocol body.')
  const reader = body.getReader(); const chunks: Uint8Array[] = []; let size = 0
  try {
    for (;;) { const { done, value } = await reader.read(); if (done) break; size += value.byteLength; if (size > max) { void reader.cancel().catch(() => {}); throw new Error('Protocol body too large.') }; chunks.push(value) }
    return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown
  } finally { reader.releaseLock() }
}
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')

/** Owner-authenticated capability endpoint, mounted by the SAME backend. Store
 * bindings and turn receipts survive SSH/bridge restarts. The backend injects
 * its sole turn controller so UI and SSH cancel the same active execution. */
export function createRemoteRoutes({ store, registry, executors, controller }: { store: Store; registry: ClientBotRegistry; controller: ReturnType<typeof createClientRoutes>; executors: Pick<ClientRouteOptions, 'inventory' | 'runTurn' | 'adapters'> }): (request: Request) => Promise<Response | undefined> {
  if (typeof controller !== 'function') throw new Error('A shared Bot turn controller is required.')
  let runningRequests = 0
  const stagedBots = new Set<string>()
  const inventory = () => (typeof executors.inventory === 'function' ? executors.inventory() : executors.inventory ?? []).find(device => device.id === 'local' && device.status === 'ready')?.engines ?? []
  const json = (value: RemoteReply, status = 200) => Response.json(value, { status, headers: { 'cache-control': 'no-store' } })
  return async request => {
    if (new URL(request.url).pathname !== '/api/client-remote') return undefined
    if (request.method !== 'POST') return json({ version: 1, type: 'error', code: 'invalid_request' }, 405)
    let frame: RemoteRequest
    try { frame = validateRemoteRequest(await readRemoteBody(request.body, MAX_REMOTE_REQUEST_BYTES)) } catch { return json({ version: 1, type: 'error', code: 'invalid_request' }, 400) }
    if (frame.type === 'hello' || frame.type === 'inventory') return json({ version: 1, type: 'inventory', engines: inventory() })
    const bindingId = digest([frame.clientId, frame.botId])
    const turnId = remoteTurnReceiptId(frame.clientId, frame.botId, frame.turnId)
    let counted = false
    let stagedBot: string | undefined
    try {
      let binding = store.getDoc<{ version: 1; clientId: string; botId: string; engine: string; remoteBotId: string }>('client_remote_binding_v1', bindingId)
      if (!binding && frame.type !== 'run') return json({ version: 1, type: 'error', code: 'not_found' }, 404)
      if (binding && (binding.clientId !== frame.clientId || binding.botId !== frame.botId)) return json({ version: 1, type: 'error', code: 'conflict' }, 409)
      const reference = store.getDoc<{ engine: string; remoteBotId: string }>('client_remote_turn_binding_v1', turnId)
      if (reference && (reference.engine !== frame.engine || reference.remoteBotId !== binding?.remoteBotId)) return json({ version: 1, type: 'error', code: 'conflict' }, 409)
      const previous = binding && registry.findTurn(binding.remoteBotId, turnId)
      if (previous && (frame.type !== 'cancel' || previous.status !== 'running')) {
        if (frame.type === 'run' && previous.prompt !== frame.prompt.trim()) return json({ version: 1, type: 'error', code: 'conflict' }, 409)
        const truncated = typeof previous.reply === 'string' && Buffer.byteLength(previous.reply) > 131_072
        const reply = truncated ? new TextDecoder().decode(Buffer.from(previous.reply!).subarray(0, 131_072), { stream: true }) : previous.reply ?? null
        return json(validateRemoteReply({ version: 1, type: 'turn', turn: { id: previous.id, status: previous.status, reply, ...(truncated ? { truncated: true } : {}) }, ...(frame.type === 'cancel' ? { cancellation: { cancelledBeforeAdmission: false, uncertainEffects: false, alreadyFinished: true } } : {}) }))
      }
      if (frame.type === 'run') {
        if (runningRequests >= 16) return json({ version: 1, type: 'error', code: 'overloaded' }, 429)
        runningRequests++; counted = true
      }
      if (frame.type === 'run' && !inventory().includes(frame.engine)) return json({ version: 1, type: 'error', code: 'unavailable' }, 503)
      if (!binding && frame.type === 'run') binding = store.atomic(() => {
        const prior = store.getDoc<NonNullable<typeof binding>>('client_remote_binding_v1', bindingId)
        if (prior) return prior
        const profile = registry.create({ name: frame.name.slice(0, 54) + ' · SSH ' + bindingId.slice(0, 16), purpose: frame.purpose, device: 'local', engine: frame.engine })
        const saved = { version: 1 as const, clientId: frame.clientId, botId: frame.botId, engine: frame.engine, remoteBotId: profile.id }
        store.putDoc('client_remote_binding_v1', bindingId, saved); return saved
      }, 'immediate')
      if (!binding) return json({ version: 1, type: 'error', code: 'not_found' }, 404)
      let bot = registry.getProfile(binding.remoteBotId)
      if (!bot || bot.device !== 'local' || !bot.executionEnabled || bot.validation !== 'validated' || bot.toolScope !== 'default') return json({ version: 1, type: 'error', code: 'unavailable' }, 503)
      if (frame.type === 'run') {
        // Controller body parsing is asynchronous. Hold a bounded per-Bot stage
        // lease so another request cannot switch its engine before beginTurn.
        if (stagedBots.has(bot.id)) return json({ version: 1, type: 'error', code: 'conflict' }, 409)
        stagedBot = bot.id; stagedBots.add(bot.id)
      }
      if (bot.engine !== frame.engine) {
        if (frame.type !== 'run') return json({ version: 1, type: 'error', code: 'conflict' }, 409)
        const updated = store.atomic(() => {
          const updated = registry.updateProfile(bot!.id, { engine: frame.engine })
          if (updated) store.putDoc('client_remote_binding_v1', bindingId, { ...binding, engine: frame.engine })
          return updated
        }, 'immediate')
        if (!updated) return json({ version: 1, type: 'error', code: 'conflict' }, 409)
        bot = updated
      }
      const boundBotId = bot.id
      if (frame.type === 'run') {
        if (registry.history(bot.id).some(turn => turn.status === 'running')) return json({ version: 1, type: 'error', code: 'conflict' }, 409)
        bot = registry.updateProfile(bot.id, { name: frame.name.slice(0, 54) + ' · SSH ' + bindingId.slice(0, 16), purpose: frame.purpose }) ?? bot
        store.putDoc('client_remote_turn_binding_v1', turnId, { engine: frame.engine, remoteBotId: bot.id })
        // Import bounded reference context as completed data, never executable
        // events. Exact source turn receipts remain the sole execution identity.
        store.atomic(() => {
          let order = store.listDocs<{ order?: number }>('client_bot_turn_v1').reduce((max, row) => Math.max(max, row.order ?? 0), -1) + 1
          const existing = registry.history(boundBotId)
          for (const row of frame.history) {
            if (existing.some(turn => turn.prompt === row.prompt && turn.reply === row.reply)) continue
            const id = 'remote-history-' + digest([frame.clientId, frame.botId, row.prompt, row.reply])
            if (store.getDoc('client_bot_turn_v1', id)) continue
            store.putDoc('client_bot_turn_v1', id, { id, version: 1, order: order++, botId: boundBotId, prompt: row.prompt, reply: row.reply ?? null, status: 'completed', createdAt: null, finishedAt: null })
          }
        }, 'immediate')
      }
      const path = '/api/bots/' + encodeURIComponent(bot.id) + '/turns'
      let response: Response | undefined
      if (frame.type === 'run') response = await controller(new Request('http://127.0.0.1' + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: turnId, prompt: frame.prompt }) }))
      else if (frame.type === 'cancel') response = await controller(new Request('http://127.0.0.1' + path + '/' + turnId + '/cancel', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }))
      if (response && !response.ok) return json({ version: 1, type: 'error', code: response.status === 429 ? 'overloaded' : response.status === 404 ? 'not_found' : response.status === 409 ? 'conflict' : 'unavailable' }, response.status)
      const turn = registry.findTurn(bot.id, turnId)
      const text = turn?.reply ?? null
      const truncated = typeof text === 'string' && Buffer.byteLength(text) > 131_072
      const reply = truncated ? new TextDecoder().decode(Buffer.from(text!).subarray(0, 131_072), { stream: true }) : text
      const cancellation = frame.type === 'cancel' && response ? await response.json() as ClientCancelOutcome : undefined
      return json(validateRemoteReply({ version: 1, type: 'turn', turn: turn ? { id: turn.id, status: turn.status, reply, ...(truncated ? { truncated: true } : {}) } : null, ...(cancellation ? { cancellation } : {}) }))
    } catch { return json({ version: 1, type: 'error', code: 'unavailable' }, 503) }
    finally { if (counted) runningRequests--; if (stagedBot) stagedBots.delete(stagedBot) }
  }
}

/** One command/one NDJSON response per SSH connection. Prompts never enter argv;
 * strict host-key checks and noninteractive auth are mandatory. Killing SSH is
 * only transport cleanup, NEVER acknowledgement of remote action cancellation. */
export function createSshTransport({ spawnProcess = spawn, env = process.env, timeoutMs = 120_000, maxConcurrent = 6 }: { spawnProcess?: (command: string, args: readonly string[], options: SpawnOptions) => ChildProcess; env?: NodeJS.ProcessEnv; timeoutMs?: number; maxConcurrent?: number } = {}): RemoteTransport {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || !Number.isSafeInteger(maxConcurrent) || maxConcurrent < 2 || maxConcurrent > 32) throw new Error('Invalid SSH transport limits.')
  const active = new Map<ChildProcess, () => void>(); const owned = new Set<ChildProcess>(); let running = 0; let closed = false; let closing: Promise<void> | undefined
  const cleanEnv: NodeJS.ProcessEnv = {}; for (const name of [...ENV_ALLOWLIST, 'SSH_AUTH_SOCK']) if (typeof env[name] === 'string') cleanEnv[name] = env[name]
  const kill = (child: ChildProcess) => { try { if (child.pid) process.kill(-child.pid, 'SIGKILL') } catch { child.kill('SIGKILL') } }
  return {
    async request(alias, value) {
      const frame = validateRemoteRequest(value)
      if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(alias) || closed) throw new Error('SSH transport unavailable.')
      if (owned.size >= maxConcurrent || (frame.type !== 'cancel' && owned.size >= maxConcurrent - 1) || (frame.type === 'run' && running >= Math.max(1, maxConcurrent - 2))) throw new Error('SSH transport capacity reached.')
      const line = JSON.stringify(frame) + '\n'
      return new Promise<RemoteReply>((resolve, reject) => {
        const child = spawnProcess('ssh', ['-T', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', '--', alias, 'lofibot client --bridge'], { detached: true, stdio: ['pipe', 'pipe', 'pipe'], env: cleanEnv })
        owned.add(child); child.once('close', () => owned.delete(child))
        let done = false; let size = 0; let diagnosticSize = 0; const chunks: Buffer[] = []
        if (frame.type === 'run') running++
        const finish = (reply?: RemoteReply) => {
          if (done) return; done = true; clearTimeout(timer); active.delete(child); if (frame.type === 'run') running--
          if (reply) resolve(reply); else { kill(child); reject(new Error('SSH transport lost; remote outcome may be unknown. Reconnect with the same identity.')) }
        }
        const timer = setTimeout(() => finish(), frame.type === 'run' ? timeoutMs : Math.min(timeoutMs, 10_000))
        active.set(child, () => finish())
        child.on('error', () => finish()); child.stdin?.on('error', () => finish())
        child.stderr?.on('data', (chunk: Buffer) => { diagnosticSize += chunk.length; if (diagnosticSize > 32768) finish() })
        child.stdout?.on('data', (chunk: Buffer) => { size += chunk.length; if (size > MAX_REMOTE_RESPONSE_BYTES) { finish(); return }; chunks.push(chunk) })
        child.on('close', code => {
          if (done) return
          try { const lines = Buffer.concat(chunks).toString('utf8').trim().split('\n'); if (code !== 0 || lines.length !== 1) throw new Error('Invalid SSH response'); finish(validateRemoteReply(JSON.parse(lines[0]))) } catch { finish() }
        })
        child.stdin?.end(line)
      })
    },
    close() { return closing ??= (async () => {
      closed = true
      const children = [...owned]
      const ended = children.map(child => new Promise<void>(resolve => { const timer = setTimeout(resolve, 1000).unref(); child.once('close', () => { clearTimeout(timer); resolve() }) }))
      for (const child of children) { const stop = active.get(child); if (stop) stop(); else kill(child) }
      await Promise.all(ended)
    })() },
  }
}
