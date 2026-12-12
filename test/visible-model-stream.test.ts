import { afterEach, describe, expect, it, vi } from 'vitest'
import { HttpAnthropic, HttpOpenAI, type VisibleStreamRequest } from '../src/harness/model.ts'

const messages: VisibleStreamRequest['messages'] = [{ role: 'user', content: 'Say hello' }]

function fixture() {
  const bytes = new TextEncoder()
  let queue: ReadableStreamDefaultController<Uint8Array>
  const cancel = vi.fn()
  const body = new ReadableStream<Uint8Array>({
    start(controller) { queue = controller },
    cancel,
  })
  const fetch = vi.fn<typeof globalThis.fetch>(async () =>
    new Response(body, { headers: { 'content-type': 'text/event-stream; charset=utf-8' } }))
  vi.stubGlobal('fetch', fetch)
  return {
    fetch,
    cancel,
    write(frame: string) { queue.enqueue(bytes.encode(frame)) },
    writeBytes(frame: string) {
      for (const byte of bytes.encode(frame)) queue.enqueue(Uint8Array.of(byte))
    },
    close() { queue.close() },
  }
}

function event(value: unknown): string {
  return `data: ${JSON.stringify(value)}\r\n\r\n`
}

afterEach(() => vi.unstubAllGlobals())

describe('tool-free visible model streaming', () => {
  it('emits OpenAI content before completion and skips reasoning and tool fragments', async () => {
    const stream = fixture()
    const seen: string[] = []
    const model = new HttpOpenAI('http://localhost/v1', 'test-key', 'demo')
    const sending = model.streamVisible({ messages, onText: text => seen.push(text) })
    stream.writeBytes(event({ choices: [{ delta: { reasoning_content: 'private', content: '你好' } }] }))
    stream.write(event({ choices: [{ delta: { tool_calls: [{ function: { arguments: 'secret' } }] } }] }))
    await vi.waitFor(() => expect(seen).toEqual(['你好']))
    stream.write(event({ choices: [{ delta: { content: '!' } }] }) + 'data: [DONE]\n\n')
    await sending
    expect(seen).toEqual(['你好', '!'])
    const init = stream.fetch.mock.calls[0]?.[1]
    expect(JSON.parse(String(init?.body))).toEqual({ model: 'demo', stream: true, max_tokens: 16000, messages })
    expect(init?.redirect).toBe('error')
  })

  it('emits only Anthropic text blocks and text deltas', async () => {
    const stream = fixture()
    const seen: string[] = []
    const model = new HttpAnthropic('http://localhost', 'test-key', 'demo')
    const sending = model.streamVisible({ messages, onText: text => seen.push(text) })
    stream.write(event({ type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: 'private' } }))
    stream.write(event({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'wrong block' } }))
    stream.write(event({ type: 'content_block_start', index: 1, content_block: { type: 'tool_use', input: { key: 'private' } } }))
    stream.write(event({ type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: 'private' } }))
    stream.write(event({ type: 'content_block_start', index: 2, content_block: { type: 'text', text: 'Hello' } }))
    await vi.waitFor(() => expect(seen).toEqual(['Hello']))
    stream.write(event({ type: 'content_block_delta', index: 2, delta: { type: 'text_delta', text: '!' } }))
    stream.write(event({ type: 'content_block_stop', index: 2 }))
    stream.write(event({ type: 'content_block_delta', index: 2, delta: { type: 'text_delta', text: 'late' } }))
    stream.write(event({ type: 'message_stop' }))
    await sending
    expect(seen).toEqual(['Hello', '!'])
    const [url, init] = stream.fetch.mock.calls[0] ?? []
    expect(url).toBe('http://localhost/v1/messages')
    expect(JSON.parse(String(init?.body))).not.toHaveProperty('tools')
  })

  it('cancels a stalled body without emitting another callback', async () => {
    const stream = fixture()
    const abort = new AbortController()
    const onText = vi.fn()
    const model = new HttpOpenAI('http://localhost/v1', 'test-key', 'demo')
    const sending = model.streamVisible({ messages, onText, signal: abort.signal })
    stream.write(event({ choices: [{ delta: { content: 'First' } }] }))
    await vi.waitFor(() => expect(onText).toHaveBeenCalledTimes(1))
    abort.abort()
    await expect(sending).rejects.toMatchObject({ name: 'AbortError' })
    expect(stream.cancel).toHaveBeenCalledOnce()
    expect(onText).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['oversized frames', 'data: ' + 'x'.repeat(128 * 1024), 'Visible stream event exceeds limit'],
    ['invalid payloads', 'data: {private-token\n\n', 'Invalid visible stream event'],
    ['truncated streams', event({ choices: [{ delta: {} }] }), 'Visible stream ended before completion'],
  ])('rejects %s with a safe error', async (_, body, failure) => {
    const stream = fixture()
    const model = new HttpOpenAI('http://localhost/v1', 'test-key', 'demo')
    const onText = vi.fn()
    const sending = model.streamVisible({ messages, onText })
    stream.write(body)
    stream.close()
    await expect(sending).rejects.toThrow(failure)
    expect(onText).not.toHaveBeenCalled()
  })
})

it.each([
  ['OpenAI', new HttpOpenAI('http://localhost/v1', 'test-key', 'demo'),
    event({ choices: [{ delta: {}, finish_reason: 'length' }] }) + 'data: [DONE]\n\n'],
  ['Anthropic', new HttpAnthropic('http://localhost', 'test-key', 'demo'),
    event({ type: 'message_delta', delta: { stop_reason: 'max_tokens' } }) + event({ type: 'message_stop' })],
] as const)('rejects a truncated %s completion even when a terminal marker arrives', async (_, model, ending) => {
  const stream = fixture()
  const sending = model.streamVisible({ messages, onText: vi.fn() })
  stream.write(ending)
  await expect(sending).rejects.toThrow('Visible text generation did not finish')
})
