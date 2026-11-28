import { request as httpRequest, type IncomingMessage, type ServerResponse } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { UserError } from '../shared/errors.ts'
import type { Store } from '../store/sqlite.ts'
import { createA2AReplayCache, inspectA2ARequest, signA2ARequest, verifyA2ARequest } from './a2a-auth.ts'
import type { AgentCollaborationPeer } from './agent-collaboration.ts'
import {
  AGENT_ARTIFACT_BODY_LIMIT, getAgentArtifactDeclaration, importAgentArtifactBody, readAgentArtifactBody,
  type AgentArtifactBodyScope, type AgentArtifactDeclaration,
} from './agent-artifact-bodies.ts'
import { isAgentPeerUrl } from './agent-peer-config.ts'

export const AGENT_ARTIFACT_PATH = '/a2a/artifact'
const BODY_LIMIT = 1024
const TIMEOUT_MS = 30_000
const CONTENT_TYPE = 'application/octet-stream'
const ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,99}$/
const ARTIFACT_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,95}$/
const FIELDS = ['to', 'attemptId', 'generation', 'artifactId', 'messageId', 'sizeBytes', 'sha256']

function signedBody(method: string, path: string, body: Buffer): Buffer {
  return Buffer.concat([Buffer.from(`lofibot-artifact-v1\n${method}\n${path}\n`), body])
}

interface ArtifactRequest extends AgentArtifactDeclaration {
  to: string
  attemptId: string
  generation: number
  artifactId: string
}

function requestFields(body: Buffer, instanceId: string): ArtifactRequest {
  const value: unknown = JSON.parse(body.toString('utf8'))
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error()
  const fields = value as Record<string, unknown>
  if (Object.keys(fields).length !== FIELDS.length || !FIELDS.every(key => Object.hasOwn(fields, key))) throw new Error()
  const { to, attemptId, generation, artifactId, messageId, sizeBytes, sha256 } = fields
  if (to !== instanceId || typeof attemptId !== 'string' || !ID.test(attemptId)
    || typeof artifactId !== 'string' || !ARTIFACT_ID.test(artifactId)
    || typeof generation !== 'number' || !Number.isInteger(generation) || generation < 1 || generation > 4
    || typeof messageId !== 'string' || !ID.test(messageId)
    || typeof sizeBytes !== 'number' || !Number.isSafeInteger(sizeBytes) || sizeBytes < 0
    || sizeBytes > AGENT_ARTIFACT_BODY_LIMIT || typeof sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(sha256)) {
    throw new Error()
  }
  return { to, attemptId, generation, artifactId, messageId, sizeBytes, sha256 }
}

async function readRequest(req: IncomingMessage): Promise<Buffer> {
  const declared = req.headers['content-length']
  if (typeof declared !== 'string' || !/^\d{1,4}$/.test(declared) || Number(declared) > BODY_LIMIT
    || req.headers['content-type'] !== 'application/json' || req.headers['content-encoding'] !== undefined) {
    throw new Error()
  }
  let total = 0
  const chunks: Buffer[] = []
  for await (const chunk of req) {
    total += chunk.length
    if (total > Number(declared)) throw new Error()
    chunks.push(chunk)
  }
  if (total !== Number(declared)) throw new Error()
  return Buffer.concat(chunks, total)
}

