import { createHmac, timingSafeEqual } from 'node:crypto'
import { createServer } from 'node:http'
import type { BennyReports } from '../core/workflow-benny-report.ts'

interface SlackAdmission {
  signingSecret: string
  appId: string
  workspace: string
  channels: ReadonlyMap<string, { owner: string; project: string }>
}

type SlackAdmissionResult =
  | { kind: 'rejected' }
  | { kind: 'ignored' }
  | { kind: 'challenge'; challenge: string }
  | { kind: 'recorded'; reportId: string }

export function receiveBennySlackEvent(
  request: { body: Buffer; timestamp?: string; signature?: string },
  config: SlackAdmission, reports: BennyReports, nowMs = Date.now(),
): SlackAdmissionResult {
  const { body, timestamp, signature } = request
  if (!config.signingSecret || body.length === 0 || body.length > 64 * 1024
    || !timestamp || !/^[0-9]{1,12}$/.test(timestamp) || !Number.isFinite(nowMs)
    || Math.abs(nowMs - Number(timestamp) * 1_000) > 300_000
    || !signature || !/^v0=[a-f0-9]{64}$/.test(signature)) return { kind: 'rejected' }
  const expected = createHmac('sha256', config.signingSecret).update(`v0:${timestamp}:`).update(body).digest()
  if (!timingSafeEqual(expected, Buffer.from(signature.slice(3), 'hex'))) return { kind: 'rejected' }

  let envelope: Record<string, unknown> | undefined
  try {
    envelope = object(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body)))
  } catch {
    return { kind: 'rejected' }
  }
  if (!envelope) return { kind: 'rejected' }
  if (envelope.type === 'url_verification' && typeof envelope.challenge === 'string'
    && /^[A-Za-z0-9_-]{1,256}$/.test(envelope.challenge)) return { kind: 'challenge', challenge: envelope.challenge }
  if (envelope.type !== 'event_callback' || envelope.team_id !== config.workspace || envelope.api_app_id !== config.appId) {
    return { kind: 'ignored' }
  }
  const event = object(envelope.event)
  if (!event || event.type !== 'message' || event.subtype !== undefined || event.bot_id !== undefined
    || typeof event.user !== 'string' || !/^[UW][A-Z0-9]{1,32}$/.test(event.user)
    || typeof event.channel !== 'string' || typeof event.ts !== 'string' || typeof event.text !== 'string'
    || (event.thread_ts !== undefined && typeof event.thread_ts !== 'string')) return { kind: 'ignored' }
  const project = config.channels.get(event.channel)
  if (!project) return { kind: 'ignored' }
  const root = event.thread_ts ?? event.ts
  const scope = { ...project, origin: { workspace: config.workspace, channel: event.channel, thread: root, message: root } }
  const report = root === event.ts ? reports.receive(scope, event.text) : reports.receiveFollowUp(scope, event.ts, event.text)
  return report ? { kind: 'recorded', reportId: report.id } : { kind: 'ignored' }
}

function object(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>
}

export function resolveBennySlackConfig(env: NodeJS.ProcessEnv = process.env): (SlackAdmission & { port: number }) | undefined {
  const rawPort = env.LOFIBOT_BENNY_SLACK_PORT?.trim()
  if (!rawPort) return
  const port = Number(rawPort)
  const signingSecret = env.LOFIBOT_BENNY_SLACK_SIGNING_SECRET
  const appId = env.LOFIBOT_BENNY_SLACK_APP_ID ?? ''
  const workspace = env.LOFIBOT_BENNY_SLACK_WORKSPACE ?? ''
  const project = env.LOFIBOT_BENNY_PROJECT ?? ''
  const channels = (env.LOFIBOT_BENNY_SLACK_CHANNELS ?? '').split(',').map(id => id.trim()).filter(Boolean)
  if (!/^[0-9]+$/.test(rawPort) || !Number.isInteger(port) || port < 1 || port > 65535 || !signingSecret
    || !/^A[A-Z0-9]{1,32}$/.test(appId) || !/^T[A-Z0-9]{1,32}$/.test(workspace)
    || !/^[a-z][a-z0-9-]{0,62}$/.test(project) || channels.length < 1 || channels.length > 64
    || channels.some(channel => !/^[CG][A-Z0-9]{1,32}$/.test(channel))) {
    throw new Error('invalid Benny Slack listener configuration')
  }
  return { port, signingSecret, appId, workspace, channels: new Map(channels.map(channel => [channel, { owner: 'cli:you', project }])) }
}

export async function startBennySlackListener(
  config: SlackAdmission & { port: number }, reports: BennyReports, onReport?: (id: string) => void,
) {
  const server = createServer(async (request, reply) => {
    if (request.method !== 'POST' || request.url !== '/benny/slack/events') {
      reply.writeHead(404).end()
      return
    }
    const parts: Buffer[] = []
    let size = 0
    try {
      for await (const chunk of request.iterator({ destroyOnReturn: false })) {
        const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
        size += bytes.length
        if (size > 64 * 1024) {
          reply.writeHead(413, { Connection: 'close' }).end()
          return
        }
        parts.push(bytes)
      }
      const timestamp = request.headers['x-slack-request-timestamp']
      const signature = request.headers['x-slack-signature']
      const result = receiveBennySlackEvent({
        body: Buffer.concat(parts), timestamp: typeof timestamp === 'string' ? timestamp : undefined,
        signature: typeof signature === 'string' ? signature : undefined,
      }, config, reports)
      if (result.kind === 'recorded') onReport?.(result.reportId)
      if (result.kind === 'challenge') {
        reply.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ challenge: result.challenge }))
      } else reply.writeHead(result.kind === 'rejected' ? 401 : 200).end()
    } catch {
      if (!reply.headersSent) reply.writeHead(503).end()
    }
  })
  server.requestTimeout = 5_000
  server.headersTimeout = 5_000
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(config.port, '127.0.0.1', () => {
      server.off('error', reject)
      resolve()
    })
  })
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Benny listener missing its bound address')
  return {
    port: address.port,
    close: () => new Promise<void>((resolve, reject) => {
      server.close(error => error ? reject(error) : resolve())
      server.closeAllConnections()
    }),
  }
}
