/** Optional observability contracts. No SDK, Node I/O, or business state. */
export interface TraceCarrier { traceId: string; spanId: string; traceFlags: number }
export type TraceAttributes = Record<string, string | number | boolean | undefined>
export type TraceKind = 'CHAIN' | 'LLM' | 'TOOL'
export interface TraceOutcome { status: string; failed?: boolean }
export interface TracePort {
  carrier(): TraceCarrier | undefined
  run<T>(name: string, kind: TraceKind, attributes: TraceAttributes, input: unknown, operation: () => Promise<T>, parent?: TraceCarrier, links?: readonly TraceCarrier[]): Promise<T>
  runSync<T>(name: string, kind: TraceKind, attributes: TraceAttributes, input: unknown, operation: () => T, parent?: TraceCarrier, links?: readonly TraceCarrier[]): T
  event(name: string, attributes: TraceAttributes, data?: unknown, outcome?: TraceOutcome, parent?: TraceCarrier): void
  outcome(status: string, failed?: boolean): void
}

export function normalizeTraceCarrier(value: unknown): TraceCarrier | undefined {
  if (!value || typeof value !== 'object') return undefined
  const input = value as Partial<TraceCarrier>
  if (typeof input.traceId !== 'string' || !/^[a-f0-9]{32}$/i.test(input.traceId) || /^0+$/.test(input.traceId)
    || typeof input.spanId !== 'string' || !/^[a-f0-9]{16}$/i.test(input.spanId) || /^0+$/.test(input.spanId)
    || typeof input.traceFlags !== 'number' || !Number.isInteger(input.traceFlags) || input.traceFlags < 0 || input.traceFlags > 255) return undefined
  return { traceId: input.traceId.toLowerCase(), spanId: input.spanId.toLowerCase(), traceFlags: input.traceFlags }
}

/** Commit hooks must never turn an observability error into a business failure. */
export function traceEvent(port: TracePort | undefined, name: string, attributes: TraceAttributes, data?: unknown, outcome?: TraceOutcome, parent?: TraceCarrier): void {
  try { port?.event(name, attributes, data, outcome, parent) } catch { /* Best effort. */ }
}
export function traceOutcome(port: TracePort | undefined, status: string, failed = false): void {
  try { port?.outcome(status, failed) } catch { /* Best effort. */ }
}