export function createAgentArtifactHandler(store: Store, instanceId: string, readPeers: () => AgentCollaborationPeer[]) {
  const replayCache = createA2AReplayCache()
  const resolveSecret = (id: string): Buffer => {
    const peers = readPeers()
    const peer = peers.find(item => item.id === id)
    if (!peer?.serveArtifacts || !peer.acceptTaskMessages || !peer.inboundSecret || !peer.outboundSecret) throw new Error()
    const secret = Buffer.from(peer.inboundSecret)
    if (peers.some(item => item.id !== id && [item.inboundSecret, item.outboundSecret]
      .some(key => key !== undefined && Buffer.from(key).equals(secret)))) throw new Error()
    return secret
  }
  let active = 0
  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    res.setHeader('Cache-Control', 'no-store')
    if (req.method !== 'POST' || req.url !== AGENT_ARTIFACT_PATH || active >= 4) {
      res.writeHead(active >= 4 ? 503 : 404, { Connection: 'close' }).end()
      return
    }
    active++
    const timer = setTimeout(() => res.destroy(), TIMEOUT_MS)
    try {
      const shape = inspectA2ARequest({ headers: req.headers })
      const secret = resolveSecret(shape.peerId)
      const body = await readRequest(req)
      if (!resolveSecret(shape.peerId).equals(secret)) throw new Error()
      const { peerId } = verifyA2ARequest({
        headers: req.headers, body: signedBody(req.method, req.url, body), secret, replayCache,
      })
      const { attemptId, generation, artifactId, messageId, sizeBytes, sha256 } = requestFields(body, instanceId)
      await readAgentArtifactBody(store, { instanceId, peerId, attemptId, generation, artifactId }, res, {
        declaration: { messageId, sizeBytes, sha256 },
        ready: length => res.writeHead(200, {
          'content-type': CONTENT_TYPE,
          'content-length': length,
          'x-content-type-options': 'nosniff',
        }),
      })
      res.end()
    } catch {
      if (res.headersSent) res.destroy()
      else if (!res.destroyed) res.writeHead(404, { Connection: 'close' }).end()
    } finally {
      clearTimeout(timer)
      active--
    }
  }
}

export function assertCurrentArtifactPeer(
  expected: AgentCollaborationPeer, readPeers: () => AgentCollaborationPeer[], requireServing = false,
): void {
  const current = readPeers().find(peer => peer.id === expected.id)
  if (!current || !isAgentPeerUrl(current.url) || !isAgentPeerUrl(expected.url)
    || new URL(current.url).href !== new URL(expected.url).href
    || !current.inboundSecret || !expected.inboundSecret
    || !current.outboundSecret || !expected.outboundSecret
    || !Buffer.from(current.inboundSecret).equals(Buffer.from(expected.inboundSecret))
    || !Buffer.from(current.outboundSecret).equals(Buffer.from(expected.outboundSecret))
    || (requireServing && (!current.serveArtifacts || !current.acceptTaskMessages))) {
    throw new UserError('Agent artifact peer authorization changed')
  }
}

export async function fetchAgentArtifactBody(
  store: Store, scope: AgentArtifactBodyScope, peer: AgentCollaborationPeer, readPeers: () => AgentCollaborationPeer[],
) {
  if (peer.id !== scope.peerId || !peer.inboundSecret || !peer.outboundSecret || !isAgentPeerUrl(peer.url)) {
    throw new UserError('Agent artifact peer needs explicit inbound and outbound configuration')
  }
  const url = new URL(peer.url)
  if (url.protocol === 'http:' && url.hostname === 'localhost') {
    throw new UserError('plain HTTP artifact transport requires a numeric loopback host')
  }
  url.pathname = AGENT_ARTIFACT_PATH
  const declaration = getAgentArtifactDeclaration(store, scope)
  const payload = Buffer.from(JSON.stringify({
    to: scope.peerId, attemptId: scope.attemptId, generation: scope.generation, artifactId: scope.artifactId,
    ...declaration,
  }))
  const { headers } = signA2ARequest({
    peerId: scope.instanceId, secret: peer.outboundSecret, body: signedBody('POST', url.pathname, payload),
  })
  const abort = new AbortController()
  const timer = setTimeout(() => abort.abort(), TIMEOUT_MS)
  let response: IncomingMessage | undefined
  try {
    response = await new Promise<IncomingMessage>((resolve, reject) => {
      const request = url.protocol === 'https:' ? httpsRequest : httpRequest
      const req = request(url, {
        method: 'POST', agent: false, signal: abort.signal,
        ...(url.protocol === 'https:' ? { rejectUnauthorized: true } : {}),
        headers: {
          ...headers, 'content-length': payload.length, 'content-type': 'application/json',
          'cache-control': 'no-store', 'accept-encoding': 'identity',
        },
      }, resolve)
      req.once('error', reject)
      req.end(payload)
    })
    if (response.statusCode !== 200 || response.headers['content-type'] !== CONTENT_TYPE
      || response.headers['content-length'] !== String(declaration.sizeBytes)
      || response.headers['content-encoding'] !== undefined) throw new Error()
    return await importAgentArtifactBody(store, scope, response, () => assertCurrentArtifactPeer(peer, readPeers))
  } catch {
    throw new UserError('Agent artifact transfer failed')
  } finally {
    clearTimeout(timer)
    response?.destroy()
  }
}
