import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import type { Store } from '../store/sqlite.ts'
import type { BotTurn, ClientBotRegistry } from './registry.ts'

const PAGE_BYTES = 256 * 1024
const SEGMENT_BYTES = 64 * 1024
const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value))
const digest = (value: string) => createHash('sha256').update(value).digest('hex')
const compare = (a: BotTurn, b: BotTurn) => (a.createdAt ?? '').localeCompare(b.createdAt ?? '') || a.id.localeCompare(b.id)
const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } })

/** Return a JSON-safe prefix without splitting a Unicode surrogate pair. */
function prefix(text: string, maximum: number): string {
  let end = Math.min(text.length, maximum)
  if (end > 0 && end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1]!) && /[\uDC00-\uDFFF]/.test(text[end]!)) end--
  return text.slice(0, end)
}

function publicRemote(turn: BotTurn) {
  const value = turn.remote
  if (!value || !['uncertain', 'confirmed'].includes(value.state)) return undefined
  const outcome = value.cancelOutcome
  return { state: value.state, uncertainEffects: typeof value.uncertainEffects === 'boolean' ? value.uncertainEffects : true,
    ...(['running', 'completed', 'failed', 'interrupted'].includes(value.observedStatus ?? '') ? { observedStatus: value.observedStatus } : {}),
    ...(typeof value.cancelRequestedAt === 'string' ? { cancelRequestedAt: value.cancelRequestedAt.slice(0, 40) } : {}),
    ...(typeof value.cancelAcknowledgedAt === 'string' ? { cancelAcknowledgedAt: value.cancelAcknowledgedAt.slice(0, 40) } : {}),
    ...(typeof value.checkedAt === 'string' ? { checkedAt: value.checkedAt.slice(0, 40) } : {}),
    ...(['failed', 'interrupted'].includes(value.reconciledFrom ?? '') ? { reconciledFrom: value.reconciledFrom } : {}),
    ...(outcome && [outcome.cancelledBeforeAdmission, outcome.uncertainEffects, outcome.alreadyFinished].every(item => typeof item === 'boolean') ? { cancelOutcome: { cancelledBeforeAdmission: outcome.cancelledBeforeAdmission, uncertainEffects: outcome.uncertainEffects, alreadyFinished: outcome.alreadyFinished } } : {}) }
}

/** Identical bounded text/version/audit projection for GET and POST turn results. */
export function projectClientTurn(turn: BotTurn, botId = turn.botId) {
  const reply = turn.reply ?? ''
  const preview = prefix(reply, 4000)
  const prompt = prefix(turn.prompt, 4000)
  const provisional = turn as BotTurn & { preview?: string; previewTruncated?: boolean }
  const previewText = turn.status === 'running' && typeof provisional.preview === 'string' ? prefix(provisional.preview, 16384) : undefined
  return { id: turn.id, version: turn.version, order: turn.order, botId, prompt, promptTruncated: prompt.length < turn.prompt.length,
    ...(previewText !== undefined ? { preview: previewText, ...(typeof turn.previewVersion === 'string' ? { previewVersion: turn.previewVersion.slice(0, 64) } : {}), previewTruncated: provisional.previewTruncated === true || previewText.length < provisional.preview!.length } : {}),
    promptOffset: prompt.length, promptVersion: digest(turn.prompt), status: turn.status,
    reply: turn.reply == null ? null : preview, replyTruncated: preview.length < reply.length, replyOffset: preview.length,
    replyVersion: digest(reply), createdAt: turn.createdAt ?? null, finishedAt: turn.finishedAt ?? null,
    ...(typeof turn.refreshAvailable === 'boolean' ? { refreshAvailable: turn.refreshAvailable } : {}),
    ...(publicRemote(turn) ? { remote: publicRemote(turn) } : {}) }
}

/** Read-only bounded projections over the existing Store, never a second history store.
 * Cursors are bot-bound and authenticated for this handler's lifetime. */
