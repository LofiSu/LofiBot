import { resolveContextBudget } from '../context/budget.ts'
import { prepareCompletion } from '../context/invocation.ts'
import type { ContextBudgetConfig, TokenEstimator } from '../context/types.ts'
import type { MemoryImage } from '../memory/image.ts'
import path from 'node:path'
import { readGatewayToken } from '../gateway/token.ts'
import { ruleClassify, type SemanticHit, type SemanticModel } from '../ingress/filter.ts'
import {
  clampPolicyReason,
  DEFAULT_POLICY_TIMEOUT_MS,
  isValidSemanticHit,
  PolicyOutputError,
  type SemanticPolicy,
} from '../ingress/policy.ts'
import type { Role } from '../shared/types.ts'
import type { Trigger } from '../shared/types.ts'
import { resolveLiveApi, type LiveApi } from './providers.ts'
import { readVisibleStream } from './visible-stream.ts'

export interface ToolSpec {
  anthropicType?: 'memory_20250818'
  name: string
  description: string
  parameters: {
    type: 'object'
    properties?: Record<string, unknown>
    required?: string[]
    additionalProperties?: boolean | Record<string, unknown>
    [key: string]: unknown
  }
}

export interface ToolCall {
  id: string
  name: string
  args: Record<string, unknown>
}

export interface ModelMessage {
  /** Internal journal identity; provider serializers never transmit it. */
  contextEntryId?: string
  contextCategory?: 'compaction'
  role: 'system' | 'user' | 'assistant' | 'tool'
  content: string
  name?: string
  toolCallId?: string
  toolImage?: MemoryImage
  toolCalls?: ToolCall[]
}

export interface CompletionRequest {
  maxOutputTokens?: number
  role: Role
  messages: ModelMessage[]
  tools: ToolSpec[]
  signal?: AbortSignal
}

export interface Completion {
  malformedToolCalls?: boolean
  usage?: { inputTokens?: number; outputTokens?: number; totalTokens?: number }
  text?: string
  toolCalls?: ToolCall[]
}

/** Preserve measured provider usage; missing or malformed fields remain unknown. */
function completionUsage(value: unknown, anthropic = false): Completion['usage'] {
  if (!isRecord(value)) return undefined
  const count = (n: unknown): number | undefined => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 ? n : undefined
  let inputTokens = count(anthropic ? value.input_tokens : value.prompt_tokens)
  const outputTokens = count(anthropic ? value.output_tokens : value.completion_tokens)
  if (anthropic && inputTokens !== undefined) {
    inputTokens += count(value.cache_read_input_tokens) ?? 0
    inputTokens += count(value.cache_creation_input_tokens) ?? 0
  }
  const totalTokens = count(value.total_tokens) ?? (inputTokens !== undefined && outputTokens !== undefined ? inputTokens + outputTokens : undefined)
  return inputTokens === undefined && outputTokens === undefined && totalTokens === undefined ? undefined
    : { ...(inputTokens === undefined ? {} : { inputTokens }), ...(outputTokens === undefined ? {} : { outputTokens }), ...(totalTokens === undefined ? {} : { totalTokens }) }
}

export interface VisibleStreamRequest {
  maxOutputTokens?: number
  messages: { role: Exclude<ModelMessage['role'], 'tool'>; content: string }[]
  signal?: AbortSignal
  /** Receives protocol text only. The caller must redact and authorize it before display. */
  onText: (text: string) => void
}

export interface Model extends SemanticModel {
  contextBudget?: Partial<ContextBudgetConfig>
  tokenEstimator?: TokenEstimator
  readonly defaultOutputTokens?: number
  /** Provider model identifier, distinct from the diagnostic adapter name. */
  readonly modelId?: string
  complete(request: CompletionRequest): Promise<Completion>
  streamVisible?(request: VisibleStreamRequest): Promise<void>
}

function parseStreamFrame(data: string): Record<string, unknown> {
  let frame: unknown
  try {
    frame = JSON.parse(data)
  } catch {
    throw new Error('Invalid visible stream event')
  }
  if (!isRecord(frame) || 'error' in frame || frame.type === 'error') {
    throw new Error('Invalid visible stream event')
  }
  return frame
}

function streamSignal(timeoutMs: number, signal?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs)
  return signal ? AbortSignal.any([timeout, signal]) : timeout
}

