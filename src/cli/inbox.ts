import { createHash } from 'node:crypto'
import { readSync } from 'node:fs'
import { configuredIngressRedactor } from '../runtime.ts'
import { Store } from '../store/sqlite.ts'

const PAYLOAD_LIMIT = 16 * 1024
const SOURCE_NAMESPACE = 'owner-cli'
const ROUTE_KEY = 'cli:local'
const REQUEST_KEY = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
const EVENT_ID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/

function digest(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

function readTask(): string {
  if (process.stdin.isTTY) throw new Error('pipe the task text to inbox submit on stdin')
  const buffer = Buffer.alloc(PAYLOAD_LIMIT + 1)
  let length = 0
  while (length < buffer.length) {
    const count = readSync(0, buffer, length, buffer.length - length, null)
    if (count === 0) break
    length += count
  }
  if (length > PAYLOAD_LIMIT) throw new Error('inbox task exceeds 16 KiB')
  let text: string
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, length)).trim()
  } catch {
    throw new Error('inbox task must be valid UTF-8')
  }
  if (!text || text.includes('\0')) throw new Error('inbox task must contain nonempty text without NULs')
  return text
}

export function runInboxCommand(home: string, args: string[]): void {
  const [action, value] = args
  if (args.length !== 2 || !value || (action !== 'submit' && action !== 'show')) {
    throw new Error('usage: lofibot inbox submit <request-key> < task.txt | lofibot inbox show <event-id>')
  }

  // The local process runs as the state directory's owner. Callers supply no
  // channel, actor, route, or identity fields that could modify later ingress.
  const instanceId = process.env.LOFIBOT_INSTANCE_ID?.trim() || 'local'
  const inboxId = `cli:${digest(instanceId)}`
  if (action === 'show') {
    if (!EVENT_ID.test(value)) throw new Error('invalid inbox event ID')
    const store = Store.openReadOnly(home)
    try {
      const event = store.inbox.event(value)
      if (!event || event.inboxId !== inboxId || event.sourceNamespace !== SOURCE_NAMESPACE
        || event.routeKey !== ROUTE_KEY) throw new Error('inbox event is unavailable')
      console.log(JSON.stringify({
        eventId: event.id, state: event.state, attempts: event.attempts,
        conflictCount: event.conflictCount, runId: event.runId,
      }))
    } finally {
      store.close()
    }
    return
  }

  if (!REQUEST_KEY.test(value)) throw new Error('invalid inbox request key')
  const input = readTask()
  const redact = configuredIngressRedactor(home, process.env)
  if (redact(value) !== value) throw new Error('inbox request key must be an opaque identifier')
  const text = redact(input)
  if (Buffer.byteLength(text) > PAYLOAD_LIMIT) throw new Error('redacted inbox task exceeds 16 KiB')
  const availableAt = Date.now()
  const store = new Store(home)
  try {
    const result = store.atomic(() => {
      const payloadRef = store.putSpill(JSON.stringify({ text, acceptedAt: new Date(availableAt).toISOString() }))
      const accepted = store.inbox.append({
        inboxId, sourceNamespace: SOURCE_NAMESPACE, sourceEventId: digest(value),
        routeKey: ROUTE_KEY, payloadVersion: 1, payloadDigest: digest(text), payloadRef,
        availableAt, maxAttempts: 3,
      })
      if (accepted.status !== 'accepted') store.deleteSpill(payloadRef)
      return accepted
    })
    console.log(JSON.stringify(result))
    if (result.status === 'conflict') process.exitCode = 1
  } finally {
    store.close()
  }
}
