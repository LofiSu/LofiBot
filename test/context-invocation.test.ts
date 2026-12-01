import { afterEach, describe, expect, it, vi } from 'vitest'
import { completeWithContext, prepareCompletion } from '../src/context/invocation.ts'
import { HttpAnthropic, HttpOpenAI, type CompletionRequest, type Model } from '../src/harness/model.ts'
import { ContextBudgetError } from '../src/context/builder.ts'
import { assessWithMainAgent } from '../src/core/assessment.ts'
import { imTrigger } from '../src/channels/im.ts'

const request: CompletionRequest = {
  role: 'worker', messages: [{ role: 'system', content: 'Rules' }, { role: 'user', content: 'Current task' }], tools: [],
}
afterEach(() => vi.unstubAllGlobals())

describe('unified stateless invocation budgets', () => {
  it('preserves the request protocol while bounding requested output by the model reserve', () => {
    const signal = new AbortController().signal
    const prepared = prepareCompletion({ contextBudget: { reservedOutputTokens: 400 } }, { ...request, signal, maxOutputTokens: 500 })
    expect(prepared.messages).toEqual(request.messages)
    expect(prepared.tools).toBe(request.tools)
    expect(prepared.role).toBe('worker')
    expect(prepared.signal).toBe(signal)
    expect(prepared.maxOutputTokens).toBe(400)
    expect(prepareCompletion({}, { ...request, maxOutputTokens: 25 }).maxOutputTokens).toBe(25)
    expect(prepareCompletion({}, request).maxOutputTokens).toBe(16000)
  })

  it.each([0, -1, 1.5, NaN, Infinity])('rejects invalid output token limits %s', value => {
    expect(() => prepareCompletion({}, { ...request, maxOutputTokens: value })).toThrow('output')
  })

  it('rejects a zero output reserve rather than sending an unbounded request', () => {
    expect(() => prepareCompletion({ contextBudget: { reservedOutputTokens: 0 } }, request)).toThrow('output')
  })

  it('gates custom models and uses their optional tokenizer', async () => {
    const complete = vi.fn(async () => ({ text: 'done' }))
    const model: Model = {
      name: 'custom', classify: () => ({ pass: true, strength: 'explicit', reason: 'test' }), complete,
      contextBudget: { contextWindowTokens: 1000 },
      tokenEstimator: { estimateText: () => 1, estimateMessages: () => 50 },
    }
    await expect(completeWithContext(model, { ...request, messages: [{ role: 'user', content: 'x'.repeat(3000) }] })).resolves.toEqual({ text: 'done' })
    expect(complete.mock.calls).toHaveLength(1)
    delete model.tokenEstimator
    await expect(completeWithContext(model, { ...request, messages: [{ role: 'user', content: 'x'.repeat(3000) }] })).rejects.toBeInstanceOf(ContextBudgetError)
    expect(complete.mock.calls).toHaveLength(1)
  })

  it('makes assessment fail closed before invoking an over-budget custom model', async () => {
    const complete = vi.fn(async () => ({ text: '{}' }))
    const model: Model = {
      name: 'small', classify: () => ({ pass: true, strength: 'explicit', reason: 'test' }), complete,
      contextBudget: { contextWindowTokens: 100 },
    }
    const trigger = imTrigger({ id: 'trg_context', thread: 'context', text: 'x'.repeat(2000) })
    await expect(assessWithMainAgent(model, [trigger], undefined, 'test')).resolves.toMatchObject({ kind: 'unavailable' })
    expect(complete).not.toHaveBeenCalled()
  })
})

describe.each([['openai', HttpOpenAI], ['anthropic', HttpAnthropic]] as const)('%s provider budget gate', (protocol, Client) => {
  it('rejects oversized completions, policy, and streams before HTTP', async () => {
    const fetcher = vi.fn<typeof fetch>()
    vi.stubGlobal('fetch', fetcher)
    const model = new Client('https://fixture.invalid', 'fixture', 'small')
    model.contextBudget = { contextWindowTokens: 100 }
    await expect(model.complete({ ...request, messages: [{ role: 'user', content: 'x'.repeat(2000) }] })).rejects.toBeInstanceOf(ContextBudgetError)
    await expect(model.classifyPolicy(imTrigger({ id: 'trg_policy', thread: 'context', text: 'x'.repeat(2000) }))).rejects.toBeInstanceOf(ContextBudgetError)
    await expect(model.streamVisible({ messages: [{ role: 'user', content: 'x'.repeat(2000) }], onText: () => {} })).rejects.toBeInstanceOf(ContextBudgetError)
    expect(fetcher).not.toHaveBeenCalled()
  })

  it('sends the bounded maximum output limit to the provider', async () => {
    const fetcher = vi.fn<typeof fetch>(async () => protocol === 'openai'
      ? Response.json({ choices: [{ message: { content: 'done' } }] })
      : Response.json({ content: [{ type: 'text', text: 'done' }] }))
    vi.stubGlobal('fetch', fetcher)
    const model = new Client('https://fixture.invalid', 'fixture', 'small')
    model.contextBudget = { reservedOutputTokens: 50 }
    await model.complete({ ...request, maxOutputTokens: 500 })
    const sent = JSON.parse(String(fetcher.mock.calls[0]![1]!.body))
    expect(sent.max_tokens).toBe(50)
  })

  it('budgets visible generation and sends an output cap', async () => {
    const data = protocol === 'openai' ? 'data: [DONE]\n\n' : 'data: {"type":"message_stop"}\n\n'
    const fetcher = vi.fn<typeof fetch>(async () => new Response(data, { headers: { 'content-type': 'text/event-stream' } }))
    vi.stubGlobal('fetch', fetcher)
    const model = new Client('https://fixture.invalid', 'fixture', 'small')
    model.contextBudget = { reservedOutputTokens: 30 }
    await model.streamVisible({ messages: [{ role: 'user', content: 'hello' }], onText: () => {} })
    expect(JSON.parse(String(fetcher.mock.calls[0]![1]!.body)).max_tokens).toBe(30)
  })
})

it('loads the configured context window for standalone model clients', async () => {
  const { createModelFromEnv } = await import('../src/harness/model.ts')
  const model = createModelFromEnv({ LOFIBOT_API_BASE: 'http://127.0.0.1:9/v1', LOFIBOT_API_KEY: 'fixture-key', LOFIBOT_API_MODEL: 'fixture', LOFIBOT_CONTEXT_BUDGET: JSON.stringify({ contextWindowTokens: 32000 }) })
  expect(model.contextBudget?.contextWindowTokens).toBe(32000)
})

it('preserves Anthropic output defaults through completeWithContext', async()=>{
 const fetcher=vi.fn<typeof fetch>(async()=>Response.json({content:[{type:'text',text:'done'}]}))
 vi.stubGlobal('fetch',fetcher)
 const model=new HttpAnthropic('https://fixture.invalid','fixture','model')
 await completeWithContext(model,request)
 expect(JSON.parse(String(fetcher.mock.calls[0]![1]!.body)).max_tokens).toBe(8192)
})