/** System prompt for the opt-in Slow Path policy. One JSON object, no prose, no tools. */
const POLICY_SYSTEM_PROMPT = [
  'Classify one chat trigger for an assistant.',
  'Reply with exactly one JSON object and no prose:',
  '{"pass":boolean,"strength":"explicit"|"inferred"|"maybe","reason":string}.',
  'pass=true only when the text asks for or clearly implies action for the assistant.',
  'strength=explicit for a direct request, inferred for a clear implication, maybe for speculation.',
  'reason must be a short single-line explanation.',
].join(' ')

/** Source and address are structured hints; the text is already redacted by ingress. */
function policyUserContent(trigger: Trigger): string {
  return [
    `source=${trigger.source}`,
    `addressed=${trigger.addressed ?? 'none'}`,
    'text=',
    trigger.text,
  ].join('\n')
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value != null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * Parse the model's one JSON object. A surrounding Markdown fence is the only
 * tolerated decoration; missing/unknown fields, wrong types, or extra prose are
 * invalid. The thrown error never contains the response body.
 */
export function parsePolicyContent(content: string): SemanticHit {
  let raw = content.trim()
  const fenced = /^```[A-Za-z0-9_-]*\s*\n?([\s\S]*?)\n?```$/u.exec(raw)
  if (fenced) raw = fenced[1]!.trim()
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new PolicyOutputError()
  }
  if (!isRecord(parsed)) throw new PolicyOutputError()
  const keys = Object.keys(parsed).sort()
  if (keys.join(',') !== 'pass,reason,strength') throw new PolicyOutputError()
  if (typeof parsed.pass !== 'boolean') throw new PolicyOutputError()
  if (typeof parsed.reason !== 'string') throw new PolicyOutputError()
  const hit: SemanticHit = {
    pass: parsed.pass,
    strength: parsed.strength as SemanticHit['strength'],
    reason: clampPolicyReason(parsed.reason),
  }
  if (!isValidSemanticHit(hit)) throw new PolicyOutputError()
  return hit
}


export { systemPrompt } from './prompts.ts'

function blobOf(messages: ModelMessage[]): string {
  return messages.map(message => message.content).join('\n')
}

function used(messages: ModelMessage[], name: string): boolean {
  return messages.some(message => message.role === 'tool' && message.name === name)
}

function count(messages: ModelMessage[], name: string): number {
  return messages.filter(message => message.role === 'tool' && message.name === name).length
}

function field(blob: string, key: string): string {
  const match = new RegExp(`^${key}=(.*)$`, 'm').exec(blob)
  return match?.[1]?.trim() ?? ''
}

/** Messages from the latest user prompt through the tool results of this turn. */
export function currentTurn(messages: ModelMessage[]): ModelMessage[] {
  let start = 0
  for (let i = 0; i < messages.length; i += 1) {
    if (messages[i]?.role === 'user') start = i
  }
  return messages.slice(start)
}

function call(name: string, args: Record<string, unknown>, n = 0): Completion {
  return { toolCalls: [{ id: `call_${name}_${n}`, name, args }] }
}

/** Legacy deterministic stand-in. Demo and the default test suite must not instantiate this. */
export class MockModel implements Model, SemanticPolicy {
  readonly name = 'MockModel'

  classify(trigger: Trigger): SemanticHit {
    return ruleClassify(trigger)
  }

  /** Deterministic Slow Path policy: same rules, async to satisfy the policy port. */
  async classifyPolicy(trigger: Trigger): Promise<SemanticHit> {
    return ruleClassify(trigger)
  }

  async complete(request: CompletionRequest): Promise<Completion> {
    // History is on the request. Scripted control follows the current user turn only.
    const turn = currentTurn(request.messages)
    const blob = blobOf(turn)
    if (request.role === 'router') return this.router(turn, blob)
    if (request.role === 'watchdog') {
      if (!used(turn, 'list_tasks')) return call('list_tasks', {})
      return { text: '[watchdog] healthy' }
    }
    return this.worker(turn, blob)
  }

