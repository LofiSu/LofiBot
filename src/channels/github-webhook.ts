import { createHmac, timingSafeEqual } from 'node:crypto'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { OutboxRow, Trigger } from '../shared/types.ts'
import {
  githubCommentTrigger,
  githubIssueTrigger,
  parseRepo,
  GithubOutboxAdapter,
  type GithubComment,
  type GithubIssue,
  type GithubRepoRef,
  type GithubUser,
} from './github-source.ts'
import { IndeterminateDeliveryError, PermanentDeliveryError, type OutboundAdapter } from './outbox-adapter.ts'

export const GITHUB_WEBHOOK_PATH = '/webhooks/github'
const MAX_BODY_BYTES = 1024 * 1024
const REQUEST_TIMEOUT_MS = 8_000
const GITHUB_API = 'https://api.github.com'
const GH_LOGIN = /^[a-z0-9-]+$/
const ALLOWED_ASSOCIATIONS = new Set(['OWNER', 'MEMBER', 'COLLABORATOR'])

export interface GithubWebhookConfig {
  port: number
  repo: GithubRepoRef
  secret: string
  senderLogin: string
  token: string
  allowedActors: ReadonlySet<string>
}

export function resolveGithubWebhookConfig(env: NodeJS.ProcessEnv = process.env): GithubWebhookConfig | undefined {
  const rawPort = env.LOFIBOT_GITHUB_WEBHOOK_PORT
  if (rawPort === undefined) return undefined
  const port = Number(rawPort)
  if (!/^\d+$/.test(rawPort) || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('LOFIBOT_GITHUB_WEBHOOK_PORT must be a port from 1 to 65535')
  }
  const repo = env.LOFIBOT_GH_REPO?.trim()
  if (!repo || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) {
    throw new Error('LOFIBOT_GH_REPO must explicitly identify the webhook repository as owner/name')
  }
  const secret = env.LOFIBOT_GITHUB_WEBHOOK_SECRET
  if (!secret || Buffer.byteLength(secret) < 32 || !secret.trim()) {
    throw new Error('LOFIBOT_GITHUB_WEBHOOK_SECRET must be at least 32 bytes')
  }
  const senderLogin = env.LOFIBOT_GITHUB_OUTBOX_LOGIN?.trim().toLowerCase()
  if (!senderLogin || !GH_LOGIN.test(senderLogin)) {
    throw new Error('LOFIBOT_GITHUB_OUTBOX_LOGIN must match the GitHub account that sends replies')
  }
  const token = env.LOFIBOT_GITHUB_OUTBOX_TOKEN
  if (!token || !/^github_pat_[a-zA-Z0-9_]+$/.test(token)) {
    throw new Error('LOFIBOT_GITHUB_OUTBOX_TOKEN must supply a dedicated fine-grained GitHub token')
  }
  const allowedActors = new Set(env.LOFIBOT_GITHUB_WEBHOOK_ACTORS?.split(',').map(actor => actor.trim().toLowerCase()))
  if (!allowedActors.size || [...allowedActors].some(actor => !GH_LOGIN.test(actor) || actor === senderLogin)) {
    throw new Error('LOFIBOT_GITHUB_WEBHOOK_ACTORS must list trusted GitHub logins other than the reply account')
  }
  return { port, repo: parseRepo(repo.toLowerCase()), secret, senderLogin, token, allowedActors }
}

type JsonObject = Record<string, unknown>
type Enqueue = (trigger: Trigger, namespace: string) => 'accepted' | 'duplicate' | 'conflict'

function object(value: unknown): JsonObject | undefined {
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) return value as JsonObject
}

function positiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

function textOrNull(value: unknown): value is string | null {
  return value === null || typeof value === 'string'
}

function timestamp(value: unknown): value is string {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(value)
    && Number.isFinite(Date.parse(value))
}

function trustedActor(value: unknown, association: unknown, config: GithubWebhookConfig): GithubUser | undefined {
  const user = object(value)
  if (typeof association !== 'string' || !ALLOWED_ASSOCIATIONS.has(association)
    || user?.type !== 'User' || typeof user.login !== 'string' || !/^[A-Za-z0-9-]+$/.test(user.login)
    || user.login.toLowerCase() === config.senderLogin
    || !config.allowedActors.has(user.login.toLowerCase())) return
  return { login: user.login, type: 'User' }
}

