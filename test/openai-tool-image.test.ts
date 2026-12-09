import { expect, test, vi } from 'vitest'
import { HttpOpenAI } from '../src/harness/model.ts'

test('OpenAI-compatible Worker sends a tool image as a user image after its tool result', async () => {
  let sent: Record<string, unknown> | undefined
  vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
    sent = JSON.parse(String(init.body)) as Record<string, unknown>
    return Response.json({ choices: [{ message: { content: 'I can read the screenshot.' } }] })
  })
  try {
    const model = new HttpOpenAI('https://fixture.invalid/v1', 'test-key', 'vision-fixture')
    await model.complete({ role: 'worker', tools: [], messages: [
      { role: 'assistant', content: '', toolCalls: [{ id: 'image-call', name: 'read_imessage_attachment', args: {} }] },
      { role: 'tool', toolCallId: 'image-call', name: 'read_imessage_attachment', content: '{"path":"artifacts/screenshot.png"}',
        toolImage: { mediaType: 'image/png', data: 'AQID', bytes: 3 } },
    ] })
    const messages = sent?.messages as Array<Record<string, unknown>>
    expect(messages[1]).toMatchObject({ role: 'tool', tool_call_id: 'image-call', content: '{"path":"artifacts/screenshot.png"}' })
    expect(messages[2]).toMatchObject({ role: 'user', content: [
      { type: 'text', text: 'Image returned by read_imessage_attachment (image-call).' },
      { type: 'image_url', image_url: { url: 'data:image/png;base64,AQID' } },
    ] })
  } finally { vi.unstubAllGlobals() }
})