  private router(messages: ModelMessage[], blob: string): Completion {
    if (blob.includes('deliver=false')) return { text: '[router] speculative silent' }
    if (blob.includes('deliver=true')) {
      if (!used(messages, 'reply_user')) {
        return call('reply_user', {
          ticketId: field(blob, 'ticketId'),
          text: field(blob, 'reportText') || 'Done.',
          purpose: 'result',
        })
      }
      return { text: 'router done' }
    }
    if (blob.includes('mode=speculative') && !blob.includes('REPORT')) {
      return { text: '[router] speculative silent' }
    }
    // No duplicate acknowledgement: Tickets.create already sent one.
    if (!used(messages, 'list_tasks')) return call('list_tasks', {})
    return { text: 'router idle' }
  }

  private worker(messages: ModelMessage[], blob: string): Completion {
    if (blob.includes('JOB_DONE')) return { text: `job consumed ${field(blob, 'jobId')}` }
    const spill = field(blob, 'spillId') || (/spillId=(\S+)/.exec(blob)?.[1] ?? '')
    if (spill && !used(messages, 'read_object')) return call('read_object', { id: spill })
    if (!used(messages, 'bash')) return call('bash', { command: 'echo worker-ok' })
    if (!used(messages, 'write_file')) return call('write_file', { path: 'notes.txt', body: 'worker-ok\n' })
    if (!used(messages, 'start_job')) return call('start_job', { name: 'investigate' })
    const reports = count(messages, 'report_to_router')
    const speculative = blob.includes('mode=speculative')
    const ticketId = field(blob, 'ticketId')
    if (speculative && reports === 0) {
      return call('report_to_router', {
        ticketId,
        text: 'investigating quietly',
        deliver: false,
        kind: 'progress',
      }, reports)
    }
    if (reports === 0 || (speculative && reports === 1)) {
      return call('report_to_router', {
        ticketId,
        text: 'ready: investigation recorded',
        deliver: true,
        kind: 'ready',
      }, reports)
    }
    return { text: 'worker done' }
  }
}

/** OpenAI-compatible chat completions. Posts to `{base}/chat/completions` with a Bearer token. */
export class HttpOpenAI implements Model, SemanticPolicy {
  contextBudget?: Partial<ContextBudgetConfig>
  tokenEstimator?: TokenEstimator
  readonly name = 'HttpOpenAI'
  get modelId(): string { return this.model }
  private policyTimeoutMs: number

  constructor(
    private readonly base: string,
    private readonly apiKey: string,
    private readonly model: string,
    /** Hard per-request budget. An unanswered HTTP call must not hold a session chain. */
    private readonly timeoutMs = 60_000,
    /** Hard bound for the opt-in Slow Path call; the classifier adds its own race. */
    policyTimeoutMs = DEFAULT_POLICY_TIMEOUT_MS,
  ) {
    this.policyTimeoutMs = policyTimeoutMs
  }

  classify(trigger: Trigger): SemanticHit {
    return ruleClassify(trigger)
  }

  /** Runtime-configured Slow Path budget; also bounds the HTTP abort signal. */
  setPolicyTimeout(timeoutMs: number): void {
    if (Number.isFinite(timeoutMs) && timeoutMs > 0) this.policyTimeoutMs = timeoutMs
  }

