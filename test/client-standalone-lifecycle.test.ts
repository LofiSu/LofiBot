import { expect, test, vi } from 'vitest'
import { pathToFileURL } from 'node:url'
const root = process.cwd()
const client = () => import(pathToFileURL(root + '/src/client/web/client.mjs').href)
const bootstrap = () => import(pathToFileURL(root + '/src/client/web/bootstrap.mjs').href)
function deferred() { let finish: (() => void) | undefined; const promise = new Promise<void>(resolve => { finish = resolve }); return { promise, finish: () => finish!() } }

test('mount disposal waits for owned draft and PTY cleanup before unmounting and reuses one promise', async () => {
  const { mountClient } = await client()
  const drafts = deferred(), terminals = deferred()
  const unmount = vi.fn(), cleanup = vi.fn(() => Promise.all([drafts.promise, terminals.promise]))
  const dispose = mountClient({}, { createRoot: () => ({ render() {}, unmount }) }, { createElement() {} }, { ClientRoot() {}, dispose: cleanup })
  const closing = dispose(); expect(dispose()).toBe(closing)
  await Promise.resolve(); expect(cleanup).toHaveBeenCalledTimes(1); expect(unmount).not.toHaveBeenCalled()
  drafts.finish(); await Promise.resolve(); expect(unmount).not.toHaveBeenCalled()
  terminals.finish(); await closing; expect(unmount).toHaveBeenCalledTimes(1)
  expect(dispose()).toBe(closing)
})

test('native close acknowledges only after shared cleanup and sends the one fixed IPC message once', async () => {
  const { installStandaloneLifecycle } = await bootstrap()
  const pending = deferred(), mounted = vi.fn(() => pending.promise)
  const target = Object.assign(new EventTarget(), { ipc: { postMessage: vi.fn() } })
  const lifecycle = installStandaloneLifecycle(mounted, target)
  target.dispatchEvent(new Event('lofibot-close-request'))
  const closing = lifecycle.requestClose(); expect(lifecycle.requestClose()).toBe(closing)
  target.dispatchEvent(new Event('lofibot-close-request')); target.dispatchEvent(new Event('pagehide'))
  await Promise.resolve(); expect(mounted).toHaveBeenCalledTimes(1); expect(target.ipc.postMessage).not.toHaveBeenCalled()
  pending.finish(); await closing
  expect(target.ipc.postMessage.mock.calls).toEqual([['lofibot-view-closed']])
})

test('failed cleanup still unmounts and acknowledges native close without unhandled rejection', async () => {
  const { mountClient } = await client(); const { installStandaloneLifecycle } = await bootstrap()
  const unmount = vi.fn()
  const dispose = mountClient({}, { createRoot: () => ({ render() {}, unmount }) }, { createElement() {} }, { ClientRoot() {}, dispose: () => Promise.reject(Error('cleanup failed')) })
  const target = Object.assign(new EventTarget(), { ipc: { postMessage: vi.fn() } })
  const lifecycle = installStandaloneLifecycle(dispose, target)
  target.dispatchEvent(new Event('lofibot-close-request'))
  await expect(lifecycle.requestClose()).resolves.toBeUndefined()
  expect(unmount).toHaveBeenCalledTimes(1); expect(target.ipc.postMessage.mock.calls).toEqual([['lofibot-view-closed']])
})

test('ordinary pagehide catches rejected cleanup and never announces native readiness', async () => {
  const { installStandaloneLifecycle } = await bootstrap()
  const mounted = vi.fn(() => Promise.reject(Error('pagehide cleanup failed')))
  const target = Object.assign(new EventTarget(), { ipc: { postMessage: vi.fn() } })
  installStandaloneLifecycle(mounted, target)
  target.dispatchEvent(new Event('pagehide')); target.dispatchEvent(new Event('pagehide'))
  await new Promise(resolve => setTimeout(resolve, 0))
  expect(mounted).toHaveBeenCalledTimes(1); expect(target.ipc.postMessage).not.toHaveBeenCalled()
})
