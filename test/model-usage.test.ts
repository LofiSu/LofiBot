import { afterEach, expect, it, vi } from 'vitest'
import { HttpAnthropic, HttpOpenAI } from '../src/harness/model.ts'

afterEach(() => vi.unstubAllGlobals())

it.each([
  { provider: 'openai', payload: { choices: [{ message: { content: 'done' } }], usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 } } },
  { provider: 'anthropic', payload: { content: [{ type: 'text', text: 'done' }], usage: { input_tokens: 100, output_tokens: 20 } } },
])('retains provider-reported usage for $provider completions', async ({ provider, payload }) => {
  vi.stubGlobal('fetch', async () => new Response(JSON.stringify(payload), { status: 200 }))
  const model = provider === 'openai' ? new HttpOpenAI('http://127.0.0.1:1/v1', 'fixture', 'fixture')
    : new HttpAnthropic('http://127.0.0.1:1/v1', 'fixture', 'fixture')
  const result = await model.complete({ role: 'worker', messages: [{ role: 'user', content: 'test' }], tools: [] })
  expect(result).toMatchObject({ text: 'done', usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 } })
})

it('leaves omitted provider usage unknown', async () => {
  vi.stubGlobal('fetch', async () => new Response(JSON.stringify({ choices: [{ message: { content: 'done' } }] }), { status: 200 }))
  const result = await new HttpOpenAI('http://127.0.0.1:1/v1', 'fixture', 'fixture').complete({ role: 'worker', messages: [], tools: [] })
  expect(result).not.toHaveProperty('usage')
})

it('includes Anthropic cached input in the measured prompt count', async () => {
  vi.stubGlobal('fetch', async () => new Response(JSON.stringify({ content: [{ type: 'text', text: 'done' }], usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 80, cache_creation_input_tokens: 20 } }), { status: 200 }))
  const result = await new HttpAnthropic('http://127.0.0.1:1/v1', 'fixture', 'fixture').complete({ role: 'worker', messages: [], tools: [] })
  expect(result.usage).toEqual({ inputTokens: 110, outputTokens: 5, totalTokens: 115 })
})
