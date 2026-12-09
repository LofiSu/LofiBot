import vm from 'node:vm'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { expect, it } from 'vitest'
import { renderTraceViewer } from '../src/trace-viewer/view.ts'

class Element {
  static focused?: Element
  focus() { Element.focused = this }
  get firstElementChild(): Element | undefined { return this.children[0] }
  children: Element[] = []
  listeners = new Map<string, (() => unknown)[]>()
  dataset: Record<string, string> = {}
  style: Record<string, string> = {}
  attributes: Record<string, string> = {}
  className = ''
  value = ''
  checked = false
  disabled = false
  hidden = false
  private text = ''
  classList = { toggle: (name: string, force: boolean) => {
    const parts = new Set(this.className.split(' ').filter(Boolean))
    if (force) parts.add(name); else parts.delete(name)
    this.className = [...parts].join(' ')
  } }
  set textContent(value: string) { this.text = String(value ?? ''); this.children = [] }
  get textContent(): string { return this.text + this.children.map(child => child.textContent).join('') }
  set innerHTML(_value: string) { throw new Error('Untrusted HTML rendering is forbidden') }
  append(...nodes: Element[]) { this.children.push(...nodes) }
  replaceChildren(...nodes: Element[]) { this.text = ''; this.children = nodes }
  setAttribute(name: string, value: string) { this.attributes[name] = value }
  addEventListener(name: string, handler: () => unknown) {
    this.listeners.set(name, [...(this.listeners.get(name) ?? []), handler])
  }
  async fire(name: string) { for (const handler of this.listeners.get(name) ?? []) await (handler as (event: unknown) => unknown)({ stopPropagation() {}, preventDefault() {} }) }
}
const summary = {
  id: 'trace1', project: 'personal', name: 'personal.case', request: '股票收盘报告',
  startedAt: '2026-11-30T22:09:00Z', durationMs: 1200, executionStatus: 'finished',
  spanCount: 4, errorCount: 1, models: ['deepseek-v4.1-flash'], deliveryCount: 2,
}
const base = { parentId: 'root', kind: 'TOOL', endTime: '2026-11-30T22:09:01Z', durationMs: 100, status: 'OK', input: null, output: null, attributes: {} }
const spans = [
  { ...base, id: 'tool', name: 'tool.invoke', label: '读取公开网页', category: 'tool', toolName: 'fetch_sources', startTime: '2026-11-30T22:09:00.400Z', input: { ids: ['sp500'] }, output: { available: true } },
  { ...base, id: 'root', parentId: null, name: 'personal.case', label: '收到任务', category: 'task', startTime: '2026-11-30T22:09:00.000Z' },
  { ...base, id: 'idle', name: 'outbox.flush', label: '内部轮询', category: 'internal', startTime: '2026-11-30T22:09:00.200Z' },
  { ...base, id: 'error', name: 'tool.invoke', label: '写入记忆', category: 'memory', status: 'ERROR', outcome: 'scope-denied', startTime: '2026-11-30T22:09:00.600Z', input: { note: '<img src=x onerror=alert(1)>' } },
]
async function fixture(options: { traces?: unknown[]; spans?: unknown[]; reject?: boolean; href?: string; html?: string } = {}) {
  const html = options.html ?? renderTraceViewer()
  const nodes = new Map<string, Element>()
  for (const match of html.matchAll(/id="([^"]+)"/g)) nodes.set(match[1], new Element())
  const requests: string[] = []
  const location = { href: options.href ?? 'http://127.0.0.1:4319/' }
  const context = {
    document: { get activeElement() { return Element.focused }, getElementById: (id: string) => nodes.get(id), createElement: () => new Element() },
    fetch: async (url: string) => {
      requests.push(url)
      if (options.reject) throw new Error('network unavailable')
      return { ok: true, json: async () => url === '/api/traces' ? { traces: options.traces ?? [summary], projects: ['personal'] } : { trace: summary, spans: options.spans ?? spans, truncated: false } }
    },
    location, history: { replaceState: (_state: unknown, _title: string, url: string) => { location.href = String(url) } },
    URL, Date, JSON, Map, Set, Intl,
  }
  const script = html.match(/<script>([\s\S]*?)<\/script>/)?.[1]
  expect(script).toBeTruthy()
  vm.runInNewContext(script!, context)
  const settle = async () => { for (let index = 0; index < 10; index++) await Promise.resolve() }
  await settle()
  return { nodes, requests, location, settle }
}

