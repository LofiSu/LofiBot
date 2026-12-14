import { mkdtempSync, readFileSync, realpathSync, rmSync, mkdirSync, writeFileSync, copyFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import vm from 'node:vm'
import { build } from 'esbuild'
import { afterEach, expect, test, vi } from 'vitest'

const base = path.resolve('integrations/deepseek-harness')
const client = () => import(pathToFileURL(path.join(base, 'client.mjs')).href)
const server = () => import(pathToFileURL(path.join(base, 'server.mjs')).href)
const descriptor = { version: 1, address: 'http://127.0.0.1:32123', token: 't'.repeat(48) }
const owner = { principal: { kind: 'owner' }, interactions: 'answer', signal: new AbortController().signal }
const signal = () => new AbortController().signal
const temporary: string[] = []
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); for (const dir of temporary.splice(0)) rmSync(dir, { recursive: true, force: true }) })

function hostServer() {
  let handler: (...args: any[]) => Promise<any>
  const cleanup: (() => unknown)[] = []
  const remove = vi.fn()
  const ctx = { connection: { rpc: { handle: vi.fn((_channel: string, callback: typeof handler) => { handler = callback; return remove }) } }, effect: (factory: () => () => unknown) => { cleanup.push(factory()) } }
  return { ctx, invoke: (...args: any[]) => handler!(...args), cleanup, remove }
}

test('host broker uses the shared profile connector and exact compiled CLI, with no independent runtime', async () => {
  const { createDshServer } = await server()
  const { ctx, invoke, cleanup, remove } = hostServer()
  let ready!: (value: unknown) => void
  const connect = vi.fn(() => new Promise(resolve => { ready = resolve }))
  const loadRuntime = vi.fn(async () => ({ connectClient: connect, resolveClientHome: () => '/same/owner-profile', entryPath: '/owned/package/dist/cli/main.js' }))
  createDshServer({ loadRuntime }).apply(ctx)
  const a = invoke('connect', {}, signal(), owner), b = invoke('connect', {}, signal(), owner)
  await vi.waitFor(() => expect(connect).toHaveBeenCalledTimes(1))
  expect(ctx.connection.rpc.handle.mock.calls[0][0]).toBe('/lofibot-client')
  expect(connect).toHaveBeenCalledWith('/same/owner-profile', { entryPath: '/owned/package/dist/cli/main.js' })
  ready(descriptor)
  expect(await a).toEqual({ ok: true, value: descriptor })
  expect(await b).toEqual({ ok: true, value: descriptor })
  cleanup[0](); cleanup[0]()
  expect(remove).toHaveBeenCalledTimes(1)
  expect((await invoke('connect', {}, signal(), owner)).ok).toBe(false)
})

test('broker refuses model/noninteractive peers, arbitrary launch options and errors without leaking tokens', async () => {
  const { createDshServer } = await server()
  const { ctx, invoke } = hostServer()
  const loadRuntime = vi.fn(async () => { throw Error(descriptor.token) })
  createDshServer({ loadRuntime }).apply(ctx)
  for (const peer of [undefined, { ...owner, principal: { kind: 'agent' } }, { ...owner, interactions: 'none' }]) expect((await invoke('connect', {}, signal(), peer)).error.code).toBe('lofibot/forbidden')
  for (const payload of [null, [], { root: '/' }, { executable: '/bin/sh' }, { profile: 'other' }]) expect((await invoke('connect', payload, signal(), owner)).error.code).toBe('lofibot/invalid-request')
  expect(loadRuntime).not.toHaveBeenCalled()
  const result = await invoke('connect', {}, signal(), owner)
  expect(result.error.code).toBe('lofibot/unavailable')
  expect(JSON.stringify(result)).not.toContain(descriptor.token)
  expect(() => createDshServer().apply({})).toThrow('Unsupported dsh host')
})

