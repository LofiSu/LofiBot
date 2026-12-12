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

test('native desktop wire uses one shared backend and accepts cancellation while chat is streaming', async () => {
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
    expect(out.frames().at(-1)).toEqual({ type: 'error', text: '无法连接统一后台。请检查模型配置和 client-runtime.log。' })
  } finally { input.destroy(); await server.close() }
})

test.each(['explicit', 'restored'])('native library browses and previews a %s project', async mode => {
  const mutations: string[] = []
  const server = await startClientServer({ token: 'p'.repeat(32), service: { async dispatch(conversationId, request, emit) {
    const command = request as { type: string; requestId: string }
    emit({ version: 1, conversationId, requestId: command.requestId, type: command.type === 'history.list' ? 'history' : 'catalog', text: command.type === 'history.list' ? [] : [{ id: 'local', title: 'LofiBot' }] })
  } }, handleRequest: async request => {
    const url = new URL(request.url)
    if (request.method === 'POST') mutations.push(url.pathname)
    if (url.pathname === '/api/workspace/projects') return Response.json({ projects: [{ id: 'project_1', root: '/tmp/project', status: 'ready' }], assignments: { local: 'project_1' } })
    if (url.pathname.endsWith('/register')) return Response.json({ project: { id: 'project_1' } })
    if (url.pathname.endsWith('/open')) return Response.json({ project: { id: 'project_1' } })
    if (url.pathname.endsWith('/files')) {
      if (url.searchParams.get('cursor') === 'next-page') return Response.json({ files: [{ name: 'second.txt', path: 'second.txt', type: 'file' }] })
      return Response.json({ files: [{ name: 'notes.txt', path: 'notes.txt', type: 'file' }], nextCursor: 'next-page' })
    }
    if (url.pathname.endsWith('/preview')) {
      const { path } = await request.json() as { path: string }
      return path === 'missing.png' ? Response.json({}, { status: 404 }) : Response.json({ text: 'file contents' })
    }
    return Response.json({ error: 'unknown' }, { status: 404 })
  } })
  const input = new PassThrough(); const out = output()
  const work = runNativeBridge({ home: '/unused', project: mode === 'explicit' ? '/tmp/project' : '', connect: async () => ({ version: 1, address: server.address, token: 'p'.repeat(32) }), input, output: out.stream })
  try {
    await until(() => out.frames().some(frame => frame.type === 'status'))
    expect(out.frames()).toContainEqual({ type: 'project', text: { id: 'project_1', root: '/tmp/project' } })
    expect(mutations).toEqual(mode === 'explicit' ? ['/api/workspace/projects/register', '/api/workspace/projects/project_1/open'] : [])
    input.write('{"type":"workspace.files","path":""}\n')
    await until(() => out.frames().some(frame => frame.type === 'workspace.files'))
    input.write('{"type":"workspace.files","path":"","cursor":"next-page"}\n')
    await until(() => out.frames().some(frame => frame.type === 'workspace.files' && frame.cursor === 'next-page'))
    expect(out.frames().find(frame => frame.cursor === 'next-page')?.text).toEqual({ files: [{ name: 'second.txt', path: 'second.txt', type: 'file' }] })
    input.write('{"type":"workspace.preview","path":"notes.txt","previewRequest":11}\n')
    await until(() => out.frames().some(frame => frame.type === 'workspace.preview'))
    expect(out.frames().find(frame => frame.type === 'workspace.files')?.text).toEqual({ files: [{ name: 'notes.txt', path: 'notes.txt', type: 'file' }], nextCursor: 'next-page' })
    expect(out.frames()).toContainEqual({ type: 'workspace.preview', path: 'notes.txt', previewRequest: 11, text: { text: 'file contents' } })
    input.write('{"type":"workspace.preview","path":"missing.png","previewRequest":12}\n')
    await until(() => out.frames().some(frame => frame.type === 'workspace.preview.error'))
    expect(out.frames()).toContainEqual({ type: 'workspace.preview.error', previewRequest: 12, text: '无法读取项目文件。' })
  } finally { input.end('{"shutdown":true}\n'); await work; await server.close() }
})

