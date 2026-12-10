import fs from 'node:fs'
import path from 'node:path'
import type { LocalTraceRecord } from '../shared/local-trace.ts'
import { BACKGROUND_EVENTS, firstErrorReason, normalize, traceRequest, type TraceDetail, type TraceSpan, type TraceSummary } from './reader.ts'

const JOURNAL = /^([a-f0-9]{32})-\d+-[a-f0-9-]{36}\.jsonl$/
function validRecord(row: LocalTraceRecord, id: string): boolean {
  return !!row && row.schema_version === 1 && row.trace_id === id && typeof row.span_id === 'string' && /^[a-f0-9]{16}$/.test(row.span_id)
    && (row.parent_span_id === null || typeof row.parent_span_id === 'string' && /^[a-f0-9]{16}$/.test(row.parent_span_id))
    && ['start', 'end'].includes(row.phase) && ['CHAIN', 'LLM', 'TOOL'].includes(row.kind) && ['OK', 'ERROR', 'UNSET'].includes(row.status)
    && typeof row.name === 'string' && typeof row.project === 'string' && typeof row.start_time === 'string' && Number.isFinite(Date.parse(row.start_time))
    && (row.end_time === undefined || typeof row.end_time === 'string' && Number.isFinite(Date.parse(row.end_time)))
    && !!row.attributes && typeof row.attributes === 'object' && !Array.isArray(row.attributes)
}

