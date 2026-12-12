import { DatabaseSync } from 'node:sqlite'
import type { TraceCarrier } from '../shared/trace.ts'
import type { LocalTraceRecord } from '../shared/local-trace.ts'

export interface TraceSummary {
  id: string; project: string; name: string; request: string; startedAt: string; durationMs: number
  executionStatus: 'running' | 'finished' | 'failed' | 'incomplete' | 'unknown'
  spanCount: number; errorCount: number; errorReason?: string; models: string[]; deliveryCount: number
  captureSource?: 'local-original' | 'collector'
  /** Runtime bookkeeping with no owner request, e.g. an idle inbox claim. Hidden from the default task list. */
  background?: boolean
}
export type SpanCategory = 'task' | 'model' | 'agent' | 'tool' | 'memory' | 'schedule' | 'delivery' | 'recovery' | 'internal'
export interface TraceSpan {
  id: string; parentId: string | null; name: string; label: string; category: SpanCategory; kind: string
  startTime: string; endTime: string; durationMs: number; status: 'OK' | 'ERROR' | 'UNSET'
  links?: TraceCarrier[]
  rawRecords?: LocalTraceRecord[]
  outcome?: string; model?: string; toolName?: string; input: unknown; output: unknown; attributes: Record<string, unknown>
}
interface SpanRow { span_id: string; parent_id: string | null; name: string; span_kind: string; start_time: string; end_time: string | null; attributes: string; status_code: string }
interface TraceRow { id: number; trace_id: string; project: string; start_time: string; end_time: string | null }
export interface TraceDetail { trace: TraceSummary; spans: TraceSpan[]; truncated: boolean }

