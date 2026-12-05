import { createHash } from 'node:crypto'
import { AsyncLocalStorage } from 'node:async_hooks'
import { createRequire } from 'node:module'
import type { Context, Span } from '@opentelemetry/api'
import type { SpanExporter } from '@opentelemetry/sdk-trace'

export interface TraceDiagnostic {
  state: 'disabled' | 'initialized' | 'unavailable' | 'export_failed' | 'closed'
  reason?: 'INVALID_ENDPOINT' | 'AMBIENT_HEADERS' | 'INITIALIZATION_FAILED' | 'EXPORT_FAILED'
}

export interface AgentTracing {
  diagnostics?(): TraceDiagnostic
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

function toolManifest(input: unknown, redact: (text: string) => string): Record<string,string|number> {
  if (!input || typeof input !== 'object') return {}
  const tools = Object.getOwnPropertyDescriptor(input,'tools')?.value
  if (!Array.isArray(tools)) return {}
  // This digest describes the redacted preview, never an authorization version.
  const manifest: {name:string;capturedSchemaDigest:string}[] = []
  let bytes = 2
  for (const tool of tools.slice(0,128)) {
    const name = tool && typeof tool === 'object' ? Object.getOwnPropertyDescriptor(tool,'name')?.value : undefined
    const schema = tool && typeof tool === 'object' ? Object.getOwnPropertyDescriptor(tool,'parameters')?.value : undefined
    const entry = {name:typeof name === 'string' ? redact(name).slice(0,128) : '[unavailable]',capturedSchemaDigest:createHash('sha256').update(capture(schema,redact)).digest('hex')}
    const size = Buffer.byteLength(JSON.stringify(entry))+1
    if (bytes+size > 14_000) break
    manifest.push(entry)
    bytes += size
  }
  return {'lofibot.tools.count':tools.length,'lofibot.tools.manifest':JSON.stringify(manifest),'lofibot.tools.omitted':Math.max(0,tools.length-manifest.length)}
}

function modelInput(input: unknown): { value: unknown; current?: unknown; omitted?: number } {
  if (!input || typeof input !== 'object') return {value:input}
  const messages = Object.getOwnPropertyDescriptor(input, 'messages')?.value
  if (!Array.isArray(messages)) return {value:input}
  const recent = messages.slice(-12).reverse()
  const current = [...messages].reverse().find(message => message && typeof message === 'object'
    && Object.getOwnPropertyDescriptor(message, 'role')?.value === 'user')
  return {value:{messages:recent,historyOrder:'newest-first',omittedMessages:Math.max(0,messages.length-recent.length)},
    current:current && Object.getOwnPropertyDescriptor(current,'content')?.value,
    omitted:Math.max(0,messages.length-recent.length)}
}

const FAILURE_OUTCOMES = new Set(['model_failed','execution_failed','failed','unknown','budget_exhausted'])
const SAFE_OUTCOMES = new Set([...FAILURE_OUTCOMES,'completed','succeeded','paused','approval_wait','blocked','cancelled','cancel_requested'])
function resultOutcome(result: unknown): string | undefined {
  const value = result && typeof result === 'object' ? Object.getOwnPropertyDescriptor(result,'outcome')?.value : undefined
  return typeof value === 'string' && SAFE_OUTCOMES.has(value) ? value : undefined
}

function safely(operation: () => void): void {
  try { operation() } catch { /* Observability must not affect the operation. */ }
}

async function bounded(operation: () => Promise<void>, onFailure: () => void = () => {}): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([
      Promise.resolve().then(operation).catch(() => { safely(onFailure) }),
      new Promise<void>(resolve => { timer = setTimeout(() => { safely(onFailure);resolve() }, 1200); timer.unref() }),
    ])
  } finally { if (timer) clearTimeout(timer) }
}