/** Reads only original-value journals in the explicitly selected local directory. */
export class LocalTraceReader {
  constructor(readonly directory: string) {}
  private files(): string[] {
    try { return fs.readdirSync(this.directory).filter(name => JOURNAL.test(name)) } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
      throw error
    }
  }
  /** Return the append-only records verbatim, including separate start/end rows. */
  rawJsonl(id: string): string | undefined {
    if (!/^[a-f0-9]{32}$/i.test(id)) throw new Error('Invalid trace ID')
    const names = this.files().filter(name => name.startsWith(id.toLowerCase() + '-')).sort()
    if (!names.length) return undefined
    return names.map(name => {
      const fd = fs.openSync(path.join(this.directory, name), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW)
      try { return fs.readFileSync(fd, 'utf8') } finally { fs.closeSync(fd) }
    }).join('')
  }
  requireRawJsonl(id: string): string {
    const content = this.rawJsonl(id)
    if (content === undefined) throw new Error(`Original JSONL journal is missing for trace ${id}`)
    return content
  }
  private readonly summaries = new Map<string, { stamp: string; trace: TraceSummary | undefined }>()
  /** Summaries are reparsed only when a journal for that trace changed size or mtime. */
  list(): { traces: TraceSummary[]; projects: string[] } {
    const byId = new Map<string, string[]>()
    for (const name of this.files()) {
      const id = JOURNAL.exec(name)![1]!
      let stat: fs.Stats
      try { stat = fs.lstatSync(path.join(this.directory, name)) } catch { continue }
      byId.set(id, [...byId.get(id) ?? [], `${name}:${stat.size}:${stat.mtimeMs}`])
    }
    for (const id of this.summaries.keys()) if (!byId.has(id)) this.summaries.delete(id)
    const traces = [...byId].flatMap(([id, parts]) => {
      const stamp = parts.sort().join('|')
      let cached = this.summaries.get(id)
      // A trace still running must refresh its live duration on every read.
      if (!cached || cached.stamp !== stamp || cached.trace?.executionStatus === 'running') {
        cached = { stamp, trace: this.detail(id)?.trace }
        this.summaries.set(id, cached)
      }
      return cached.trace ? [cached.trace] : []
    })
      .sort((a, b) => b.startedAt.localeCompare(a.startedAt)).slice(0, 100)
    return { traces, projects: [...new Set(traces.map(trace => trace.project))] }
  }
  detail(id: string): TraceDetail | undefined {
    if (!/^[a-f0-9]{32}$/i.test(id)) throw new Error('Invalid trace ID')
    id = id.toLowerCase()
    const records = new Map<string, LocalTraceRecord>()
    const rawRecords = new Map<string, LocalTraceRecord[]>()
    let truncated = false
    const firstSeen = new Map<string, number>()
    for (const name of this.files().filter(name => name.startsWith(id + '-')).sort()) {
      const filename = path.join(this.directory, name)
      // Do not follow journal symlinks into arbitrary files.
      const fd = fs.openSync(filename, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW)
      let content: string
      try { content = fs.readFileSync(fd, 'utf8') } finally { fs.closeSync(fd) }
      const lines = content.split('\n')
      if (lines.pop() !== '') truncated = true // A crash can leave an incomplete final write.
      for (const line of lines) {
        if (!line) continue
        try {
          const row = JSON.parse(line) as LocalTraceRecord
          if (!validRecord(row, id)) {
            truncated = true; continue
          }
          rawRecords.set(row.span_id, [...rawRecords.get(row.span_id) ?? [], row])
          if (!firstSeen.has(row.span_id)) firstSeen.set(row.span_id, firstSeen.size)
          const previous = records.get(row.span_id)
          if (previous?.phase === 'end' && row.phase === 'start') continue
          records.set(row.span_id, { ...previous, ...row, attributes: { ...previous?.attributes, ...row.attributes } })
        } catch { truncated = true }
      }
    }
    if (!records.size) return undefined
    // Millisecond timestamps tie for fast steps; journal append order is the true start order within a writer.
    const rows = [...records.values()].sort((a, b) => a.start_time.localeCompare(b.start_time) || firstSeen.get(a.span_id)! - firstSeen.get(b.span_id)!)
    const spans: TraceSpan[] = rows.map(row => ({ ...normalize({ span_id: row.span_id, parent_id: row.parent_span_id, name: row.name,
      span_kind: row.kind, start_time: row.start_time, end_time: row.end_time ?? null, status_code: row.status, attributes: JSON.stringify(row.attributes) }),
    input: row.input ?? null, output: row.output ?? null, rawRecords: rawRecords.get(row.span_id), ...(row.links?.length ? { links: row.links } : {}),
    attributes: { ...row.attributes, ...(row.error === undefined ? {} : { 'error.original': row.error }) } }))
    const errorReason = firstErrorReason(spans.find(span => span.status === 'ERROR'))
    const ids = new Set(spans.map(span => span.id))
    truncated ||= spans.some(span => span.parentId !== null && !ids.has(span.parentId))
    const root = spans.find(span => !span.parentId)
    const prompt = spans.filter(span => span.name === 'inbox.accept').map(span => traceRequest(span.input)).find(Boolean) ?? traceRequest(root?.input)
    const caseName = (root?.input as { case?: string } | null)?.case
    const friendly = caseName === 'stocks' ? '股票收盘报告' : caseName === 'x' ? 'X 运营与内容草稿' : caseName === 'reminders' ? '提醒改期与取消' : undefined
    const startedAt = spans[0]!.startTime
    // Children (e.g. a Worker turn) can outlive the root step; the execution lasts until the last recorded end.
    const end = spans.some(span => !span.endTime) ? '' : spans.map(span => span.endTime).sort().at(-1)
    const background = !prompt && spans.every(span => BACKGROUND_EVENTS.has(span.name) && span.status !== 'ERROR')
    return { trace: { id, project: rows[0]!.project, name: (friendly ?? prompt).slice(0, 90) || root?.label || '未命名执行', request: prompt,
      startedAt, durationMs: Math.max(0, (end ? Date.parse(end) : Date.now()) - Date.parse(startedAt)),
      executionStatus: root?.status === 'ERROR' ? 'failed'
        : spans.some(span => span.name === 'domain.ticket.created') && !spans.some(span => span.name === 'domain.ticket.ended')
          ? spans.some(span => !span.endTime) ? 'running' : 'incomplete'
          : root && !root.endTime ? 'running' : root?.status === 'OK' ? 'finished' : 'unknown',
      captureSource: 'local-original', ...(background ? { background: true } : {}),
      spanCount: spans.length, errorCount: spans.filter(span => span.status === 'ERROR').length,
      ...(errorReason ? { errorReason } : {}),
      models: [...new Set([...spans.flatMap(span => span.model ? [span.model] : []), ...spans.flatMap(span => typeof span.attributes['lofibot.agent_cli'] === 'string' ? [`${span.attributes['lofibot.agent_cli']}（CLI）`] : [])])], deliveryCount: spans.filter(span => span.name === 'outbox.receipt').length },
    spans, truncated }
  }
}
