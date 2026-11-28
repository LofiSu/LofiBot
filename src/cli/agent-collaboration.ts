import fs from 'node:fs'
import { createServer } from 'node:http'
import type { A2AHttpHandler } from '../channels/a2a-http.ts'
import { AGENT_ARTIFACT_PATH, assertCurrentArtifactPeer, createAgentArtifactHandler, fetchAgentArtifactBody } from '../channels/agent-artifact-transport.ts'
import path from 'node:path'
import type { Readable } from 'node:stream'
import { importAgentArtifactBody, readAgentArtifactBody } from '../channels/agent-artifact-bodies.ts'
import { AGENT_CONTEXT_HTTP_PATH, AGENT_LIVE_GMAIL_CONTEXT_HTTP_PATH, createAgentContextHandler, pullAgentContext } from '../channels/agent-context-http.ts'
import { assertUniqueAgentPeerSecrets, exactAgentObject, readAgentJson, readAgentPeers, resolveAgentPeers } from '../channels/agent-peer-config.ts'
import { A2ARouter, type A2ADelivery } from '../channels/a2a.ts'
import {
  AgentCollaboration,
  linkAgentCollaborationToTicket,
  listAgentCollaborationAttempts,
  type AgentAnswerMessage,
  type AgentEventMessage,
  type AgentTaskMessage,
} from '../channels/agent-collaboration.ts'
import { loadAgentDelegations } from '../harness/agent-delegation.ts'
import { inspectAgentPeerQuestion, observeAgentPeerQuestions, replyToAgentPeerQuestion } from '../harness/agent-peer-questions.ts'
import { redactSecrets, secretValues } from '../env/sanitize.ts'
import { Store } from '../store/sqlite.ts'

const ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,99}$/
const USAGE = [
  'usage: lofibot agents peers | list [limit] | submit <peer> <task.json> | answer <peer> <answer.json> | event <peer> <event.json>',
  'attach <peer> <attempt> <generation> <ticket-id>',
  'artifact-import <peer> <attempt> <generation> <ticket-id> <artifact-id>',
  'artifact-read <peer> <attempt> <generation> <ticket-id> <artifact-id>',
  'artifact-register <peer> <attempt> <generation> <artifact-id>',
  'artifact-fetch <peer> <attempt> <generation> <ticket-id> <artifact-id>',
  'listen <port> [--serve-artifacts] [--allow-cached-context] [--allow-live-gmail-context]',
  'pull-context <peer> <ticket> <attempt> <generation> <grant> <item>@<revision> [--require-live-gmail]',
  'question <ticket> <peer> <attempt> <generation> <message>',
  'reply-question <ticket> <peer> <attempt> <generation> <message>',
].join(' | ')

const MESSAGE_FIELDS = {
  submit: ['objective', 'allowedProfiles'],
  answer: ['inReplyTo', 'message'],
  event: ['kind', 'message', 'profile', 'artifact'],
} as const

function boundedNumber(raw: string, minimum: number, maximum: number): number {
  const number = Number(raw)
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(number) || number < minimum || number > maximum) {
    throw new Error(USAGE)
  }
  return number
}

async function readOwnerReply(input: Readable): Promise<string> {
  if (input === process.stdin && process.stdin.isTTY) throw new Error('redirect the owner reply to stdin')
  const chunks: Buffer[] = []
  let bytes = 0
  try {
    for await (const chunk of input) {
      if (!Buffer.isBuffer(chunk)) throw new Error()
      bytes += chunk.length
      if (bytes > 4_000) throw new Error()
      chunks.push(chunk)
    }
    const message = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, bytes)).trim()
    if (message) return message
  } catch { /* Report only the format limit, never the owner text. */ }
  throw new Error('owner reply must be nonempty UTF-8 of at most 4000 bytes')
}

