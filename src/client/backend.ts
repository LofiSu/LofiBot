import { createLocalBugFixProfile } from '../env/native-workflow-config.ts'
import { prepareClientChannels, startClientChannels } from './channels.ts'
import { createClientHistoryRoutes } from './history.ts'
import { createRemoteRoutes } from './remote.ts'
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
import { ProviderKeyStore } from './integrations.ts'
import { createIntegrationRoutes } from './integration-routes.ts'
import { FileVault } from '../env/vault.ts'
import { fillVaultPath } from '../env/fill-vault.ts'

/** One resident Runtime owns work and memory across both UI hosts. */
export async function startClientBackend({ home, model, env = process.env, assetsDirectory }: { home: string; model?: Model; env?: NodeJS.ProcessEnv; assetsDirectory?: string | false }): Promise<{ connection: ClientConnection; close(): Promise<void>; closed: Promise<void> }> {
  const prepared = prepareClientChannels(home, process.argv, env)
  let signalClosed!: () => void
  let rejectClosed!: (error: unknown) => void
  const closed = new Promise<void>((resolve, reject) => { signalClosed = resolve; rejectClosed = reject })
  void closed.catch(() => {})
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
  let service: ReturnType<typeof createClientService> | undefined
  let execution: ReturnType<typeof createClientExecutors> | undefined
  let channels: Awaited<ReturnType<typeof startClientChannels>> | undefined
  let workspace: ReturnType<typeof createWorkspaceRoutes> | undefined
  try {
    const moduleDirectory = dirname(fileURLToPath(import.meta.url))
    const directory = assetsDirectory === false ? undefined : assetsDirectory ?? resolve(moduleDirectory, import.meta.url.endsWith('.ts') ? '../../dist/client/assets' : './assets')
    const assets = directory ? loadClientAssets(directory) : undefined
    gateway = await startEmbeddedGateway(home, env)
    const runtimeEnv: NodeJS.ProcessEnv = { ...env, ...(gateway ? { LOFIBOT_GATEWAY_URL: gateway.url, LOFIBOT_GATEWAY_TOKEN: gateway.token } : {}) }
    const selected = model ?? (runtimeEnv.LOFIBOT_ALLOW_MOCK_FIXTURE === '1' ? createModelFromEnv(runtimeEnv) : requireLiveModelFromEnv(runtimeEnv))
    runtime = Runtime.create({ home, nativeBugFix: createLocalBugFixProfile(home), env: runtimeEnv, model: selected, jobDelayMs: 20, watchdogIntervalMs: 60_000 })
    // Resident memory is profile-wide; do not select one foreground thread and
    // accidentally starve the other host's conversations during recovery.
    runtime.start({ inbox: true, routines: true, proactive: true, connectors: true, assessPending: selected.name !== 'MockModel' })
    const token = randomBytes(32).toString('hex')
    const state = new ClientState(runtime.store)
    const registry = new ClientBotRegistry(runtime.store, () => execution?.inventory() ?? [])
    const providerKeys = new ProviderKeyStore(new FileVault(fillVaultPath(home, runtimeEnv)))
    const integrationRoutes = createIntegrationRoutes(providerKeys, loadConfiguredHarnesses(runtimeEnv))
    registry.interruptRunningTurns()
    ensureConversationProfiles(runtime.store)
    const builtWorker = [resolve(moduleDirectory, '../../native-client/target/debug/lofibot-native-worker'), resolve(moduleDirectory, '../../../../MacOS/lofibot-native-worker')].find(candidate => existsSync(candidate))
    native = createNativeClient({ store: runtime.store, executable: runtimeEnv.LOFIBOT_NATIVE_WORKER_BIN ?? builtWorker })
    service = createClientService({ runtime, home, workspaceRootForConversation: async conversationId => {
      const project = state.projectForConversation(conversationId)
      if (!project) return undefined
      if (project.enabled !== true || project.validation !== 'validated') throw new Error('Conversation project requires validation.')
      const canonical = await native!.validateRoot(project.root)
      if (canonical !== project.root) throw new Error('Conversation project root changed.')
      return canonical
    } })
    execution = createClientExecutors({ runtime, registry, home, env: runtimeEnv, service })
    void execution.ready.catch(error => runtime!.log.info('Remote inventory unavailable: ' + String(error)))
    channels = await startClientChannels(runtime, prepared)
    const historyRoutes = createClientHistoryRoutes({ store: runtime.store, registry })
    const botRoutes = createClientRoutes({ registry, ...execution })
    const remoteRoutes = createRemoteRoutes({ store: runtime.store, registry, executors: execution, controller: botRoutes })
    workspace = createWorkspaceRoutes({ state, native, registry, store: runtime.store })
    const stateRoutes = createClientStateRoutes(state)
    let stop: () => Promise<void> = async () => {}
    server = await startClientServer({ service, token, assets, onShutdown: () => stop(),
      handleRequest: async request => await stateRoutes(request) ?? await workspace!(request) ?? await integrationRoutes(request) ?? historyRoutes(request) ?? await remoteRoutes(request) ?? await botRoutes(request) })
    const connection: ClientConnection = { version: 1, address: server.address, token }
    runtime.log.info(`lofibot serve ready home=${home} pid=${process.pid} model=${runtime.model.name}`)
    publish(connection)
    let closing: Promise<void> | undefined
    stop = () => closing ??= cleanup().then(signalClosed, error => { rejectClosed(error); throw error })
    return { connection, close: stop, closed }
  } catch (error) {
    failed(error)
    try { await cleanup() } catch { /* Preserve the startup failure after draining every resource. */ }
    rejectClosed(error)
    throw error
  }

  async function cleanup(): Promise<void> {
    let firstError: unknown
    let failed = false
    const attempt = async (operation: () => unknown) => {
      try { await operation() } catch (error) { if (!failed) { failed = true; firstError = error } }
    }
    // A broken channel or transport must never skip Runtime/SQLite shutdown.
    await attempt(() => server?.close())
    await attempt(() => channels?.close())
    await attempt(() => execution?.close())
    await attempt(() => service?.close?.())
    await attempt(() => workspace?.close())
    await attempt(() => native?.close())
    await attempt(() => runtime?.finish())
    await attempt(() => gateway?.close())
    await attempt(() => lease.close())
    if (failed) throw firstError
  }
}

function loadConfiguredHarnesses(env: NodeJS.ProcessEnv): string[] {
  try {
    const raw = env.LOFIBOT_LOCAL_AGENTS
    if (!raw) return []
    const value = JSON.parse(raw) as { agents?: Array<{ id?: unknown }> } | Array<{ id?: unknown }>
    const list = Array.isArray(value) ? value : value.agents ?? []
    return list.flatMap(item => typeof item.id === 'string' ? [item.id] : [])
  } catch { return [] }
}
