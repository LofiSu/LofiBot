import { createHmac } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { isA2ASecret } from './a2a-auth.ts'
import type { AgentCollaborationPeer } from './agent-collaboration.ts'

const FILE = 'agent-peers.json'
const MAX_FILE_BYTES = 64 * 1024
const MAX_PEERS = 32
const ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,99}$/
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/
interface PeerReference {
  id: string
  inboundSecretEnv?: string
  outboundSecretEnv?: string
  url?: string
  acceptTaskMessages: boolean
  serveArtifacts: boolean
  allowMainArtifactFetch: boolean
}

export function readAgentJson(file: string, label: string): unknown {
  let descriptor: number | undefined
  try {
    descriptor = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK)
    if (!fs.fstatSync(descriptor).isFile()) throw new Error()
    const buffer = Buffer.alloc(MAX_FILE_BYTES + 1)
    let offset = 0
    while (offset < buffer.length) {
      const size = fs.readSync(descriptor, buffer, offset, buffer.length - offset, null)
      if (size === 0) return JSON.parse(buffer.subarray(0, offset).toString('utf8'))
      offset += size
    }
    throw new Error()
  } catch {
    throw new Error(`cannot read ${label} as a JSON file of at most ${MAX_FILE_BYTES} bytes`)
  } finally {
    if (descriptor !== undefined) fs.closeSync(descriptor)
  }
}

export function exactAgentObject(value: unknown, keys: readonly string[], error: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || Object.keys(value).some(key => !keys.includes(key))) throw new Error(error)
  return value as Record<string, unknown>
}

export function isAgentPeerUrl(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 2048) return false
  try {
    const url = new URL(value)
    return !url.username && !url.password && !url.search && !url.hash && url.pathname === '/a2a'
      && (url.protocol === 'https:' || (url.protocol === 'http:'
        && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)))
  } catch {
    return false
  }
}

export function readAgentPeers(home: string): PeerReference[] {
  const invalid = 'invalid Agent peer configuration'
  const config = exactAgentObject(readAgentJson(path.join(home, FILE), FILE), ['peers'], invalid)
  if (!Array.isArray(config.peers) || config.peers.length > MAX_PEERS) throw new Error(invalid)
  const ids = new Set<string>()
  return config.peers.map(value => {
    const raw = exactAgentObject(value, ['id', 'url', 'inboundSecretEnv', 'outboundSecretEnv', 'acceptTaskMessages', 'serveArtifacts', 'allowMainArtifactFetch'], invalid)
    const { id, url, inboundSecretEnv, outboundSecretEnv, acceptTaskMessages, serveArtifacts, allowMainArtifactFetch } = raw
    if (typeof id !== 'string' || !ID.test(id) || ids.has(id)
      || (inboundSecretEnv !== undefined && (typeof inboundSecretEnv !== 'string' || !ENV_NAME.test(inboundSecretEnv)))
      || (outboundSecretEnv !== undefined && (typeof outboundSecretEnv !== 'string' || !ENV_NAME.test(outboundSecretEnv)))
      || (url !== undefined && !isAgentPeerUrl(url))
      || (url === undefined) !== (outboundSecretEnv === undefined)
      || (!inboundSecretEnv && !outboundSecretEnv)
      || (acceptTaskMessages !== undefined && typeof acceptTaskMessages !== 'boolean')
      || (acceptTaskMessages === true && !inboundSecretEnv)
      || (serveArtifacts !== undefined && typeof serveArtifacts !== 'boolean')
      || (serveArtifacts === true && (!acceptTaskMessages || !outboundSecretEnv))
      || (allowMainArtifactFetch !== undefined && typeof allowMainArtifactFetch !== 'boolean')
      || (allowMainArtifactFetch === true && (!inboundSecretEnv || !outboundSecretEnv))) {
      throw new Error(invalid)
    }
    ids.add(id)
    return {
      id, acceptTaskMessages: acceptTaskMessages === true, serveArtifacts: serveArtifacts === true,
      allowMainArtifactFetch: allowMainArtifactFetch === true,
      ...(inboundSecretEnv ? { inboundSecretEnv } : {}),
      ...(outboundSecretEnv ? { outboundSecretEnv, url: url as string } : {}),
    }
  })
}

export function resolveAgentPeers(peers: readonly PeerReference[], env: NodeJS.ProcessEnv): AgentCollaborationPeer[] {
  const resolve = (name: string): string => {
    const secret = env[name]
    if (typeof secret !== 'string' || !isA2ASecret(secret)) {
      throw new Error('configured Agent peer has a missing or invalid secret environment value')
    }
    return secret
  }
  return peers.map(peer => ({
    id: peer.id,
    acceptTaskMessages: peer.acceptTaskMessages,
    serveArtifacts: peer.serveArtifacts,
    allowMainArtifactFetch: peer.allowMainArtifactFetch,
    ...(peer.inboundSecretEnv ? { inboundSecret: resolve(peer.inboundSecretEnv) } : {}),
    ...(peer.outboundSecretEnv ? { url: peer.url, outboundSecret: resolve(peer.outboundSecretEnv) } : {}),
  }))
}


export function assertUniqueAgentPeerSecrets(peers: readonly AgentCollaborationPeer[]): void {
  const owners = new Map<string, string>()
  for (const peer of peers) {
    for (const secret of [peer.inboundSecret, peer.outboundSecret]) {
      if (secret === undefined) continue
      const key = createHmac('sha256', secret).update('lofibot.agent.peer-key-identity.v1').digest('hex')
      const owner = owners.get(key)
      if (owner && owner !== peer.id) throw new Error('Agent collaboration secrets must be unique per peer')
      owners.set(key, peer.id)
    }
  }
}