export function createClientHistoryRoutes({ store, registry }: { store: Store; registry: ClientBotRegistry }): (request: Request) => Response | undefined {
  const key = randomBytes(32)
  const sign = (payload: string) => createHmac('sha256', key).update(payload).digest('base64url')
  const cursor = (botId: string, turn: BotTurn) => {
    const payload = Buffer.from(JSON.stringify([botId, turn.createdAt ?? '', turn.id])).toString('base64url')
    return payload + '.' + sign(payload)
  }
  return request => {
    if (request.method !== 'GET') return undefined
    const url = new URL(request.url)
    const match = /^\/api\/bots\/([^/]+)\/turns(?:\/([^/]+)\/reply)?$/.exec(url.pathname)
    if (!match) return undefined
    let botId: string, turnId: string | undefined
    try { botId = decodeURIComponent(match[1]!); turnId = match[2] ? decodeURIComponent(match[2]) : undefined }
    catch { return json({ error: 'Invalid identity.' }, 400) }
    return store.readSnapshot(() => {
      const bot = registry.getProfile(botId)
      if (!bot) return json({ error: 'Bot not found.' }, 404)
      if (turnId !== undefined) {
        const turn = registry.findTurn(botId, turnId) ?? registry.history(botId).find(row => row.id === turnId)
        if (!turn) return json({ error: 'Turn not found.' }, 404)
        const field = url.searchParams.get('field') ?? 'reply'
        if (!['reply', 'prompt'].includes(field)) return json({ error: 'Invalid field.' }, 400)
        const reply = (field === 'prompt' ? turn.prompt : turn.reply) ?? ''
        const replyVersion = digest(reply)
        const offsetValue = url.searchParams.get('offset') ?? '0'
        if (!/^(0|[1-9][0-9]{0,15})$/.test(offsetValue)) return json({ error: 'Invalid offset.' }, 400)
        const offset = Number(offsetValue)
        if (!Number.isSafeInteger(offset) || offset > reply.length || (offset > 0 && /[\uD800-\uDBFF]/.test(reply[offset - 1]!) && /[\uDC00-\uDFFF]/.test(reply[offset] ?? ''))) return json({ error: 'Invalid offset.' }, 400)
        if (url.searchParams.get('version') !== replyVersion) return json({ error: 'Reply changed; reload history.' }, 409)
        const make = (text: string) => ({ text, nextOffset: offset + text.length < reply.length ? offset + text.length : null, replyVersion, totalCharacters: reply.length })
        // Six JSON bytes per code unit is the worst case (escaped controls).
        let text = prefix(reply.slice(offset), Math.floor((SEGMENT_BYTES - 512) / 6))
        while (bytes(make(text)) > SEGMENT_BYTES) text = prefix(text, Math.floor(text.length / 2))
        return json(make(text))
      }
      const turns = registry.history(botId).sort(compare)
      const limitValue = url.searchParams.get('limit') ?? '20'
      if (!/^[1-9][0-9]?$/.test(limitValue) || Number(limitValue) > 50) return json({ error: 'Invalid limit.' }, 400)
      let eligible = turns
      const before = url.searchParams.get('before')
      if (before !== null) {
        if (before.length > 512 || !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}$/.test(before)) return json({ error: 'Invalid cursor.' }, 400)
        const [payload, signature] = before.split('.') as [string, string]
        if (!timingSafeEqual(Buffer.from(signature), Buffer.from(sign(payload)))) return json({ error: 'Invalid cursor.' }, 400)
        let tuple: unknown
        try { tuple = JSON.parse(Buffer.from(payload, 'base64url').toString()) } catch { return json({ error: 'Invalid cursor.' }, 400) }
        if (!Array.isArray(tuple) || tuple.length !== 3 || tuple[0] !== botId || typeof tuple[1] !== 'string' || typeof tuple[2] !== 'string') return json({ error: 'Invalid cursor.' }, 400)
        const anchor = turns.find(turn => turn.id === tuple[2] && (turn.createdAt ?? '') === tuple[1])
        if (!anchor) return json({ error: 'Cursor unavailable.' }, 400)
        eligible = turns.filter(turn => compare(turn, anchor) < 0)
      }
      const selected: ReturnType<typeof project>[] = []
      const project = (turn: BotTurn) => projectClientTurn(turn, botId)
      const envelope = () => {
        const hasMore = eligible.length > selected.length
        return { bot, turns: selected, hasMore, before: hasMore && selected.length ? cursor(botId, eligible[eligible.length - selected.length]!) : null }
      }
      for (const turn of eligible.slice(-Number(limitValue)).reverse()) {
        selected.unshift(project(turn))
        if (bytes(envelope()) > PAGE_BYTES) { selected.shift(); break }
      }
      if (eligible.length && !selected.length) return json({ error: 'History metadata exceeds response budget.' }, 413)
      return json(envelope())
    })
  }
}
