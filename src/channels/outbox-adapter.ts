import { normalizeTraceCarrier, traceOutcome, type TraceCarrier, type TracePort } from '../shared/trace.ts'
import { finishOutboxSendOperation, recordOutboxSendStart } from '../core/external-effects.ts'
import { storedRestrictedToolPermissions } from '../harness/tool-permissions.ts'
import type { OutboxRow } from '../shared/types.ts'
import type { Store } from '../store/sqlite.ts'

/** One real-channel sender. `channel` must match the Row's norms key (`im`, `github`, `cli`). */
export type OutboxProgress = (target: Record<string, string>, externalId?: string) => void

export interface OutboundAdapter {
  readonly channel: string
  /** Leave rows outside this adapter's target scope for another dispatcher. */
  accepts?(row: OutboxRow): boolean
  send(row: OutboxRow): Promise<{ externalId: string }>
  sendWithProgress?(row: OutboxRow, onProgress: OutboxProgress): Promise<{ externalId: string }>
}

/**
 * A send failure that retrying cannot fix: the row is unroutable as written
 * (for example, group content with no group chat guid). The dispatcher marks
 * it `failed` on the first attempt instead of burning the retry budget.
 */
export class PermanentDeliveryError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'PermanentDeliveryError'
  }
}

/** The provider may have accepted the send without returning a definitive receipt. */
export class IndeterminateDeliveryError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'IndeterminateDeliveryError'
  }
}

export interface OutboxResult {
  sent: number
  failed: number
  pending: number
}

const MAX_ATTEMPTS = 5
/**
 * Proactive rows carry a reserved target key so a transient failure waits
 * minutes, not seconds. The key is ignored by every channel adapter; it only
 * changes this dispatcher's backoff.
 */
export const OUTBOX_RETRY_BASE_KEY = '__ds_retry_base_ms'
export const PROACTIVE_RETRY_BASE_MS = 10 * 60_000
const DEFAULT_RETRY_BASE_MS = 1_000
const DEFAULT_RETRY_CAP_MS = 60_000

function retryBaseMs(row: OutboxRow): number {
  const raw = Number(row.target[OUTBOX_RETRY_BASE_KEY])
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_RETRY_BASE_MS
}

export interface OutboxOptions {
  tracing?: TracePort
  channels?: readonly string[]
  log?: (line: string) => void
}

/**
 * Durable outbox dispatcher. `Replies` only enqueues; this class is the single
 * place that calls a real channel API and then records the provider message id.
 *
 * `flush()` is serialized: a slow Feishu/GitHub call never causes the same row
 * to be posted twice by an overlapping interval.
 */
export class Outbox {
  private timer?: ReturnType<typeof setInterval>
  private chain: Promise<unknown> = Promise.resolve()
  private readonly tracing?: TracePort
  private readonly log: (line: string) => void
  private readonly channels?: ReadonlySet<string>

  constructor(
    private readonly store: Store,
    private readonly adapters: readonly OutboundAdapter[],
    options: OutboxOptions = {},
  ) {
    this.tracing = options.tracing ?? store.tracing
    this.log = options.log ?? (() => undefined)
    this.channels = options.channels ? new Set(options.channels) : undefined
  }

  start(intervalMs = 500): void {
    if (this.timer) return
    const marked = this.store.markSendingOutboxUnknownOutcome()
    if (marked > 0) this.log(`[outbox] unknown_outcome=${marked} from interrupted sends`)
    void this.flush().catch(() => undefined)
    this.timer = setInterval(() => { void this.flush().catch(() => undefined) }, intervalMs)
    // Do not keep a short-lived demo process alive just for the outbox timer.
    this.timer.unref?.()
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = undefined
  }

  flush(): Promise<OutboxResult> {
    const operation = async () => {
      const claimed = this.tracing ? new Map<string, number>() : undefined
      const result = await this.flushOnce(claimed)
      try { if (claimed && this.store.isOpen) {
        const rows = this.store.listOutbox().filter(row => claimed.has(row.id))
        const unknown = rows.some(row => row.status === 'unknown_outcome')
        const retry = rows.some(row => row.status === 'pending' && (row.attempts ?? 0) > (claimed.get(row.id) ?? 0))
        traceOutcome(this.tracing, unknown ? 'unknown_outcome' : result.failed ? 'failed' : retry ? 'retry' : result.sent ? 'delivered' : claimed.size ? 'pending' : 'empty', unknown || result.failed > 0 || retry)
      } } catch { /* Delivery is already committed; ignore observation errors. */ }
      return result
    }
    const next = this.chain.then(() => this.tracing ? this.tracing.run('outbox.flush', 'CHAIN', {}, undefined, operation) : operation())
    this.chain = next.then(() => undefined, () => undefined)
    return next
  }

  private completeSend(row: OutboxRow, now: string, externalId: string): void {
    this.store.atomic(() => {
      this.store.markOutboxSent(row.id, externalId)
      this.store.markReplySent(row.replyId)
      finishOutboxSendOperation(this.store, row, 'completed', now, externalId)
    })
  }

  private preserveUncertainSend(row: OutboxRow, now: string, externalId?: string): void {
    try {
      this.store.atomic(() => {
        this.store.markOwnedOutboxUnknownOutcome(row.id, externalId)
        finishOutboxSendOperation(this.store, row, 'unknown_outcome', now)
      })
    } catch {
      // The durable live claim is retained if SQLite cannot record uncertainty.
    }
  }

