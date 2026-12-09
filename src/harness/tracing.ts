import { AsyncLocalStorage } from 'node:async_hooks'
import { createRequire } from 'node:module'
import type { Context, Span } from '@opentelemetry/api'
import type { SpanExporter } from '@opentelemetry/sdk-trace'
import { normalizeTraceCarrier, type TracePort, type TraceCarrier, type TraceAttributes, type TraceKind } from '../shared/trace.ts'
import type { LocalTraceRecord } from '../shared/local-trace.ts'
import { captureLocalValue, describeTraceError, LocalTraceJournal } from './local-trace.ts'

export interface AgentTracing extends TracePort {
  flush(): Promise<void>
  shutdown(): Promise<void>
}
export interface AgentTracingOptions { parent?: TraceCarrier; project?: string; rawDir?: string }

const SENSITIVE_KEY = /(?:password|passwd|secret|token|api[_-]?key|authorization|cookie|credential|private[_-]?key|^error$|^stack$)/i
const BINARY_KEY = /^(?:toolImage|image|images|image_url|imageUrl|data|base64|bytes|buffer)$/i
const MAX_CAPTURE = 16_384

/** Bounded, best-effort credential filtering. Never serialize arbitrary objects/toJSON. */
function capture(value: unknown, redact: (text: string) => string): string {
  let remaining = 256
  const seen = new WeakSet<object>()
  const visit = (item: unknown, depth: number): unknown => {
    if (--remaining < 0 || depth > 8) return '[truncated]'
    if (typeof item === 'string') {
      if (item.length > 65_536) return '[oversized text omitted]'
      if (/data:[^,;\s]+(?:;[^,\s]*)?,/i.test(item)) return '[data URL omitted]'
      // Tool results and model content may themselves contain JSON.
      if (/^[\[{]/.test(item.trim())) {
        if (item.length >= MAX_CAPTURE) return '[oversized JSON omitted]'
        try { return visit(JSON.parse(item), depth + 1) } catch { /* Plain text. */ }
      }
      return redact(item).replace(/\b(Bearer\s+)\S+/gi, '$1[redacted]').slice(0, 4096)
    }
    if (typeof item === 'number' || typeof item === 'boolean') {
      const text = String(item)
      const filtered = redact(text)
      return filtered === text ? item : filtered
    }
    if (item === null) return item
    if (typeof item !== 'object') return undefined
    if (ArrayBuffer.isView(item) || item instanceof ArrayBuffer) return '[binary omitted]'
    if (seen.has(item)) return '[circular]'
    seen.add(item)
    if (Array.isArray(item)) return item.slice(0, 64).map(child => visit(child, depth + 1))
    const out: Record<string, unknown> = Object.create(null)
    // Enumerate key names, then read only the descriptors we will capture.
    // Object.keys/getOwnPropertyDescriptors also read discarded descriptors.
    for (const key of Object.getOwnPropertyNames(item).slice(0, 64)) {
      const descriptor = Object.getOwnPropertyDescriptor(item, key)
      if (!descriptor) continue
      const safeKey = redact(key).slice(0, 128)
      out[safeKey] = SENSITIVE_KEY.test(key) ? '[redacted]'
        : BINARY_KEY.test(key) ? '[binary omitted]'
          : 'value' in descriptor ? visit(descriptor.value, depth + 1) : '[accessor omitted]'
    }
    return out
  }
  const serialized = JSON.stringify(visit(value, 0)) ?? 'null'
  return serialized.length <= MAX_CAPTURE ? serialized : JSON.stringify({ truncated: true, preview: serialized.slice(0, 8000) })
}

function safely(operation: () => void): void {
  try { operation() } catch { /* Observability must not affect the operation. */ }
}

async function bounded(operation: () => Promise<void>): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([
      Promise.resolve().then(operation).catch(() => {}),
      new Promise<void>(resolve => { timer = setTimeout(resolve, 1200); timer.unref() }),
    ])
  } finally { if (timer) clearTimeout(timer) }
}

