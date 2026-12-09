import type { TraceAttributes, TraceKind, TraceCarrier } from './trace.ts'

/** Local original-value journal. Collector filtering does not apply to this file. */
export interface LocalTraceRecord {
  schema_version: 1
  trace_id: string
  span_id: string
  parent_span_id: string | null
  phase: 'start' | 'end'
  name: string
  kind: TraceKind
  project: string
  start_time: string
  end_time?: string
  status: 'OK' | 'ERROR' | 'UNSET'
  attributes: TraceAttributes
  links?: TraceCarrier[]
  input?: unknown
  output?: unknown
  error?: unknown
}