test('transport validates exact loopback origin and supplies only in-memory bearer authentication', async () => {
  const { createDshTransport, validateConnection } = await client()
  for (const address of ['https://example.com', 'http://localhost:32123', 'http://127.0.0.1:32123/secret', 'http://owner@127.0.0.1:32123', descriptor.address + '#token=private']) expect(() => validateConnection({ ...descriptor, address })).toThrow('Invalid local')
  let reset!: () => void
  const off = vi.fn(), call = vi.fn(async () => ({ ok: true, value: descriptor }))
  const send = vi.fn(async () => new Response('{}'))
  const transport = createDshTransport({ connection: { isLoopback: true, rpc: { call } }, on: (_event: string, callback: () => void) => { reset = callback; return off } }, { fetch: send })
  await transport.request('/api/workspace/projects', { headers: { Authorization: 'discard-this' }, credentials: 'include', redirect: 'follow' })
  const [url, init] = send.mock.calls[0] as unknown as [string, RequestInit]
  expect(url).toBe(descriptor.address + '/api/workspace/projects')
  expect(url).not.toContain(descriptor.token)
  expect(new Headers(init.headers).get('authorization')).toBe('Bearer ' + descriptor.token)
  expect(init).toMatchObject({ credentials: 'omit', redirect: 'error', cache: 'no-store' })
  await transport.request('/api/bots')
  expect(call).toHaveBeenCalledTimes(1)
  reset(); await transport.request('/api/bots')
  expect(call).toHaveBeenCalledTimes(2)
  for (const route of ['https://evil.test/api/x', '//evil.test/x', '/api/../../private', '/api/x#token=secret', '/api/\\evil']) await expect(transport.request(route)).rejects.toThrow('Invalid client operation')
  transport.dispose()
  expect(off).toHaveBeenCalledTimes(1)
  await expect(transport.request('/api/bots')).rejects.toThrow()
})

test('refreshes the connection after backend restart without replaying ambiguous mutations', async () => {
  const { createDshTransport } = await client()
  const newer = { ...descriptor, address: 'http://127.0.0.1:32124', token: 'n'.repeat(48) }
  const call = vi.fn().mockResolvedValueOnce({ ok: true, value: descriptor }).mockResolvedValue({ ok: true, value: newer })
  const send = vi.fn().mockResolvedValueOnce(new Response('', { status: 401 })).mockResolvedValue(new Response('{}'))
  const transport = createDshTransport({ connection: { isLoopback: true, rpc: { call } } }, { fetch: send })
  await transport.request('/api/bots')
  expect(call).toHaveBeenCalledTimes(2)
  expect(send.mock.calls[1][0]).toBe(newer.address + '/api/bots')
  transport.dispose()
  const fail = vi.fn(async () => { throw Error('private diagnostics') })
  const mutation = createDshTransport({ connection: { isLoopback: true, rpc: { call } } }, { fetch: fail })
  await expect(mutation.request('/api/bots', { method: 'POST', body: '{}' })).rejects.toThrow('disconnected')
  expect(fail).toHaveBeenCalledTimes(1)
  mutation.dispose()
  expect(() => createDshTransport({ connection: { isLoopback: false, rpc: { call } } })).toThrow('Unsupported dsh host')
})