it('orders actual steps chronologically, collapses internals explicitly and reveals the complete sequence', async () => {
  const { nodes, settle } = await fixture()
  expect(nodes.get('steps')!.children.filter(row => row.dataset.spanId).map(row => row.dataset.spanId)).toEqual(['root', 'idle', 'tool', 'error'])
  expect(nodes.get('hidden-count')!.textContent).toContain('4')
  const toggle = nodes.get('show-internal')!
  toggle.checked = true
  await toggle.fire('change'); await settle()
  expect(nodes.get('steps')!.children.filter(row => row.dataset.spanId).map(row => row.dataset.spanId)).toEqual(['root', 'idle', 'tool', 'error'])
  expect(nodes.get('execution')!.textContent).toContain('执行结束')
  expect(nodes.get('execution')!.textContent).not.toContain('成功')
  expect(nodes.get('delivery')!.textContent).toContain('不等于任务完成')
})

it('renders hostile input as text and keeps missing output and handled errors understandable', async () => {
  const { nodes, settle } = await fixture()
  const error = nodes.get('steps')!.children.find(row => row.dataset.spanId === 'error')!
  await error.fire('click'); await settle()
  expect(nodes.get('detail-input')!.textContent).toContain('<img src=x onerror=alert(1)>')
  expect(nodes.get('detail-output')!.textContent).toContain('未记录')
  expect(nodes.get('detail-error')!.textContent).toContain('scope-denied')
  expect(nodes.get('detail-title')!.textContent).toContain('写入记忆')
  expect(nodes.get('detail-attributes')!.textContent).toContain('{}')
})

it('shows the first concrete model failure at task level', async () => {
  const failedModel = { ...spans[3], id: 'quota', category: 'model', name: 'model.complete',
    attributes: { 'error.message': 'HttpOpenAI 429: WorkBuddy 额度已用尽' } }
  const { nodes } = await fixture({ spans: [...spans.slice(0, 3), failedModel] })
  expect(nodes.get('trace-message')!.textContent).toContain('WorkBuddy 额度已用尽')
  expect(nodes.get('trace-message')!.textContent).toContain('点击错误步骤查看完整详情')
})

it('shows the first error reason on the task card', async () => {
  const { nodes } = await fixture({ traces: [{ ...summary, errorReason: 'HttpOpenAI 429: WorkBuddy 额度已用尽' }] })
  expect(nodes.get('traces')!.textContent).toContain('WorkBuddy 额度已用尽')
})

it('filters errors and tool names without losing access to full steps', async () => {
  const { nodes, settle } = await fixture()
  const query = nodes.get('step-search')!
  query.value = 'fetch_sources'; await query.fire('input'); await settle()
  expect(nodes.get('steps')!.children.filter(row => row.dataset.spanId).map(row => row.dataset.spanId)).toEqual(['tool'])
  query.value = ''; await query.fire('input')
  await nodes.get('only-errors')!.fire('click'); await settle()
  expect(nodes.get('steps')!.children.filter(row => row.dataset.spanId).map(row => row.dataset.spanId)).toEqual(['error'])
  expect(nodes.get('detail-title')!.textContent).toBe('写入记忆')
  await nodes.get('only-errors')!.fire('click'); await settle()
  expect(nodes.get('steps')!.children.filter(row => row.dataset.spanId)).toHaveLength(4)
})

