interface ViewerTrace {
  id: string; project: string; name: string; request: string; startedAt: string; durationMs: number
  executionStatus: string; spanCount: number; errorCount: number; errorReason?: string; models: string[]; deliveryCount: number
  captureSource?: string; background?: boolean
}
interface ViewerSpan {
  id: string; parentId: string | null; name: string; label: string; category: string; kind: string
  startTime: string; endTime: string; durationMs: number; status: string; outcome?: string
  model?: string; toolName?: string; input: unknown; output: unknown; attributes: Record<string, unknown>
  links?: Array<{ traceId: string; spanId: string; traceFlags: number }>
  rawRecords?: Array<Record<string, unknown>>; rawRecordCount?: number
}

/** Serialized as a self-contained browser script. All source data stays text. */
function traceViewerClient(): void {
  const byId = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T
  const make = (tag: string, className = '', text = ''): HTMLElement => {
    const node = document.createElement(tag)
    node.className = className
    node.textContent = text
    return node
  }
  const state: { traces: ViewerTrace[]; trace?: ViewerTrace; spans: ViewerSpan[]; selected?: string; onlyErrors: boolean; version: number } = {
    traces: [], spans: [], onlyErrors: false, version: 0,
  }
  const duration = (value: number): string => {
    if (!Number.isFinite(value) || value < 0) return '耗时未记录'
    if (value < 1000) return `${Math.round(value)} ms`
    if (value < 60_000) return `${(value / 1000).toFixed(1)} s`
    return `${Math.floor(value / 60_000)}m ${Math.round(value % 60_000 / 1000)}s`
  }
  const stamp = (value: string, full = false): string => {
    const date = new Date(value)
    if (!Number.isFinite(date.getTime())) return '时间未记录'
    return new Intl.DateTimeFormat('zh-CN', full
      ? { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false }
      : { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false }).format(date)
  }
  const category: Record<string, string> = { task: '任务', model: '模型', agent: 'Agent CLI', tool: '工具', memory: '记忆', schedule: '定时', delivery: '投递', recovery: '恢复', internal: '内部' }
  const title = (trace: ViewerTrace): string => {
    const name = ['personal.case', 'agent.turn', 'inbox.run'].includes(trace.name) ? trace.request || trace.name : trace.name || trace.request
    return (name || '未命名任务').replace(/\s+/g, ' ').slice(0, 160)
  }
  const formatted = (value: unknown): string => {
    if (value === undefined || value === null) return '未记录'
    if (value === '') return '（空字符串）'
    if (typeof value === 'string') {
      try { return JSON.stringify(JSON.parse(value), null, 2) } catch { return value }
    }
    try { return JSON.stringify(value, null, 2) ?? String(value) } catch { return '内容无法显示' }
  }
  // Tagged non-JSON values such as {"$trace":"undefined"} are faithful, not omissions.
  const omitted = (value: unknown): boolean => /\[(?:oversized[^\]]*omitted|truncated)\]|"truncated"\s*:\s*true|"\$trace"\s*:\s*"(?:accessor|capture_error)"/i.test(formatted(value))
  const errorSteps = (count: number): string => `${count} 个步骤标记为 ERROR`
  const execution = (trace: ViewerTrace): string => {
    const names: Record<string, string> = { running: '执行中', finished: '执行结束', failed: '执行异常结束', incomplete: '任务未完成', unknown: '执行状态未记录' }
    return names[trace.executionStatus] ?? names.unknown
  }
  function list(): void {
    const query = byId<HTMLInputElement>('task-search').value.trim().toLowerCase()
    const showBackground = byId<HTMLInputElement>('show-background').checked
    const background = state.traces.filter(trace => trace.background).length
    byId('background-count').textContent = String(background)
    const visible = state.traces.filter(trace => (showBackground || !trace.background || trace.id === state.trace?.id)
      && `${title(trace)} ${trace.project} ${trace.id}`.toLowerCase().includes(query))
    const container = byId('traces')
    container.replaceChildren()
    byId('task-count').textContent = String(state.traces.length - background)
    for (const trace of visible) {
      const item = make('button', `trace-card${state.trace?.id === trace.id ? ' selected' : ''}${trace.background ? ' background' : ''}`)
      item.dataset.traceId = trace.id
      item.setAttribute('type', 'button')
      item.append(make('span', 'trace-title', title(trace)), make('span', 'trace-meta', `${stamp(trace.startedAt, true)} · ${duration(trace.durationMs)}`), make('span', `trace-state${trace.errorCount ? ' has-error' : ''}`, `${trace.spanCount} 步 · ${errorSteps(trace.errorCount)}`))
      if (trace.errorReason) item.append(make('span', 'trace-state has-error', `原因：${trace.errorReason.slice(0, 130)}`))
      item.addEventListener('click', () => { void loadTrace(trace.id) })
      container.append(item)
    }
    if (!visible.length) container.append(make('p', 'empty', state.traces.length ? '没有匹配的任务。' : '还没有轨迹。Agent 运行后，在这里查看完整过程。'))
  }
  function detail(span: ViewerSpan): void {
    state.selected = span.id
    byId('detail-empty').hidden = true
    byId('detail-content').hidden = false
    byId('detail-title').textContent = span.label || span.toolName || span.name
    byId('detail-meta').textContent = `${category[span.category] ?? span.category} · ${stamp(span.startTime, true)} · ${duration(span.durationMs)}`
    byId('detail-status').textContent = span.status === 'ERROR' ? '这一步出错' : span.status === 'OK' ? '这一步已结束' : '这一步状态未记录'
    byId('detail-status').className = `detail-status${span.status === 'ERROR' ? ' has-error' : ''}`
    byId('detail-error').hidden = span.status !== 'ERROR'
    const exception = span.attributes.error as Record<string, unknown> | undefined
    const reason = span.attributes['error.message'] ?? exception?.message
    const errorType = span.attributes['error.type'] ?? exception?.type ?? '错误'
    byId('detail-error').textContent = span.status === 'ERROR'
      ? typeof reason === 'string' && reason ? `${errorType}：${reason}` : span.outcome ? `记录的结果：${span.outcome}。这是步骤状态，不代表整个任务的验收结论。` : '未记录错误详情。该步骤以 ERROR 结束，采集数据中没有保存具体原因。'
      : ''
    byId('detail-input').textContent = formatted(span.input)
    byId('detail-output').textContent = formatted(span.output)
    byId('input-warning').hidden = !omitted(span.input)
    byId('output-warning').hidden = !omitted(span.output)
    byId('detail-attributes').textContent = formatted(span.attributes)
    byId('detail-id').textContent = span.id
    byId('detail-tokens').textContent = tokenText(span)
    byId('detail-tokens').hidden = !tokenText(span)
    for (const row of byId('steps').children) (row as HTMLElement).classList.toggle('selected', (row as HTMLElement).dataset.spanId === span.id)
  }
  const highlightJson = (value: unknown): HTMLElement => {
    const pre = make('pre', 'event-json')
    const source = JSON.stringify(value, null, 2)
    const pattern = /("(?:\\.|[^"\\])*"\s*:?)|\b(true|false|null)\b|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g
    let offset = 0
    for (const match of source.matchAll(pattern)) {
      pre.append(make('span', '', source.slice(offset, match.index)))
      const token = match[0]
      const type = token.startsWith('"') ? token.trimEnd().endsWith(':') ? 'json-key' : 'json-string' : /^(true|false|null)$/.test(token) ? 'json-literal' : 'json-number'
      pre.append(make('span', type, token))
      offset = match.index! + token.length
    }
    pre.append(make('span', '', source.slice(offset)))
    return pre
  }
  const usage = (span: ViewerSpan): { input?: number; output?: number; total?: number } => {
    const a = span.attributes as any
    const out = span.output as any
    const n = (...values: unknown[]): number | undefined => values.find(v => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0) as number | undefined
    const input = n(a['llm.token_count.prompt'], a.llm?.token_count?.prompt, out?.usage?.prompt_tokens, out?.usage?.inputTokens)
    const output = n(a['llm.token_count.completion'], a.llm?.token_count?.completion, out?.usage?.completion_tokens, out?.usage?.outputTokens)
    const total = n(a['llm.token_count.total'], a.llm?.token_count?.total, out?.usage?.total_tokens, out?.usage?.totalTokens, input !== undefined && output !== undefined ? input + output : undefined)
    return { input, output, total }
  }
  const tokenText = (span: ViewerSpan): string => {
    const u = usage(span)
    return span.category === 'model' || (span.category === 'agent' && u.total !== undefined) ? `Tokens · 输入 ${u.input ?? '未记录'} / 输出 ${u.output ?? '未记录'} / 合计 ${u.total ?? '未记录'}` : ''
  }
  const folded = new Set<string>()
  const rawOpen = new Set<string>()
  function steps(): void {
    const container = byId('steps')
    container.replaceChildren()
    // LofiBot's own model calls, plus Agent CLI steps that reported their usage. A CLI step without a
    // usage report is not a model call, so it neither counts as missing nor adds tokens.
    const models = state.spans.filter(span => span.category === 'model' || (span.category === 'agent' && usage(span).total !== undefined))
    const recorded = models.filter(span => usage(span).total !== undefined)
    byId('token-total').textContent = `总 Tokens：${recorded.length ? recorded.reduce((sum, span) => sum + usage(span).total!, 0).toLocaleString() : '未记录'} · ${recorded.length}/${models.length} 次模型调用已记录${recorded.length < models.length ? '（用量不完整）' : ''}`
    const query = byId<HTMLInputElement>('step-search').value.trim().toLowerCase()
    const allInternal = byId<HTMLInputElement>('show-internal').checked
    const collapsed = state.spans.filter(span => span.category === 'internal' && span.status !== 'ERROR').length
    byId('hidden-count').textContent = allInternal ? `包含全部 ${state.spans.length} 个事件` : `已折叠 ${collapsed} 个内部步骤，原始记录仍可展开`
    const ordered = state.spans.map((span, index) => ({ span, index })).sort((a, b) => {
      const difference = Date.parse(a.span.startTime) - Date.parse(b.span.startTime)
      return (Number.isFinite(difference) ? difference : 0) || a.index - b.index
    }).map(item => item.span)
    const parents = new Map(state.spans.map(span => [span.id, span]))
    const childCount = new Map<string, number>()
    for (const span of state.spans) if (span.parentId && parents.has(span.parentId)) childCount.set(span.parentId, (childCount.get(span.parentId) ?? 0) + 1)
    const visible = ordered.filter(span => (allInternal || span.category !== 'internal' || span.status === 'ERROR')
      && (!state.onlyErrors || span.status === 'ERROR')
      && (!query || `${span.label} ${span.name} ${span.toolName ?? ''} ${span.model ?? ''} ${span.outcome ?? ''}`.toLowerCase().includes(query))
      && (query || state.onlyErrors || (() => { let p = span.parentId; const seen = new Set<string>(); while (p && parents.has(p) && !seen.has(p)) { if (folded.has(p)) return false; seen.add(p); p = parents.get(p)!.parentId } return true })()))
    byId('step-count').textContent = `${visible.length} / ${state.spans.length} 步`
    byId('only-errors').textContent = state.onlyErrors ? '显示全部状态' : `仅错误 · ${state.spans.filter(span => span.status === 'ERROR').length}`
    byId('only-errors').setAttribute('aria-pressed', String(state.onlyErrors))
    for (const span of visible) {
      let depth = 0
      let parent = span.parentId
      const visited = new Set([span.id])
      while (parent && parents.has(parent) && !visited.has(parent) && depth < 8) {
        visited.add(parent); depth++; parent = parents.get(parent)!.parentId
      }
      const row = make('div', `step${span.status === 'ERROR' ? ' error' : ''}${state.selected === span.id ? ' selected' : ''}`)
      row.dataset.spanId = span.id
      row.setAttribute('tabindex', '0')
      row.setAttribute('role', 'button')
      row.style.paddingLeft = `${12 + depth * 14}px`
      row.style.setProperty?.('--depth', String(depth))
      const label = make('span', 'step-main')
      label.append(make('span', 'step-name', span.label || span.toolName || span.name))
      const context = [category[span.category] ?? span.category, span.toolName, span.model].filter(Boolean).join(' · ')
      label.append(make('span', 'step-context', context), make('span', 'json-tokens', tokenText(span)))
      for (const link of span.links ?? []) {
        if (!/^[a-f0-9]{32}$/i.test(link.traceId) || !/^[a-f0-9]{16}$/i.test(link.spanId)) continue
        if (link.traceId.toLowerCase() === state.trace?.id.toLowerCase()) continue // A link back into this trace adds nothing.
        const button = make('button', 'causal-link', `关联执行 ${link.traceId.slice(0, 8)} · ${link.spanId.slice(0, 8)}`)
        button.setAttribute('type', 'button')
        button.addEventListener('click', async event => {
          event.stopPropagation()
          await loadTrace(link.traceId)
          const target = state.spans.find(item => item.id === link.spanId)
          if (target) detail(target)
        })
        label.append(button)
      }
      const children = childCount.get(span.id) ?? 0
      if (!children) row.append(make('span', 'branch-toggle leaf', ''))
      else {
        const toggle = make('button', 'branch-toggle', folded.has(span.id) ? '▸' : '▾')
        toggle.title = folded.has(span.id) ? `展开 ${children} 个子步骤` : `收起 ${children} 个子步骤`
        toggle.setAttribute('type', 'button')
        toggle.setAttribute('aria-expanded', String(!folded.has(span.id)))
        toggle.setAttribute('tabindex', '0')
        toggle.setAttribute('aria-label', folded.has(span.id) ? `展开 ${children} 个子步骤` : `收起 ${children} 个子步骤`)
        const flip = () => {
          const keepFocus = document.activeElement === toggle
          if (folded.has(span.id)) folded.delete(span.id); else folded.add(span.id)
          steps()
          if (keepFocus) {
            const replacement = Array.from(container.children).find(node => (node as HTMLElement).dataset.spanId === span.id)
            ;(replacement?.firstElementChild as HTMLElement | undefined)?.focus({ preventScroll: true })
          }
        }
        toggle.addEventListener('click', ((event: MouseEvent) => { event.stopPropagation(); flip() }) as EventListener)
        toggle.addEventListener('keydown', ((event: KeyboardEvent) => { event.stopPropagation() }) as EventListener)
        row.append(toggle)
      }
      const rawToggle = make('button', `raw-toggle${rawOpen.has(span.id) ? ' open' : ''}`, 'JSONL')
      rawToggle.setAttribute('type', 'button')
      rawToggle.setAttribute('aria-expanded', String(rawOpen.has(span.id)))
      rawToggle.title = rawOpen.has(span.id) ? '收起原始 JSONL' : '展开原始 start / end 记录'
      row.append(make('span', `step-dot ${span.category}${span.status === 'ERROR' ? ' failed' : ''}`, span.status === 'ERROR' ? '!' : '·'), label, rawToggle, make('span', 'step-time', `${stamp(span.startTime)}\n${duration(span.durationMs)}`))
      const track = make('span', 'duration-track')
      const bar = make('span', `duration-bar ${span.category}${span.status === 'ERROR' ? ' failed' : ''}`)
      const total = Math.max(1, state.trace?.durationMs ?? 1)
      const offset = Math.max(0, Date.parse(span.startTime) - Date.parse(state.trace?.startedAt ?? span.startTime))
      bar.style.marginLeft = `${Math.min(98, offset / total * 100)}%`
      bar.style.width = `${Math.max(2, Math.min(100 - Math.min(98, offset / total * 100), span.durationMs / total * 100))}%`
      track.append(bar)
      row.append(track)
      row.addEventListener('click', () => detail(span))
      row.addEventListener('keydown', ((event: KeyboardEvent) => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); detail(span) } }) as EventListener)
      container.append(row)
      const normalized = { schema_version: 1, sequence: ordered.indexOf(span) + 1,
        trace_id: state.trace?.id, span_id: span.id, parent_span_id: span.parentId,
        timestamp: span.startTime, end_time: span.endTime, event: span.name,
        category: span.category, status: span.status, outcome: span.outcome ?? null,
        duration_ms: span.durationMs, model: span.model ?? null, tool: span.toolName ?? null,
        tokens: usage(span), input: span.input, output: span.output, attributes: span.attributes,
        ...(span.links?.length ? { links: span.links } : {}) }
      const event = make('div', 'raw-records')
      event.style.marginLeft = `${12 + depth * 14}px`
      // Model inputs can be hundreds of KB; build highlighted JSON only for nodes the reader opens.
      const fill = async () => {
        if (event.childElementCount) return
        if (span.rawRecordCount && !span.rawRecords && state.trace) {
          const traceId = state.trace.id
          event.append(make('div', 'raw-phase', '正在读取原始 JSONL…'))
          try {
            const result = await read(`api/traces/${encodeURIComponent(traceId)}/spans/${encodeURIComponent(span.id)}/raw`) as { rawRecords: Array<Record<string, unknown>> | null }
            if (state.trace?.id !== traceId) return
            span.rawRecords = result.rawRecords ?? undefined
          } catch { event.replaceChildren(make('div', 'raw-phase', '原始 JSONL 读取失败，请刷新后重试。')); return }
          event.replaceChildren()
        }
        for (const record of span.rawRecords?.length ? span.rawRecords : [normalized]) {
          if (span.rawRecords?.length) event.append(make('div', 'raw-phase', `原始 JSONL · ${'phase' in record ? record.phase : '事件'}`))
          event.append(highlightJson(record))
        }
      }
      event.hidden = !rawOpen.has(span.id)
      if (!event.hidden) void fill()
      rawToggle.addEventListener('click', ((clicked: MouseEvent) => {
        clicked.stopPropagation()
        const open = !rawOpen.has(span.id)
        if (open) { rawOpen.add(span.id); void fill() } else rawOpen.delete(span.id)
        event.hidden = !open
        rawToggle.classList.toggle('open', open)
        rawToggle.setAttribute('aria-expanded', String(open))
        rawToggle.title = open ? '收起原始 JSONL' : '展开原始 start / end 记录'
      }) as EventListener)
      rawToggle.addEventListener('keydown', ((pressed: KeyboardEvent) => { pressed.stopPropagation() }) as EventListener)
      container.append(event)
    }
    if (!visible.length) container.append(make('p', 'empty', '没有匹配的步骤。可以清空搜索或显示全部状态。'))
    if (!visible.some(span => span.id === state.selected) && visible[0]) detail(visible[0])
  }
  async function read(url: string): Promise<unknown> {
    const response = await fetch(url, { cache: 'no-store' })
    if (!response.ok) throw new Error('Read failed')
    return response.json()
  }
  async function loadTrace(id: string): Promise<void> {
    const version = ++state.version
    byId('trace-message').hidden = false
    byId('trace-message').textContent = '正在读取轨迹…'
    try {
      const result = await read(`api/traces/${encodeURIComponent(id)}`) as { trace: ViewerTrace; spans: ViewerSpan[]; truncated: boolean }
      if (version !== state.version) return
      state.trace = result.trace
      state.spans = result.spans
      folded.clear(); rawOpen.clear()
      state.selected = undefined
      state.onlyErrors = false
      byId<HTMLInputElement>('step-search').value = ''
      byId('trace-title').textContent = title(result.trace)
      byId('trace-request').textContent = result.trace.request || '未记录任务原文'
      byId('trace-meta').textContent = `${result.trace.project} · ${stamp(result.trace.startedAt, true)} · ${duration(result.trace.durationMs)}${result.trace.models.length ? ` · ${result.trace.models.join(', ')}` : ''} · ${result.trace.captureSource === 'local-original' ? '本地原始 JSONL · 未脱敏' : '采集器历史记录'}`
      byId('execution').textContent = execution(result.trace)
      byId('delivery').textContent = `${result.trace.deliveryCount} 次投递回执 · 不等于任务完成`
      const firstError = result.spans.find(span => span.status === 'ERROR')
      const errorObject = firstError?.attributes.error as Record<string, unknown> | undefined
      const rawReason = firstError?.attributes['error.message'] ?? errorObject?.message
      const reason = typeof rawReason === 'string' && rawReason ? rawReason.slice(0, 300) : firstError?.outcome
      const warning = result.truncated ? '当前记录不完整：可能达到读取上限、缺少关联步骤或采集内容被裁剪。以下仅展示已保存并读到的内容。' : ''
      const failure = result.trace.errorCount ? `${errorSteps(result.trace.errorCount)}。错误原因：${result.trace.errorReason || reason || '未记录具体原因'}。父步骤也可能因子步骤失败而标记为 ERROR。点击这里跳到第一个错误步骤。` : ''
      byId('trace-message').hidden = !warning && !failure
      byId('trace-message').textContent = [warning, failure].filter(Boolean).join(' ')
      const url = new URL(location.href)
      url.searchParams.set('trace', id)
      history.replaceState(null, '', url.toString())
      byId('detail-empty').hidden = false
      byId('detail-content').hidden = true
      list(); steps()
    } catch {
      if (version !== state.version) return
      state.spans = []; state.selected = undefined
      byId('steps').replaceChildren()
      byId('trace-message').hidden = false
      byId('trace-message').textContent = '无法读取这条轨迹。数据源可能暂不可用，点击刷新重试。'
      byId('detail-content').hidden = true
      byId('detail-empty').hidden = false
    }
  }
  async function loadList(): Promise<void> {
    const button = byId<HTMLButtonElement>('refresh')
    button.disabled = true
    byId('list-status').textContent = '读取本机轨迹…'
    try {
      const result = await read('api/traces') as { traces: ViewerTrace[] }
      state.traces = result.traces
      byId('list-status').textContent = '本机数据 · 只读'
      list()
      const selected = new URL(location.href).searchParams.get('trace') || (result.traces.find(trace => !trace.background) ?? result.traces[0])?.id
      if (selected) await loadTrace(selected)
    } catch {
      byId('list-status').textContent = '无法读取本机轨迹，请检查数据源后刷新。'
      byId('traces').replaceChildren(make('p', 'empty', '连接暂不可用。不会影响 Agent 执行。'))
    } finally { button.disabled = false }
  }
  byId('download-jsonl').addEventListener('click', () => {
    if (!state.trace) return
    const link = document.createElement('a')
    link.href = `api/traces/${encodeURIComponent(state.trace.id)}/jsonl`
    link.download = `${state.trace.id}.jsonl`
    link.click()
  })
  byId('task-search').addEventListener('input', list)
  byId('show-background').addEventListener('change', list)
  byId('step-search').addEventListener('input', steps)
  byId('show-internal').addEventListener('change', steps)
  byId('only-errors').addEventListener('click', () => { state.onlyErrors = !state.onlyErrors; steps() })
  byId('refresh').addEventListener('click', () => { void loadList() })
  byId('trace-message').addEventListener('click', () => {
    const first = state.spans.find(span => span.status === 'ERROR')
    if (!first) return
    // Unfold ancestors so the failing step is actually in the tree.
    for (let parent = first.parentId; parent; parent = state.spans.find(span => span.id === parent)?.parentId ?? null) folded.delete(parent)
    state.selected = first.id
    steps(); detail(first)
    Array.from(byId('steps').children).find(node => (node as HTMLElement).dataset.spanId === first.id)?.scrollIntoView({ block: 'center' })
  })
  byId<HTMLInputElement>('show-internal').checked = true
  void loadList()
}

