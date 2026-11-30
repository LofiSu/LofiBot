import { randomBytes } from 'node:crypto'
import { Runtime } from '../runtime.ts'
import { createModelFromEnv, requireLiveModelFromEnv, type Model } from '../harness/model.ts'
import { startEmbeddedGateway } from '../gateway/embedded.ts'
import { claimClientProfile, type ClientConnection } from './discovery.ts'
import { createClientService } from './service.ts'
import { startClientServer } from './server.ts'

/** One resident Runtime owns work and memory across both UI hosts. */
export async function startClientBackend({ home, model, env = process.env }: { home: string; model?: Model; env?: NodeJS.ProcessEnv }): Promise<{ connection: ClientConnection; close(): Promise<void> }> {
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
    const runtimeEnv = { ...env, ...(gateway ? { LOFIBOT_GATEWAY_URL: gateway.url, LOFIBOT_GATEWAY_TOKEN: gateway.token } : {}) }
    const selected = model ?? (runtimeEnv.LOFIBOT_ALLOW_MOCK_FIXTURE === '1' ? createModelFromEnv(runtimeEnv) : requireLiveModelFromEnv(runtimeEnv))
    runtime = Runtime.create({ home, env: runtimeEnv, model: selected, jobDelayMs: 20, watchdogIntervalMs: 60_000 })
    // Resident memory is profile-wide; do not select one foreground thread and
    // accidentally starve the other host's conversations during recovery.
    runtime.start({ inbox: true, routines: true, proactive: true, connectors: true, assessPending: selected.name !== 'MockModel' })
    const token = randomBytes(32).toString('hex')
    server = await startClientServer({ service: createClientService({ runtime, home }), token })
    const connection: ClientConnection = { version: 1, address: server.address, token }
    publish(connection)
    let closing: Promise<void> | undefined
    return { connection, close: () => closing ??= (async () => {
      try {
        await server!.close()
        try { await runtime!.finish() } finally { await gateway?.close() }
      } finally { await lease.close() }
    })() }
  } catch (error) {
    failed(error)
    try {
      await server?.close()
      try { await runtime?.finish() } finally { await gateway?.close() }
    } finally { await lease.close() }
    throw error
  }
}