test('real ModuleLoader factory mounts shared slots, speech and terminal assets, then unloads once', async () => {
  const { registerDshPlugin } = await client()
  vi.useFakeTimers()
  let registration: any
  const loader = { load: (value: unknown) => { registration = value } }
  const styles: unknown[] = [], remove = vi.fn()
  vi.stubGlobal('document', { head: { appendChild: (style: unknown) => styles.push(style) }, createElement: () => ({ textContent: '', remove }) })
  registerDshPlugin(loader, { Terminal: class {}, terminalStyles: '.xterm{color:inherit}' })
  expect(registration.id).toBe('@lofibot/dsh-client')
  const require = vi.fn((name: string) => { expect(name).toBe('react'); return { createElement() {} } })
  const plugin = registration.factory(require)
  expect(plugin.inject).toContain('connection')
  const slots: unknown[] = [], removed = vi.fn(), effects: (() => unknown)[] = []
  const ctx = {
    get: () => undefined,
    connection: { isLoopback: true, rpc: { call: async () => ({ ok: true, value: descriptor }) } },
    layout: { selectPanel() {} },
    slots: { inject: (_slot: string, register: () => void) => { register(); return removed }, register: (entry: unknown, component: unknown) => slots.push([entry, component]) },
    effect: (factory: () => () => unknown) => { effects.push(factory()) },
  }
  const dispose = plugin.apply(ctx)
  expect(slots).toHaveLength(3)
  expect(styles).toHaveLength(1)
  expect(vi.getTimerCount()).toBe(1)
  const closing = dispose(); expect(effects[0]()).toBe(closing); expect(dispose()).toBe(closing); await closing
  expect(remove).toHaveBeenCalledTimes(1)
  expect(removed).toHaveBeenCalledTimes(3)
  expect(vi.getTimerCount()).toBe(0)
  expect(() => registerDshPlugin({})).toThrow('Unsupported dsh host')
  expect(() => plugin.apply({})).toThrow('Unsupported dsh host')
})

test('same-build IIFE is a real self-contained host client and metadata is an actual Cordis patch list', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'dsh-plugin-build-')); temporary.push(root)
  const terminalCss = readFileSync(path.resolve('node_modules/@xterm/xterm/css/xterm.css'), 'utf8')
  const result = await build({ entryPoints: [path.join(base, 'client.mjs')], outdir: root, bundle: true, write: false, format: 'iife', platform: 'browser', target: 'es2022', define: { __LOFIBOT_XTERM_CSS__: JSON.stringify(terminalCss) } })
  let registered: any
  const injectedStyles: { textContent: string }[] = []
  const document = { queryCommandSupported: () => false, head: { appendChild: (style: { textContent: string }) => injectedStyles.push(style) }, createElement: () => ({ textContent: '', remove() {} }) }
  vm.runInNewContext(result.outputFiles[0].text, { window: { __ModuleLoader__: { load: (value: unknown) => { registered = value } } }, self: {}, document, navigator: { userAgent: 'Chrome Macintosh', platform: 'MacIntel', language: 'en-US', maxTouchPoints: 0 }, console, URL, Headers, fetch, Response, AbortController, AbortSignal, setInterval, clearInterval, setTimeout, clearTimeout, queueMicrotask, performance })
  expect(registered.id).toBe('@lofibot/dsh-client')
  expect(typeof registered.factory).toBe('function')
  const dispose = registered.factory(() => ({ createElement() {} })).apply({
    connection: { isLoopback: true, rpc: { call: async () => ({ ok: true, value: descriptor }) } },
    effect() {}, get() {}, layout: { selectPanel() {} },
    slots: { inject(_slot: string, register: () => void) { register(); return () => {} }, register() {} },
  })
  expect(injectedStyles[0].textContent).toBe(terminalCss)
  await dispose()
  const manifest = JSON.parse(readFileSync(path.join(base, 'package.json'), 'utf8'))
  expect(manifest.exports['.']).toBe('./server.mjs')
  expect(manifest.exports['./client']).toBe('./dist/dsh.js')
  expect(JSON.parse(readFileSync(path.join(base, manifest.dsh.bundle.patch), 'utf8'))).toEqual([{ insert: [{ id: 'lofibot-client', name: '@lofibot/dsh-client' }] }])
  const source = readFileSync(path.join(base, 'server.mjs'), 'utf8')
  expect(source).not.toMatch(/new Runtime|startDesktopServer|bots\.db|DS_AGENT_HOME|bot-runtimes/)
})