  /**
   * One tool-free, temperature-0 chat call that must return a strict JSON hit.
   * Only the HTTP status appears in an error; the key, request body, and model
   * output are never logged or attached to an error.
   */
  async classifyPolicy(trigger: Trigger): Promise<SemanticHit> {
    const prepared = prepareCompletion(this, {
      role: 'router', tools: [], maxOutputTokens: 96,
      messages: [{ role: 'system', content: POLICY_SYSTEM_PROMPT }, { role: 'user', content: policyUserContent(trigger) }],
    })
    const url = `${this.base.replace(/\/$/, '')}/chat/completions`
    const response = await fetch(url, {
      method: 'POST',
      signal: AbortSignal.timeout(this.policyTimeoutMs),
      headers: {
        Authorization: `Bearer ${this.apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: this.model,
        temperature: 0,
        max_tokens: prepared.maxOutputTokens,
        messages: prepared.messages,
      }),
    })
    if (!response.ok) throw new Error(`slow-path policy HTTP ${response.status}`)
    const json = await response.json() as {
      choices?: Array<{ message?: { content?: unknown } }>
    }
    const content = json.choices?.[0]?.message?.content
    if (typeof content !== 'string') throw new PolicyOutputError()
    return parsePolicyContent(content)
  }

  async streamVisible(request: VisibleStreamRequest): Promise<void> {
    const prepared = prepareCompletion(this, {
      role: 'router', tools: [], messages: request.messages, maxOutputTokens: request.maxOutputTokens, signal: request.signal,
    })
    const signal = streamSignal(this.timeoutMs, request.signal)
    const response = await fetch(`${this.base.replace(/\/$/, '')}/chat/completions`, {
      method: 'POST',
      signal,
      redirect: 'error',
      headers: {
        Accept: 'text/event-stream',
        Authorization: `Bearer ${this.apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: this.model,
        stream: true,
        max_tokens: prepared.maxOutputTokens,
        messages: prepared.messages.map(({ role, content }) => ({ role, content })),
      }),
    })
    await readVisibleStream(response, signal, data => {
      if (data === '[DONE]') return { done: true }
      const { choices } = parseStreamFrame(data)
      if (!Array.isArray(choices)) return
      const choice: unknown = choices[0]
      if (!isRecord(choice) || (choice.index !== undefined && choice.index !== 0)) return
      const { delta, finish_reason: reason } = choice
      if (typeof reason === 'string' && reason !== 'stop') throw new Error('Visible text generation did not finish')
      if (isRecord(delta) && typeof delta.content === 'string') return { text: delta.content }
    }, request.onText)
  }