it('loads direct trace links and presents a useful empty or disconnected state', async () => {
  const direct = await fixture({ href: 'http://127.0.0.1:4319/?trace=outside-list' })
  expect(direct.requests).toContain('/api/traces/outside-list')
  const empty = await fixture({ traces: [] })
  expect(empty.nodes.get('traces')!.textContent).toContain('还没有轨迹')
  const failed = await fixture({ reject: true })
  expect(failed.nodes.get('list-status')!.textContent).toContain('无法读取')
  expect(renderTraceViewer()).not.toMatch(/<script[^>]+src=|<link[^>]+https?:/)
})

it('keeps internal errors visible and makes collection omissions and missing error details explicit', async () => {
  const incomplete = { ...spans[3], id: 'internal-error', category: 'internal', outcome: undefined,
    input: '[oversized JSON omitted]', output: { truncated: true, preview: 'partial' } }
  const { nodes, settle } = await fixture({ spans: [...spans, incomplete] })
  const row = nodes.get('steps')!.children.find(row => row.dataset.spanId === 'internal-error')!
  expect(row).toBeTruthy()
  await row.fire('click'); await settle()
  expect(nodes.get('detail-error')!.textContent).toContain('未记录错误详情')
  expect(nodes.get('input-warning')!.hidden).toBe(false)
  expect(nodes.get('output-warning')!.hidden).toBe(false)
  expect(nodes.get('detail-output')!.textContent).toContain('partial')
})

it('runs the actual tsx-rendered browser script without relying on compiler helpers from the server', async () => {
  const moduleUrl = new URL('../src/trace-viewer/view.ts', import.meta.url).href
  const loader = createRequire(import.meta.url).resolve('tsx')
  const rendered = spawnSync(process.execPath, ['--import', loader, '--input-type=module', '-e',
    `import {renderTraceViewer} from ${JSON.stringify(moduleUrl)}; process.stdout.write(renderTraceViewer());`], { encoding: 'utf8' })
  expect(rendered.status, rendered.stderr).toBe(0)
  const { nodes } = await fixture({ html: rendered.stdout })
  expect(nodes.get('steps')!.children.filter(row => row.dataset.spanId).map(row => row.dataset.spanId)).toEqual(['root', 'idle', 'tool', 'error'])
})

it('uses one tree, folds descendants and keeps filtered errors reachable', async () => {
  const { nodes, settle } = await fixture()
  expect(renderTraceViewer()).not.toContain('id="view-jsonl"')
  expect(renderTraceViewer()).not.toContain('id="jsonl-panel"')
  const root = nodes.get('steps')!.children[0]
  await root.children[0].fire('click'); await settle()
  expect(nodes.get('steps')!.children.filter(row => row.dataset.spanId).map(row => row.dataset.spanId)).toEqual(['root'])
  expect(nodes.get('steps')!.children[1].hidden).toBe(true)
  expect(nodes.get('steps')!.children[0].children[0].attributes['aria-expanded']).toBe('false')
  await nodes.get('steps')!.children[0].children[0].fire('click'); await settle()
  expect(nodes.get('steps')!.children[1].hidden).toBe(false)
  expect(nodes.get('steps')!.children.filter(row => row.dataset.spanId)).toHaveLength(4)
  await nodes.get('only-errors')!.fire('click'); await settle()
  expect(nodes.get('steps')!.children.filter(row => row.dataset.spanId).map(row => row.dataset.spanId)).toEqual(['error'])
  expect(nodes.get('detail-tokens')!.hidden).toBe(true)
  expect(nodes.get('steps')!.textContent).not.toContain('无独立模型用量')
})

it('retains keyboard focus on the branch toggle after folding and unfolding', async () => {
  const { nodes, settle } = await fixture()
  const rootToggle = () => nodes.get('steps')!.children.find(row => row.dataset.spanId === 'root')!.children[0]
  rootToggle().focus()
  await rootToggle().fire('click'); await settle()
  expect(rootToggle().attributes['aria-expanded']).toBe('false')
  expect(Element.focused).toBe(rootToggle())
  await rootToggle().fire('click'); await settle()
  expect(rootToggle().attributes['aria-expanded']).toBe('true')
  expect(Element.focused).toBe(rootToggle())
})

