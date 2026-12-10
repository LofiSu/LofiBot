import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { realpath } from 'node:fs/promises'
import path from 'node:path'
import type { Store } from '../store/sqlite.ts'

const PROJECT = 'client_project_v1'
const MAX_REQUEST = 128 * 1024
const MAX_WORKERS = 48
const MAX_QUEUE = 16
const CURSOR_LIFETIME = 30_000
export class NativeClientError extends Error {
  constructor(message: string, readonly status = 400) { super(message) }
}
interface Project { id: string; root: string; enabled?: boolean; validation?: string }
interface NativeResponse { version: 1; ok: boolean; result?: unknown; error?: string; code?: string }
interface Pending { line: string; resolve(value: unknown): void; reject(error: Error): void }

/** A fixed executable and fixed project root, private bounded JSONL and FIFO correlation. */
class Worker {
  private readonly child: ChildProcessWithoutNullStreams
  private readonly queue: Pending[] = []
  private active?: Pending
  private buffered = Buffer.alloc(0)
  private timer?: NodeJS.Timeout
  private stopped = false
  private closing?: Promise<void>
  private readonly exited: Promise<void>
  constructor(executable: string, root: string, private readonly timeout: number, private readonly limit: number, finished: () => void, approved: string[]) {
    const env: NodeJS.ProcessEnv = {}
    for (const name of ['HOME', 'USER', 'LOGNAME', 'SHELL', 'PATH', 'TMPDIR', 'LANG', 'LC_ALL', 'LC_CTYPE']) {
      if (process.env[name] !== undefined) env[name] = process.env[name]
    }
    this.child = spawn(executable, ['--native-worker', root, ...approved.flatMap(primary => ['--approved-root', primary])], { cwd: '/', env, stdio: 'pipe', detached: process.platform !== 'win32' })
    this.exited = new Promise(resolve => {
      this.child.once('close', () => { this.fail(); finished(); resolve() })
    })
    this.child.once('error', () => { this.fail(); void this.close() })
    this.child.stdin.on('error', () => { this.fail(); void this.close() })
    // Native diagnostic text must never reach API errors or server logs.
    this.child.stderr.resume()
    this.child.stdout.on('data', (chunk: Buffer) => this.receive(chunk))
  }
  request(request: object): Promise<unknown> {
    const line = JSON.stringify(request) + '\n'
    if (Buffer.byteLength(line) > MAX_REQUEST) return Promise.reject(new NativeClientError('Native request exceeds limit.', 413))
    if (this.stopped) return Promise.reject(new NativeClientError('Native worker disconnected.', 503))
    if (this.queue.length >= MAX_QUEUE) return Promise.reject(new NativeClientError('Native worker is busy.', 429))
    return new Promise((resolve, reject) => { this.queue.push({ line, resolve, reject }); this.send() })
  }
  private send(): void {
    if (this.active || this.stopped) return
    this.active = this.queue.shift()
    if (!this.active) return
    this.timer = setTimeout(() => { this.fail(new NativeClientError('Native operation timed out.', 504)); void this.close() }, this.timeout)
    this.child.stdin.write(this.active.line)
  }
  private receive(chunk: Buffer): void {
    if (this.stopped) return
    if (this.buffered.length + chunk.length > this.limit) {
      this.fail(new NativeClientError('Native response exceeds limit.', 502)); void this.close(); return
    }
    this.buffered = Buffer.concat([this.buffered, chunk])
    const newline = this.buffered.indexOf(10)
    if (newline < 0) return
    // Exactly one line may answer the active request. Unsolicited/multiple lines
    // cannot be mistaken for a later request, even within the same OS chunk.
    if (!this.active || newline !== this.buffered.length - 1) {
      this.fail(); void this.close(); return
    }
    let response: NativeResponse
    try {
      response = JSON.parse(this.buffered.subarray(0, newline).toString('utf8')) as NativeResponse
      if (!response || response.version !== 1 || typeof response.ok !== 'boolean' ||
          (response.ok && !Object.hasOwn(response, 'result'))) throw Error()
    } catch { this.fail(); void this.close(); return }
    this.buffered = Buffer.alloc(0)
    clearTimeout(this.timer)
    const pending = this.active
    this.active = undefined
    if (response.ok) pending.resolve(response.result)
    else pending.reject(response.code === 'git_inspection_unsupported' ? new NativeClientError('Git inspection is unavailable on this platform.', 501) : new NativeClientError('Native operation rejected.', 422))
    // Defer dispatch so any unsolicited data already queued by the child is
    // rejected before another request acquires the correlation slot.
    queueMicrotask(() => this.send())
  }
  private fail(error = new NativeClientError('Native worker disconnected.', 503)): void {
    this.stopped = true
    clearTimeout(this.timer)
    this.active?.reject(error)
    this.active = undefined
    for (const pending of this.queue.splice(0)) pending.reject(error)
  }
  close(): Promise<void> {
    if (this.closing) return this.closing
    this.fail()
    this.child.stdin.end()
    const signal = (value: NodeJS.Signals): void => {
      if (!this.child.pid) return
      try { if (process.platform === 'win32') this.child.kill(value); else process.kill(-this.child.pid, value) } catch { /* already reaped */ }
    }
    this.closing = (async () => {
      const term = setTimeout(() => signal('SIGTERM'), 1_000)
      const kill = setTimeout(() => signal('SIGKILL'), 1_200)
      await this.exited
      clearTimeout(term); clearTimeout(kill)
    })()
    return this.closing
  }
}