test.each(['pending', 'chat-only'])('native bridge stays ready with a %s workspace', async mode => {
  const token = 'w'.repeat(32)
  const server = await startClientServer({
    token,
    service: { async dispatch(conversationId, request, emit) {
      const command = request as { type: string; requestId: string }
      emit({ version: 1, conversationId, requestId: command.requestId, type: command.type === 'history.list' ? 'history' : 'catalog', text: [] })
    } },
    handleRequest: async request => {
      if (mode === 'pending' && new URL(request.url).pathname === '/api/workspace/projects') {
        return Response.json({
          projects: [{ id: 'project_1', status: 'pending' }],
          assignments: { local: 'project_1' },
        })
      }
      return new Response(null, { status: 404 })
    },
  })
  const input = new PassThrough()
  const out = output()
  const work = runNativeBridge({
    home: '/unused', conversation: 'local', project: '',
    connect: async () => ({ version: 1, address: server.address, token }),
    input, output: out.stream,
  })
  try {
    await until(() => out.frames().some(frame => frame.type === 'status' && frame.text === 'Ready'))
    expect(out.frames().some(frame => frame.type === 'project')).toBe(false)
    expect(out.frames().find(frame => frame.type === 'hello')?.text).toEqual({
      version: 1,
      capabilities: expect.not.arrayContaining(['project.workspace']),
    })
  } finally {
    input.end('{"shutdown":true}\n')
    await work
    await server.close()
  }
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

test('native layout writes shared presets and independently resized panes', async () => {
  const changes: unknown[] = []
  let preferences = { sidebarWidth: 240, inspectorWidth: 320, audio: true }
  const server = await startClientServer({ token: 'l'.repeat(32), service: { async dispatch() {} }, handleRequest: async request => {
    expect(new URL(request.url).pathname).toBe('/api/workspace/preferences')
    if (request.method === 'POST') {
      const update = await request.json() as typeof preferences
      changes.push(update)
      preferences = { ...preferences, ...update }
    }
    return Response.json(preferences)
  } })
  const input = new PassThrough(); const out = output()
  const work = runNativeBridge({ home: '/unused', connect: async () => ({ version: 1, address: server.address, token: 'l'.repeat(32) }), input, output: out.stream })
  try {
    await until(() => out.frames().some(frame => frame.type === 'status'))
    for (const patch of [{ layout: 'compact' }, { sidebarWidth: 251 }, { inspectorWidth: 345 }, { layout: 'unknown' }, { sidebarWidth: 600 }]) {
      input.write(JSON.stringify({ type: 'workspace.layout', ...patch }) + '\n')
    }
    await until(() => out.frames().filter(frame => frame.type === 'workspace.layout.error').length === 2)
    expect(changes).toEqual([{ version: 1, sidebarWidth: 200, inspectorWidth: 280 }, { version: 1, sidebarWidth: 251 }, { version: 1, inspectorWidth: 345 }])
    expect(out.frames().slice(-5)).toEqual([
      { type: 'workspace.layout', sidebarWidth: 200, inspectorWidth: 280 },
      { type: 'workspace.layout', sidebarWidth: 251, inspectorWidth: 280 },
      { type: 'workspace.layout', sidebarWidth: 251, inspectorWidth: 345 },
      { type: 'workspace.layout.error' },
      { type: 'workspace.layout.error' },
    ])
  } finally { input.end('{"shutdown":true}\n'); await work; await server.close() }
})

test('oversized input and backend errors produce stable native errors only', async () => {
  const input = new PassThrough(); const out = output(); input.end('x'.repeat(262145))
  await runNativeRequest({ home: '/unused', connect: async () => { throw Error('secret') }, input, output: out.stream })
  expect(out.frames()).toEqual([{ ok: false, error: 'Shared backend request failed.' }])
})
