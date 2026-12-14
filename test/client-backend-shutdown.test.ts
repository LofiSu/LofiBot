import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test, vi } from 'vitest'
import type { Runtime } from '../src/runtime.ts'
import { MockModel } from '../src/harness/model.ts'
import { startClientBackend } from '../src/client/backend.ts'
import { claimClientProfile } from '../src/client/discovery.ts'

const injected = vi.hoisted(() => ({ runtime: undefined as Runtime | undefined, failure: new Error('Channel drain failed') }))
vi.mock('../src/client/channels.ts', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/client/channels.ts')>()
  return { ...actual, startClientChannels: async (runtime: Runtime) => {
    injected.runtime = runtime
    return { async close() { throw injected.failure } }
  } }
})

test('failed channel shutdown reports failure while releasing the resident Runtime and profile ownership', async () => {
  const home = mkdtempSync(join(tmpdir(), 'backend-shutdown-'))
  let backend: Awaited<ReturnType<typeof startClientBackend>> | undefined
  let replacement: Awaited<ReturnType<typeof claimClientProfile>> | undefined
  try {
    backend = await startClientBackend({ home, model: new MockModel(), env: {}, assetsDirectory: false })
    const runtime = injected.runtime!
    expect(runtime.store.isOpen).toBe(true)
    const residentTimer = Reflect.get(runtime.daemon, 'timer') as NodeJS.Timeout
    expect(residentTimer).toBeDefined()
    await expect(claimClientProfile(home, async () => backend!.connection)).rejects.toMatchObject({ code: 'EADDRINUSE' })

    // Observe both public outcomes before shutdown starts, as the CLI does.
    const results = await Promise.allSettled([backend.closed, backend.close()])
    expect(runtime.store.isOpen).toBe(false)
    expect(Reflect.get(runtime.daemon, 'timer')).toBeUndefined()
    expect(Reflect.get(residentTimer, '_destroyed')).toBe(true)
    expect(results).toEqual([{ status: 'rejected', reason: injected.failure }, { status: 'rejected', reason: injected.failure }])
    await expect(fetch(backend.connection.address + '/api/bots')).rejects.toThrow()

    replacement = await claimClientProfile(home, async () => backend!.connection)
    expect(runtime.store.isOpen).toBe(false)
    await expect(backend.close()).rejects.toBe(injected.failure)
  } finally {
    await replacement?.close()
    await backend?.close().catch(() => {})
    // Keep a regression failure from leaving the test process resident.
    if (injected.runtime?.store.isOpen) await injected.runtime.finish().catch(() => {})
    injected.runtime = undefined
    rmSync(home, { recursive: true, force: true })
  }
})