export function firstErrorReason(span: TraceSpan | undefined): string | undefined {
  if (!span) return undefined
  const nested = span.attributes.error
  const value = span.attributes['error.message']
    ?? (nested && typeof nested === 'object' ? (nested as Record<string, unknown>).message : undefined)
    ?? span.outcome
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

/** One normalized JSON line per step, shared by local originals and collector history. */
export function traceJsonl(detail: TraceDetail): string {
  return detail.spans.map((span, index) => JSON.stringify({
    schema_version: 1, sequence: index + 1, trace_id: detail.trace.id, span_id: span.id, parent_span_id: span.parentId,
    timestamp: span.startTime, end_time: span.endTime, event: span.name, category: span.category, status: span.status,
    outcome: span.outcome, duration_ms: span.durationMs, model: span.model, tool: span.toolName,
    input: span.input, output: span.output, attributes: span.attributes, ...(span.links?.length ? { links: span.links } : {}),
    tokens: span.category === 'model' ? {
      input: field(span.attributes, 'llm.token_count.prompt'), output: field(span.attributes, 'llm.token_count.completion'), total: field(span.attributes, 'llm.token_count.total'),
    } : {},
  })).join('\n') + (detail.spans.length ? '\n' : '')
}
const DEFAULT_MAX_SPANS = 5_000
const MAX_ATTRIBUTES = 64_000
const MAX_DETAIL_BYTES = 12_000_000

function parse(value: unknown): unknown {
  if (typeof value !== 'string') return value
  try { return JSON.parse(value) as unknown } catch { return value }
}
function object(value: unknown): Record<string, unknown> { return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {} }
function field(attrs: Record<string, unknown>, name: string): unknown {
  if (Object.hasOwn(attrs, name)) return attrs[name]
  let current: unknown = attrs
  for (const part of name.split('.')) current = object(current)[part]
  return current
}
function num(value: unknown): number | undefined { return typeof value === 'number' && Number.isFinite(value) ? value : undefined }
function text(value: unknown): string | undefined { return typeof value === 'string' && value.length ? value : undefined }
function iso(value: string | null): string {
  if (!value) return ''
  const normalized = value.includes('T') ? value : value.replace(' ', 'T')
  const date = new Date(/(?:Z|[+-]\d\d:\d\d)$/.test(normalized) ? normalized : normalized + 'Z')
  return Number.isFinite(date.getTime()) ? date.toISOString() : ''
}
function duration(start: string, end: string): number { return Math.max(0, (end ? Date.parse(end) : Date.now()) - Date.parse(start)) || 0 }
function category(name: string, kind: string, parent: string | null): SpanCategory {
  if (name === 'inbox.accept' || name === 'inbox.run') return 'task'
  if (name.startsWith('memory.')) return 'memory'
  if (name.startsWith('timer.')) return 'schedule'
  if (name.startsWith('recovery.')) return 'recovery'
  if (name.startsWith('outbox.') && name !== 'outbox.flush') return 'delivery'
  // An external Agent CLI's own steps (its tool calls stay `tool`, labelled with the CLI).
  if (name.startsWith('agent.cli.')) return 'agent'
  if (kind === 'LLM' || name.includes('model.complete')) return 'model'
  if (kind === 'TOOL' || name === 'tool.invoke') return 'tool'
  if (!parent) return 'task'
  return 'internal'
}
const LABELS: Record<string, string> = {
  'personal.case': '任务执行', 'inbox.accept': '接收任务', 'inbox.claim': '领取任务', 'inbox.run': '处理任务',
  'timer.schedule': '安排后续检查', 'timer.due': '检查到期', 'timer.fire': '定时唤醒', 'timer.held': '等待继续', 'timer.cancel': '取消后续检查', 'timer.suppressed': '忽略已取消、失效或已处理的提醒', 'timer.handled': '跟进处理结束',
  'recovery.start': '启动恢复', 'recovery.end': '恢复结束', 'recovery.resume': '继续执行',
  'outbox.enqueue': '消息进入发送队列', 'outbox.claim': '领取待发送消息', 'outbox.send': '发送消息', 'outbox.receipt': '收到发送回执',
  'outbox.failed': '发送失败', 'outbox.retry': '安排重试', 'outbox.unknown_outcome': '发送结果待确认', 'outbox.flush': '检查发送队列',
  'memory.index': '读取记忆索引', 'memory.read': '读取记忆', 'memory.write': '写入记忆', 'memory.write.committed': '记忆已保存',
  'agent.turn': 'Agent 执行回合',
  'inbox.admit': '收到消息', 'inbox.event': '处理消息事件', 'inbox.evaluate': '判断是否需要处理', 'inbox.run.begin': '开始处理队列', 'inbox.run.end': '队列处理结束',
  'ingress.receive': '消息入站', 'domain.trigger.received': '记录触发来源', 'domain.thread.subscribed': '关联会话线程',
  'domain.eval.started': '开始评估', 'domain.decision.recorded': '记录处理决定', 'domain.ticket.created': '创建工单', 'domain.ticket.ended': '工单结束',
  'agent.cli.session': 'Agent 会话已建立', 'agent.cli.message': 'Agent 回复', 'agent.cli.result': 'Agent 本轮结束',
  'agent.cli.error': 'Agent 报错', 'agent.cli.usage': 'Agent 用量',
  'domain.assignment.started': '开始分派', 'domain.assignment.placed': '分派给执行者', 'domain.assignment.ended': '分派结束',
}
const ROLE_LABELS: Record<string, string> = { router: 'Router', worker: 'Worker', reviewer: 'Reviewer' }
/** Runtime bookkeeping that, alone in a trace, carries no owner task. */
export const BACKGROUND_EVENTS = new Set(['inbox.claim', 'inbox.run', 'inbox.run.begin', 'inbox.run.end', 'outbox.flush'])
export function normalize(row: SpanRow): TraceSpan {
  const decoded = parse(row.attributes)
  const attributes = typeof decoded === 'string' ? { 'viewer.readWarning': '属性记录被截断或无法解析，以下仅为原始前缀。', 'viewer.rawAttributesPrefix': row.attributes } : object(decoded)
  const kind = text(field(attributes, 'openinference.span.kind')) ?? row.span_kind
  const model = text(field(attributes, 'llm.model_name')); const toolName = text(field(attributes, 'tool.name'))
  const startTime = iso(row.start_time); const endTime = iso(row.end_time)
  const spanCategory = category(row.name, kind, row.parent_id)
  const role = text(field(attributes, 'lofibot.role'))
  const cli = text(field(attributes, 'lofibot.agent_cli'))
  const cliTurn = num(field(attributes, 'lofibot.agent_cli_turn'))
  const label = spanCategory === 'model' ? `模型 · ${model ?? row.name}`
    // A tool the external Agent ran, not one of LofiBot's own.
    : row.name === 'tool.invoke' ? `工具 · ${toolName ?? row.name}${cli && !attributes['lofibot.agent_cli_report'] ? `（${cli}）` : ''}`
      : row.name === 'agent.turn' && role ? `${ROLE_LABELS[role] ?? role} 执行回合`
        : row.name === 'agent.cli.turn' ? `Agent CLI · ${cli || '缺失'} · ${cliTurn !== undefined && Number.isSafeInteger(cliTurn) && cliTurn > 0 ? '第 ' + cliTurn + ' 轮' : '轮次缺失'}`
          : LABELS[row.name] ?? row.name
  return { id: row.span_id, parentId: row.parent_id, name: row.name, label, category: spanCategory, kind, startTime, endTime,
    durationMs: duration(startTime, endTime), status: row.status_code === 'ERROR' ? 'ERROR' : row.status_code === 'OK' ? 'OK' : 'UNSET',
    outcome: text(field(attributes, 'lofibot.outcome')), model, toolName,
    input: parse(field(attributes, 'input.value')) ?? null, output: parse(field(attributes, 'output.value')) ?? null, attributes }
}
export function traceRequest(value: unknown, depth = 0): string {
  if (depth > 4) return ''
  const parsed = parse(value)
  if (typeof parsed === 'string') return parsed
  const data = object(parsed)
  if (typeof data.text === 'string') return data.text
  if (data.trigger) return traceRequest(data.trigger, depth + 1)
  if (data.payload) return traceRequest(data.payload, depth + 1)
  if (Array.isArray(data.messages)) {
    const user = data.messages.find(item => object(item).role === 'user')
    return traceRequest(object(user).content, depth + 1)
  }
  return ''
}

/** Reads only the selected existing collector database. No connection is retained. */
export class TraceReader {
  private readonly maxSpans: number
  private readonly maxDetailBytes: number
  constructor(readonly dbPath: string, options: { maxSpans?: number; maxDetailBytes?: number } = {}) {
    this.maxSpans = Math.max(1, Math.min(DEFAULT_MAX_SPANS, Math.floor(options.maxSpans ?? DEFAULT_MAX_SPANS)))
    this.maxDetailBytes = Math.max(1, Math.min(MAX_DETAIL_BYTES, Math.floor(options.maxDetailBytes ?? MAX_DETAIL_BYTES)))
  }
  private read<T>(operation: (db: DatabaseSync) => T): T {
    const db = new DatabaseSync(this.dbPath, { readOnly: true })
    try { db.exec('PRAGMA query_only=ON; PRAGMA busy_timeout=1000'); return operation(db) } finally { db.close() }
  }
  private rows(db: DatabaseSync, id: number, limit: number): SpanRow[] {
    return db.prepare(`SELECT span_id,parent_id,name,span_kind,start_time,end_time,substr(json(attributes),1,${MAX_ATTRIBUTES}) AS attributes,status_code
      FROM spans WHERE trace_rowid=? ORDER BY start_time,id LIMIT ?`).all(id, limit) as unknown as SpanRow[]
  }
  private summary(db: DatabaseSync, row: TraceRow): TraceSummary {
    const stats = db.prepare("SELECT count(*) AS count,sum(status_code='ERROR') AS errors,sum(name='outbox.receipt') AS deliveries,sum(name='domain.ticket.created') AS ticketsCreated,sum(name='domain.ticket.ended') AS ticketsEnded FROM spans WHERE trace_rowid=?").get(row.id) as { count: number; errors: number; deliveries: number; ticketsCreated: number; ticketsEnded: number }
    const roots = db.prepare(`SELECT span_id,parent_id,name,span_kind,start_time,end_time,substr(json(attributes),1,${MAX_ATTRIBUTES}) AS attributes,status_code FROM spans WHERE trace_rowid=? AND parent_id IS NULL ORDER BY start_time,id LIMIT 1`).all(row.id) as unknown as SpanRow[]
    const root = roots[0] ? normalize(roots[0]) : undefined
    const firstError = db.prepare(`SELECT span_id,parent_id,name,span_kind,start_time,end_time,substr(json(attributes),1,${MAX_ATTRIBUTES}) AS attributes,status_code FROM spans WHERE trace_rowid=? AND status_code='ERROR' ORDER BY start_time,id LIMIT 1`).get(row.id) as unknown as SpanRow | undefined
    const errorReason = firstErrorReason(firstError ? normalize(firstError) : undefined)
    const modelRows = db.prepare("SELECT DISTINCT coalesce(json_extract(attributes,'$.llm.model_name'),json_extract(attributes,'$.\"llm.model_name\"')) AS model FROM spans WHERE trace_rowid=? LIMIT 30").all(row.id) as { model: unknown }[]
    const initialInbox = db.prepare(`SELECT span_id,parent_id,name,span_kind,start_time,end_time,substr(json(attributes),1,${MAX_ATTRIBUTES}) AS attributes,status_code
      FROM spans WHERE trace_rowid=? AND name='inbox.accept' ORDER BY start_time,id LIMIT 1`).get(row.id) as unknown as SpanRow | undefined
    let prompt = initialInbox ? traceRequest(normalize(initialInbox).input) : ''
    if (!prompt && root) prompt = traceRequest(root.input)
    if (!prompt) {
      const first = this.rows(db, row.id, 30).map(normalize)
      prompt = first.filter(span => span.category === 'model').map(span => traceRequest(span.input)).find(Boolean) ?? ''
    }
    const caseName = root ? text(object(parse(root.input)).case) : undefined
    const friendlyName = caseName === 'stocks' ? '股票收盘报告' : caseName === 'x' ? 'X 运营与内容草稿' : caseName === 'reminders' ? '提醒改期与取消' : caseName
    const title = /^(?:TASK|TICKET_CREATED)(?:\r?\n|$)/.test(prompt) ? /(?:^|\n)title=([^\r\n]+)/.exec(prompt)?.[1] : undefined
    return { id: row.trace_id, project: row.project, name: (friendlyName ?? title ?? prompt).slice(0, 90) || root?.label || '未命名执行', request: prompt,
      startedAt: iso(row.start_time), durationMs: duration(iso(row.start_time), iso(row.end_time)),
      executionStatus: root?.status === 'ERROR' ? 'failed'
        : stats.ticketsCreated > 0 && stats.ticketsEnded === 0
          ? root && !root.endTime ? 'running' : 'incomplete'
          : root && !root.endTime ? 'running' : root?.status === 'OK' ? 'finished' : 'unknown',
      spanCount: stats.count, errorCount: stats.errors ?? 0,
      ...(errorReason ? { errorReason } : {}),
      models: modelRows.flatMap(item => text(item.model) ? [String(item.model)] : []), deliveryCount: stats.deliveries ?? 0 }
  }
  list(): { traces: TraceSummary[]; projects: string[] } {
    return this.read(db => {
      const rows = db.prepare('SELECT t.id,t.trace_id,p.name AS project,t.start_time,t.end_time FROM traces t JOIN projects p ON p.id=t.project_rowid ORDER BY t.start_time DESC,t.id DESC LIMIT 100').all() as unknown as TraceRow[]
      return { traces: rows.map(row => this.summary(db, row)), projects: [...new Set(rows.map(row => row.project))] }
    })
  }
  detail(id: string): TraceDetail | undefined {
    if (!/^[a-f0-9]{32}$/i.test(id)) throw new Error('Invalid trace ID')
    return this.read(db => {
      const row = db.prepare('SELECT t.id,t.trace_id,p.name AS project,t.start_time,t.end_time FROM traces t JOIN projects p ON p.id=t.project_rowid WHERE t.trace_id=?').get(id.toLowerCase()) as unknown as TraceRow | undefined
      if (!row) return undefined
      const iterator = db.prepare(`SELECT span_id,parent_id,name,span_kind,start_time,end_time,substr(json(attributes),1,${MAX_ATTRIBUTES}) AS attributes,status_code
        FROM spans WHERE trace_rowid=? ORDER BY start_time,id LIMIT ?`).iterate(row.id, this.maxSpans + 1)
      const spans: TraceSpan[] = []
      let bytes = 0
      let truncated = false
      for (const raw of iterator) {
        const item = raw as unknown as SpanRow
        const size = Buffer.byteLength(item.attributes)
        if (spans.length === this.maxSpans || bytes + size > this.maxDetailBytes) { truncated = true; break }
        bytes += size
        spans.push(normalize(item))
        if (item.attributes.length === MAX_ATTRIBUTES) truncated = true
      }
      const ids = new Set(spans.map(span => span.id))
      truncated ||= spans.some(span => span.parentId !== null && !ids.has(span.parentId))
      return { trace: this.summary(db, row), spans, truncated }
    })
  }
}
