import { existsSync } from 'node:fs'
import { ensureConversationProfiles } from './conversations.ts'
import { ClientBotRegistry } from './registry.ts'
import { ClientState } from './state.ts'
import { createClientRoutes } from './routes.ts'
import { createClientStateRoutes } from './state-routes.ts'
import { createClientExecutors } from './executors.ts'
import { createNativeClient } from './native.ts'
import { createWorkspaceRoutes } from './workspace-routes.ts'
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
  let native: ReturnType<typeof createNativeClient> | undefined
  let workspace: ReturnType<typeof createWorkspaceRoutes> | undefined
  try {
    const moduleDirectory = dirname(fileURLToPath(import.meta.url))
    const directory = assetsDirectory === false ? undefined : assetsDirectory ?? resolve(moduleDirectory, import.meta.url.endsWith('.ts') ? '../../dist/client/assets' : './assets')
    const assets = directory ? loadClientAssets(directory) : undefined
    gateway = await startEmbeddedGateway(home, env)
    const runtimeEnv: NodeJS.ProcessEnv = { ...env, ...(gateway ? { LOFIBOT_GATEWAY_URL: gateway.url, LOFIBOT_GATEWAY_TOKEN: gateway.token } : {}) }
    const selected = model ?? (runtimeEnv.LOFIBOT_ALLOW_MOCK_FIXTURE === '1' ? createModelFromEnv(runtimeEnv) : requireLiveModelFromEnv(runtimeEnv))
    runtime = Runtime.create({ home, env: runtimeEnv, model: selected, jobDelayMs: 20, watchdogIntervalMs: 60_000 })
    // Resident memory is profile-wide; do not select one foreground thread and
    // accidentally starve the other host's conversations during recovery.
    runtime.start({ inbox: true, routines: true, proactive: true, connectors: true, assessPending: selected.name !== 'MockModel' })
    const token = randomBytes(32).toString('hex')
    const state = new ClientState(runtime.store)
    let execution!: ReturnType<typeof createClientExecutors>
    const registry = new ClientBotRegistry(runtime.store, () => execution?.inventory() ?? [])
    execution = createClientExecutors({ runtime, registry, home, env: runtimeEnv })
    registry.interruptRunningTurns()
    ensureConversationProfiles(runtime.store)
    const builtWorker = [resolve(moduleDirectory, '../../desktop/target/debug/lofibot-desktop'), resolve(moduleDirectory, '../../../../MacOS/lofibot-desktop')].find(candidate => existsSync(candidate))
    native = createNativeClient({ store: runtime.store, executable: runtimeEnv.LOFIBOT_NATIVE_WORKER_BIN ?? builtWorker })
    workspace = createWorkspaceRoutes({ state, native })
    const stateRoutes = createClientStateRoutes(state)
    const botRoutes = createClientRoutes({ registry, ...execution })
    let stop: () => Promise<void> = async () => {}
    server = await startClientServer({ service: createClientService({ runtime, home }), token, assets, onShutdown: () => stop(),
      handleRequest: async request => await stateRoutes(request) ?? await workspace!(request) ?? await botRoutes(request) })
    const connection: ClientConnection = { version: 1, address: server.address, token }
    publish(connection)
    let closing: Promise<void> | undefined
    stop = () => closing ??= (async () => {
      try {
        await server!.close()
        workspace?.close()
        await native?.close()
        try { await runtime!.finish() } finally { await gateway?.close() }
      } finally { await lease.close() }
    })()
    return { connection, close: stop }
  } catch (error) {
    failed(error)
    try {
      await server?.close()
      workspace?.close()
      await native?.close()
      try { await runtime?.finish() } finally { await gateway?.close() }
    } finally { await lease.close() }
    throw error
  }
}
