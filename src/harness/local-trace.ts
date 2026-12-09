import { randomUUID } from 'node:crypto'
import { appendFile, mkdir } from 'node:fs/promises'
import path from 'node:path'
import type { LocalTraceRecord } from '../shared/local-trace.ts'

const NATIVE_STACK_GETTER = Object.getOwnPropertyDescriptor(new Error(), 'stack')?.get
const STACK_FORMATTER = Object.getOwnPropertyDescriptor(Error, 'prepareStackTrace')?.value
const NATIVE_DOM_NAME_GETTER = Object.getOwnPropertyDescriptor(DOMException.prototype, 'name')?.get
const NATIVE_DOM_MESSAGE_GETTER = Object.getOwnPropertyDescriptor(DOMException.prototype, 'message')?.get
function descriptorFor(item: unknown, key: string): PropertyDescriptor | undefined {
  const seen = new Set<object>()
  while (item && typeof item === 'object' && !seen.has(item)) {
    seen.add(item)
    const descriptor = Object.getOwnPropertyDescriptor(item, key)
    if (descriptor) return descriptor
    item = Object.getPrototypeOf(item)
  }
  return undefined
}
function diagnosticValue(item: unknown, key: string, descriptor = descriptorFor(item, key)): unknown {
  if (!descriptor) return undefined
  if ('value' in descriptor) return descriptor.value
  if (item instanceof DOMException) {
    if (key === 'name' && NATIVE_DOM_NAME_GETTER && descriptor.get === NATIVE_DOM_NAME_GETTER) return NATIVE_DOM_NAME_GETTER.call(item)
    if (key === 'message' && NATIVE_DOM_MESSAGE_GETTER && descriptor.get === NATIVE_DOM_MESSAGE_GETTER) return NATIVE_DOM_MESSAGE_GETTER.call(item)
  }
  // Node 22 stores stacks in a shared native lazy accessor. Only that known
  // accessor is safe, and only with data-valued name/message and the unchanged
  // host formatter; a user-supplied Error getter must never execute.
  if (key === 'stack' && NATIVE_STACK_GETTER && descriptor.get === NATIVE_STACK_GETTER
    && typeof descriptorFor(item, 'name')?.value === 'string' && typeof descriptorFor(item, 'message')?.value === 'string'
    && Object.getOwnPropertyDescriptor(Error, 'prepareStackTrace')?.value === STACK_FORMATTER) {
    return NATIVE_STACK_GETTER.call(item)
  }
  return undefined
}

/** Diagnostic summaries must not invoke methods/accessors on an arbitrary thrown value. */
export function describeTraceError(error: unknown): { type: string; message: string; stack?: string } {
  try {
    const name = diagnosticValue(error, 'name'), message = diagnosticValue(error, 'message'), stack = diagnosticValue(error, 'stack')
    return { type: typeof name === 'string' ? name : typeof error,
      message: typeof message === 'string' ? message : typeof error === 'string' ? error : error === null ? 'null' : typeof error === 'object' || typeof error === 'function' ? 'Thrown value; see original error fields.' : String(error),
      ...(typeof stack === 'string' ? { stack } : {}) }
  } catch { return { type: 'unknown', message: 'Error summary unavailable; see original error fields.' } }
}

/** Copy original JSON values without invoking getters, toJSON, or credential filters. */
export function captureLocalValue(value: unknown): unknown {
  const ancestors = new WeakSet<object>()
  const visit = (item: unknown): unknown => {
    if (item === null || typeof item === 'string' || typeof item === 'boolean') return item
    if (typeof item === 'number') return Number.isFinite(item) ? item : { $trace: 'number', value: String(item) }
    if (typeof item === 'bigint') return { $trace: 'bigint', value: String(item) }
    if (typeof item !== 'object') return { $trace: typeof item, captured: false }
    if (ancestors.has(item)) return { $trace: 'circular', captured: false }
    if (item instanceof Date) return { $trace: 'date', value: Date.prototype.toISOString.call(item) }
    if (ArrayBuffer.isView(item)) return { $trace: 'binary', encoding: 'base64', value: Buffer.from(item.buffer, item.byteOffset, item.byteLength).toString('base64') }
    if (item instanceof ArrayBuffer) return { $trace: 'binary', encoding: 'base64', value: Buffer.from(item).toString('base64') }
    ancestors.add(item)
    try {
      const output: Record<string, unknown> | unknown[] = Array.isArray(item) ? [] : Object.create(null)
      for (const key of Object.getOwnPropertyNames(item)) {
        if (Array.isArray(item) && key === 'length') continue
        const descriptor = Object.getOwnPropertyDescriptor(item, key)
        if (!descriptor) continue
        const data = diagnosticValue(item, key, descriptor)
        Object.defineProperty(output, key, { value: 'value' in descriptor || data !== undefined ? visit(data) : { $trace: 'accessor', captured: false }, enumerable: true, configurable: true, writable: true })
      }
      if (item instanceof DOMException) {
        for (const key of ['name', 'message']) {
          Object.defineProperty(output, key, { value: diagnosticValue(item, key), enumerable: true, configurable: true, writable: true })
        }
      }
      return output
    } finally { ancestors.delete(item) }
  }
  try { return visit(value) } catch (error) {
    return { $trace: 'capture_error', captured: false, reason: error instanceof Error ? error.message : String(error) }
  }
}

/** One writer per process instance prevents concurrent processes interleaving large JSON lines. */
export class LocalTraceJournal {
  private queue: Promise<void> = Promise.resolve()
  private readonly writer = `${process.pid}-${randomUUID()}`
  private warned = false
  constructor(readonly directory: string) {}
  append(record: LocalTraceRecord): void {
    // Snapshot immediately: tool operations may mutate their input objects.
    const line = JSON.stringify(record) + '\n'
    this.queue = this.queue.then(async () => {
      await mkdir(this.directory, { recursive: true, mode: 0o700 })
      await appendFile(path.join(this.directory, `${record.trace_id}-${this.writer}.jsonl`), line, { mode: 0o600 })
    }).catch(error => {
      if (!this.warned) {
        this.warned = true
        const code = typeof error?.code === 'string' ? error.code : 'WRITE_FAILED'
        process.stderr.write(`[trace] Local JSONL capture failed (${code}); Agent execution continues.\n`)
      }
    })
  }
  flush(): Promise<void> { return this.queue }
}