export function renderTraceViewer(): string {
  // tsx/esbuild may inject its name-only helper inside serialized functions.
  // Include it locally so source and compiled entrypoints emit independent JS.
  const script = `{ const __name = (target) => target; (${traceViewerClient.toString()})(); }`.replace(/<\/script/gi, '<\\/script')
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>LofiBot · 执行轨迹</title>
<style>
:root{font-family:Inter,-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC",sans-serif;color:#26302d;background:#f7f8f7;font-size:14px;font-synthesis:none}*{box-sizing:border-box}body{margin:0}button,input{font:inherit}button{cursor:pointer}button:disabled{cursor:wait;opacity:.5}button:focus-visible,input:focus-visible,summary:focus-visible{outline:2px solid #4b7465;outline-offset:2px}button{color:inherit}header{height:70px;padding:0 28px;display:flex;align-items:center;gap:12px;border-bottom:1px solid #e1e6e2;background:#fff}.brand-mark{width:29px;height:29px;border-radius:9px;background:#283e34;color:white;display:grid;place-items:center;font-size:17px}.brand{font-weight:650;letter-spacing:-.3px}.header-divider{color:#c5cec8}.header-label{font-size:13px;color:#66716b}.local{margin-left:auto;color:#738078;font-size:12px}.refresh{border:1px solid #d8dfda;background:#fff;border-radius:7px;padding:7px 12px}.workspace{display:grid;grid-template-columns:270px minmax(360px,1.1fr) minmax(360px,1fr);height:calc(100vh - 70px);max-width:2100px;margin:auto}.pane{min-width:0;overflow:auto}.tasks{border-right:1px solid #e1e6e2;background:#f5f7f5;padding:24px 14px}.pane-title{font-size:13px;font-weight:650;display:flex;justify-content:space-between;margin:0 8px 16px}.count{color:#8a948e;font-weight:400}.search{width:100%;border:1px solid #dce2dd;border-radius:7px;background:#fff;padding:9px 11px;outline:none;font-size:12px}.task-search{margin-bottom:13px}.list-status{font-size:11px;color:#849087;margin:12px 8px}.trace-card{display:flex;flex-direction:column;gap:10px;width:100%;border:1px solid transparent;border-radius:9px;background:transparent;text-align:left;padding:14px 12px;margin-bottom:7px}.trace-card:hover{background:#eaf0eb}.trace-card.selected{background:#fff;border-color:#d5dfd8;box-shadow:0 2px 4px #24372d06}.trace-title{font-weight:570;font-size:14px;line-height:1.65;display:-webkit-box;-webkit-line-clamp:3;-webkit-box-orient:vertical;overflow:hidden;overflow-wrap:anywhere}.trace-meta{font-size:11px;color:#849087}.trace-state{font-size:11px;color:#697c70}.has-error{color:#b45a44}.trajectory{background:#fff;border-right:1px solid #e1e6e2}.trace-header{padding:25px 24px 18px;border-bottom:1px solid #e9edea}.eyebrow{font-size:10px;letter-spacing:1.6px;color:#89968e;margin-bottom:10px}.trace-header h1{font-size:18px;font-weight:620;line-height:1.55;margin:0 0 10px;overflow-wrap:anywhere}.trace-meta-line{color:#8a958f;font-size:11px;line-height:1.8;overflow-wrap:anywhere}.status-line{display:flex;flex-wrap:wrap;gap:6px;margin-top:12px}.execution,.ungraded{font-size:11px;background:#f2f5f2;border:1px solid #e5eae5;border-radius:5px;padding:4px 7px;color:#66766b}.ungraded{background:#faf7ef;color:#95805c;border-color:#eee7d6}.delivery{font-size:11px;color:#8b948e;margin-top:10px}.step-toolbar{padding:15px 20px 10px;display:flex;gap:8px;align-items:center}.step-toolbar .search{flex:1;min-width:80px}.filter{white-space:nowrap;background:#fff;border:1px solid #dde3de;border-radius:6px;padding:8px 9px;font-size:11px;color:#738078}.filter[aria-pressed=true]{background:#fff2ed;color:#b0563d;border-color:#e8c6ba}.collapse-bar{padding:0 22px 14px;display:flex;align-items:flex-start;gap:9px;font-size:11px;color:#859087}.toggle{display:flex;align-items:center;gap:5px;cursor:pointer;white-space:nowrap}.toggle input{accent-color:#557864;margin:1px 0}.hidden-count{margin-left:auto;text-align:right;font-size:10px;line-height:1.7}.steps{padding:0 10px 25px}.step{display:flex;align-items:center;width:100%;text-align:left;border:1px solid transparent;border-radius:7px;background:#fff;padding:12px 13px;gap:10px;margin:2px 0;position:relative;min-height:63px}.step:hover{background:#f6f8f6}.step.selected{background:#eff5f0;border-color:#dce6de}.step.error.selected{background:#fdf3ee;border-color:#efddd1}.step-dot{width:21px;height:21px;border:1px solid #d9e2db;background:#f5f8f5;border-radius:6px;display:grid;place-items:center;flex:none;font-size:19px;color:#7d9686;line-height:1}.step-dot.model{background:#f0f2f8;border-color:#dce0ed;color:#7c87a9}.step-dot.schedule,.step-dot.recovery{background:#faf6ed;border-color:#e9dfc8;color:#a08a58}.step-dot.failed{font-size:11px;font-weight:700;color:#bd674b;background:#fff0e8;border-color:#efd3c6}.step-main{min-width:0;flex:1;display:flex;flex-direction:column;gap:5px}.step-name{font-size:14px;line-height:1.5;overflow-wrap:anywhere}.step-context{font-size:12px;color:#8f9992;overflow-wrap:anywhere}.step-time{font-size:11px;color:#8e9991;line-height:1.8;text-align:right;white-space:pre-line;flex:none}.step-count{font-size:10px;color:#9aa49d;margin:0 22px 8px}.trace-message{margin:14px 22px;padding:11px 12px;background:#fff6e7;color:#927446;border:1px solid #eee0c8;font-size:12px;border-radius:6px;line-height:1.8}.details{background:#fcfdfb;padding:25px 23px}.detail-topline{font-size:10px;letter-spacing:1.5px;color:#8c9890;margin-bottom:16px}.details h2{font-size:17px;line-height:1.6;overflow-wrap:anywhere;font-weight:600;margin:0 0 8px}.detail-meta{font-size:11px;color:#8a958e;line-height:1.8}.detail-status{font-size:11px;color:#738575;margin:12px 0 20px}.detail-status.has-error{color:#b45a44}.detail-error{font-size:12px;line-height:1.8;background:#fff1e9;border:1px solid #efdbcf;color:#a65b42;border-radius:6px;padding:11px 13px;margin:0 0 20px}.section-title{display:flex;gap:8px;font-size:12px;font-weight:600;margin:23px 0 9px}.section-label{font-size:10px;font-weight:400;color:#99a39c;margin-left:auto}pre{font-family:"SFMono-Regular",Consolas,"Liberation Mono",monospace;font-size:13px;line-height:1.85;white-space:pre-wrap;overflow-wrap:anywhere;margin:0;border:1px solid #e4e9e2;border-radius:7px;background:#fff;padding:15px;color:#45544a;tab-size:2;max-height:42vh;overflow:auto}.capture-warning{font-size:11px;color:#9b773c;background:#fff7e7;padding:8px 10px;border-radius:5px;line-height:1.7;margin:0 0 8px}.request{margin-top:12px;font-size:12px;color:#738078}.request summary{cursor:pointer}.request pre{margin-top:10px;max-height:220px}.attributes{margin-top:25px;border-top:1px solid #e4e9e2;padding-top:16px}.attributes summary{font-size:11px;color:#859187;cursor:pointer}.attributes pre{margin-top:12px;max-height:260px}.detail-id{font:10px "SFMono-Regular",monospace;color:#a0aaa2;overflow-wrap:anywhere;margin-top:15px}.empty{font-size:12px;color:#96a197;line-height:1.9;padding:25px 12px}.detail-empty{display:grid;place-items:center;min-height:42vh;text-align:center;font-size:12px;color:#97a399;line-height:2}.detail-empty strong{display:block;font-weight:500;color:#687e6e;font-size:14px;margin-bottom:6px}[hidden]{display:none!important}@media(min-width:1700px){.workspace{grid-template-columns:300px minmax(460px,1.12fr) minmax(480px,1fr)}.trace-header{padding:28px}.step{min-height:70px}.step-name{font-size:14px}.details{padding:28px}pre{font-size:13px}}@media(max-width:1080px){.workspace{grid-template-columns:240px minmax(350px,1fr);height:auto;min-height:calc(100vh - 70px)}.tasks{grid-row:1/3;max-height:calc(100vh - 70px);position:sticky;top:0}.trajectory{border-right:0}.details{grid-column:2;border-top:1px solid #e1e6e2;min-height:360px}.detail-empty{min-height:200px}pre{max-height:420px}}@media(max-width:660px){header{padding:0 16px;height:58px}.header-label{display:none}.local{font-size:10px}.workspace{display:flex;flex-direction:column}.tasks{position:static;max-height:260px;border-right:0;border-bottom:1px solid #e1e6e2;padding:17px 14px}.trace-card{padding:10px}.trace-title{-webkit-line-clamp:2}.details{padding:22px}.trace-header{padding:22px}.hidden-count{max-width:170px}.step-toolbar{padding-left:15px;padding-right:15px}}

.causal-link{border:1px solid #ddd6fe;background:#faf5ff;color:#6d28d9;border-radius:3px;padding:2px 5px;margin:3px 5px 0 0;font:10px ui-monospace,monospace;cursor:pointer}.causal-link:hover{background:#ede9fe}
.jsonl-toolbar{display:flex;gap:8px;padding:0 20px 14px}.jsonl-note{font-size:11px;color:#71717a;margin:0 20px 10px}#jsonl-content{margin:0 20px 20px;max-height:65vh;white-space:pre;overflow:auto;font-size:12px}
.token-total{font:12px/1.8 ui-monospace,monospace;color:#3f3f46;margin:10px 0}.json-tokens{font:10px/1.8 ui-monospace,monospace;color:#71717a}.json-node{margin:7px 0 7px 14px;border-left:2px solid #cbd5e1;padding:5px 0 5px 12px;white-space:normal}.json-node.model{border-color:#a78bfa}.json-node.tool{border-color:#60a5fa}.json-node.memory{border-color:#34d399}.json-node.schedule,.json-node.recovery{border-color:#fbbf24}.json-node.error{border-color:#f87171}.json-summary{cursor:pointer;font-size:12px;line-height:1.8}.json-kind{color:#6366f1;font-size:10px;margin-right:8px}.json-name{font-weight:550;overflow-wrap:anywhere}.json-duration{color:#71717a;margin-left:10px;font-size:10px}.json-record{margin:5px 0;color:#71717a;font-size:11px}.json-highlight{margin-top:8px;max-height:400px;white-space:pre-wrap}.json-key{color:#7c3aed}.json-string{color:#15803d}.json-number{color:#2563eb}.json-literal{color:#c2410c}#jsonl-content{white-space:normal;margin:0 12px 20px}
.branch-toggle{width:15px;flex:none;color:#71717a;cursor:pointer;font-size:15px;text-align:center;border-radius:3px}.branch-toggle:hover{background:#e4e4e7;color:#18181b}.branch-toggle.leaf{color:#d4d4d8;cursor:default}.step{border-left:2px solid transparent}.step:has(.step-dot.model){border-left-color:#c4b5fd}.step:has(.step-dot.agent){border-left-color:#5eead4}.step:has(.step-dot.tool){border-left-color:#93c5fd}.step:has(.step-dot.memory){border-left-color:#6ee7b7}.step:has(.step-dot.failed){border-left-color:#fca5a5}.step-context{display:none}.duration-track{left:80px}.step-time{font-size:11px}.jsonl-toolbar{justify-content:flex-end}.step-name{line-height:1.7}
.event-json{max-height:none;overflow:visible;margin:0 14px 18px 16px;padding:14px 16px;white-space:pre-wrap;overflow-wrap:anywhere;font-size:12px;line-height:1.75;border-radius:3px;border-left:2px solid #dbeafe;background:#fafafa}.json-key{color:#7c3aed}.json-string{color:#15803d}.json-number{color:#2563eb}.json-literal{color:#c2410c}
.raw-phase{margin:8px 16px 5px;color:#71717a;font:10px ui-monospace,SFMono-Regular,monospace}.raw-records .event-json{margin-bottom:8px}
/* Tree polish: compact rows, explicit raw toggles, quiet background records. */
.branch-toggle{border:0;background:transparent;padding:0;width:16px;height:20px;line-height:20px}.branch-toggle.leaf{cursor:default}.raw-toggle{flex:none;border:1px solid #e4e4e7;background:#fff;border-radius:4px;padding:2px 6px;font:10px ui-monospace,SFMono-Regular,monospace;color:#71717a}.raw-toggle:hover{border-color:#a1a1aa;color:#18181b}.raw-toggle.open{background:#18181b;border-color:#18181b;color:#fff}.background-toggle{font-size:11px;color:#71717a;margin:0 4px 12px}.background-toggle span{color:#a1a1aa}.trace-card.background .trace-title{color:#71717a;font-weight:450}
/* Restrained application shell, inspired by the Vercel/shadcn dashboard layout. */
:root{color:#18181b;background:#fff;font-family:Inter,-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC",sans-serif;font-size:14px}
header{height:60px;padding:0 24px;gap:13px;background:#fff;border-color:#e4e4e7}.brand-mark{width:25px;height:25px;border-radius:4px;background:#18181b;font-size:16px}.brand{font-size:14px}.header-label{color:#52525b}.nav-active{align-self:stretch;display:flex;align-items:center;border-bottom:2px solid #18181b;margin-left:28px;padding:0 4px;font-size:13px}.local{color:#71717a}.refresh{border-radius:5px;padding:7px 13px;font-size:12px}
.workspace{grid-template-columns:264px minmax(440px,1.25fr) minmax(360px,1fr);height:calc(100vh - 60px);max-width:none}.tasks{background:#fafafa;padding:22px 12px;border-color:#e4e4e7}.pane-title{font-size:12px;letter-spacing:.02em;color:#52525b;margin-bottom:16px}.search{border-radius:5px;border-color:#e4e4e7;font-size:12px;box-shadow:0 1px 2px #00000003}.trace-card{gap:8px;padding:14px 12px;border-radius:5px;margin-bottom:4px}.trace-card:hover{background:#f0f0f2}.trace-card.selected{border-color:#d4d4d8;background:#fff;box-shadow:0 1px 2px #00000005}.trace-title{font-size:13px;color:#27272a;font-weight:550;-webkit-line-clamp:2}.trace-meta{color:#71717a;font:11px ui-monospace,SFMono-Regular,monospace}.trace-state{color:#71717a}.has-error{color:#c24138}.trajectory{border-color:#e4e4e7}.trace-header{padding:26px 24px 20px;border-color:#e4e4e7}.eyebrow{color:#71717a;letter-spacing:1.3px;font-size:10px;display:flex;align-items:center;justify-content:space-between}.live-indicator{letter-spacing:0;font-size:11px;color:#71717a}.live-indicator:before{content:"";display:inline-block;width:5px;height:5px;border-radius:50%;background:#16a34a;margin-right:6px}.trace-header h1{font-size:22px;letter-spacing:-.6px;font-weight:600;margin-top:16px}.trace-meta-line{font-size:11px;color:#71717a}.execution,.ungraded{border-radius:4px;background:#fafafa;border-color:#e4e4e7;color:#52525b}.ungraded{background:#fffbeb;border-color:#fef3c7;color:#92400e}.delivery{color:#71717a}.step-toolbar{padding:18px 20px 12px}.filter{border-radius:5px;font-size:12px;color:#52525b}.collapse-bar{color:#71717a}.toggle input{accent-color:#18181b}.hidden-count{font-size:11px}.step-count{color:#71717a}.timeline-heading{display:flex;justify-content:space-between;margin:0 20px;padding:12px 2px;border-top:1px solid #e4e4e7;border-bottom:1px solid #e4e4e7;color:#71717a;font-size:11px}.steps{padding:6px 10px 24px}.step{border-radius:4px;min-height:68px;padding-top:12px;padding-bottom:18px;margin:0;border-bottom:1px solid #f4f4f5}.step:hover{background:#fafafa}.step.selected{background:#eff6ff;border-color:#dbeafe}.step.error.selected{background:#fff5f3;border-color:#fee2e2}.step-name{font-size:13px;color:#27272a}.step-context{font-size:10px;color:#71717a}.step-dot{width:23px;height:23px;border-radius:4px;background:#fafafa;border-color:#e4e4e7;color:#52525b}.step-dot.model{background:#f5f3ff;color:#7c3aed;border-color:#ede9fe}.step-dot.agent{background:#f0fdfa;color:#0f766e;border-color:#ccfbf1}.step-dot.tool{background:#eff6ff;color:#2563eb;border-color:#dbeafe}.step-dot.schedule,.step-dot.recovery{background:#fffbeb;color:#b45309;border-color:#fef3c7}.step-time{font:10px/1.8 ui-monospace,SFMono-Regular,monospace;color:#71717a}.duration-track{position:absolute;bottom:7px;left:54px;right:16px;height:3px;background:#f4f4f5;border-radius:1px;overflow:hidden;pointer-events:none}.duration-bar{display:block;height:3px;background:#94a3b8}.duration-bar.model{background:#a78bfa}.duration-bar.agent{background:#2dd4bf}.duration-bar.tool{background:#60a5fa}.duration-bar.schedule,.duration-bar.recovery{background:#fbbf24}.duration-bar.failed{background:#f87171}.details{background:#fff;padding:24px}.detail-topline{color:#71717a;display:flex;justify-content:space-between;font-size:10px;letter-spacing:1.2px;padding-bottom:20px;border-bottom:1px solid #e4e4e7}.inspector-hint{letter-spacing:0;font-size:11px}.details h2{font-size:18px;margin-top:22px;color:#18181b;letter-spacing:-.3px}.detail-meta{color:#71717a}.section-title{font-size:12px;color:#3f3f46}.section-label{color:#a1a1aa}pre{border-radius:5px;background:#fafafa;border-color:#e4e4e7;font-size:13px;line-height:1.8;color:#27272a;padding:16px}.detail-error,.capture-warning,.trace-message{border-radius:4px}.attributes{border-color:#e4e4e7}.empty,.detail-empty{color:#71717a}.detail-empty strong{color:#3f3f46}.list-status{color:#71717a}
@media(min-width:1700px){.workspace{grid-template-columns:290px minmax(540px,1.2fr) minmax(480px,1fr)}.step-name{font-size:14px}pre{font-size:13px}}
@media(max-width:1100px){.workspace{grid-template-columns:235px minmax(360px,1fr);height:auto}.tasks{grid-row:1/3}.details{grid-column:2;border-top:1px solid #e4e4e7}.trajectory{border-right:0}}
@media(max-width:660px){header{height:56px;padding:0 15px}.nav-active{margin-left:10px}.workspace{display:flex;flex-direction:column}.tasks{max-height:235px}.trace-header h1{font-size:21px}.details{padding:20px}.local{display:none}}

.collapse-bar{align-items:center;padding-bottom:10px}.collapse-bar .step-count{margin:0}.trace-message{margin:14px 20px 0}
.trace-message:has(+ .step-toolbar){cursor:pointer}
.step{min-height:50px;padding-top:8px;padding-bottom:13px;gap:8px}.step-main{gap:2px}.step-time{line-height:1.5}.duration-track{bottom:5px}
</style></head><body>
<header><span class="brand-mark" aria-hidden="true">↳</span><span class="brand">LofiBot</span><span class="header-divider">/</span><span class="header-label">Agent Traces</span><span class="nav-active">轨迹</span><span class="local">本机 · 只读</span><button class="refresh" id="refresh" type="button">刷新</button></header>
<main class="workspace"><aside class="pane tasks" aria-label="任务列表"><h2 class="pane-title">最近执行 <span class="count" id="task-count">0</span></h2><input class="search task-search" id="task-search" aria-label="搜索任务" placeholder="搜索任务"><label class="toggle background-toggle"><input type="checkbox" id="show-background">显示后台记录 <span id="background-count">0</span></label><div id="traces"></div><p class="list-status" id="list-status" aria-live="polite">读取本机轨迹…</p></aside>
<section class="pane trajectory" aria-label="执行步骤"><div class="trace-header"><div class="eyebrow">AGENT TRACE <span class="live-indicator">本地执行记录</span></div><h1 id="trace-title">选择一条执行轨迹</h1><div class="trace-meta-line" id="trace-meta">从收到任务，到最终输出。</div><details class="request"><summary>查看任务原文</summary><pre id="trace-request">未记录</pre></details><div class="status-line"><span class="execution" id="execution">尚未选择</span><span class="ungraded">任务结果未验收</span></div><div class="token-total" id="token-total">总 Tokens：未记录</div><div class="delivery" id="delivery">投递记录与任务完成分别判断</div></div><div class="trace-message" id="trace-message" hidden role="status"></div><div class="step-toolbar"><input class="search" id="step-search" aria-label="搜索执行步骤" placeholder="搜索步骤、工具或模型"><button class="filter" id="only-errors" type="button" aria-pressed="false">仅错误 · 0</button><button class="filter" id="download-jsonl" type="button">下载 .jsonl</button></div><div class="collapse-bar"><label class="toggle"><input type="checkbox" id="show-internal">包含内部事件</label><span class="step-count" id="step-count"></span><span class="hidden-count" id="hidden-count">所有原始步骤均可展开</span></div><div class="timeline-heading"><span>事件树 · 点 ▾ 折叠子步骤，点 JSONL 查看原始记录</span><span>时间 / 耗时</span></div><div class="steps" id="steps"></div></section>
<aside class="pane details" aria-label="步骤详情"><div class="detail-topline">INSPECTOR <span class="inspector-hint">步骤详情</span></div><div class="detail-empty" id="detail-empty"><div><strong>看清每一步</strong>点击左侧步骤，查看输入、输出和错误。</div></div><div id="detail-content" hidden><h2 id="detail-title"></h2><div class="detail-meta" id="detail-meta"></div><div class="detail-status" id="detail-status"></div><div class="token-total" id="detail-tokens"></div><div class="detail-error" id="detail-error" hidden></div><h3 class="section-title">输入<span class="section-label">INPUT</span></h3><div class="capture-warning" id="input-warning" hidden>采集时已省略部分内容。这里展示的是已保存记录，无法补回原始内容。</div><pre id="detail-input"></pre><h3 class="section-title">输出<span class="section-label">OUTPUT</span></h3><div class="capture-warning" id="output-warning" hidden>采集时已省略部分内容。这里展示的是已保存记录，无法补回原始内容。</div><pre id="detail-output"></pre><details class="attributes"><summary>查看原始属性</summary><pre id="detail-attributes"></pre><div class="detail-id" id="detail-id"></div></details></div></aside></main>
<script>${script}</script></body></html>`
}