it('shows both original JSONL phases under one local span row', async () => {
  const original = [
    { schema_version: 1, phase: 'start', trace_id: summary.id, span_id: 'root', input: { prompt: '完整输入' } },
    { schema_version: 1, phase: 'end', trace_id: summary.id, span_id: 'root', output: { result: '完整输出' } },
  ]
  const { nodes } = await fixture({ spans: [{ ...spans[1], rawRecords: original }] })
  const tree = nodes.get('steps')!
  expect(tree.children.filter(row => row.dataset.spanId)).toHaveLength(1)
  expect(tree.textContent).toContain('原始 JSONL · start')
  expect(tree.textContent).toContain('原始 JSONL · end')
  expect(tree.textContent).toContain('完整输入')
  expect(tree.textContent).toContain('完整输出')
})

it('uses measured total-only usage and marks missing calls without counting parent or malformed totals', async () => {
  const { nodes, settle } = await fixture({ spans: [
    { ...spans[1], attributes: { 'llm.token_count.total': 9999 } },
    { ...base, id: 'measured', category: 'model', label: 'Measured model', startTime: spans[0].startTime, output: { usage: { totalTokens: 120 } } },
    { ...base, id: 'missing', category: 'model', label: 'Missing usage', startTime: spans[0].startTime },
    { ...base, id: 'malformed', category: 'model', label: 'Invalid usage', startTime: spans[0].startTime, attributes: { 'llm.token_count.total': 1.5 } },
  ] })
  expect(nodes.get('token-total')!.textContent).toContain('总 Tokens：120')
  expect(nodes.get('token-total')!.textContent).toContain('1/3')
  expect(nodes.get('token-total')!.textContent).toContain('用量不完整')
  await nodes.get('steps')!.children.find(row => row.dataset.spanId === 'measured')!.fire('click')
  expect(nodes.get('detail-tokens')!.textContent).toContain('输入 未记录 / 输出 未记录 / 合计 120')
  const query = nodes.get('step-search')!
  query.value = 'Missing usage'; await query.fire('input'); await settle()
  expect(nodes.get('token-total')!.textContent).toContain('总 Tokens：120')
})

it.each([false, true])('shows captured exception reasons rather than claiming they were not recorded (nested=%s)', async nested => {
  const { nodes, settle } = await fixture({ spans: spans.map(span => span.id === 'error'
    ? { ...span, outcome: undefined, attributes: nested ? { error: { type: 'UserError', message: 'Use a workspace-relative path' } } : { 'error.type': 'UserError', 'error.message': 'Use a workspace-relative path' } } : span) })
  await nodes.get('steps')!.children.find(row => row.dataset.spanId === 'error')!.fire('click')
  await settle()
  expect(nodes.get('detail-error')!.textContent).toContain('UserError')
  expect(nodes.get('detail-error')!.textContent).toContain('Use a workspace-relative path')
  expect(nodes.get('detail-error')!.textContent).not.toContain('未记录错误详情')
})

it('shows complete causal links in the JSONL tree and opens the referenced execution', async () => {
  const link = { traceId: 'a'.repeat(32), spanId: 'b'.repeat(16), traceFlags: 1 }
  const { nodes, requests, settle } = await fixture({ spans: [{ ...spans[1], links: [link] }] })
  expect(nodes.get('steps')!.textContent).toContain('links')
  expect(nodes.get('steps')!.textContent).toContain(link.spanId)
  const walk = (node: Element): Element[] => [node, ...node.children.flatMap(walk)]
  const button = walk(nodes.get('steps')!).find(node => node.className === 'causal-link')!
  expect(button).toBeDefined()
  await button.fire('click'); await settle()
  expect(requests).toContain('/api/traces/' + link.traceId)
})