test('installed server resolves the owning compiled package rather than host argv or source TypeScript', async () => {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'dsh-runtime-package-'))); temporary.push(root)
  mkdirSync(path.join(root, 'integrations/deepseek-harness'), { recursive: true })
  mkdirSync(path.join(root, 'dist/cli'), { recursive: true }); mkdirSync(path.join(root, 'dist/env'), { recursive: true })
  writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'lofibot', type: 'module' }))
  writeFileSync(path.join(root, 'dist/cli/main.js'), '// built executable entry')
  writeFileSync(path.join(root, 'dist/cli/client.js'), 'export const connectClient = async (home, options) => ({home,entryPath:options.entryPath});')
  writeFileSync(path.join(root, 'dist/env/client-config.js'), 'export const resolveClientHome = () => "/authoritative/profile";')
  const installed = path.join(root, 'integrations/deepseek-harness/server.mjs')
  copyFileSync(path.join(base, 'server.mjs'), installed)
  const { loadClientRuntime } = await import(pathToFileURL(installed).href)
  const runtime = await loadClientRuntime()
  expect(runtime.entryPath).toBe(path.join(root, 'dist/cli/main.js'))
  expect(await runtime.connectClient(runtime.resolveClientHome(), { entryPath: runtime.entryPath })).toEqual({ home: '/authoritative/profile', entryPath: path.join(root, 'dist/cli/main.js') })
})

test('unload or cancellation revokes a pending descriptor before it reaches the UI', async () => {
  const { createDshServer } = await server()
  const { ctx, invoke, cleanup } = hostServer()
  let ready!: (value: unknown) => void
  createDshServer({ loadRuntime: async () => ({ resolveClientHome: () => '/shared', entryPath: '/owned/dist/cli/main.js', connectClient: () => new Promise(resolve => { ready = resolve }) }) }).apply(ctx)
  const pending = invoke('connect', {}, signal(), owner)
  await vi.waitFor(() => expect(ready).toBeTypeOf('function'))
  cleanup[0]()
  ready(descriptor)
  const response = await pending
  expect(response.error.code).toBe('lofibot/forbidden')
  expect(JSON.stringify(response)).not.toContain(descriptor.token)
  const { createDshTransport } = await client()
  const send = vi.fn()
  const transport = createDshTransport({ connection: { isLoopback: true, rpc: { call: async () => ({ ok: true, value: { ...descriptor, address: 'http://remote.example:32123' } }) } } }, { fetch: send })
  await expect(transport.request('/api/bots')).rejects.toThrow('Invalid local LofiBot connection')
  expect(send).not.toHaveBeenCalled()
  transport.dispose()
})

test('disposal waits for real transport cleanup requests before aborting the capability', async () => {
  const { createDshTransport, createDshDisposer } = await client()
  const calls: string[] = []
  let finishClose: (() => void) | undefined
  const closing = new Promise<void>(resolve => { finishClose = resolve })
  const transport = createDshTransport({ connection: { isLoopback: true, rpc: { call: async () => ({ ok: true, value: descriptor }) } } }, {
    fetch: async (url: string | URL, init: RequestInit) => {
      const path = new URL(String(url)).pathname; calls.push(path)
      if (path.endsWith('/close')) await closing
      expect(init.signal?.aborted).toBe(false)
      return Response.json({})
    },
  })
  const remove = vi.fn()
  const mounted = { dispose: vi.fn(async () => {
    await Promise.all([
      transport.request('/api/workspace/terminal/owned/close', { method: 'POST', body: '{}' }),
      transport.request('/api/workspace/drafts/bot%3Aowned', { method: 'POST', body: JSON.stringify({ text: 'pending', expectedRevision: null }) }),
    ])
  }) }
  const dispose = createDshDisposer({ mounted, transport, style: { remove } })
  const first = dispose(); expect(dispose()).toBe(first)
  await vi.waitFor(() => expect(calls).toHaveLength(2))
  expect(remove).not.toHaveBeenCalled()
  finishClose!(); await first
  expect(mounted.dispose).toHaveBeenCalledTimes(1); expect(remove).toHaveBeenCalledTimes(1)
  await expect(transport.request('/api/bots')).rejects.toThrow()
})

