import fs from 'node:fs'
import { createServer } from 'node:http'
import path from 'node:path'
import { isA2ASecret } from '../channels/a2a-auth.ts'
import { A2ARouter, type A2ADelivery } from '../channels/a2a.ts'
import {
  AgentCollaboration,
  linkAgentCollaborationToTicket,
  listAgentCollaborationAttempts,
  type AgentAnswerMessage,
  type AgentCollaborationPeer,
  type AgentEventMessage,
  type AgentTaskMessage,
} from '../channels/agent-collaboration.ts'
import { redactSecrets, secretValues } from '../env/sanitize.ts'
import { Store } from '../store/sqlite.ts'

const FILE = 'agent-peers.json'
const MAX_FILE_BYTES = 64 * 1024
const MAX_PEERS = 32
const ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,99}$/
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/
const USAGE = 'usage: lofibot agents peers | list [limit] | submit <peer> <task.json> | answer <peer> <answer.json> | event <peer> <event.json> | attach <peer> <attempt> <generation> <ticket-id> | listen <port>'

const MESSAGE_FIELDS = {
  submit: ['objective', 'allowedProfiles'],
  answer: ['inReplyTo', 'message'],
  event: ['kind', 'message', 'profile', 'artifact'],
} as const

interface PeerReference {
  id: string
  inboundSecretEnv?: string
  outboundSecretEnv?: string
  url?: string
  acceptTaskMessages: boolean
}

function readJson(file: string, label: string): unknown {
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

function exactObject(value: unknown, keys: readonly string[], error: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || Object.keys(value).some(key => !keys.includes(key))) throw new Error(error)
  return value as Record<string, unknown>
}

function isPeerUrl(value: unknown): value is string {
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

function readPeers(home: string): PeerReference[] {
  const invalid = 'invalid Agent peer configuration'
  const config = exactObject(readJson(path.join(home, FILE), FILE), ['peers'], invalid)
  if (!Array.isArray(config.peers) || config.peers.length > MAX_PEERS) throw new Error(invalid)
  const ids = new Set<string>()
  return config.peers.map(value => {
    const raw = exactObject(value, ['id', 'url', 'inboundSecretEnv', 'outboundSecretEnv', 'acceptTaskMessages'], invalid)
    const { id, url, inboundSecretEnv, outboundSecretEnv, acceptTaskMessages } = raw
    if (typeof id !== 'string' || !ID.test(id) || ids.has(id)
      || (inboundSecretEnv !== undefined && (typeof inboundSecretEnv !== 'string' || !ENV_NAME.test(inboundSecretEnv)))
      || (outboundSecretEnv !== undefined && (typeof outboundSecretEnv !== 'string' || !ENV_NAME.test(outboundSecretEnv)))
      || (url !== undefined && !isPeerUrl(url))
      || (url === undefined) !== (outboundSecretEnv === undefined)
      || (!inboundSecretEnv && !outboundSecretEnv)
      || (acceptTaskMessages !== undefined && typeof acceptTaskMessages !== 'boolean')
      || (acceptTaskMessages === true && !inboundSecretEnv)) {
      throw new Error(invalid)
    }
    ids.add(id)
    return {
      id, acceptTaskMessages: acceptTaskMessages === true,
      ...(inboundSecretEnv ? { inboundSecretEnv } : {}),
      ...(outboundSecretEnv ? { outboundSecretEnv, url: url as string } : {}),
    }
  })
}

function resolvePeers(peers: readonly PeerReference[], env: NodeJS.ProcessEnv): AgentCollaborationPeer[] {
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
    ...(peer.inboundSecretEnv ? { inboundSecret: resolve(peer.inboundSecretEnv) } : {}),
    ...(peer.outboundSecretEnv ? { url: peer.url, outboundSecret: resolve(peer.outboundSecretEnv) } : {}),
  }))
}

function boundedNumber(raw: string, minimum: number, maximum: number): number {
  const number = Number(raw)
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(number) || number < minimum || number > maximum) {
    throw new Error(USAGE)
  }
  return number
}

