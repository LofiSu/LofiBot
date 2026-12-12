import { DatabaseSync } from 'node:sqlite'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { TraceReader } from '../src/trace-viewer/reader.ts'
import { LocalTraceReader } from '../src/trace-viewer/local-reader.ts'

const homes: string[] = []
afterEach(() => { for (const home of homes.splice(0)) fs.rmSync(home, { recursive: true, force: true }) })
function fixture() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'lofibot-trace-reader-')); homes.push(home)
  const file = path.join(home, 'phoenix.db'); const db = new DatabaseSync(file)
  db.exec(`CREATE TABLE projects(id INTEGER PRIMARY KEY,name TEXT); CREATE TABLE traces(id INTEGER PRIMARY KEY,project_rowid INTEGER,trace_id TEXT,start_time TEXT,end_time TEXT); CREATE TABLE spans(id INTEGER PRIMARY KEY,trace_rowid INTEGER,span_id TEXT,parent_id TEXT,name TEXT,span_kind TEXT,start_time TEXT,end_time TEXT,attributes BLOB,status_code TEXT); INSERT INTO projects VALUES(1,'Personal'); INSERT INTO traces VALUES(1,1,'${'a'.repeat(32)}','2026-11-30 22:00:00','2026-11-30 22:00:10');`)
  const put = (id: string, parent: string | null, name: string, attrs: unknown, status = 'OK', start = '2026-11-30 22:00:01') => db.prepare('INSERT INTO spans(trace_rowid,span_id,parent_id,name,span_kind,start_time,end_time,attributes,status_code) VALUES(1,?,?,?,?,?,?,jsonb(?),?)').run(id,parent,name,'CHAIN',start,'2026-11-30 22:00:10',JSON.stringify(attrs),status)
  put('root',null,'personal.case',{input:{value:'{"case":"stocks"}'}})
  return { file, db, put }
}
it('decodes nested and flat attributes, orders steps and does not equate root OK with business success', () => {
  const f=fixture(); f.put('tool','root','tool.invoke',{'tool.name':'mcp__public__fetch_sources',input:{value:'{"ids":["sp500"]}'},output:{value:'{"available":false}' }},'ERROR','2026-11-30 22:00:03')
  f.put('llm','root','model.complete',{llm:{model_name:'deepseek-flash'},input:{value:'{"messages":[]}'}}); f.put('receipt','root','outbox.receipt',{})
  f.db.close(); const reader=new TraceReader(f.file)
  const list=reader.list(); expect(list.projects).toEqual(['Personal']); expect(list.traces[0]).toMatchObject({executionStatus:'finished',errorCount:1,models:['deepseek-flash'],deliveryCount:1})
  const detail=reader.detail('a'.repeat(32))!; expect(detail.spans.find(s=>s.id==='tool')).toMatchObject({toolName:'mcp__public__fetch_sources',category:'tool',input:{ids:['sp500']},status:'ERROR'}); expect(detail.spans.find(s=>s.id==='llm')?.label).toContain('deepseek-flash'); expect(detail.truncated).toBe(false)
})
it('bounds traces and marks missing parents or clipped spans as truncated', () => {
  const f=fixture(); f.put('orphan','absent','timer.fire',{}); f.db.close(); const reader=new TraceReader(f.file,{maxSpans:1}); expect(reader.detail('a'.repeat(32))?.truncated).toBe(true)
  const full=new TraceReader(f.file); expect(full.detail('a'.repeat(32))?.truncated).toBe(true); expect(full.detail('b'.repeat(32))).toBeUndefined()
})
it('does not call a trace finished while its ticket has no end event', () => {
  const f = fixture()
  f.put('created', 'root', 'domain.ticket.created', {})
  f.put('quota', 'root', 'model.complete', { 'error.message': 'HttpOpenAI 429: quota exhausted' }, 'ERROR')
  f.db.close()
  const trace = new TraceReader(f.file).list().traces[0]!
  expect(trace.executionStatus).toBe('incomplete')
  expect(trace.errorCount).toBe(1)
  expect(trace.errorReason).toContain('quota exhausted')
})
it('never creates a missing database and refuses malformed trace IDs', () => {
  const home=fs.mkdtempSync(path.join(os.tmpdir(),'lofibot-reader-missing-')); homes.push(home);const file=path.join(home,'missing.db'); const reader=new TraceReader(file)
  expect(()=>reader.list()).toThrow(); expect(fs.existsSync(file)).toBe(false); expect(()=>reader.detail("' OR 1=1")).toThrow('Invalid trace ID')
})

it('stops reading at the byte budget and exposes clipped attribute content honestly', () => {
  const f = fixture(); f.put('large','root','tool.invoke',{input:{value:'x'.repeat(70_000)}}); f.put('received','root','inbox.accept',{})
  f.db.close()
  const bounded = new TraceReader(f.file,{maxDetailBytes:256}).detail('a'.repeat(32))!
  expect(bounded.spans).toHaveLength(1); expect(bounded.truncated).toBe(true)
  const complete = new TraceReader(f.file).detail('a'.repeat(32))!
  expect(complete.spans.find(span=>span.id==='large')?.attributes['viewer.readWarning']).toContain('截断')
  expect(complete.spans.find(span=>span.id==='received')?.category).toBe('task')
  expect(complete.truncated).toBe(true)
})