test('disposal reaches its deadline and handles cleanup rejection without unhandled promises', async () => {
  const { createDshDisposer } = await client()
  vi.useFakeTimers()
  const abort = vi.fn(), remove = vi.fn()
  const dispose = createDshDisposer({ mounted: { dispose: () => new Promise(() => {}) }, transport: { dispose: abort }, style: { remove }, timeoutMs: 40 })
  const closing = dispose(); expect(dispose()).toBe(closing)
  await vi.advanceTimersByTimeAsync(41); await closing
  expect(abort).toHaveBeenCalledTimes(1); expect(remove).toHaveBeenCalledTimes(1); expect(vi.getTimerCount()).toBe(0)
  const rejected = createDshDisposer({ mounted: { dispose: () => Promise.reject(Error('cleanup failed')) }, transport: { dispose: abort }, style: { remove } })
  await expect(rejected()).resolves.toBeUndefined()
})

test('mounted shared UI awaits every owned PTY including a late open before transport revocation', async () => {
  const { mountDshClient, createDshTransport, createDshDisposer } = await client()
  let finishOpen: (() => void) | undefined, finishCloses: (() => void) | undefined
  const opening = new Promise<void>(resolve => { finishOpen = resolve })
  const closing = new Promise<void>(resolve => { finishCloses = resolve })
  const reached: string[] = []; let opens = 0
  const transport = createDshTransport({ connection: { isLoopback: true, rpc: { call: async () => ({ ok: true, value: descriptor }) } } }, {
    fetch: async (url: string | URL, init: RequestInit) => {
      const path = new URL(String(url)).pathname; reached.push(path)
      if (path.endsWith('/projects')) return Response.json({ projects: [{ id: 'p', name: 'Owned', status: 'ready' }] })
      if (path.endsWith('/terminal/open')) { const number = ++opens; if (number === 2) await opening; return Response.json({ sessionId: 'session-' + number }) }
      if (path.endsWith('/close')) { await closing; expect(init.signal?.aborted).toBe(false) }
      return Response.json(path.endsWith('/poll') ? { output: '', exited: false } : { files: [] })
    },
  })
  const refs: { current: any }[] = []
  const React = { createElement() {}, useEffect() {}, useRef: (current: unknown) => { const ref = { current }; refs.push(ref); return ref }, useSyncExternalStore: (_subscribe: unknown, read: () => unknown) => read() }
  const mounted = mountDshClient({ get() {}, layout: { selectPanel() {} }, slots: { inject: (_name: string, register: () => unknown) => { register(); return () => {} }, register() {} } }, React, transport)
  mounted.ClientRoot()
  const workspace = refs[0]!.current
  await workspace.loadProjects(); await workspace.openProject('p')
  const terminal = () => ({ cols: 80, rows: 24, open() {}, write() {}, focus() {}, onData: () => ({ dispose() {} }), dispose() {} })
  await workspace.openTerminal({}, terminal)
  const pendingOpen = workspace.openTerminal({}, terminal)
  await vi.waitFor(() => expect(opens).toBe(2))
  const dispose = createDshDisposer({ mounted, transport, style: { remove() {} } })
  const disposed = dispose(); let settled = false; void disposed.then(() => { settled = true })
  await vi.waitFor(() => expect(reached).toContain('/api/workspace/terminal/session-1/close'))
  expect(settled).toBe(false)
  finishOpen!()
  await vi.waitFor(() => expect(reached).toContain('/api/workspace/terminal/session-2/close'))
  expect(settled).toBe(false)
  finishCloses!(); await pendingOpen; await disposed
  expect(reached.filter(path => path.endsWith('/close'))).toHaveLength(2)
  await expect(transport.request('/api/bots')).rejects.toThrow()
})
