import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadClientAssets } from './assets.ts'
import { randomBytes } from 'node:crypto'
import { Runtime } from '../runtime.ts'
import { createModelFromEnv, requireLiveModelFromEnv, type Model } from '../harness/model.ts'
import { startEmbeddedGateway } from '../gateway/embedded.ts'
import { claimClientProfile, type ClientConnection } from './discovery.ts'
import { createClientService } from './service.ts'
import { startClientServer } from './server.ts'

/** One resident Runtime owns work and memory across both UI hosts. */
export async function startClientBackend({ home, model, env = process.env, assetsDirectory }: { home: string; model?: Model; env?: NodeJS.ProcessEnv; assetsDirectory?: string | false }): Promise<{ connection: ClientConnection; close(): Promise<void> }> {
  let publish!: (value: ClientConnection) => void
  let failed!: (error: unknown) => void
  const ready = new Promise<ClientConnection>((resolve, reject) => { publish = resolve; failed = reject })
  void ready.catch(() => {})
  // Acquire OS ownership before loading a provider, opening SQLite or recovery.
  const lease = await claimClientProfile(home, () => ready)
  let gateway: Awaited<ReturnType<typeof startEmbeddedGateway>>
  let runtime: Runtime | undefined
  let server: Awaited<ReturnType<typeof startClientServer>> | undefined
  try {
    gateway = await startEmbeddedGateway(home, env)
    const runtimeEnv: NodeJS.ProcessEnv = { ...env, ...(gateway ? { LOFIBOT_GATEWAY_URL: gateway.url, LOFIBOT_GATEWAY_TOKEN: gateway.token } : {}) }
    const selected = model ?? (runtimeEnv.LOFIBOT_ALLOW_MOCK_FIXTURE === '1' ? createModelFromEnv(runtimeEnv) : requireLiveModelFromEnv(runtimeEnv))
    runtime = Runtime.create({ home, env: runtimeEnv, model: selected, jobDelayMs: 20, watchdogIntervalMs: 60_000 })
    // Resident memory is profile-wide; do not select one foreground thread and
    // accidentally starve the other host's conversations during recovery.
    runtime.start({ inbox: true, routines: true, proactive: true, connectors: true, assessPending: selected.name !== 'MockModel' })
    const token = randomBytes(32).toString('hex')
    const directory = assetsDirectory === false ? undefined : assetsDirectory ?? resolve(dirname(fileURLToPath(import.meta.url)), import.meta.url.endsWith('.ts') ? '../../dist/client/assets' : './assets')
    const assets = directory ? loadClientAssets(directory) : undefined
    let stop: () => Promise<void> = async () => {}
    server = await startClientServer({ service: createClientService({ runtime, home }), token, assets, onShutdown: () => stop() })
    const connection: ClientConnection = { version: 1, address: server.address, token }
    publish(connection)
    let closing: Promise<void> | undefined
    stop = () => closing ??= (async () => {
      try {
        await server!.close()
        try { await runtime!.finish() } finally { await gateway?.close() }
      } finally { await lease.close() }
    })()
    return { connection, close: stop }
  } catch (error) {
    failed(error)
    try {
      await server?.close()
      try { await runtime?.finish() } finally { await gateway?.close() }
    } finally { await lease.close() }
    throw error
  }
}