  private async flushOnce(observedClaims?: Map<string, number>): Promise<OutboxResult> {
    if (!this.store.isOpen) return { sent: 0, failed: 0, pending: 0 }
    let sent = 0
    let failed = 0
    const now = new Date().toISOString()
    for (const row of this.store.listDueOutbox(now)) {
      if (this.channels && !this.channels.has(row.channel)) continue
      const candidates = this.adapters.filter(item => item.channel === row.channel)
      const adapter = candidates.find(item => !item.accepts || item.accepts(row))
      if (candidates.length && !adapter) continue
      const dispatch = async () => {
        // Check the current state policy and claim in the same transaction. A
        // dispatcher that predates the opt-in cannot claim a new remote send.
        const claimed = this.store.atomic(() =>
          (row.channel === 'cli' || !storedRestrictedToolPermissions(this.store)) && this.store.claimOutbox(row.id))
        if (!claimed) return
        observedClaims?.set(row.id, row.attempts ?? 0)
        if (!adapter) {
          // Local CLI output has no remote hop; keep it non-blocking but explicit.
          if (row.channel === 'cli') {
            this.completeSend(row, now, `cli_${row.id}`)
            sent += 1
            this.log(`[outbox] sent outboxId=${row.id} channel=cli externalId=cli_${row.id}`)
            return
          }
          const error = `no outbound adapter for channel ${row.channel}`
          this.store.markOutboxFailed(row.id, error)
          finishOutboxSendOperation(this.store, row, 'failed', now, error)
          failed += 1
          this.log(`[outbox] failed outboxId=${row.id} channel=${row.channel} error=${error}`)
          return
        }
        recordOutboxSendStart(this.store, row, now)
        let result: { externalId: string }
        let acceptedProgressId: string | undefined
        try {
          const send = async () => {
            const receipt = adapter.sendWithProgress
            ? await adapter.sendWithProgress(row, (target, externalId) => {
              acceptedProgressId = externalId
              this.store.updateSendingOutboxProgress(row.id, target, externalId)
              acceptedProgressId = undefined
            })
            : await adapter.send(row)
            traceOutcome(this.tracing, 'provider-accepted')
            return receipt
          }
          result = this.tracing ? await this.tracing.run('outbox.send', 'TOOL', { 'lofibot.outbox_id': row.id, 'lofibot.ticket_id': row.ticketId, 'lofibot.channel': row.channel }, { text: row.text, target: row.target }, send) : await send()
        } catch (error) {
          if (acceptedProgressId) {
            this.preserveUncertainSend(row, now, acceptedProgressId)
            throw error
          }
          if (error instanceof IndeterminateDeliveryError) {
            this.preserveUncertainSend(row, now)
            this.log(`[outbox] unknown_outcome outboxId=${row.id} channel=${row.channel}`)
            return
          }
          const message = error instanceof Error ? error.message : String(error)
          if (error instanceof PermanentDeliveryError) {
            this.store.markOutboxFailed(row.id, message)
            finishOutboxSendOperation(this.store, row, 'failed', now, message)
            failed += 1
            this.log(
              `[outbox] failed outboxId=${row.id} channel=${row.channel} permanent=true error=${message}`,
            )
            return
          }
          const attempts = (row.attempts ?? 0) + 1
          if (attempts >= MAX_ATTEMPTS) {
            this.store.markOutboxFailed(row.id, message)
            finishOutboxSendOperation(this.store, row, 'failed', now, message)
            failed += 1
            this.log(`[outbox] failed outboxId=${row.id} channel=${row.channel} attempts=${attempts} error=${message}`)
          } else {
            const base = retryBaseMs(row)
            // Standard rows keep the historical 1s..60s curve. A proactive row
            // starts at 10 minutes; its cap scales with the base so a restart
            // cannot turn one failed contact into a tight retry burst.
            const cap = base > DEFAULT_RETRY_BASE_MS ? base * 8 : DEFAULT_RETRY_CAP_MS
            const delay = Math.min(cap, base * 2 ** attempts)
            const nextAttemptAt = new Date(Date.now() + delay).toISOString()
            this.store.markOutboxRetry(row.id, message, nextAttemptAt, attempts)
            // The throw is a known failed attempt, not an interrupted in-flight
            // send: close the started op so restart recovery does not treat it
            // as unknown_outcome. The next due flush records a new start.
            finishOutboxSendOperation(this.store, row, 'failed', now, message)
            this.log(
              `[outbox] retry outboxId=${row.id} channel=${row.channel} attempts=${attempts} next=${nextAttemptAt} error=${message}`,
            )
          }
          return
        }
        // Once the provider accepted the send, local write failures must leave
        // the row for uncertain-outcome recovery rather than resend it.
        try {
          this.completeSend(row, now, result.externalId)
        } catch (error) {
          this.preserveUncertainSend(row, now, result.externalId)
          throw error
        }
        sent += 1
        this.log(`[outbox] sent outboxId=${row.id} channel=${row.channel} externalId=${result.externalId}`)
      }
      let parent: TraceCarrier | undefined
      try { parent = normalizeTraceCarrier(this.store.getDoc('outbox_trace_parent', row.id)) } catch { /* Optional observation. */ }
      if (this.tracing) await this.tracing.run('outbox.dispatch', 'CHAIN', { 'lofibot.outbox_id': row.id, 'lofibot.ticket_id': row.ticketId, 'lofibot.channel': row.channel }, { text: row.text, target: row.target }, dispatch, parent)
      else await dispatch()

    }
    const pending = this.store.listOutbox('pending').length
    return { sent, failed, pending }
  }
}