/** Private provider: never registers or replaces global OTel providers/context managers. */
export function createAgentTracing(env: NodeJS.ProcessEnv, redact: (text: string) => string, exporter?: SpanExporter, options: AgentTracingOptions = {}): AgentTracing | undefined {
  if (env.LOFIBOT_TRACE_ENABLED !== '1') return undefined
  if (process.env.OTEL_EXPORTER_OTLP_HEADERS || process.env.OTEL_EXPORTER_OTLP_TRACES_HEADERS) return undefined
  try {
    const parentCarrier = options.parent === undefined ? undefined : normalizeTraceCarrier(options.parent)
    if (options.parent !== undefined && !parentCarrier) return undefined
    const project = options.project ?? 'lofibot'
    if (!/^[a-zA-Z0-9_. -]{1,80}$/.test(project)) return undefined
    const endpoint = new URL(env.LOFIBOT_TRACE_ENDPOINT ?? 'http://127.0.0.1:6006/v1/traces')
    if (endpoint.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(endpoint.hostname)
      || endpoint.username || endpoint.password || endpoint.search || endpoint.hash || endpoint.pathname !== '/v1/traces') return undefined
    // Runtime.create is synchronous. Load the SDK only when opted in, so
    // disabled tracing adds no SDK initialization to every CLI invocation.
    const require = createRequire(import.meta.url)
    const { ROOT_CONTEXT, SpanStatusCode, trace } = require('@opentelemetry/api') as typeof import('@opentelemetry/api')
    const { resourceFromAttributes } = require('@opentelemetry/resources') as typeof import('@opentelemetry/resources')
    const { BatchSpanProcessor, TracerProvider } = require('@opentelemetry/sdk-trace') as typeof import('@opentelemetry/sdk-trace')
    const { OTLPTraceExporter } = require('@opentelemetry/exporter-trace-otlp-proto') as typeof import('@opentelemetry/exporter-trace-otlp-proto')
    const processor = new BatchSpanProcessor({
      exporter: exporter ?? new OTLPTraceExporter({
        url: endpoint.href, timeoutMillis: 1000,
        // The SDK merges environment headers even when headers={} is supplied.
        // Reject that export rather than forwarding ambient credentials.
        headers: async () => {
          if (process.env.OTEL_EXPORTER_OTLP_HEADERS || process.env.OTEL_EXPORTER_OTLP_TRACES_HEADERS) {
            throw new Error('Ambient OTLP headers are unsupported for local tracing')
          }
          return {}
        },
      }),
      maxQueueSize: 256, maxExportBatchSize: 32, scheduledDelayMillis: 1000, exportTimeoutMillis: 1000,
    })
    let safeProject = 'lofibot'
    safely(() => { safeProject = redact(project) })
    const provider = new TracerProvider({
      resource: resourceFromAttributes({ 'service.name': 'lofibot', 'openinference.project.name': safeProject }),
      spanProcessors: [processor],
      spanLimits: { attributeValueLengthLimit: MAX_CAPTURE, attributeCountLimit: 32, eventCountLimit: 0 },
    })
    const tracer = provider.getTracer('lofibot.harness')
    const rawDirectory = options.rawDir ?? env.LOFIBOT_TRACE_RAW_DIR
    const journal = rawDirectory ? new LocalTraceJournal(rawDirectory) : undefined
    const originals = new WeakMap<Span, LocalTraceRecord>()
    const contexts = new AsyncLocalStorage<Context>()
    const initial = parentCarrier ? trace.setSpanContext(ROOT_CONTEXT, { ...parentCarrier, isRemote: true }) : ROOT_CONTEXT
    const failures = new WeakSet<Span>()
    let closed = false
    const current = (): Context => contexts.getStore() ?? initial
    const markOutcome = (status: string, failed = false): void => safely(() => {
      const span = trace.getSpan(current())
      const original = span && originals.get(span)
      if (original) {
        original.attributes['lofibot.outcome'] = status
        if (failed) { original.status = 'ERROR'; original.attributes['error.message'] = status }
      }
      if (failed && span) {
        failures.add(span)
        safely(() => span.setStatus({ code: SpanStatusCode.ERROR }))
      }
      safely(() => {
        const safeStatus = redact(status)
        if (failed) {
          const message = safeStatus.slice(0, MAX_CAPTURE)
          span?.setStatus({ code: SpanStatusCode.ERROR, message })
          span?.setAttribute('error.message', message)
        }
        span?.setAttribute('lofibot.outcome', safeStatus.slice(0, 256))
      })
    })
    const begin = (name: string, kind: TraceKind, attributes: TraceAttributes, input: unknown, explicitParent?: TraceCarrier, linkedParents?: readonly TraceCarrier[]) => {
      let span: Span | undefined
      let parent = current()
      let parentSpanId: string | null = null
      const links = (linkedParents ?? []).flatMap(value => { const carrier = normalizeTraceCarrier(value); return carrier ? [carrier] : [] })
      safely(() => {
        const carrier = normalizeTraceCarrier(explicitParent)
        if (carrier) parent = trace.setSpanContext(ROOT_CONTEXT, { ...carrier, isRemote: true })
        parentSpanId = trace.getSpanContext(parent)?.spanId ?? null
        span = tracer.startSpan(name, { links: links.map(carrier => ({ context: { ...carrier, isRemote: true } })) }, parent)
        parent = trace.setSpan(parent, span)
        span.setAttribute('openinference.span.kind', kind)
        for (const [key, value] of Object.entries(attributes)) {
          if (value === undefined) continue
          const text = String(value)
          const filtered = SENSITIVE_KEY.test(key) ? '[redacted]' : redact(text)
          span.setAttribute(key, typeof value === 'string' || filtered !== text ? filtered.slice(0, 256) : value)
        }
        if (input !== undefined) {
          span.setAttribute('input.value', capture(input, redact))
          span.setAttribute('input.mime_type', 'application/json')
        }
      })
      safely(() => {
        if (!journal || !span) return
        const context = span.spanContext()
        const original: LocalTraceRecord = { schema_version: 1, trace_id: context.traceId, span_id: context.spanId,
          parent_span_id: parentSpanId, phase: 'start', name, kind, project,
          start_time: new Date().toISOString(), status: 'UNSET', ...(links.length ? { links } : {}), attributes: { ...attributes, 'openinference.span.kind': kind },
          ...(input === undefined ? {} : { input: captureLocalValue(input) }) }
        originals.set(span, original)
        journal.append(original)
      })
      return { span, parent }
    }
    const complete = (span: Span | undefined, result: unknown, kind: TraceKind): void => safely(() => {
      if (kind === 'LLM' && result && typeof result === 'object') {
        const usage = Object.getOwnPropertyDescriptor(result, 'usage')?.value
        if (usage && typeof usage === 'object') {
          for (const [source, target] of [['inputTokens', 'prompt'], ['outputTokens', 'completion'], ['totalTokens', 'total']]) {
            const count = Object.getOwnPropertyDescriptor(usage, source)?.value
            if (typeof count === 'number' && Number.isSafeInteger(count) && count >= 0) {
              span?.setAttribute(`llm.token_count.${target}`, count)
              const original = span && originals.get(span)
              if (original) original.attributes[`llm.token_count.${target}`] = count
            }
          }
        }
      }
      if (result !== undefined) {
        span?.setAttribute('output.value', capture(result, redact))
        span?.setAttribute('output.mime_type', 'application/json')
      }
    })
    const succeed = (span: Span | undefined): void => safely(() => {
      if (span && !failures.has(span)) {
        span.setStatus({ code: SpanStatusCode.OK })
        const original = originals.get(span)
        if (original) original.status = 'OK'
      }
    })
    const finishOriginal = (span: Span | undefined, result?: unknown): void => safely(() => {
      const original = span && originals.get(span)
      if (!original || !journal) return
      // Input was already persisted in the start record; keep one original copy on disk.
      const { input: _input, ...end } = original
      journal.append({ ...end, phase: 'end', end_time: new Date().toISOString(),
        ...(result === undefined ? {} : { output: captureLocalValue(result) }) })
      originals.delete(span!)
    })
    const fail = (span: Span | undefined, error: unknown): void => {
      const summary = describeTraceError(error)
      safely(() => {
        const original = span && originals.get(span)
        if (original) {
          original.status = 'ERROR'
          original.error = captureLocalValue(error)
          original.attributes['error.type'] = summary.type
          original.attributes['error.message'] = summary.message
          if (summary.stack) original.attributes['error.stack'] = summary.stack
        }
      })
      safely(() => {
        if (span) failures.add(span)
        const message = redact(summary.message).slice(0, MAX_CAPTURE)
        span?.setStatus({ code: SpanStatusCode.ERROR, message })
        span?.setAttribute('error.type', summary.type)
        span?.setAttribute('error.message', message)
        if (summary.stack) span?.setAttribute('error.stack', redact(summary.stack).slice(0, MAX_CAPTURE))
      })
    }
    const api: AgentTracing = {
      carrier() {
        const context = trace.getSpanContext(current())
        return context && normalizeTraceCarrier(context)
      },
      outcome: markOutcome,
      event(name, attributes, data, outcome, parent) {
        if (closed) return
        safely(() => api.runSync(name, 'CHAIN', attributes, data, () => {
          if (outcome) markOutcome(outcome.status, outcome.failed)
        }, parent))
      },
      async run(name, kind, attributes, input, operation, explicitParent, links) {
        if (closed) return operation()
        const { span, parent } = begin(name, kind, attributes, input, explicitParent, links)
        const saved: { result?: unknown } = {}
        try {
          const result = await contexts.run(parent, operation)
          saved.result = result
          complete(span, result, kind)
          succeed(span)
          return result
        } catch (error) {
          // Keep failures actionable in the local trace, without changing the
          // original exception or allowing diagnostic failures to affect execution.
          fail(span, error)
          throw error
        } finally { finishOriginal(span, saved.result); safely(() => { span?.end() }) }
      },
      runSync(name, kind, attributes, input, operation, explicitParent, links) {
        if (closed) return operation()
        const { span, parent } = begin(name, kind, attributes, input, explicitParent, links)
        const saved: { result?: unknown } = {}
        try {
          const result = contexts.run(parent, operation)
          saved.result = result
          complete(span, result, kind)
          succeed(span)
          return result
        } catch (error) {
          // Keep failures actionable in the local trace, without changing the
          // original exception or allowing diagnostic failures to affect execution.
          fail(span, error)
          throw error
        } finally { finishOriginal(span, saved.result); safely(() => { span?.end() }) }
      },
      flush: () => bounded(async () => { await Promise.allSettled([provider.forceFlush({ timeoutMillis: 1000 }), journal?.flush()]) }),
      async shutdown() {
        if (closed) return
        closed = true
        await bounded(async () => { await Promise.allSettled([provider.shutdown(), journal?.flush()]) })
        contexts.disable()
      },
    }
    return api
  } catch { return undefined }
}
