import { randomUUID } from 'node:crypto'
import { link, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { Readable, Writable } from 'node:stream'
import { validateClientConnection, type ClientConnection } from '../client/discovery.ts'
import { validDesktopConversationId } from './desktop-history.ts'
import { validateClientRequest } from '../client/protocol.ts'

const LIMIT = 262_144
const RESPONSE_LIMIT = 1_048_576
const STREAM_LIMIT = 16 * RESPONSE_LIMIT
const unavailable = () => new Error('The shared backend is unavailable. Reconnect and retry.')
type Options = { home: string; connect?: (home: string) => Promise<ClientConnection>; input?: Readable; output?: Writable; conversation?: string; project?: string }
async function connector(home: string): Promise<ClientConnection> {
  const { connectClient } = await import('./client.ts')
  return connectClient(home)
}
async function write(output: Writable, value: unknown): Promise<void> {
  const line = JSON.stringify(value) + '\n'
  if (Buffer.byteLength(line) > RESPONSE_LIMIT) throw unavailable()
  await new Promise<void>((resolve, reject) => output.write(line, error => error ? reject(unavailable()) : resolve()))
}
async function boundedJson(response: Response, limit = RESPONSE_LIMIT): Promise<unknown> {
  if (!response.ok || !response.body) throw unavailable()
  const reader = response.body.getReader(); const chunks: Uint8Array[] = []; let count = 0
  try {
    while (true) {
      const { done, value } = await reader.read(); if (done) break
      count += value.length
      if (count > limit) throw unavailable()
      chunks.push(value)
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown
  } finally { await reader.cancel().catch(() => {}); reader.releaseLock() }
}
/** One bounded authenticated request for existing native state adapters. It owns no state. */
export async function runNativeRequest({ home, connect = connector, input = process.stdin, output = process.stdout }: Options): Promise<void> {
  const timer = AbortSignal.timeout(15_000)
  try {
    const chunks: Buffer[] = []; let size = 0
    const abort = () => input.destroy(unavailable())
    timer.addEventListener('abort', abort, { once: true })
    try {
      for await (const chunk of input) { const bytes = Buffer.from(chunk as Uint8Array); size += bytes.length; if (size > LIMIT) throw unavailable(); chunks.push(bytes) }
    } finally { timer.removeEventListener('abort', abort) }
    const request: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    if (!request || typeof request !== 'object' || Array.isArray(request)) throw unavailable()
    const r = request as Record<string, unknown>
    if (Object.keys(r).some(key => !['method', 'path', 'body'].includes(key)) || !['GET', 'POST'].includes(String(r.method))
      || typeof r.path !== 'string' || !/^\/api\/(?:workspace|bots)(?:[/?]|$)/.test(r.path)
      || /[\r\n#\\]/.test(r.path) || r.path.length > 4096 || (r.method === 'GET' && r.body !== undefined)) throw unavailable()
    const connection = validateClientConnection(await connect(home))
    const url = new URL(r.path, connection.address)
    if (url.origin !== connection.address || !/^\/api\/(?:workspace|bots)(?:[/?]|$)/.test(url.pathname)) throw unavailable()
    const response = await fetch(url, { method: String(r.method), redirect: 'error', headers: { authorization: 'Bearer ' + connection.token, 'content-type': 'application/json' }, ...(r.body !== undefined ? { body: JSON.stringify(r.body) } : {}), signal: timer })
    const result = await boundedJson(response)
    await write(output, { ok: true, result })
  } catch { await write(output, { ok: false, error: 'Shared backend request failed.' }) }
}

/** JSONL wire adapter for the NSH client. The resident backend
 * owns Runtime, work claiming, configuration and persistence. EOF only detaches. */
export async function runNativeBridge({ home, connect = connector, input = process.stdin, output = process.stdout, conversation = process.env.LOFIBOT_DESKTOP_CONVERSATION ?? 'local', project = process.env.LOFIBOT_DESKTOP_PROJECT_ROOT }: Options): Promise<void> {
  const lifetime = new AbortController()
  const inFlight = new Set<Promise<void>>()
  let writing = Promise.resolve()
  const emit = (value: unknown) => { const next = writing.then(() => write(output, value)); writing = next.catch(() => {}); return next }
  const disconnect = () => lifetime.abort()
  input.once('close', disconnect)
  output.once('close', disconnect)
  try {
    if (!validDesktopConversationId(conversation)) throw unavailable()
    const connection = validateClientConnection(await connect(home))
    const request = async (type: string, payload: Record<string, unknown>, receive: (frame: Record<string, unknown>) => Promise<void>): Promise<void> => {
      const command = validateClientRequest(conversation, { version: 1, type, ...payload })
      const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(120_000)])
      const response = await fetch(connection.address + '/v1/conversations/' + conversation + '/requests', { method: 'POST', redirect: 'error', headers: { authorization: 'Bearer ' + connection.token, 'content-type': 'application/json' }, body: JSON.stringify(command), signal })
      if (!response.ok || !response.body) throw unavailable()
      const reader = response.body.getReader(); const decoder = new TextDecoder('utf-8', { fatal: true }); let pending = ''; let bytes = 0
      try {
        while (true) {
          const item = await reader.read(); if (item.done) break
          bytes += item.value.length; if (bytes > STREAM_LIMIT) throw unavailable()
          pending += decoder.decode(item.value, { stream: true })
          for (let split = pending.indexOf('\n'); split >= 0; split = pending.indexOf('\n')) {
            const line = pending.slice(0, split); pending = pending.slice(split + 1)
            if (Buffer.byteLength(line) > RESPONSE_LIMIT) throw unavailable()
            const frame = JSON.parse(line) as Record<string, unknown>
            if (frame.version !== 1 || frame.conversationId !== conversation || frame.requestId !== command.requestId || typeof frame.type !== 'string') throw unavailable()
            await receive(frame)
          }
          if (Buffer.byteLength(pending) > RESPONSE_LIMIT) throw unavailable()
        }
        pending += decoder.decode()
        if (pending.trim()) throw unavailable()
      } finally { await reader.cancel().catch(() => {}); reader.releaseLock() }
    }
    let projectId: string | undefined
    if (project) {
      const call = async (path: string, body: unknown) => boundedJson(await fetch(connection.address + path, { method: 'POST', redirect: 'error', headers: { authorization: 'Bearer ' + connection.token, 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.any([lifetime.signal, AbortSignal.timeout(15_000)]) }))
      const registered = await call('/api/workspace/projects/register', { root: project }) as { project?: { id?: string } }
      const id = registered.project?.id
      if (typeof id !== 'string' || !/^[A-Za-z0-9_-]+$/.test(id)) throw unavailable()
      await call('/api/workspace/projects/' + id + '/open', { conversationId: conversation })
      projectId = id
      await emit({ type: 'project', text: { id, root: project } })
    }
    if (!project) {
      let catalog: { projects?: unknown; assignments?: Record<string, unknown> } | undefined
      try {
        catalog = await boundedJson(await fetch(connection.address + '/api/workspace/projects', {
          redirect: 'error',
          headers: { authorization: 'Bearer ' + connection.token },
          signal: AbortSignal.any([lifetime.signal, AbortSignal.timeout(5_000)]),
        })) as typeof catalog
      } catch {
        // Workspace discovery is optional for a bridge attached to a chat-only backend.
      }
      const assigned = catalog?.assignments?.[conversation]
      if (typeof assigned === 'string' && /^[A-Za-z0-9_-]+$/.test(assigned) && Array.isArray(catalog?.projects)) {
        const entry = catalog.projects.find(item => item?.id === assigned && item.status === 'ready')
        if (typeof entry?.root === 'string' && entry.root) {
          projectId = assigned
          await emit({ type: 'project', text: { id: assigned, root: entry.root } })
        }
      }
    }
    await emit({ type: 'hello', text: { version: 1, capabilities: ['chat', 'history', 'catalog', 'history.page', 'chat.receipt', 'approvals', 'tasks.catalog', 'task.cancel', ...(projectId ? ['project.workspace'] : [])] } })
    await emit({ type: 'model', text: 'Shared backend' })
    for (const type of ['history.list', 'catalog.list']) {
      await request(type, { requestId: randomUUID() }, async frame => { if (frame.type === 'request.error') throw unavailable(); await emit(frame) })
    }
    await emit({ type: 'status', text: 'Ready' })
    let layoutRequest = Promise.resolve()
    let libraryRequest = Promise.resolve()
    const dispatch = async (raw: Record<string, unknown>) => {
      if (raw.type === 'workspace.layout') {
        layoutRequest = layoutRequest.then(async () => {
          try {
            const { layout, sidebarWidth, inspectorWidth } = raw
            const hasWidths = sidebarWidth !== undefined || inspectorWidth !== undefined
            let patch: { sidebarWidth?: number; inspectorWidth?: number } | undefined
            if (hasWidths) {
              if (layout !== undefined || (sidebarWidth !== undefined && (typeof sidebarWidth !== 'number' || !Number.isFinite(sidebarWidth) || sidebarWidth < 200 || sidebarWidth > 328))
                || (inspectorWidth !== undefined && (typeof inspectorWidth !== 'number' || !Number.isFinite(inspectorWidth) || inspectorWidth < 224 || inspectorWidth > 400))) throw unavailable()
              patch = { ...(sidebarWidth === undefined ? {} : { sidebarWidth }), ...(inspectorWidth === undefined ? {} : { inspectorWidth }) }
            } else if (layout === 'compact') patch = { sidebarWidth: 200, inspectorWidth: 280 }
            else if (layout === 'standard') patch = { sidebarWidth: 240, inspectorWidth: 320 }
            else if (layout !== undefined) throw unavailable()
            const response = await fetch(connection.address + '/api/workspace/preferences', {
              method: patch ? 'POST' : 'GET', redirect: 'error',
              headers: { authorization: 'Bearer ' + connection.token, 'content-type': 'application/json' },
              ...(patch ? { body: JSON.stringify({ version: 1, ...patch }) } : {}),
              signal: AbortSignal.any([lifetime.signal, AbortSignal.timeout(15_000)]),
            })
            const config = await boundedJson(response) as Record<string, unknown>
            await emit({ type: 'workspace.layout', sidebarWidth: config.sidebarWidth, inspectorWidth: config.inspectorWidth })
          } catch { await emit({ type: 'workspace.layout.error' }) }
        })
        await layoutRequest
        return
      }
      if (raw.type === 'workspace.media.save') {
        try {
          if (!projectId || typeof raw.path !== 'string' || typeof raw.destination !== 'string' || !path.isAbsolute(raw.destination)) throw unavailable()
          const url = new URL(connection.address + '/api/workspace/projects/' + projectId + '/media')
          url.searchParams.set('path', raw.path)
          const response = await fetch(url, {
            redirect: 'error', headers: { authorization: 'Bearer ' + connection.token },
            signal: AbortSignal.any([lifetime.signal, AbortSignal.timeout(15_000)]),
          })
          const result = await boundedJson(response, 3 * RESPONSE_LIMIT) as Record<string, unknown>
          if (typeof result.media !== 'string') throw unavailable()
          const bytes = Buffer.from(result.media, 'base64')
          if (!bytes.length || bytes.length > 2 * RESPONSE_LIMIT || bytes.toString('base64') !== result.media) throw unavailable()
          const temporary = path.join(path.dirname(raw.destination), '.lofibot-media-' + randomUUID())
          await writeFile(temporary, bytes, { flag: 'wx', mode: 0o600 }).catch(async error => {
            if ((error as NodeJS.ErrnoException).code !== 'EEXIST') await rm(temporary, { force: true })
            throw error
          })
          try { await link(temporary, raw.destination) }
          catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
            await emit({ type: 'workspace.media.status', text: '目标位置已有同名文件' })
            return
          }
          finally { await rm(temporary, { force: true }) }
          await emit({ type: 'workspace.media.status', text: '已保存图片' })
        } catch { await emit({ type: 'workspace.media.status', text: '无法保存图片' }) }
        return
      }
      if (raw.type === 'workspace.star') {
        try {
          if (!projectId || typeof raw.path !== 'string' || typeof raw.starred !== 'boolean') throw unavailable()
          const response = await fetch(connection.address + '/api/workspace/projects/' + projectId + '/star', {
            method: 'POST', redirect: 'error',
            headers: { authorization: 'Bearer ' + connection.token, 'content-type': 'application/json' },
            body: JSON.stringify({ path: raw.path, starred: raw.starred }),
            signal: AbortSignal.any([lifetime.signal, AbortSignal.timeout(15_000)]),
          })
          await emit({ type: 'workspace.star', text: await boundedJson(response) })
        } catch { await emit({ type: 'workspace.error', text: '无法保存文件星标。' }) }
        return
      }
      if (raw.type === 'workspace.files' || raw.type === 'workspace.preview') {
        try {
          if (!projectId || typeof raw.path !== 'string') throw unavailable()
          const route = '/api/workspace/projects/' + projectId
          const url = new URL(connection.address + route + (raw.type === 'workspace.files' ? '/files' : '/preview'))
          if (raw.type === 'workspace.files') {
            url.searchParams.set('path', raw.path)
            if (typeof raw.cursor === 'string') url.searchParams.set('cursor', raw.cursor)
          }
          const response = await fetch(url, { method: raw.type === 'workspace.files' ? 'GET' : 'POST', redirect: 'error', headers: { authorization: 'Bearer ' + connection.token, 'content-type': 'application/json' }, ...(raw.type === 'workspace.preview' ? { body: JSON.stringify({ path: raw.path, image: true }) } : {}), signal: AbortSignal.any([lifetime.signal, AbortSignal.timeout(15_000)]) })
          const result = await boundedJson(response)
          await emit({ type: raw.type === 'workspace.files' ? 'workspace.files' : 'workspace.preview', path: raw.path, ...(raw.type === 'workspace.preview' ? { previewRequest: raw.previewRequest } : {}), ...(raw.type === 'workspace.files' && typeof raw.cursor === 'string' ? { cursor: raw.cursor } : {}), text: result })
        } catch {
          await emit(raw.type === 'workspace.preview'
            ? { type: 'workspace.preview.error', previewRequest: raw.previewRequest, text: '无法读取项目文件。' }
            : { type: 'workspace.error', text: '无法读取项目文件。' })
        }
        return
      }
      const chat = raw.type === undefined && typeof raw.text === 'string'
      const type = chat ? 'chat.send' : String(raw.type)
      const { type: _type, ...payload } = raw
      try {
        await request(type, payload, async frame => {
          if (chat && ['reply', 'receipt', 'stopped'].includes(String(frame.type))) {
            await request('catalog.list', { requestId: randomUUID() }, async catalog => {
              if (catalog.type === 'catalog') await emit(catalog)
            })
          }
          if (frame.type === 'preview' && typeof frame.previewId === 'string') await emit({ type: 'previewframe', text: { previewId: frame.previewId, text: frame.text } })
          else if (frame.type === 'delta' && typeof frame.previewId === 'string') await emit({ type: 'replycommit', text: { previewId: frame.previewId, text: frame.text } })
          else if (chat && frame.type === 'request.error') await emit({ type: 'error', text: 'Shared backend request failed. Retry the same message.' })
          else await emit(frame)
        })
      } catch {
        if (!lifetime.signal.aborted) await emit(chat ? { type: 'error', text: 'Shared backend request failed. Reconnect and retry.' } : { type: 'request.error', requestId: raw.requestId, message: 'Shared backend request failed.' })
      }
    }
    let pending = ''; const decoder = new TextDecoder('utf-8', { fatal: true })
    for await (const chunk of input) {
      pending += decoder.decode(Buffer.from(chunk as Uint8Array), { stream: true })
      for (let split = pending.indexOf('\n'); split >= 0; split = pending.indexOf('\n')) {
        const line = pending.slice(0, split); pending = pending.slice(split + 1)
        if (Buffer.byteLength(line) > LIMIT) throw unavailable()
        const raw: unknown = JSON.parse(line)
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw unavailable()
        if ((raw as Record<string, unknown>).shutdown === true) { lifetime.abort(); return }
        if (inFlight.size >= 16) throw unavailable()
        const message = raw as Record<string, unknown>
        const run = () => dispatch(message).catch(() => { lifetime.abort() })
        const work = message.type === 'workspace.files' || message.type === 'workspace.star'
          ? (libraryRequest = libraryRequest.then(run))
          : run()
        inFlight.add(work); void work.then(() => inFlight.delete(work))
      }
      if (Buffer.byteLength(pending) > LIMIT) throw unavailable()
    }
    pending += decoder.decode()
    if (pending.trim()) throw unavailable()
  } catch {
    if (!lifetime.signal.aborted) await emit({ type: 'error', text: '无法连接统一后台。请检查模型配置和 client-runtime.log。' })
  } finally {
    lifetime.abort()
    await Promise.allSettled([...inFlight]); await writing
    input.off('close', disconnect); output.off('close', disconnect)
  }
}