function decodeIssue(value: JsonObject | undefined): GithubIssue | undefined {
  if (!value || !positiveInteger(value.id) || !positiveInteger(value.number) || !timestamp(value.created_at)
    || typeof value.title !== 'string' || !textOrNull(value.body)) return
  return {
    id: value.id, number: value.number, title: value.title, body: value.body, created_at: value.created_at,
  }
}

function decodeComment(value: JsonObject | undefined): GithubComment | undefined {
  if (!value || !positiveInteger(value.id) || !timestamp(value.created_at) || !textOrNull(value.body)) return
  return { id: value.id, body: value.body, created_at: value.created_at }
}

function decodeTrigger(body: JsonObject, event: string, config: GithubWebhookConfig): Trigger | undefined {
  const issuePayload = object(body.issue)
  if (issuePayload?.pull_request !== undefined) return
  const issue = decodeIssue(issuePayload)
  if (!issue) throw new Error('invalid issue')
  const commentPayload = object(body.comment)
  const subject = event === 'issues' ? issuePayload : commentPayload
  const user = trustedActor(subject?.user, subject?.author_association, config)
  const sender = object(body.sender)
  if (!user || sender?.type !== 'User' || typeof sender.login !== 'string'
    || sender.login.toLowerCase() !== user.login?.toLowerCase()) return

  let trigger: Trigger
  if (event === 'issues') {
    trigger = githubIssueTrigger(config.repo, { ...issue, user })
  } else {
    const comment = decodeComment(commentPayload)
    if (!comment) throw new Error('invalid comment')
    trigger = githubCommentTrigger(config.repo, issue, { ...comment, user })
  }
  // The shared converter's issue number alone aliases across repositories.
  const thread = `${config.repo.full}/issue:${issue.number}`
  return {
    ...trigger,
    threads: [{ source: 'github', id: thread }],
    ...(trigger.channel ? { channel: { ...trigger.channel, thread } } : {}),
  }
}

/** Keep both the outbound identity and destination fixed for this listener. */
export async function createGithubWebhookOutboxAdapter(
  config: GithubWebhookConfig,
  transport: typeof fetch = fetch,
): Promise<OutboundAdapter> {
  const { token, senderLogin } = config
  const repo = config.repo.full
  function call(path: string, init?: RequestInit): Promise<Response> {
    return transport(`${GITHUB_API}/${path}`, {
      ...init,
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'lofibot-github-webhook',
      },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      redirect: 'error',
    })
  }
  try {
    const response = await call('user')
    const account = response.ok ? object(await response.json()) : undefined
    if (typeof account?.login !== 'string' || account.login.toLowerCase() !== senderLogin) {
      throw new Error('identity mismatch')
    }
  } catch {
    throw new Error('GitHub Webhook could not verify the configured GitHub reply account')
  }
  const adapter = new GithubOutboxAdapter({
    async createIssueComment(issue, body) {
      let response: Response
      try {
        response = await call(`repos/${repo}/issues/${issue}/comments`, {
          method: 'POST',
          body: JSON.stringify({ body }),
        })
      } catch {
        throw new IndeterminateDeliveryError('GitHub comment request has no definitive response')
      }
      const rateLimited = response.status === 429 || (response.status === 403
        && (response.headers.has('retry-after') || response.headers.get('x-ratelimit-remaining') === '0'))
      if (response.status !== 201) {
        void response.body?.cancel().catch(() => undefined)
        if (rateLimited) throw new Error('GitHub comment API rate limit')
        if (response.status >= 400 && response.status < 500 && response.status !== 408) {
          throw new PermanentDeliveryError(`GitHub comment API rejected the request (${response.status})`)
        }
        throw new IndeterminateDeliveryError(`GitHub comment result is indeterminate (${response.status})`)
      }
      try {
        const comment = object(await response.json())
        if (positiveInteger(comment?.id)) return { id: comment.id }
      } catch {
        // The server accepted the POST, so failure to read its ID is uncertain.
      }
      throw new IndeterminateDeliveryError('GitHub comment response has no usable ID')
    },
  })
  const accepts = (row: OutboxRow): boolean => row.target.repo?.toLowerCase() === repo
  return {
    channel: adapter.channel,
    accepts,
    async send(row: OutboxRow) {
      if (!accepts(row) || !positiveInteger(Number(row.target.issue))) {
        throw new PermanentDeliveryError('GitHub outbox row is outside the configured repository or has no valid issue')
      }
      return adapter.send(row)
    },
  }
}

