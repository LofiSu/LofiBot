import { createHash } from 'node:crypto'
import { validDesktopConversationId } from '../cli/desktop-history.ts'
import { ClientState } from './state.ts'

/** Native conversation IDs are canonical. Registered Bot aliases are resolved
 * before hashing other logical keys such as team composers. */
export function clientDraftKey(key: string): string {
  if (validDesktopConversationId(key)) return key
  if (!/^(bot|team):[A-Za-z0-9:_.-]{1,128}$/.test(key)) throw new Error('Invalid composer key.')
  return 'draft-' + createHash('sha256').update(key).digest('hex').slice(0, 58)
}

export function createClientStateRoutes(state: ClientState): (request: Request) => Promise<Response | undefined> {
  return async request => {
    const url = new URL(request.url)
    const prefix = '/api/workspace/'
    if (!url.pathname.startsWith(prefix)) return undefined
    const route = url.pathname.slice(prefix.length)
    if (route !== 'preferences' && !route.startsWith('drafts/')) return undefined
    const json = (value: unknown, status = 200) => Response.json(value, { status, headers: { 'cache-control': 'no-store' } })
    try {
      if (!['GET', 'POST'].includes(request.method)) return json({ error: 'Method not allowed.' }, 405)
      let body: Record<string, unknown> = {}
      if (request.method === 'POST') {
        const raw = await request.text()
        if (Buffer.byteLength(raw) > 262_144) return json({ error: 'Request too large.' }, 413)
        const value: unknown = JSON.parse(raw)
        if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid request.')
        body = value as Record<string, unknown>
      }
      if (route === 'preferences') return json(request.method === 'GET' ? state.readPreferences() : state.patchPreferences(body))
      const match = /^drafts\/([^/]+)(?:\/(clear|recovery\/([^/]+)\/discard))?$/.exec(route)
      if (!match) return json({ error: 'Unknown draft operation.' }, 404)
      const key = clientDraftKey(state.composerKey(decodeURIComponent(match[1]!)))
      const only = (...fields: string[]) => {
        if (Object.keys(body).some(field => !fields.includes(field))) throw new Error('Unknown request field.')
      }
      if (!match[2]) {
        if (request.method === 'GET') return json({ ...state.readDraftState(key), recovery: state.listRecovery(key) })
        only('text', 'expectedRevision')
        if (typeof body.text !== 'string' || (body.expectedRevision !== null && typeof body.expectedRevision !== 'string')) throw new Error('Invalid draft save.')
        return json(state.saveDraft(key, body.text, body.expectedRevision))
      }
      if (request.method !== 'POST') return json({ error: 'Method not allowed.' }, 405)
      if (match[2] === 'clear') {
        only('revision')
        if (typeof body.revision !== 'string') throw new Error('Invalid draft revision.')
        return json({ cleared: state.clearDraft(key, body.revision) })
      }
      only()
      return json({ discarded: state.discardRecovery(key, decodeURIComponent(match[3]!)) })
    } catch { return json({ error: 'Invalid draft or preference request.' }, 400) }
  }
}