export async function runAgentCollaborationCommand(home: string, args: string[], env = process.env, input: Readable = process.stdin): Promise<void> {
  const [action, target, file] = args
  if (action === '--help' && args.length === 1) { console.log(USAGE); return }
  const inspect = action === 'peers' && args.length === 1
  const list = action === 'list' && args.length <= 2
  const listenerOptions = args.slice(2)
  const listen = action === 'listen' && target !== undefined
    && new Set(listenerOptions).size === listenerOptions.length
    && listenerOptions.every(option => option === '--serve-artifacts' || option === '--allow-cached-context' || option === '--allow-live-gmail-context')
  const serveArtifacts = listen && listenerOptions.includes('--serve-artifacts')
  const allowCachedContext = listen && listenerOptions.includes('--allow-cached-context')
  const allowLiveGmailContext = listen && listenerOptions.includes('--allow-live-gmail-context')
  const registerArtifact = action === 'artifact-register' && args.length === 5
  const fetchArtifact = action === 'artifact-fetch' && args.length === 6
  const liveGmailPull = action === 'pull-context' && args.length === 8 && args[7] === '--require-live-gmail'
  const pull = action === 'pull-context' && (args.length === 7 || liveGmailPull)
  const question = (action === 'question' || action === 'reply-question') && args.length === 6
  const attach = action === 'attach' && args.length === 5
  const artifactBody = args.length === 6 && (action === 'artifact-import' || action === 'artifact-read')
  const send = args.length === 3 && (action === 'submit' || action === 'answer' || action === 'event') ? action : undefined
  if (!inspect && !list && !listen && !send && !attach && !pull && !question && !artifactBody && !registerArtifact && !fetchArtifact) {
    throw new Error(USAGE)
  }
  const references = readAgentPeers(home)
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

  const readAgentPolicy = () => loadAgentDelegations(home, env, { verifyAllPeerSecrets: true })
  if (question) {
    const scope = {
      instanceId, peerId: file!, attemptId: args[3]!, generation: boundedNumber(args[4]!, 1, 4), messageId: args[5]!,
    }
    const message = action === 'reply-question' ? await readOwnerReply(input) : undefined
    const store = message === undefined ? Store.openReadOnly(home) : new Store(home)
    try {
      const result = message === undefined
        ? inspectAgentPeerQuestion(store, scope, target!, readAgentPolicy)
        : await replyToAgentPeerQuestion(store, scope, target!, message, readAgentPolicy,
          (text, additionalSecrets) => redactSecrets(text, [...secretValues(env), ...additionalSecrets]))
      console.log(JSON.stringify(result))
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

  if (artifactBody) {
    if (!references.some(peer => peer.id === target && peer.inboundSecretEnv && peer.outboundSecretEnv)) {
      throw new Error('Agent artifact peer needs explicit inbound and outbound configuration')
    }
    const scope = {
      instanceId, peerId: target!, attemptId: file!, generation: boundedNumber(args[3]!, 1, 4),
      ticketId: args[4]!, artifactId: args[5]!,
    }
    const importing = action === 'artifact-import'
    if (importing && process.stdin.isTTY) throw new Error('redirect the independently acquired artifact file to stdin')
    if (!importing && process.stdout.isTTY) throw new Error('redirect artifact bytes to a file or pipe')
    const store = importing ? new Store(home) : Store.openReadOnly(home)
    try {
      if (importing) console.log(JSON.stringify(await importAgentArtifactBody(store, scope, process.stdin)))
      else await readAgentArtifactBody(store, scope, process.stdout)
    } finally {
      store.close()
    }
    return
  }

  const peers = resolveAgentPeers(references, env)
  const readPeers = () => resolveAgentPeers(readAgentPeers(home), env)
  if (pull) {
    assertUniqueAgentPeerSecrets(peers)
    const peer = peers.find(peer => peer.id === target)
    if (!peer?.url || !peer.outboundSecret) throw new Error('destination is not an explicitly configured outbound Agent peer')
    const [,, ticketId, attemptId, rawGeneration, grantId, rawRef] = args as [string, string, string, string, string, string, string]
    const ref = /^([a-f0-9]{64})@([1-9]\d*)$/.exec(rawRef)
    if (!ref) throw new Error(USAGE)
    const result = await pullAgentContext({
      mode: liveGmailPull ? 'live-gmail' : 'cached', recipientOwnerId: peer.id,
      configuredUrl: peer.url, secret: peer.outboundSecret,
      request: {
        peerId: instanceId, ticketId, attemptId, generation: boundedNumber(rawGeneration, 1, 4), grantId,
        ref: { itemId: ref[1]!, revision: boundedNumber(ref[2]!, 1, Number.MAX_SAFE_INTEGER) },
      },
    })
    console.log(JSON.stringify(result))
    return
  }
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
    const service = new AgentCollaboration(store, instanceId, new A2ARouter(), peers, text => redactSecrets(text, knownSecrets),
      observeAgentPeerQuestions(store, readAgentPolicy))
    if (port !== undefined) {
      const artifacts = serveArtifacts
        ? createAgentArtifactHandler(store, instanceId, readPeers)
        : undefined
      const contextOptions = { store, home, ownerId: instanceId, env, redact: (text: string) => redactSecrets(text, knownSecrets) }
      const context = allowCachedContext ? createAgentContextHandler(contextOptions) : undefined
      const liveGmailContext = allowLiveGmailContext ? createAgentContextHandler(contextOptions, 'live-gmail') : undefined
      await listenOnLoopback(service, port, { artifacts, context, liveGmailContext })
      return
    }
    if (registerArtifact || fetchArtifact) {
      const peer = peers.find(item => item.id === target)
      if (!peer?.inboundSecret || !peer.outboundSecret) throw new Error('Agent artifact peer needs explicit inbound and outbound configuration')
      const scope = {
        instanceId, peerId: peer.id, attemptId: file!, generation: boundedNumber(args[3]!, 1, 4),
        artifactId: (registerArtifact ? args[4] : args[5])!,
      }
      if (registerArtifact) {
        if (!peer.serveArtifacts) throw new Error('Agent artifact producer requires an explicitly enabled artifact recipient')
        if (process.stdin.isTTY) throw new Error('redirect the artifact file to stdin')
        console.log(JSON.stringify(await importAgentArtifactBody(store, scope, process.stdin, () => {
          assertCurrentArtifactPeer(peer, readPeers, true)
        })))
      } else {
        console.log(JSON.stringify(await fetchAgentArtifactBody(store, { ...scope, ticketId: args[4]! }, peer, readPeers)))
      }
      return
    }
    if (!send) throw new Error(USAGE)
    const fields = ['attemptId', 'generation', 'messageId', ...MESSAGE_FIELDS[send]]
    const message = exactAgentObject(readAgentJson(file!, 'Agent message'), fields, 'invalid Agent message')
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

async function listenOnLoopback(
  service: AgentCollaboration,
  port: number,
  { artifacts, context, liveGmailContext }: {
    artifacts?: A2AHttpHandler; context?: A2AHttpHandler; liveGmailContext?: A2AHttpHandler
  },
): Promise<void> {
  const server = createServer({ headersTimeout: 5_000, requestTimeout: 30_000, connectionsCheckingInterval: 1_000 }, (request, response) => {
    let handler = service.handler
    if (request.url === AGENT_ARTIFACT_PATH && artifacts) handler = artifacts
    if (request.url === AGENT_CONTEXT_HTTP_PATH && context) handler = context
    if (request.url === AGENT_LIVE_GMAIL_CONTEXT_HTTP_PATH && liveGmailContext) handler = liveGmailContext
    void handler(request, response)
  })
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