function signatureMatches(body: Buffer, signature: string | undefined, secret: string): boolean {
  if (!signature || !/^sha256=[a-f0-9]{64}$/.test(signature)) return false
  const expected = createHmac('sha256', secret).update(body).digest()
  return timingSafeEqual(expected, Buffer.from(signature.slice('sha256='.length), 'hex'))
}

function respond(response: ServerResponse, status: number): void {
  response.writeHead(status, { 'Cache-Control': 'no-store', 'Connection': 'close' })
  response.end()
}

export function createGithubWebhookHandler(config: GithubWebhookConfig, enqueue: Enqueue) {
  const namespace = `github:${config.repo.full}`
  return (request: IncomingMessage, response: ServerResponse): void => {
    if (request.url !== GITHUB_WEBHOOK_PATH) return respond(response, 404)
    if (request.method !== 'POST') return respond(response, 405)
    if (!/^application\/json(?:\s*;.*)?$/i.test(request.headers['content-type'] ?? '')) {
      return respond(response, 415)
    }
    const signature = request.headers['x-hub-signature-256']
    if (typeof signature !== 'string' || !/^sha256=[a-f0-9]{64}$/.test(signature)) return respond(response, 401)
    if (Number(request.headers['content-length']) > MAX_BODY_BYTES) return respond(response, 413)

    const chunks: Buffer[] = []
    let bytes = 0
    let tooLarge = false
    const timeout = setTimeout(() => request.destroy(), REQUEST_TIMEOUT_MS)
    response.once('close', () => clearTimeout(timeout))
    request.on('error', () => response.destroy())
    request.on('data', (chunk: Buffer) => {
      if (tooLarge) return
      bytes += chunk.length
      if (bytes > MAX_BODY_BYTES) {
        tooLarge = true
        chunks.length = 0
        respond(response, 413)
      } else {
        chunks.push(chunk)
      }
    })
    request.once('end', () => {
      if (tooLarge || response.destroyed) return
      const body = Buffer.concat(chunks, bytes)
      if (!signatureMatches(body, signature, config.secret)) return respond(response, 401)
      const event = request.headers['x-github-event']
      if (event !== 'issues' && event !== 'issue_comment' && event !== 'ping') return respond(response, 204)

      let trigger: Trigger | undefined
      try {
        const data = object(JSON.parse(body.toString('utf8')))
        if (!data) return respond(response, 400)
        const repo = object(data.repository)
        if (typeof repo?.full_name !== 'string' || repo.full_name.toLowerCase() !== config.repo.full) {
          return respond(response, 403)
        }
        if (event === 'ping' || data.action !== (event === 'issues' ? 'opened' : 'created')) {
          return respond(response, 204)
        }
        trigger = decodeTrigger(data, event, config)
      } catch {
        return respond(response, 400)
      }
      if (!trigger) return respond(response, 204)
      try {
        const result = enqueue(trigger, namespace)
        respond(response, result === 'conflict' ? 409 : result === 'duplicate' ? 204 : 202)
      } catch {
        respond(response, 503)
      }
    })
  }
}

export function startGithubWebhook(config: GithubWebhookConfig, enqueue: Enqueue) {
  const server = createServer({
    headersTimeout: REQUEST_TIMEOUT_MS,
    requestTimeout: REQUEST_TIMEOUT_MS,
    connectionsCheckingInterval: 500,
    maxHeaderSize: 8 * 1024,
  }, createGithubWebhookHandler(config, enqueue))
  const ready = new Promise<number>((resolve, reject) => {
    server.once('error', reject)
    server.listen(config.port, '127.0.0.1', () => {
      const address = server.address()
      if (!address || typeof address === 'string') return reject(new Error('GitHub Webhook bind did not return a port'))
      resolve(address.port)
    })
  })
  let closing: Promise<void> | undefined
  return {
    ready,
    close(): Promise<void> {
      return closing ??= ready.catch(() => undefined).then(() =>
        new Promise(resolve => server.close(() => resolve())),
      )
    },
  }
}
