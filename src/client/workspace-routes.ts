import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { validDesktopConversationId } from '../cli/desktop-history.ts'
import type { ClientBotRegistry } from './registry.ts'
import type { Store } from '../store/sqlite.ts'
import type { ClientProject, ClientState } from './state.ts'
import { NativeClientError, type NativeClient } from './native.ts'

const MAX_BODY = 512 * 1024
const IDENTIFIER = '[A-Za-z0-9][A-Za-z0-9_-]{0,127}'
function json(value: unknown, status = 200): Response {
  return Response.json(value, { status, headers: { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' } })
}
function summary(project: ClientProject) {
  const pending = project.enabled === false || project.validation === 'pending'
  return { id: project.id, name: path.basename(project.root) || project.root, status: pending ? 'pending' : 'ready', ...(!pending ? { root: project.root } : {}) }
}
async function body(request: Request, allowed: string[], required: string[] = []): Promise<Record<string, unknown>> {
  if ((request.headers.get('content-type') ?? '').split(';')[0].trim() !== 'application/json') throw new NativeClientError('Expected application/json.', 415)
  if (Number(request.headers.get('content-length')) > MAX_BODY) throw new NativeClientError('Request body exceeds limit.', 413)
  const reader = request.body?.getReader()
  if (!reader) throw new NativeClientError('Expected JSON body.')
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > MAX_BODY) { await reader.cancel(); throw new NativeClientError('Request body exceeds limit.', 413) }
      chunks.push(value)
    }
    const value: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error()
    const object = value as Record<string, unknown>
    if (Object.keys(object).some(key => !allowed.includes(key)) || required.some(key => !Object.hasOwn(object, key))) throw new Error()
    return object
  } catch (error) { if (error instanceof NativeClientError) throw error; throw new NativeClientError('Invalid workspace request.') }
  finally { reader.releaseLock() }
}
function text(value: unknown): string {
  if (typeof value !== 'string') throw new NativeClientError('Expected a string.')
  return value
}
function number(value: unknown): number {
  if (typeof value !== 'number') throw new NativeClientError('Expected a number.')
  return value
}
function query(url: URL, keys: string[]): void {
  for (const name of url.searchParams.keys()) if (!keys.includes(name) || url.searchParams.getAll(name).length > 1) throw new NativeClientError('Invalid workspace query.')
}

/** Mount only AFTER the shared server's Host/Origin/bearer checks. These routes
 * are explicit owner UI actions; never dispatch them from model tool output. */