export interface NativeFile { path: string; name: string; type: 'file' | 'directory' | 'unsupported'; modifiedAt?: number; thumbnail?: string }
interface Listing { projectId: string; root: string; path: string; worker: Worker; timer: NodeJS.Timeout }
interface Terminal { projectId: string; root: string; worker: Worker; timer?: NodeJS.Timeout }
function record(input: unknown): Record<string, unknown> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new NativeClientError('Invalid native response.', 502)
  return input as Record<string, unknown>
}
function id(value: string): void {
  if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(value)) throw new NativeClientError('Invalid workspace identifier.')
}
function relative(value: string, directory = false): void {
  if (typeof value !== 'string' || value.length > 4096 || value.includes('\0') || value.includes('\\') || path.isAbsolute(value) ||
      (!directory && !value) || value.split('/').some(part => part === '..' || part === '.' || part.toLowerCase() === '.git')) {
    throw new NativeClientError('Expected a project-relative path.')
  }
}
function dimensions(rows: number, cols: number): void {
  if (![rows, cols].every(value => Number.isInteger(value) && value > 0 && value <= 65535)) throw new NativeClientError('Invalid terminal dimensions.')
}
function bytes(input: unknown, limit: number): number[] {
  if (!Array.isArray(input) || input.length > limit || !input.every(value => Number.isInteger(value) && value >= 0 && value <= 255)) {
    throw new NativeClientError('Invalid terminal bytes.')
  }
  return input
}
function decode(input: unknown): string { return Buffer.from(bytes(input, 2 * 1024 * 1024)).toString('utf8') }