/** Private provider: never registers or replaces global OTel providers/context managers. */
export function createAgentTracing(env: NodeJS.ProcessEnv, redact: (text: string) => string, exporter?: SpanExporter, onStatus?: (status: TraceDiagnostic) => void): AgentTracing | undefined {
  let diagnostic: TraceDiagnostic = {state:'disabled'}
  const report = (status: TraceDiagnostic): void => { diagnostic=status; safely(()=>onStatus?.({...status})) }
  if (env.LOFIBOT_TRACE_ENABLED !== '1') {report({state:'disabled'});return undefined}
  if (process.env.OTEL_EXPORTER_OTLP_HEADERS || process.env.OTEL_EXPORTER_OTLP_TRACES_HEADERS) {report({state:'unavailable',reason:'AMBIENT_HEADERS'});return undefined}
  let endpoint: URL
  try {endpoint=new URL(env.LOFIBOT_TRACE_ENDPOINT ?? 'http://127.0.0.1:6006/v1/traces')}
  catch {report({state:'unavailable',reason:'INVALID_ENDPOINT'});return undefined}
  if (endpoint.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(endpoint.hostname)
    || endpoint.username || endpoint.password || endpoint.search || endpoint.hash || endpoint.pathname !== '/v1/traces') {
    report({state:'unavailable',reason:'INVALID_ENDPOINT'});return undefined
  }
  try {
    // Runtime.create is synchronous. Load the SDK only when opted in, so
    // disabled tracing adds no SDK initialization to every CLI invocation.
    const require = createRequire(import.meta.url)
    const { ROOT_CONTEXT, SpanStatusCode, trace } = require('@opentelemetry/api') as typeof import('@opentelemetry/api')
    const { resourceFromAttributes } = require('@opentelemetry/resources') as typeof import('@opentelemetry/resources')
    const { BatchSpanProcessor, TracerProvider } = require('@opentelemetry/sdk-trace') as typeof import('@opentelemetry/sdk-trace')
    const { OTLPTraceExporter } = require('@opentelemetry/exporter-trace-otlp-proto') as typeof import('@opentelemetry/exporter-trace-otlp-proto')
    const destination = exporter ?? new OTLPTraceExporter({
        url: endpoint.href, timeoutMillis: 1000,
        // The SDK merges environment headers even when headers={} is supplied.
        // Reject that export rather than forwarding ambient credentials.
        headers: async () => {
          if (process.env.OTEL_EXPORTER_OTLP_HEADERS || process.env.OTEL_EXPORTER_OTLP_TRACES_HEADERS) {
            throw new Error('Ambient OTLP headers are unsupported for local tracing')
          }
          return {}
        },
      })
    const observedExporter: SpanExporter = {
      export(spans, callback) {
        try { destination.export(spans, result => {
          if (result.code !== 0) report({state:'export_failed',reason:'EXPORT_FAILED'})
          callback(result)
        }) } catch {
          report({state:'export_failed',reason:'EXPORT_FAILED'})
          callback({code:1})
        }
      },
      shutdown: () => destination.shutdown(),
    }
    const processor = new BatchSpanProcessor({exporter:observedExporter,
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
    report({state:'initialized'})
    return {
      diagnostics:()=>({...diagnostic}),
      async run(name, kind, attributes, input, operation) {
        if (closed) return operation()
        let span: Span | undefined
        let parent = contexts.getStore() ?? ROOT_CONTEXT
        safely(() => {
          span = tracer.startSpan(name, {}, parent)
          span.setAttribute('openinference.span.kind', kind)
          for (const [key, value] of Object.entries(attributes)) span.setAttribute(key, redact(value).slice(0, 256))
          if (kind === 'LLM') for (const [key,value] of Object.entries(toolManifest(input,redact))) span.setAttribute(key,value)
          if (input !== undefined) {
            const projected = kind === 'LLM' ? modelInput(input) : {value:input}
            span.setAttribute('input.value', capture(projected.value, redact))
            if ('current' in projected && projected.current !== undefined) span.setAttribute('lofibot.current_input',capture(projected.current,redact))
            if ('omitted' in projected && projected.omitted !== undefined) span.setAttribute('lofibot.history_omitted',projected.omitted)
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
            const outcome = resultOutcome(result)
            if (outcome) span?.setAttribute('lofibot.outcome',outcome)
            span?.setStatus({ code: outcome && FAILURE_OUTCOMES.has(outcome) ? SpanStatusCode.ERROR : SpanStatusCode.OK })
          })
          return result
        } catch (error) {
          // Provider/tool errors can contain request bodies, URLs and credentials.
          // Preserve the original application error but export no message/stack.
          safely(() => {
            const code = error && typeof error === 'object' ? Object.getOwnPropertyDescriptor(error,'code')?.value : undefined
            if (typeof code === 'string' && ['OUTCOME_UNKNOWN','INVALID_TOOL_CALLS','DUPLICATE_TOOL_CALL','INVALID_ARGUMENTS','SCHEMA_UNSUPPORTED','NOT_AVAILABLE'].includes(code)) span?.setAttribute('lofibot.error_code',code)
            span?.setAttribute('lofibot.outcome',code === 'OUTCOME_UNKNOWN' ? 'unknown' : 'failed')
            span?.setStatus({ code: SpanStatusCode.ERROR })
          })
          throw error
        } finally { safely(() => { span?.end() }) }
      },
      flush: () => bounded(() => provider.forceFlush({ timeoutMillis: 1000 }), () => report({state:'export_failed',reason:'EXPORT_FAILED'})),
      async shutdown() {
        if (closed) return
        closed = true
        await bounded(() => provider.shutdown(), () => report({state:'export_failed',reason:'EXPORT_FAILED'}))
        contexts.disable()
        report({state:'closed'})
      },
    }
  } catch { report({state:'unavailable',reason:'INITIALIZATION_FAILED'});return undefined }
}