export function createWorkspaceRoutes({ state, native, registry, store }: { state: ClientState; native: NativeClient; registry?: ClientBotRegistry; store?: Store }) {
  const decoders = new Map<string, TextDecoder>()
  const handler = async (request: Request): Promise<Response | undefined> => {
    const url = new URL(request.url)
    if (!url.pathname.startsWith('/api/workspace/')) return undefined
    try {
      if (url.pathname === '/api/workspace/projects' && request.method === 'GET') {
        query(url, [])
        return json({ projects: state.listProjects().map(summary), assignments: state.listProjectAssignments() })
      }
      if (url.pathname === '/api/workspace/projects/register' && request.method === 'POST') {
        query(url, [])
        const input = await body(request, ['root'], ['root'])
        const root = await native.validateRoot(text(input.root))
        const project = state.registerValidatedProjectRoot(root)
        return json({ project: summary(project) }, 201)
      }
      const projectRoute = new RegExp(`^/api/workspace/projects/(${IDENTIFIER})/(validate|open|conversations|files|star|media|preview|git/status|git/diff|terminal/open)$`).exec(url.pathname)
      if (projectRoute) {
        const [, projectId, operation] = projectRoute
        const selected = state.listProjects().find(project => project.id === projectId)
        if (!selected) return json({ error: 'Unknown project.' }, 404)
        const pending = selected.enabled === false || selected.validation === 'pending'
        if (pending && operation !== 'validate') return json({ error: 'Project requires explicit validation.' }, 409)
        if (request.method === 'POST' && operation === 'validate') {
          query(url, [])
          await body(request, [])
          const root = await native.validateRoot(selected.root)
          // Do not silently reassign existing conversation identities to a
          // different project when its stored root was an alias or symlink.
          if (root !== selected.root) throw new NativeClientError('Project root is not canonical; register the canonical checkout explicitly.', 409)
          return json({ project: summary(state.registerValidatedProjectRoot(root)) })
        }
        if (request.method === 'POST' && operation === 'open') {
          query(url, [])
          const input = await body(request, ['conversationId'])
          if (input.conversationId !== undefined) {
            if (typeof input.conversationId !== 'string' || !validDesktopConversationId(input.conversationId)) throw new NativeClientError('Invalid conversation identity.')
            const bound = state.projectForConversation(input.conversationId)
            if (bound && bound.id !== selected.id) return json({ code: 'conversation_project_conflict', error: 'This conversation belongs to another project. Start a new conversation for this project.' }, 409)
            state.assignConversation(input.conversationId, selected.id)
          }
          return json({ project: summary(selected) })
        }
        if (request.method === 'POST' && operation === 'conversations') {
          query(url, []); await body(request, [])
          if (!registry || !store) throw new NativeClientError('Project conversation service unavailable.', 503)
          const result = store.atomic(() => {
            const name = (path.basename(selected.root) || 'Project').slice(0, 55) + ' · ' + randomUUID().slice(0, 8)
            const bot = registry.create({ name, purpose: 'Work on owner tasks in this project.', device: 'local', engine: 'ds-agent' })
            const conversationId = registry.getConversationId(bot.id)
            state.assignConversation(conversationId, selected.id)
            return { bot, conversationId, project: summary(selected) }
          }, 'immediate')
          return json(result, 201)
        }
        if (request.method === 'GET' && operation === 'files') {
          query(url, ['path', 'cursor'])
          const result = await native.files(projectId, url.searchParams.get('path') ?? '', url.searchParams.get('cursor') ?? undefined)
          return json({ ...result, files: result.files.map(file => file.type === 'file' && state.isLibraryFileStarred(projectId, file.path) ? { ...file, starred: true } : file) })
        }
        if (request.method === 'POST' && operation === 'star') {
          query(url, [])
          const input = await body(request, ['path', 'starred'], ['path', 'starred'])
          const file = text(input.path)
          if (Buffer.byteLength(file) > 4096 || file.includes('\0') || file.split('/').some(part => !part || part === '.' || part === '..') || typeof input.starred !== 'boolean') throw new NativeClientError('Invalid file star.')
          state.setLibraryFileStarred(projectId, file, input.starred)
          return json({ path: file, starred: input.starred })
        }
        if (request.method === 'GET' && operation === 'media') {
          query(url, ['path'])
          return json(await native.readMedia(projectId, text(url.searchParams.get('path'))))
        }
        if (request.method === 'POST' && operation === 'preview') {
          query(url, [])
          const input = await body(request, ['path', 'image'], ['path'])
          if (input.image !== undefined && typeof input.image !== 'boolean') throw new NativeClientError('Expected an image flag.')
          return json(await native.preview(projectId, text(input.path), input.image === true))
        }
        if (request.method === 'GET' && operation === 'git/status') {
          query(url, [])
          return json(await native.gitStatus(projectId))
        }
        if (request.method === 'GET' && operation === 'git/diff') {
          query(url, ['path'])
          return json(await native.gitDiff(projectId, text(url.searchParams.get('path'))))
        }
        if (request.method === 'POST' && operation === 'terminal/open') {
          query(url, [])
          const input = await body(request, ['rows', 'cols'])
          return json(await native.terminalOpen(projectId, input.rows === undefined ? 24 : number(input.rows), input.cols === undefined ? 80 : number(input.cols)))
        }
      }
      const terminalRoute = new RegExp(`^/api/workspace/terminal/(${IDENTIFIER})/(input|resize|poll|close)$`).exec(url.pathname)
      if (terminalRoute && request.method === 'POST') {
        query(url, [])
        const [, sessionId, operation] = terminalRoute
        if (operation === 'input') {
          const input = await body(request, ['bytes'], ['bytes'])
          await native.terminalInput(sessionId, input.bytes)
        } else if (operation === 'resize') {
          const input = await body(request, ['rows', 'cols'], ['rows', 'cols'])
          await native.terminalResize(sessionId, number(input.rows), number(input.cols))
        } else if (operation === 'poll') {
          await body(request, [])
          let event: Record<string, unknown>
          try { event = await native.terminalPoll(sessionId) } catch (error) { decoders.delete(sessionId); throw error }
          const decoder = decoders.get(sessionId) ?? new TextDecoder()
          if (event.type === 'output') {
            decoders.set(sessionId, decoder)
            return json({ output: decoder.decode(Uint8Array.from(event.bytes as number[]), { stream: true }) })
          }
          if (event.type === 'exit' || event.type === 'error') {
            decoders.delete(sessionId)
            return json({ output: decoder.decode() + (event.type === 'error' ? '\r\nTerminal failed.\r\n' : ''), exited: true })
          }
          return json({ output: '' })
        } else {
          await body(request, [])
          try { await native.terminalClose(sessionId) } finally { decoders.delete(sessionId) }
        }
        return json({ ok: true })
      }
      return json({ error: 'Unknown workspace route.' }, 404)
    } catch (error) {
      if (error instanceof NativeClientError) return json({ error: error.message }, error.status)
      return json({ error: 'Workspace operation failed.' }, 500)
    }
  }
  return Object.assign(handler, { close(): void { decoders.clear() } })
}
