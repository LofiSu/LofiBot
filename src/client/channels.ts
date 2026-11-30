import { FeishuClient } from '../channels/feishu.ts'
import { ChatDbImessageApi } from '../channels/imessage.ts'
import { createGithubWebhookOutboxAdapter, resolveGithubWebhookConfig, startGithubWebhook, type GithubWebhookConfig } from '../channels/github-webhook.ts'
import { Outbox, type OutboundAdapter } from '../channels/outbox-adapter.ts'
import { preflightToolPermissions } from '../harness/tool-permissions.ts'
import { resolveServeChannelConfigs, startServeChannels, type ImessageApiHandle, type ServeChannelConfigs, type StartedServeChannels } from '../cli/channels.ts'
import type { Runtime } from '../runtime.ts'

export interface PreparedClientChannels {
  readonly home: string
  readonly restricted: boolean
  readonly channels: ServeChannelConfigs
  readonly github?: GithubWebhookConfig
}

/** Configuration only. Call before creating the profile lease/Runtime. Existing
 * policy inspection uses the same read-only preflight as the former serve CLI;
 * no channel cursor, outbox, chat.db, model or network is opened here. */
export function prepareClientChannels(home: string, argv = process.argv, env = process.env): PreparedClientChannels {
  const restricted = preflightToolPermissions(home, env)
  if (restricted && env.LOFIBOT_GITHUB_WEBHOOK_PORT?.trim()) throw new Error('restricted tool permissions do not support resident channel delivery')
  const channels = resolveServeChannelConfigs(argv, env, restricted)
  const github = resolveGithubWebhookConfig(env)
  return { home, restricted, channels, ...(github ? { github } : {}) }
}

/** Attach every configured inbound/outbound channel to the caller's Runtime.
 * The backend owner alone starts/finishes Runtime and handles process signals. */
export async function startClientChannels(runtime: Runtime, prepared: PreparedClientChannels): Promise<{ close(): Promise<void> }> {
  const { channels: configs, github: githubConfig } = prepared
  if (runtime.home !== prepared.home) throw new Error('Channel profile must match the shared Runtime')
  if ((prepared.restricted || runtime.restrictedToolPermissions) && (configs.imessage || configs.feishu || githubConfig)) throw new Error('restricted tool permissions do not support resident channel delivery')

  let channels: StartedServeChannels | undefined
  let github: ReturnType<typeof startGithubWebhook> | undefined
  let githubOutbox: Outbox | undefined
  let closeImessage: (() => void) | undefined
  let closing: Promise<void> | undefined
  const close = (): Promise<void> => closing ??= (async () => {
    let failed = false
    let firstError: unknown
    const remember = (error: unknown): void => { if (!failed) { failed = true; firstError = error } }
    const attempt = async (operation: () => unknown): Promise<void> => { try { await operation() } catch (error) { remember(error) } }
    // Stop admission/ticks synchronously before awaiting any slow drain.
    try { channels?.abort() } catch (error) { remember(error) }
    try { githubOutbox?.stop() } catch (error) { remember(error) }
    await Promise.all([
      attempt(() => github?.close()),
      attempt(() => githubOutbox?.flush()),
      (async () => {
        await attempt(() => channels?.wait())
        await attempt(() => channels?.close())
      })(),
    ])
    // startServeChannels may throw after constructing chat.db's API but before
    // returning its lifecycle handle (for example a later adapter constructor).
    await attempt(() => closeImessage?.())
    if (failed) throw firstError
  })()

  try {
    let githubAdapter: OutboundAdapter | undefined
    if (githubConfig) githubAdapter = await createGithubWebhookOutboxAdapter(githubConfig)
    if (!runtime.store.isOpen) throw new Error('The shared Runtime closed during channel startup')
    if (runtime.model.name === 'MockModel') runtime.log.info('[serve] MockModel: deferred assessments left queued until a live-model start')
    if (configs.imessage?.allowAny) runtime.log.info(
      '[imessage] WARNING: --allow-any is active; any sender in a 1:1 chat can trigger work. '
      + 'Prefer --handle or LOFIBOT_ACTOR_ALLOWLIST unless this is intentional.',
    )
    if (configs.imessage?.allowGroups) runtime.log.info(
      '[imessage] WARNING: --allow-groups is active; group messages are ingested, '
      + 'but they are never marked direct and still pass normal admission.',
    )
    channels = startServeChannels({
      runtime, ...configs,
      createImessageApi: dbPath => {
        const api = new ChatDbImessageApi(dbPath)
        let closed = false
        closeImessage = () => { if (!closed) { closed = true; api.close() } }
        const handle: ImessageApiHandle = {
          maxRowId: () => api.maxRowId(),
          pull: (cursor, options) => api.pull(cursor, options),
          send: (target, text) => api.send(target, text),
          close: closeImessage,
        }
        return handle
      },
      createFeishuClient: config => new FeishuClient(config),
    })
    if (githubConfig && githubAdapter) {
      github = startGithubWebhook(githubConfig, (trigger, namespace) => runtime.acceptInboxTrigger(trigger, namespace))
      const port = await github.ready
      githubOutbox = new Outbox(runtime.store, [githubAdapter], {
        channels: ['github'], log: line => runtime.log.info(line),
      })
      githubOutbox.start()
      runtime.log.info(`[github] Webhook listening on 127.0.0.1:${port}`)
    }
    return { close }
  } catch (error) {
    // Every opened resource drains even when a later stage rejects. Cleanup
    // failures must not replace the original startup failure.
    await close().catch(() => undefined)
    throw error
  }
}