it('uses an internal task title for the list while preserving the whole request', () => {
  const f = fixture()
  const original = 'TASK\ntitle=收盘后更新报告\nother=retained'
  f.db.prepare("UPDATE spans SET attributes=jsonb(?) WHERE span_id='root'").run(JSON.stringify({input:{value:original}}))
  f.db.close()
  const result = new TraceReader(f.file).list().traces[0]
  expect(result?.name).toBe('收盘后更新报告')
  expect(result?.request).toBe(original)
})

it.each([false, true])('keeps the case title separate from the full original inbox task (serialized=%s)', serialized => {
  const f = fixture()
  const original = '完整任务原文：' + '逐项核对来源、数据日期和交付。'.repeat(120)
  const payload = { trigger: { text: original } }
  f.put('initial-input', 'root', 'inbox.accept', { input: { value: JSON.stringify({ payload: serialized ? JSON.stringify(payload) : payload }) } })
  f.put('model-input', 'root', 'model.complete', { input: { value: JSON.stringify({ messages: [{ role: 'user', content: '只是一段模型预览' }] }) } })
  f.db.close()
  const reader = new TraceReader(f.file)
  expect(reader.list().traces[0]?.name).toBe('股票收盘报告')
  expect(reader.list().traces[0]?.request).toBe(original)
  expect(reader.detail('a'.repeat(32))?.trace.request).toBe(original)
})

it('does not present a synthesized case label as original task text', () => {
  const f = fixture(); f.db.close()
  const trace = new TraceReader(f.file).list().traces[0]
  expect(trace?.name).toBe('股票收盘报告')
  expect(trace?.request).toBe('')
})

it('orders same-millisecond steps by journal order, spans the full execution and flags bookkeeping traces', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lofibot-trace-order-'))
  try {
    const id = 'c'.repeat(32)
    const row = (span: string, parent: string | null, name: string, phase: 'start' | 'end', start: string, end?: string, extra: Record<string, unknown> = {}) => JSON.stringify({
      schema_version: 1, trace_id: id, span_id: span, parent_span_id: parent, phase, name, kind: name === 'model.complete' ? 'LLM' : name === 'tool.invoke' ? 'TOOL' : 'CHAIN',
      project: 'lofibot', start_time: start, ...(end ? { end_time: end } : {}), status: phase === 'end' ? 'OK' : 'UNSET', attributes: {}, ...extra })
    const t = '2026-12-09T00:00:00.000Z'
    // Span IDs sort opposite to execution order; the root ends before its child turn.
    fs.writeFileSync(path.join(dir, `${id}-1-${'0'.repeat(8)}-0000-0000-0000-${'0'.repeat(12)}.jsonl`), [
      row('f'.repeat(16), null, 'inbox.accept', 'start', t, undefined, { input: { text: '写日报' } }),
      row('e'.repeat(16), 'f'.repeat(16), 'model.complete', 'start', t),
      row('d'.repeat(16), 'f'.repeat(16), 'tool.invoke', 'start', t),
      row('f'.repeat(16), null, 'inbox.accept', 'end', t, '2026-12-09T00:00:00.010Z'),
      row('e'.repeat(16), 'f'.repeat(16), 'model.complete', 'end', t, '2026-12-09T00:00:00.300Z'),
      row('d'.repeat(16), 'f'.repeat(16), 'tool.invoke', 'end', t, '2026-12-09T00:00:00.500Z'),
    ].join('\n') + '\n')
    const claim = 'a'.repeat(32)
    fs.writeFileSync(path.join(dir, `${claim}-1-${'0'.repeat(8)}-0000-0000-0000-${'0'.repeat(12)}.jsonl`), JSON.stringify({
      schema_version: 1, trace_id: claim, span_id: '1'.repeat(16), parent_span_id: null, phase: 'end', name: 'inbox.claim', kind: 'CHAIN',
      project: 'lofibot', start_time: t, end_time: t, status: 'OK', attributes: {} }) + '\n')
    const reader = new LocalTraceReader(dir)
    const detail = reader.detail(id)!
    expect(detail.spans.map(span => span.name)).toEqual(['inbox.accept', 'model.complete', 'tool.invoke'])
    expect(detail.trace.durationMs).toBe(500)
    expect(detail.trace.background).toBeUndefined()
    expect(reader.detail(claim)!.trace.background).toBe(true)
    expect(reader.list().traces.map(trace => [trace.id, !!trace.background])).toEqual([[claim, true], [id, false]])
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

it('labels an Agent CLI turn with missing historical fields without inventing a round', () => {
  const f = fixture()
  f.put('old-cli', 'root', 'agent.cli.turn', {})
  f.put('known-cli', 'root', 'agent.cli.turn', { 'lofibot.agent_cli': 'codex', 'lofibot.agent_cli_turn': 2 })
  f.db.close()
  const spans = new TraceReader(f.file).detail('a'.repeat(32))!.spans
  expect(spans.find(span => span.id === 'old-cli')?.label).toBe('Agent CLI · 缺失 · 轮次缺失')
  expect(spans.find(span => span.id === 'known-cli')?.label).toBe('Agent CLI · codex · 第 2 轮')
})
