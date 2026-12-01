import { PassThrough } from 'node:stream'
import { randomUUID } from 'node:crypto'
import { expect, test } from 'vitest'
import { runNativeBridge, runNativeRequest } from '../src/cli/native-client.ts'
import { startClientServer } from '../src/client/server.ts'

function output() {
  const stream = new PassThrough(); let text = ''
  stream.on('data', chunk => { text += String(chunk) })
  return { stream, text: () => text, frames: () => text.trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as Record<string, unknown>) }
}
async function until(predicate: () => boolean) {
  const deadline = Date.now() + 3000
  while (!predicate()) { if (Date.now() > deadline) throw new Error('timed out'); await new Promise(resolve => setTimeout(resolve, 5)) }
}

test('existing Rune wire uses one shared backend and accepts cancellation while chat is streaming', async () => {
  const calls: string[] = []; let finish!: () => void
  const running = new Promise<void>(resolve => { finish = resolve })
  const server = await startClientServer({ token: 't'.repeat(32), service: { async dispatch(conversationId, request, emit) {
    const r = request as { type: string; requestId: string }
    calls.push(r.type)
    const frame = (value: object) => emit({ ...value, version: 1, conversationId, requestId: r.requestId } as Parameters<typeof emit>[0])
    if (r.type === 'history.list') frame({ type: 'history', text: [] })
    else if (r.type === 'catalog.list') frame({ type: 'catalog', text: [{ id: 'local', title: 'LofiBot' }] })
    else if (r.type === 'chat.send') {
      frame({ type: 'preview', text: '中文预览', previewId: 'p1' })
      await running
      frame({ type: 'delta', text: '中文最终结果', previewId: 'p1' })
      frame({ type: 'reply', text: '中文最终结果' })
    } else if (r.type === 'task.cancel') { frame({ type: 'task.cancelled', taskId: 'ticket_1', state: 'stopped' }); finish() }
  } } })
  const input = new PassThrough(); const out = output()
  const work = runNativeBridge({ home: '/unused', connect: async () => ({ version: 1, address: server.address, token: 't'.repeat(32) }), input, output: out.stream })
  try {
    await until(() => out.frames().some(frame => frame.type === 'status'))
    expect(out.frames().slice(0, 5).map(frame => frame.type)).toEqual(['hello', 'model', 'history', 'catalog', 'status'])
    expect((out.frames()[0]!.text as { capabilities: string[] }).capabilities).toEqual(expect.arrayContaining(['approvals', 'tasks.catalog', 'chat.receipt']))
    input.write(JSON.stringify({ text: '你好', requestId: randomUUID() }) + '\n')
    await until(() => out.frames().some(frame => frame.type === 'previewframe'))
    input.write(JSON.stringify({ type: 'task.cancel', requestId: 'cancel-1', taskId: 'ticket_1' }) + '\n')
    await until(() => out.frames().some(frame => frame.type === 'reply'))
    expect(out.frames()).toContainEqual({ type: 'previewframe', text: { previewId: 'p1', text: '中文预览' } })
    expect(out.frames()).toContainEqual({ type: 'replycommit', text: { previewId: 'p1', text: '中文最终结果' } })
    expect(calls).toEqual(['history.list', 'catalog.list', 'chat.send', 'task.cancel', 'catalog.list'])
    input.end('{"shutdown":true}\n'); await work
    // Detaching a window never shuts down the profile service.
    expect((await fetch(server.address + '/missing')).status).toBe(401)
  } finally { finish(); input.destroy(); await work; await server.close() }
})

test('wrong-scope backend frames are rejected without leaking credentials or payload', async () => {
  const token = 'secret-'.repeat(8)
  const server = await startClientServer({ token, service: { async dispatch(_id, _request, emit) {
    emit({ version: 1, conversationId: 'different', requestId: 'wrong', type: 'history', text: token })
  } } })
  const input = new PassThrough(); const out = output()
  try {
    await runNativeBridge({ home: '/unused', connect: async () => ({ version: 1, address: server.address, token }), input, output: out.stream })
    expect(out.text()).not.toContain(token)
    expect(out.frames().at(-1)).toEqual({ type: 'error', text: 'Cannot connect to the shared backend. Build the CLI and retry.' })
  } finally { input.destroy(); await server.close() }
})

test('native state request is bounded to the authenticated workspace/Bot API', async () => {
  let calls = 0
  const server = await startClientServer({ token: 'a'.repeat(32), service: { async dispatch() {} }, handleRequest: async request => { calls++; return Response.json({ theme: 'light', path: new URL(request.url).pathname }) } })
  const connect = async () => ({ version: 1 as const, address: server.address, token: 'a'.repeat(32) })
  try {
    for (const [path, accepted] of [['/api/workspace/preferences', true], ['/api/workspace/../../v1/control/shutdown', false], ['//evil.example/api/workspace/preferences', false], ['/v1/control/shutdown', false]] as const) {
      const input = new PassThrough(); const out = output(); input.end(JSON.stringify({ method: 'GET', path }))
      await runNativeRequest({ home: '/unused', connect, input, output: out.stream })
      expect(out.frames()[0]!.ok).toBe(accepted)
    }
    expect(calls).toBe(1)
  } finally { await server.close() }
})

test('oversized input and backend errors produce stable native errors only', async () => {
  const input = new PassThrough(); const out = output(); input.end('x'.repeat(262145))
  await runNativeRequest({ home: '/unused', connect: async () => { throw Error('secret') }, input, output: out.stream })
  expect(out.frames()).toEqual([{ ok: false, error: 'Shared backend request failed.' }])
})
