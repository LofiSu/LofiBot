import { AsyncLocalStorage } from 'node:async_hooks'
import { createRequire } from 'node:module'
import type { Context, Span } from '@opentelemetry/api'
import type { SpanExporter } from '@opentelemetry/sdk-trace'

export interface AgentTracing {
  run<T>(name: string, kind: 'CHAIN' | 'LLM' | 'TOOL', attributes: Record<string, string>, input: unknown, operation: () => Promise<T>): Promise<T>
  flush(): Promise<void>
  shutdown(): Promise<void>
}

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
export function createAgentTracing(env: NodeJS.ProcessEnv, redact: (text: string) => string, exporter?: SpanExporter): AgentTracing | undefined {
  if (env.LOFIBOT_TRACE_ENABLED !== '1') return undefined
  if (process.env.OTEL_EXPORTER_OTLP_HEADERS || process.env.OTEL_EXPORTER_OTLP_TRACES_HEADERS) return undefined
  try {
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
    const provider = new TracerProvider({
      resource: resourceFromAttributes({ 'service.name': 'lofibot', 'openinference.project.name': 'lofibot' }),
      spanProcessors: [processor],
      spanLimits: { attributeValueLengthLimit: MAX_CAPTURE, attributeCountLimit: 32, eventCountLimit: 0 },
    })
    const tracer = provider.getTracer('lofibot.harness')
    const contexts = new AsyncLocalStorage<Context>()
    let closed = false
    return {
      async run(name, kind, attributes, input, operation) {
        if (closed) return operation()
        let span: Span | undefined
        let parent = contexts.getStore() ?? ROOT_CONTEXT
        safely(() => {
          span = tracer.startSpan(name, {}, parent)
          span.setAttribute('openinference.span.kind', kind)
          for (const [key, value] of Object.entries(attributes)) span.setAttribute(key, redact(value).slice(0, 256))
          if (input !== undefined) {
            span.setAttribute('input.value', capture(input, redact))
            span.setAttribute('input.mime_type', 'application/json')
          }
          parent = trace.setSpan(parent, span)
        })
        try {
          const result = await contexts.run(parent, operation)
          safely(() => {
            if (result !== undefined) {
              span?.setAttribute('output.value', capture(result, redact))
              span?.setAttribute('output.mime_type', 'application/json')
            }
            span?.setStatus({ code: SpanStatusCode.OK })
          })
          return result
        } catch (error) {
          // Provider/tool errors can contain request bodies, URLs and credentials.
          // Preserve the original application error but export no message/stack.
          safely(() => { span?.setStatus({ code: SpanStatusCode.ERROR }) })
          throw error
        } finally { safely(() => { span?.end() }) }
      },
      flush: () => bounded(() => provider.forceFlush({ timeoutMillis: 1000 })),
      async shutdown() {
        if (closed) return
        closed = true
        await bounded(() => provider.shutdown())
        contexts.disable()
      },
    }
  } catch { return undefined }
}
