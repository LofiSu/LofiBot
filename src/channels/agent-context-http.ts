import type { A2AHttpHandler } from './a2a-http.ts'
import { BodyTooLargeError, isJsonContentType, readRawBody, sendJson } from './a2a-http.ts'
import { createA2AReplayCache, inspectA2ARequest, signA2ARequest, type A2ASecret } from './a2a-auth.ts'
import {
  agentContextProtocol, AGENT_CONTEXT_MAX_REQUEST_BYTES, parseAgentCachedContextRequest,
  resolveAgentCachedContext, resolveAgentLiveGmailContext, type AgentContextReleaseMode, type AgentContextRequest,
} from '../harness/agent-context.ts'

export const AGENT_CONTEXT_HTTP_PATH = '/agent-cached-context/v1'
export const AGENT_LIVE_GMAIL_CONTEXT_HTTP_PATH = '/agent-live-gmail-context/v1'

function contextPath(mode: AgentContextReleaseMode): string {
  return mode === 'cached' ? AGENT_CONTEXT_HTTP_PATH : AGENT_LIVE_GMAIL_CONTEXT_HTTP_PATH
}
const maxResponseBytes = 32_768
const timeoutMs = 5_000
type ContextResolverOptions = Omit<Parameters<typeof resolveAgentLiveGmailContext>[0], 'body' | 'headers' | 'replayCache' | 'signal'>

export function createAgentContextHandler(options: ContextResolverOptions, mode: AgentContextReleaseMode = 'cached'): A2AHttpHandler {
  const replayCache = createA2AReplayCache()
  return async (req, res) => {
    res.setHeader('connection', 'close')
    if (req.url !== contextPath(mode)) {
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
    const abort = new AbortController()
    const disconnect = () => abort.abort()
    res.once('close', disconnect)
    const timer = setTimeout(() => {
      abort.abort()
      req.destroy()
    }, timeoutMs)
    try {
      const body = await readRawBody(req, AGENT_CONTEXT_MAX_REQUEST_BYTES)
      const input = { ...options, body, headers: req.headers, replayCache }
      const excerpt = mode === 'cached'
        ? resolveAgentCachedContext(input)
        : await resolveAgentLiveGmailContext({ ...input, signal: abort.signal })
      if (!excerpt) sendJson(res, 403, { error: 'context unavailable' })
      else sendJson(res, 200, excerpt)
    } catch (error) {
      sendJson(res, error instanceof BodyTooLargeError ? 413 : 503, { error: 'context unavailable' })
    } finally {
      clearTimeout(timer)
      res.off('close', disconnect)
    }
  }
}

function contextEndpoint(configuredUrl: string, mode: AgentContextReleaseMode): string {
  const url = new URL(configuredUrl)
  if (url.username || url.password || url.pathname !== '/a2a' || url.search || url.hash
    || (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['127.0.0.1', '[::1]'].includes(url.hostname)))) {
    throw new Error('cached context requires a configured HTTPS or numeric loopback Agent endpoint')
  }
  if (url.protocol === 'https:' && process.env.NODE_TLS_REJECT_UNAUTHORIZED === '0') {
    throw new Error('cached context HTTPS requires certificate verification')
  }
  url.pathname = contextPath(mode)
  return url.href
}

export async function pullAgentContext(input: {
  configuredUrl: string
  secret: A2ASecret
  request: AgentContextRequest
  fetch?: typeof globalThis.fetch
  mode?: AgentContextReleaseMode
  recipientOwnerId?: string
}): Promise<{ text: string; truncated: boolean }> {
  const { configuredUrl, secret, request, fetch = globalThis.fetch, mode = 'cached', recipientOwnerId } = input
  const endpoint = contextEndpoint(configuredUrl, mode)
  const body = JSON.stringify({
    protocol: agentContextProtocol(mode), ...request,
    ...(mode === 'live-gmail' ? { to: recipientOwnerId } : {}),
  })
  if (!parseAgentCachedContextRequest(body, mode)) throw new Error('invalid cached context request')
  const failure = mode === 'cached' ? 'cached context unavailable' : 'live Gmail context unavailable'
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
      throw new Error(failure)
    }
    const reader = response.body.getReader()
    const chunks: Buffer[] = []
    let byteLength = 0
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        byteLength += value.byteLength
        if (byteLength > maxResponseBytes) throw new Error(failure)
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
      throw new Error(failure)
    }
    return { text: value.text, truncated: value.truncated }
  } catch {
    throw new Error(failure)
  }
}

export { pullAgentContext as pullAgentCachedContext }