export function createNativeClient({ executable = process.env.LOFIBOT_NATIVE_WORKER_BIN, store, requestTimeoutMs = 8_000, maxResponseBytes = 16 * 1024 * 1024, terminalIdleMs = 60_000 }: {
  executable?: string; store: Store; requestTimeoutMs?: number; maxResponseBytes?: number; terminalIdleMs?: number
}) {
  if (executable !== undefined && (typeof executable !== 'string' || !path.isAbsolute(executable) || executable.includes('\0'))) throw new NativeClientError('Invalid native executable configuration.')
  if (![requestTimeoutMs, maxResponseBytes, terminalIdleMs].every(value => Number.isSafeInteger(value) && value > 0)) throw new NativeClientError('Invalid native transport limits.')
  if (terminalIdleMs > 300_000) throw new NativeClientError('Invalid terminal idle lease.')
  let closed = false
  const workers = new Set<Worker>()
  const listings = new Map<string, Listing>()
  const terminals = new Map<string, Terminal>()
  function spawnWorker(root: string): Worker {
    if (closed) throw new NativeClientError('Native capabilities are unavailable after shutdown.', 503)
    if (!executable) throw new NativeClientError('Project capabilities are unavailable without the LofiBot native helper. Build the desktop native binary or configure LOFIBOT_NATIVE_WORKER_BIN.', 503)
    if (workers.size >= MAX_WORKERS) throw new NativeClientError('Too many native sessions.', 429)
    const approved = store.listDocs<Project>(PROJECT).filter(project => project.enabled === true && project.validation === 'validated' && typeof project.root === 'string' && project.root.length <= 4096 && !project.root.includes('\0') && path.isAbsolute(project.root) && project.root !== root).map(project => project.root).slice(0, 128)
    const worker = new Worker(executable, root, requestTimeoutMs, maxResponseBytes, () => {
      workers.delete(worker)
      for (const [sessionId, entry] of terminals) if (entry.worker === worker) { clearTimeout(entry.timer); terminals.delete(sessionId) }
      for (const [cursor, entry] of listings) if (entry.worker === worker) { clearTimeout(entry.timer); listings.delete(cursor) }
    }, approved)
    workers.add(worker)
    return worker
  }
  async function project(projectId: string): Promise<Project> {
    id(projectId)
    const project = store.getDoc<Project>(PROJECT, projectId)
    if (!project) throw new NativeClientError('Unknown project.', 404)
    if (project.enabled === false || project.validation === 'pending') throw new NativeClientError('Project requires explicit validation.', 409)
    if (typeof project.root !== 'string' || !path.isAbsolute(project.root) || await realpath(project.root).catch(() => '') !== project.root) throw new NativeClientError('Project root changed; validate it again.', 409)
    return project
  }
  async function once(root: string, request: object): Promise<unknown> {
    const worker = spawnWorker(root)
    try { return await worker.request(request) } finally { await worker.close() }
  }
  async function terminal(sessionId: string): Promise<Terminal> {
    id(sessionId)
    const entry = terminals.get(sessionId)
    if (!entry) throw new NativeClientError('Unknown terminal.', 404)
    try {
      if ((await project(entry.projectId)).root !== entry.root) throw new NativeClientError('Terminal project changed.', 409)
    } catch (error) { await retireTerminal(sessionId, entry); throw error }
    if (terminals.get(sessionId) !== entry) throw new NativeClientError('Unknown terminal.', 404)
    renewTerminal(sessionId, entry)
    return entry
  }
  function renewTerminal(sessionId: string, entry: Terminal): void {
    clearTimeout(entry.timer)
    // Views renew idle/background shells; lost opens and dead hosts cannot
    // retain worker/PTY quota indefinitely.
    entry.timer = setTimeout(() => { void retireTerminal(sessionId, entry).catch(() => {}) }, terminalIdleMs).unref()
  }
  async function retireTerminal(sessionId: string, entry: Terminal): Promise<void> {
    clearTimeout(entry.timer)
    terminals.delete(sessionId)
    await entry.worker.close()
  }
  async function terminalRequest(sessionId: string, request: object): Promise<unknown> {
    const entry = await terminal(sessionId)
    try { return await entry.worker.request(request) }
    catch (error) { await retireTerminal(sessionId, entry); throw error }
  }
  async function page(entry: Omit<Listing, 'timer'>): Promise<{ files: NativeFile[]; nextCursor?: string }> {
    try {
      const result = record(await entry.worker.request({ op: 'files_next' }))
      return savePage(entry, result)
    } catch (error) { await entry.worker.close(); throw error }
  }
  function savePage(entry: Omit<Listing, 'timer'>, result: Record<string, unknown>): { files: NativeFile[]; nextCursor?: string } {
    if (!Array.isArray(result.entries) || result.entries.length > 200 || typeof result.has_more !== 'boolean') throw new NativeClientError('Invalid directory response.', 502)
    const files: NativeFile[] = result.entries.flatMap(item => {
      const file = record(item)
      // Non-UTF8 names are deliberately unaddressable in this string protocol.
      if (file.name === null) return []
      if (typeof file.name !== 'string' || !file.name || file.name.includes('/') || file.name.includes('\\') || file.name === '.' || file.name === '..' || !['file', 'directory', 'unsupported'].includes(String(file.kind))) throw new NativeClientError('Invalid directory entry.', 502)
      return [{ path: entry.path ? entry.path + '/' + file.name : file.name, name: file.name, type: file.kind as NativeFile['type'], ...(typeof file.modified_at === 'number' && Number.isSafeInteger(file.modified_at) ? { modifiedAt: file.modified_at } : {}), ...(typeof file.thumbnail === 'string' && file.thumbnail.length === 5464 ? { thumbnail: file.thumbnail } : {}) }]
    })
    if (!result.has_more) { void entry.worker.close(); return { files } }
    const cursor = randomUUID()
    const timer = setTimeout(() => { listings.delete(cursor); void entry.worker.close() }, CURSOR_LIFETIME).unref()
    listings.set(cursor, { ...entry, timer })
    return { files, nextCursor: cursor }
  }
  return {
    async validateRoot(root: string): Promise<string> {
      if (typeof root !== 'string' || !path.isAbsolute(root) || root.includes('\0') || root.length > 4096) throw new NativeClientError('Expected an absolute project root.')
      const canonical = await realpath(root).catch(() => { throw new NativeClientError('Project root does not exist.') })
      // Git's protected worker validates that this is the checkout top-level;
      // a nested path, unsafe metadata or linked external checkout fails closed.
      const status = record(await once(canonical, { op: 'validate_project' }))
      if (status.validated !== true) throw new NativeClientError('Invalid Git validation response.', 502)
      return canonical
    },
    async files(projectId: string, directory = '', cursor?: string): Promise<{ files: NativeFile[]; nextCursor?: string }> {
      relative(directory, true)
      const selected = await project(projectId)
      if (cursor !== undefined) {
        id(cursor)
        const entry = listings.get(cursor)
        if (!entry || entry.projectId !== projectId || entry.root !== selected.root || entry.path !== directory) throw new NativeClientError('Invalid directory cursor.')
        listings.delete(cursor); clearTimeout(entry.timer)
        return page(entry)
      }
      if (listings.size >= MAX_WORKERS) throw new NativeClientError('Too many directory cursors.', 429)
      const worker = spawnWorker(selected.root)
      const entry = { projectId, root: selected.root, path: directory, worker }
      try { return savePage(entry, record(await worker.request({ op: 'files', path: directory }))) } catch (error) { await worker.close(); throw error }
    },
    async readMedia(projectId: string, file: string): Promise<{ media: string }> {
      relative(file)
      const result = record(await once((await project(projectId)).root, { op: 'read_media', path: file }))
      if (typeof result.media !== 'string' || !result.media.length || result.media.length > Math.ceil(2 * 1024 * 1024 / 3) * 4) {
        throw new NativeClientError('Invalid media response.', 502)
      }
      return { media: result.media }
    },
    async preview(projectId: string, file: string, image = false): Promise<{ text: string; truncated?: boolean; image?: string }> {
      relative(file)
      const result = record(await once((await project(projectId)).root, { op: 'preview', path: file, ...(image ? { image: true } : {}) }))
      if (image && result.kind === 'image' && typeof result.pixels === 'string' && result.pixels.length === 768 * 1024) return { text: '', image: result.pixels }
      if (result.kind === 'text' && typeof result.text === 'string') return { text: result.text }
      if (result.kind === 'too_large') return { text: '', truncated: true }
      if (result.kind === 'binary') throw new NativeClientError('Binary files cannot be previewed.', 415)
      throw new NativeClientError('Invalid preview response.', 502)
    },
    async gitStatus(projectId: string): Promise<{ text: string }> {
      const result = record(await once((await project(projectId)).root, { op: 'git_status' }))
      if (!Array.isArray(result.changes)) throw new NativeClientError('Invalid Git response.', 502)
      const text = result.changes.map(input => {
        const change = record(input)
        if (typeof change.path !== 'string') throw new NativeClientError('Invalid Git path.', 502)
        const code = (value: unknown): string => value === null ? ' ' : typeof value === 'number' && value >= 32 && value <= 126 ? String.fromCharCode(value) : '?'
        return `${change.untracked ? '??' : code(change.staged) + code(change.unstaged)} ${change.path}`
      }).join('\n')
      return { text }
    },
    async gitDiff(projectId: string, file: string): Promise<{ text: string }> {
      relative(file)
      return { text: decode(record(await once((await project(projectId)).root, { op: 'git_diff', path: file, staged: false })).bytes) }
    },
    async terminalOpen(projectId: string, rows = 24, cols = 80): Promise<{ sessionId: string }> {
      dimensions(rows, cols)
      if (terminals.size >= MAX_WORKERS) throw new NativeClientError('Too many terminal sessions.', 429)
      const selected = await project(projectId)
      const worker = spawnWorker(selected.root)
      try { await worker.request({ op: 'terminal_open', rows, cols }) } catch (error) { await worker.close(); throw error }
      const sessionId = randomUUID()
      const entry: Terminal = { projectId, root: selected.root, worker }
      terminals.set(sessionId, entry)
      renewTerminal(sessionId, entry)
      return { sessionId }
    },
    async terminalInput(sessionId: string, input: unknown): Promise<void> {
      const data = bytes(input, 64 * 1024)
      if (data.length === 0) await terminal(sessionId)
      // JSON byte arrays expand; retain the worker's 128 KiB frame bound.
      for (let offset = 0; offset < data.length; offset += 16 * 1024) await terminalRequest(sessionId, { op: 'terminal_input', bytes: data.slice(offset, offset + 16 * 1024) })
    },
    async terminalResize(sessionId: string, rows: number, cols: number): Promise<void> {
      dimensions(rows, cols)
      await terminalRequest(sessionId, { op: 'terminal_resize', rows, cols })
    },
    async terminalPoll(sessionId: string): Promise<Record<string, unknown>> {
      const entry = await terminal(sessionId)
      try {
        const result = record(await terminalRequest(sessionId, { op: 'terminal_poll' }))
        if (result.type === 'output') return { type: 'output', bytes: bytes(result.bytes, 16 * 1024) }
        if (result.type === 'idle') return { type: 'idle' }
        if (result.type === 'exit' && Number.isSafeInteger(result.code)) {
          await retireTerminal(sessionId, entry)
          return { type: 'exit', code: result.code }
        }
        if (result.type === 'error') {
          await retireTerminal(sessionId, entry)
          return { type: 'error', error: 'Terminal failed.' }
        }
        throw new NativeClientError('Invalid terminal response.', 502)
      } catch (error) { await retireTerminal(sessionId, entry); throw error }
    },
    async terminalClose(sessionId: string): Promise<void> {
      id(sessionId)
      const entry = terminals.get(sessionId)
      if (!entry) throw new NativeClientError('Unknown terminal.', 404)
      // Closing is always allowed, including when project access was revoked.
      await retireTerminal(sessionId, entry)
    },
    async close(): Promise<void> {
      closed = true
      for (const entry of listings.values()) clearTimeout(entry.timer)
      for (const entry of terminals.values()) clearTimeout(entry.timer)
      listings.clear(); terminals.clear()
      await Promise.all([...workers].map(worker => worker.close()))
    },
  }
}
export type NativeClient = ReturnType<typeof createNativeClient>