  async complete(request: CompletionRequest): Promise<Completion> {
    request = prepareCompletion(this, request)
    const url = `${this.base.replace(/\/$/, '')}/chat/completions`
    const timeout = AbortSignal.timeout(this.timeoutMs)
    const response = await fetch(url, {
      method: 'POST',
      signal: request.signal ? AbortSignal.any([timeout, request.signal]) : timeout,
      headers: {
        Authorization: `Bearer ${this.apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: this.model,
        max_tokens: request.maxOutputTokens,
        messages: request.messages.flatMap<Record<string, unknown>>(message => {
          if (message.role === 'tool') {
            const result = { role: 'tool', tool_call_id: message.toolCallId, content: message.content }
            if (!message.toolImage) return [result]
            return [result, { role: 'user', content: [
              { type: 'text', text: `Image returned by ${message.name ?? 'tool'} (${message.toolCallId ?? 'unknown'}).` },
              { type: 'image_url', image_url: { url: `data:${message.toolImage.mediaType};base64,${message.toolImage.data}` } },
            ] }]
          }
          if (message.role === 'assistant' && message.toolCalls?.length) {
            return [{
              role: 'assistant',
              content: message.content || null,
              tool_calls: message.toolCalls.map(toolCall => ({
                id: toolCall.id,
                type: 'function',
                function: { name: toolCall.name, arguments: JSON.stringify(toolCall.args) },
              })),
            }]
          }
          return [{ role: message.role, content: message.content }]
        }),
        tools: request.tools.map(tool => ({
          type: 'function',
          function: { name: tool.name, description: tool.description, parameters: tool.parameters },
        })),
      }),
    })
    if (!response.ok) {
      const body = await response.text()
      throw new Error(`HttpOpenAI ${response.status} ${body.slice(0, 200)}`)
    }
    const json = await response.json() as {
      usage?: unknown
      choices?: Array<{
        message?: {
          content?: string | null
          reasoning_content?: string | null
          reasoning?: string | null
          tool_calls?: Array<{ id: string; function: { name: string; arguments: string } }>
        }
      }>
    }
    const message = json.choices?.[0]?.message
    const toolCalls: ToolCall[] = []
    let malformed = false
    for (const toolCall of message?.tool_calls ?? []) {
      try {
        toolCalls.push({
          id: toolCall.id,
          name: toolCall.function.name,
          args: JSON.parse(toolCall.function.arguments || '{}') as Record<string, unknown>,
        })
      } catch {
        // One bad argument string must not reject the turn (or leave the assignment running).
        malformed = true
      }
    }
    if (malformed && toolCalls.length === 0) {
      const usage = completionUsage(json.usage)
      return { text: '[model] malformed tool arguments ignored', toolCalls: [], malformedToolCalls: true, ...(usage ? { usage } : {}) }
    }
    // Reasoning models may return content:null with reasoning_content filled.
    const text = (message?.content
      ?? message?.reasoning_content
      ?? message?.reasoning
      ?? '') || ''
    const usage = completionUsage(json.usage)
    return { text, toolCalls, ...(usage ? { usage } : {}) }
  }
}

type AnthropicImageBlock = {
  type: 'image'
  source: { type: 'base64'; media_type: MemoryImage['mediaType']; data: string }
}

type AnthropicBlock =
  | { type: 'text'; text: string }
  | { type: 'tool_use'; id: string; name: string; input: Record<string, unknown> }
  | { type: 'tool_result'; tool_use_id: string; content: string | AnthropicImageBlock[]; is_error?: true }

function anthropicResult(call: ToolCall, message: ModelMessage): AnthropicBlock {
  const { content, toolImage } = message
  if ((call.name === 'memory' || call.name === 'read_imessage_attachment') && toolImage) {
    return { type: 'tool_result', tool_use_id: call.id, content: [
      { type: 'image', source: { type: 'base64', media_type: toolImage.mediaType, data: toolImage.data } },
    ] }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(content)
  } catch {
    // Older tool output may already be plain text.
  }
  if (isRecord(parsed) && Object.keys(parsed).length === 1 && typeof parsed.error === 'string') {
    return { type: 'tool_result', tool_use_id: call.id, content: parsed.error, is_error: true }
  }
  return {
    type: 'tool_result',
    tool_use_id: call.id,
    content: call.name === 'memory' && typeof parsed === 'string' ? parsed : content,
  }
}

function anthropicMessages(history: ModelMessage[]) {
  const messages: { role: 'user' | 'assistant'; content: AnthropicBlock[] }[] = []
  const systems: string[] = []
  let pending: ToolCall[] = []
  const results = new Map<string, ModelMessage>()
  const append = (role: 'user' | 'assistant', content: AnthropicBlock[]): void => {
    if (!content.length) return
    const last = messages.at(-1)
    if (last?.role === role) last.content.push(...content)
    else messages.push({ role, content })
  }
  const flushResults = (): void => {
    append('user', pending.map(call => {
      const result = results.get(call.id)
      return result === undefined
        ? { type: 'tool_result', tool_use_id: call.id, is_error: true, content: 'Tool result unavailable.' }
        : anthropicResult(call, result)
    }))
    pending = []
    results.clear()
  }

  for (const message of history) {
    if (message.role === 'system') {
      if (message.content) systems.push(message.content)
      continue
    }
    if (message.role === 'tool') {
      if (message.toolCallId && pending.some(call => call.id === message.toolCallId)
        && !results.has(message.toolCallId)) {
        results.set(message.toolCallId, message)
      }
      continue
    }
    flushResults()
    const blocks: AnthropicBlock[] = message.content ? [{ type: 'text', text: message.content }] : []
    if (message.role === 'assistant') {
      pending = message.toolCalls ?? []
      blocks.push(...pending.map(call => ({
        type: 'tool_use' as const, id: call.id, name: call.name, input: call.args,
      })))
    }
    append(message.role, blocks)
  }
  flushResults()
  return { system: systems.join('\n\n') || undefined, messages }
}

/** Native Claude Messages transport. Local tool execution stays in the existing Harness. */
export class HttpAnthropic implements Model, SemanticPolicy {
  contextBudget?: Partial<ContextBudgetConfig>
  tokenEstimator?: TokenEstimator
  readonly name = 'HttpAnthropic'
  readonly defaultOutputTokens = 8192
  get modelId(): string { return this.model }
  private policyTimeoutMs = DEFAULT_POLICY_TIMEOUT_MS

  constructor(
    private readonly base: string,
    private readonly apiKey: string,
    private readonly model: string,
    private readonly timeoutMs = 60_000,
  ) {}

  classify(trigger: Trigger): SemanticHit {
    return ruleClassify(trigger)
  }

  setPolicyTimeout(timeoutMs: number): void {
    if (Number.isFinite(timeoutMs) && timeoutMs > 0) this.policyTimeoutMs = timeoutMs
  }

  async classifyPolicy(trigger: Trigger): Promise<SemanticHit> {
    const prepared = prepareCompletion(this, {
      role: 'router', tools: [], maxOutputTokens: 96,
      messages: [{ role: 'system', content: POLICY_SYSTEM_PROMPT }, { role: 'user', content: policyUserContent(trigger) }],
    })
    const result = await this.send({
      ...anthropicMessages(prepared.messages),
      temperature: 0,
      max_tokens: prepared.maxOutputTokens,
    }, AbortSignal.timeout(this.policyTimeoutMs))
    if (!result.text || result.toolCalls?.length) throw new PolicyOutputError()
    return parsePolicyContent(result.text)
  }

  async streamVisible(request: VisibleStreamRequest): Promise<void> {
    const prepared = prepareCompletion(this, {
      role: 'router', tools: [], messages: request.messages, maxOutputTokens: request.maxOutputTokens, signal: request.signal,
    })
    const signal = streamSignal(this.timeoutMs, request.signal)
    const base = this.base.replace(/\/+$/, '')
    const url = base.endsWith('/v1') ? `${base}/messages` : `${base}/v1/messages`
    const response = await fetch(url, {
      method: 'POST',
      signal,
      redirect: 'error',
      headers: {
        Accept: 'text/event-stream',
        'x-api-key': this.apiKey,
        'anthropic-version': '2023-06-01',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: this.model,
        stream: true,
        max_tokens: prepared.maxOutputTokens,
        ...anthropicMessages(prepared.messages),
      }),
    })
    // Anthropic interleaves thinking, tool and text blocks by index.
    const textBlocks = new Set<number>()
    await readVisibleStream(response, signal, data => {
      const { type, index, content_block: block, delta } = parseStreamFrame(data)
      if (type === 'message_stop') return { done: true }
      if (type === 'message_delta' && isRecord(delta) && typeof delta.stop_reason === 'string'
        && delta.stop_reason !== 'end_turn' && delta.stop_reason !== 'stop_sequence') {
        throw new Error('Visible text generation did not finish')
      }
      if (typeof index !== 'number' || !Number.isSafeInteger(index) || index < 0) return
      if (type === 'content_block_stop') textBlocks.delete(index)
      if (type === 'content_block_start') {
        textBlocks.delete(index)
        if (!isRecord(block) || block.type !== 'text') return
        if (textBlocks.size >= 128) throw new Error('Visible stream has too many open blocks')
        textBlocks.add(index)
        if (typeof block.text === 'string') return { text: block.text }
      }
      if (type === 'content_block_delta' && textBlocks.has(index)
        && isRecord(delta) && delta.type === 'text_delta' && typeof delta.text === 'string') {
        return { text: delta.text }
      }
    }, request.onText)
  }

  async complete(request: CompletionRequest): Promise<Completion> {
    request = prepareCompletion(this, { maxOutputTokens: 8192, ...request })
    const timeout = AbortSignal.timeout(this.timeoutMs)
    const tools = request.tools.map(tool => tool.anthropicType
      ? { type: tool.anthropicType, name: tool.name }
      : { name: tool.name, description: tool.description, input_schema: tool.parameters })
    return this.send({
      ...anthropicMessages(request.messages),
      max_tokens: request.maxOutputTokens,
      ...(tools.length ? { tools } : {}),
    }, request.signal ? AbortSignal.any([timeout, request.signal]) : timeout)
  }

  private async send(body: Record<string, unknown>, signal: AbortSignal): Promise<Completion> {
    const base = this.base.replace(/\/+$/, '')
    const url = base.endsWith('/v1') ? `${base}/messages` : `${base}/v1/messages`
    const response = await fetch(url, {
      method: 'POST',
      redirect: 'error',
      signal,
      headers: {
        'x-api-key': this.apiKey,
        'anthropic-version': '2023-06-01',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ model: this.model, ...body }),
    })
    if (!response.ok) throw new Error(`HttpAnthropic HTTP ${response.status}`)
    let payload: unknown
    try {
      payload = await response.json()
    } catch {
      throw new Error('HttpAnthropic returned invalid JSON')
    }
    if (!isRecord(payload) || !Array.isArray(payload.content)) {
      throw new Error('HttpAnthropic returned an invalid message')
    }

    const text: string[] = []
    const toolCalls: ToolCall[] = []
    for (const block of payload.content as unknown[]) {
      if (!isRecord(block)) continue
      if (block.type === 'text' && typeof block.text === 'string') text.push(block.text)
      if (block.type === 'tool_use' && typeof block.id === 'string' && block.id
        && typeof block.name === 'string' && block.name && isRecord(block.input)
        && !toolCalls.some(call => call.id === block.id)) {
        toolCalls.push({ id: block.id, name: block.name, args: block.input })
      }
    }
    const usage = completionUsage(payload.usage, true)
    return { text: text.join('\n'), toolCalls, ...(usage ? { usage } : {}) }
  }
}

function createLiveModel(live: LiveApi, env: NodeJS.ProcessEnv): HttpAnthropic | HttpOpenAI {
  const Client = live.protocol === 'anthropic-messages' ? HttpAnthropic : HttpOpenAI
  const client = new Client(live.base, live.apiKey, live.model, timeoutFromEnv(env))
  client.contextBudget = resolveContextBudget(env.LOFIBOT_CONTEXT_BUDGET ? JSON.parse(env.LOFIBOT_CONTEXT_BUDGET) : undefined)
  return client
}

function timeoutFromEnv(env: NodeJS.ProcessEnv): number {
  const raw = Number(env.LOFIBOT_API_TIMEOUT_MS)
  return Number.isFinite(raw) && raw > 0 ? raw : 60_000
}

/**
 * A local gateway takes priority when `LOFIBOT_GATEWAY_URL` is set. The bearer
 * token comes from `LOFIBOT_GATEWAY_TOKEN` or the gateway's persisted 0600
 * token file, so the agent reuses the gateway's self-issued token automatically.
 */
function gatewayApiFromEnv(env: NodeJS.ProcessEnv): { base: string; apiKey: string; model: string } | undefined {
  const raw = env.LOFIBOT_GATEWAY_URL?.trim()
  if (!raw) return undefined
  const trimmed = raw.replace(/\/+$/, '')
  const base = trimmed.endsWith('/v1') ? trimmed : `${trimmed}/v1`
  const home = env.LOFIBOT_HOME?.trim() || path.join(process.cwd(), '.lofibot')
  const token = env.LOFIBOT_GATEWAY_TOKEN?.trim() || readGatewayToken(home)
  if (!token) return undefined
  const model = env.LOFIBOT_GATEWAY_MODEL?.trim() || env.LOFIBOT_API_MODEL?.trim() || 'auto'
  return { base, apiKey: token, model }
}

/** The configured local gateway takes precedence over a direct endpoint. */
export function resolveLiveModelApi(env: NodeJS.ProcessEnv = process.env): LiveApi | null {
  const gateway = gatewayApiFromEnv(env)
  return gateway ? { provider: 'gateway', ...gateway } : resolveLiveApi(env)
}

/** MockModel when no provider is configured. A partial key/base pair throws instead of returning MockModel. */
export function createModelFromEnv(env: NodeJS.ProcessEnv = process.env): Model {
  const live = resolveLiveModelApi(env)
  if (!live) return new MockModel()
  return createLiveModel(live, env)
}

/**
 * Per-role model ids (T07/T10). The Router can run a lighter model than the Worker.
 * Only creates a client when the corresponding LOFIBOT_*_MODEL id is set; otherwise
 * the runtime keeps one model for every role.
 */
export function roleModelsFromEnv(
  env: NodeJS.ProcessEnv,
  _fallback: Model,
): Partial<Record<Role, Model>> {
  // Role models are optional. A partial provider config (key without base) must
  // not crash a Runtime whose caller already supplied an explicit model.
  let live: ReturnType<typeof resolveLiveApi>
  try {
    live = resolveLiveApi(env)
  } catch {
    return {}
  }
  if (!live) return {}
  const ids: Record<Role, string | undefined> = {
    router: env.LOFIBOT_ROUTER_MODEL,
    worker: env.LOFIBOT_WORKER_MODEL,
    watchdog: env.LOFIBOT_WATCHDOG_MODEL,
  }
  const models: Partial<Record<Role, Model>> = {}
  for (const role of ['router', 'worker', 'watchdog'] as const) {
    const id = ids[role]
    if (id) models[role] = createLiveModel({ ...live, model: id }, env)
  }
  return models
}

/** Live provider or the local gateway. Never returns MockModel. */
export function requireLiveModelFromEnv(env: NodeJS.ProcessEnv = process.env): HttpAnthropic | HttpOpenAI {
  const live = resolveLiveModelApi(env)
  if (!live) throw new Error('No live model configured; refusing MockModel.')
  return createLiveModel(live, env)
}
