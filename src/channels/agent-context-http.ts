import type { A2AHttpHandler } from './a2a-http.ts'
import { BodyTooLargeError, isJsonContentType, readRawBody, sendJson } from './a2a-http.ts'
import { createA2AReplayCache, inspectA2ARequest, signA2ARequest, type A2ASecret } from './a2a-auth.ts'
import {
  AGENT_CACHED_CONTEXT_PROTOCOL, AGENT_CONTEXT_MAX_REQUEST_BYTES, parseAgentCachedContextRequest,
  resolveAgentCachedContext, type AgentContextRequest,
} from '../harness/agent-context.ts'

export const AGENT_CONTEXT_HTTP_PATH = '/agent-cached-context/v1'
const maxResponseBytes = 32_768
const timeoutMs = 5_000
type ContextResolverOptions = Omit<Parameters<typeof resolveAgentCachedContext>[0], 'body' | 'headers' | 'replayCache'>

export function createAgentContextHandler(options: ContextResolverOptions): A2AHttpHandler {
  const replayCache = createA2AReplayCache()
  return async (req, res) => {
    res.setHeader('connection', 'close')
    if (req.url !== AGENT_CONTEXT_HTTP_PATH) {
      sendJson(res, 404, { error: 'not found' })
      return
    }
    if (req.method !== 'POST') {
      res.setHeader('allow', 'POST')
      sendJson(res, 405, { error: 'method not allowed' })
      return
    }
    if (!isJsonContentType(req)) {
      sendJson(res, 400, { error: 'bad request' })
      return
    }
    try {
      inspectA2ARequest({ headers: req.headers })
    } catch {
      sendJson(res, 403, { error: 'context unavailable' })
      return
    }
    if (Number(req.headers['content-length']) > AGENT_CONTEXT_MAX_REQUEST_BYTES) {
      sendJson(res, 413, { error: 'request too large' })
      return
    }

    // The absolute timer defeats partial-body drip feeds as well as idle reads.
    const timer = setTimeout(() => req.destroy(), timeoutMs)
    try {
      const body = await readRawBody(req, AGENT_CONTEXT_MAX_REQUEST_BYTES)
      const excerpt = resolveAgentCachedContext({ ...options, body, headers: req.headers, replayCache })
      if (!excerpt) sendJson(res, 403, { error: 'context unavailable' })
      else sendJson(res, 200, excerpt)
    } catch (error) {
      sendJson(res, error instanceof BodyTooLargeError ? 413 : 503, { error: 'context unavailable' })
    } finally {
      clearTimeout(timer)
    }
  }
}

function contextEndpoint(configuredUrl: string): string {
  const url = new URL(configuredUrl)
  if (url.username || url.password || url.pathname !== '/a2a' || url.search || url.hash
    || (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['127.0.0.1', '[::1]'].includes(url.hostname)))) {
    throw new Error('cached context requires a configured HTTPS or numeric loopback Agent endpoint')
  }
  if (url.protocol === 'https:' && process.env.NODE_TLS_REJECT_UNAUTHORIZED === '0') {
    throw new Error('cached context HTTPS requires certificate verification')
  }
  url.pathname = AGENT_CONTEXT_HTTP_PATH
  return url.href
}

export async function pullAgentCachedContext(input: {
  configuredUrl: string
  secret: A2ASecret
  request: AgentContextRequest
  fetch?: typeof globalThis.fetch
}): Promise<{ text: string; truncated: boolean }> {
  const { configuredUrl, secret, request, fetch = globalThis.fetch } = input
  const endpoint = contextEndpoint(configuredUrl)
  const body = JSON.stringify({ protocol: AGENT_CACHED_CONTEXT_PROTOCOL, ...request })
  if (!parseAgentCachedContextRequest(body)) throw new Error('invalid cached context request')
  try {
    const { headers } = signA2ARequest({ peerId: request.peerId, secret, body })
    const response = await fetch(endpoint, {
      method: 'POST', body, redirect: 'error', cache: 'no-store',
      signal: AbortSignal.timeout(timeoutMs),
      headers: { ...headers, 'content-type': 'application/json' },
    })
    if (!response.ok || !response.body || response.headers.get('cache-control') !== 'no-store'
      || Number(response.headers.get('content-length')) > maxResponseBytes) {
      await response.body?.cancel()
      throw new Error('cached context unavailable')
    }
    const reader = response.body.getReader()
    const chunks: Buffer[] = []
    let byteLength = 0
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        byteLength += value.byteLength
        if (byteLength > maxResponseBytes) throw new Error('cached context unavailable')
        chunks.push(Buffer.from(value))
      }
    } finally {
      await reader.cancel().catch(() => undefined)
      reader.releaseLock()
    }
    const value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))) as {
      ref?: { itemId?: unknown; revision?: unknown }; text?: unknown; truncated?: unknown
    }
    if (value?.ref?.itemId !== request.ref.itemId || value?.ref?.revision !== request.ref.revision
      || typeof value.text !== 'string' || Buffer.byteLength(value.text) > 4_096 || typeof value.truncated !== 'boolean') {
      throw new Error('cached context unavailable')
    }
    return { text: value.text, truncated: value.truncated }
  } catch {
    throw new Error('cached context unavailable')
  }
}