export async function runAgentCollaborationCommand(home: string, args: string[], env = process.env): Promise<void> {
  const [action, target, file] = args
  if (action === '--help' && args.length === 1) { console.log(USAGE); return }
  const inspect = action === 'peers' && args.length === 1
  const list = action === 'list' && args.length <= 2
  const listen = action === 'listen' && args.length === 2
  const attach = action === 'attach' && args.length === 5
  const send = args.length === 3 && (action === 'submit' || action === 'answer' || action === 'event') ? action : undefined
  if (!inspect && !list && !listen && !send && !attach) throw new Error(USAGE)
  const references = readPeers(home)
  if (inspect) {
    console.log(JSON.stringify(references.map(peer => ({
      id: peer.id, inbound: Boolean(peer.inboundSecretEnv), outbound: Boolean(peer.outboundSecretEnv),
      acceptTaskMessages: peer.acceptTaskMessages,
    }))))
    return
  }

  const instanceId = env.LOFIBOT_INSTANCE_ID?.trim() || 'local'
  if (!ID.test(instanceId)) throw new Error('invalid local Agent collaboration instance id')
  if (list) {
    const limit = target === undefined ? 50 : boundedNumber(target, 1, 100)
    if (!fs.existsSync(path.join(home, 'lofibot.db'))) { console.log('[]'); return }
    const store = Store.openReadOnly(home)
    const ids = new Set(references.map(peer => peer.id))
    try {
      console.log(JSON.stringify(listAgentCollaborationAttempts(store, instanceId, peer => ids.has(peer)).slice(-limit)))
    } finally {
      store.close()
    }
    return
  }

  if (attach) {
    if (!references.some(peer => peer.id === target && peer.outboundSecretEnv)) {
      throw new Error('destination is not an explicitly configured outbound Agent peer')
    }
    const generation = boundedNumber(args[3]!, 1, 4)
    const store = new Store(home)
    try {
      linkAgentCollaborationToTicket(store, instanceId, target!, file!, generation, args[4]!)
      console.log(JSON.stringify({ peerId: target, attemptId: file, generation, ticketId: args[4] }))
    } finally {
      store.close()
    }
    return
  }

  const peers = resolvePeers(references, env)
  const knownSecrets = [
    ...secretValues(env),
    ...peers.flatMap(peer => [peer.inboundSecret, peer.outboundSecret])
      .filter((secret): secret is string => typeof secret === 'string'),
  ]
  const port = listen ? boundedNumber(target!, 0, 65535) : undefined
  if (listen && !peers.some(peer => peer.inboundSecret)) throw new Error('no Agent peer can authenticate inbound messages')
  if (send && !peers.some(peer => peer.id === target && peer.outboundSecret)) {
    throw new Error('destination is not an explicitly configured outbound Agent peer')
  }
  const store = new Store(home)
  try {
    const service = new AgentCollaboration(store, instanceId, new A2ARouter(), peers, text => redactSecrets(text, knownSecrets))
    if (port !== undefined) {
      await listenOnLoopback(service, port)
      return
    }
    if (!send) throw new Error(USAGE)
    const fields = ['attemptId', 'generation', 'messageId', ...MESSAGE_FIELDS[send]]
    const message = exactObject(readJson(file!, 'Agent message'), fields, 'invalid Agent message')
    let result: A2ADelivery
    switch (send) {
      case 'submit':
        result = await service.submit(target!, message as unknown as AgentTaskMessage)
        break
      case 'answer':
        result = await service.sendAnswer(target!, message as unknown as AgentAnswerMessage)
        break
      case 'event':
        result = await service.sendEvent(target!, message as unknown as AgentEventMessage)
        break
    }
    console.log(JSON.stringify({ status: result.status, delivered: result.delivered, persisted: result.persisted }))
    if (result.status !== 'delivered') process.exitCode = 1
  } finally {
    store.close()
  }
}

async function listenOnLoopback(service: AgentCollaboration, port: number): Promise<void> {
  const server = createServer((request, response) => { void service.handler(request, response) })
  const stop = (): void => {
    server.close()
    server.closeAllConnections()
  }
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.once('close', resolve)
      server.listen(port, '127.0.0.1', () => {
        const address = server.address()
        if (address && typeof address !== 'string') {
          console.log(`agents listening http://127.0.0.1:${address.port}/a2a`)
        }
      })
    })
  } finally {
    process.off('SIGTERM', stop)
    process.off('SIGINT', stop)
  }
}
