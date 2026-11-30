import { projectClientTurn } from './history.ts'
import { ClientBotRegistry, memberTurnId, type BotProfile, type BotProfileInput, type BotTurn, type RegistryDevice } from './registry.ts'

export interface ClientCancelOutcome { cancelledBeforeAdmission: boolean; uncertainEffects: boolean; alreadyFinished: boolean }
export type ClientTurnExecutor = (bot: BotProfile, prompt: string, history: Array<{ prompt: string; reply?: string | null; status: string }>, signal: AbortSignal, context?: { turnId: string; onCancelOutcome?: (outcome: ClientCancelOutcome) => void }) => Promise<string>
export class ClientRefreshError extends Error { constructor(readonly status: 404 | 409 | 429 | 503, readonly code: string, message: string) { super(message) } }
export interface ClientRouteOptions {
  registry: ClientBotRegistry
  runTurn?: ClientTurnExecutor
  /** Configured executors only: device ID -> engine ID -> executor. No fallback. */
  adapters?: Record<string, Record<string, ClientTurnExecutor>>
  /** The backend must pass the same authoritative inventory to its registry. */
  inventory?: Array<RegistryDevice & { label?: string }> | (() => Array<RegistryDevice & { label?: string }>)
  probeHost?: (alias: string) => Promise<boolean>
  refreshTurn?: (botId: string, turnId: string) => Promise<BotTurn>
  maxConcurrentTurns?: number
}
class RouteError extends Error {
  constructor(readonly status: number, message: string) { super(message) }
}
const validId = (value: unknown): value is string => typeof value === 'string' && /^(?:[A-Za-z0-9][A-Za-z0-9._-]{0,127}|legacy:[a-f0-9]{64})$/.test(value)
const validRequestId = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9-]{1,80}$/.test(value)
function schema(input: Record<string, unknown>, fields: string[]): void {
  if (Object.keys(input).some(key => !fields.includes(key))) throw new RouteError(400, 'Unknown request field.')
}
function boundedText(value: unknown, limit: number, label: string): string {
  if (typeof value !== 'string' || !value.trim() || value.length > limit) throw new RouteError(400, 'Invalid ' + label + '.')
  return value.trim()
}
function turnInput(input: Record<string, unknown>): { id: string; prompt: string } {
  schema(input, ['id', 'prompt'])
  if (!validRequestId(input.id)) throw new RouteError(400, 'Invalid request ID.')
  return { id: input.id, prompt: boundedText(input.prompt, 6000, 'message') }
}
function profileInput(input: Record<string, unknown>, partial = false): Partial<BotProfileInput> {
  schema(input, ['name', 'purpose', 'device', 'engine', 'avatar', 'avatarBody', 'toolScope'])
  const result: Partial<BotProfileInput> = {}
  for (const [key, limit] of [['name', 80], ['purpose', 1000], ['device', 128], ['engine', 80]] as const) {
    if (!partial || input[key] !== undefined) result[key] = boundedText(input[key], limit, key)
  }
  if (result.device !== undefined && !validId(result.device)) throw new RouteError(400, 'Invalid device ID.')
  if (result.engine !== undefined && !/^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(result.engine)) throw new RouteError(400, 'Invalid engine ID.')
  if (input.avatar !== undefined) {
    if (typeof input.avatar !== 'string') throw new RouteError(400, 'Invalid avatar.')
    result.avatar = input.avatar
  }
  if (input.avatarBody !== undefined) {
    if (input.avatarBody !== null && typeof input.avatarBody !== 'string') throw new RouteError(400, 'Invalid avatar body.')
    result.avatarBody = input.avatarBody
  }
  if (input.toolScope !== undefined) {
    if (!['default', 'conversation'].includes(String(input.toolScope)) || typeof input.toolScope !== 'string' || (!partial && input.toolScope !== 'default')) throw new RouteError(400, 'Change tool scope explicitly on the profile.')
    result.toolScope = input.toolScope
  }
  return result
}
async function readInput(request: Request): Promise<Record<string, unknown>> {
  if (request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') throw new RouteError(415, 'Expected JSON.')
  if (Number(request.headers.get('content-length')) > 65536) throw new RouteError(413, 'Request too large.')
  const reader = request.body?.getReader()
  if (!reader) throw new RouteError(400, 'Expected JSON.')
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > 65536) { void reader.cancel().catch(() => {}); throw new RouteError(413, 'Request too large.') }
      chunks.push(value)
    }
    const value: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new RouteError(400, 'Expected a JSON object.')
    return value as Record<string, unknown>
  } catch (error) {
    if (error instanceof RouteError) throw error
    throw new RouteError(400, 'Invalid JSON.')
  } finally { reader.releaseLock() }
}

/** Authenticated workbench controller. The parent owns bearer/Host/Origin checks,
 * singleton recovery, Runtime lifecycle and local-agents.json inventory resolution.
 * This module never opens a Store, reads credentials, spawns processes or retries an
 * executor. A repeated turn ID returns its durable receipt, including after restart.
 * POST waits for a terminal result to preserve the current UI contract; GET can
 * observe running state meanwhile. Disconnecting does not revoke an admitted turn.
 */
export function createClientRoutes({ registry, runTurn, adapters = {}, inventory = [], probeHost, refreshTurn, maxConcurrentTurns = 16 }: ClientRouteOptions): (request: Request) => Promise<Response | undefined> {
  if (!Number.isSafeInteger(maxConcurrentTurns) || maxConcurrentTurns < 1 || maxConcurrentTurns > 256) throw new RangeError('Invalid execution admission limit.')
  const active = new Map<string, AbortController>()
  let activeProbes = 0
  const cancelOutcomes = new Map<string, ClientCancelOutcome>()
  const key = (botId: string, turnId: string) => botId + '/' + turnId
  const readInventory = () => typeof inventory === 'function' ? inventory() : inventory
  const botById = (id: string): BotProfile => {
    const bot = registry.getProfile(id)
    if (!bot) throw new RouteError(404, 'Bot not found.')
    return bot
  }
  const resolveExecutor = (bot: BotProfile): ClientTurnExecutor => {
    const device = readInventory().find(device => device.id === bot.device)
    const configured = Object.hasOwn(adapters, bot.device) ? adapters[bot.device] : undefined
    const execute = bot.device === 'local' && bot.engine === 'ds-agent' ? runTurn : configured && Object.hasOwn(configured, bot.engine) ? configured[bot.engine] : undefined
    if (!bot.executionEnabled || bot.validation !== 'validated' || device?.status !== 'ready' || !device.engines.includes(bot.engine) || typeof execute !== 'function') throw new RouteError(503, 'Bot execution unavailable. Validate the configured Agent and device.')
    if (bot.toolScope !== 'default' && (bot.toolScope !== 'conversation' || bot.device !== 'local' || bot.engine !== 'ds-agent' || !device.toolScopes?.includes('conversation'))) throw new RouteError(503, 'Required Bot tool scope unavailable.')
    return execute
  }
  const receipt = (botId: string, id: string, prompt: string) => {
    const existing = registry.findTurn(botId, id)
    if (existing && existing.prompt !== prompt) throw new RouteError(409, 'Turn ID is already in use.')
    return existing
  }
  const executeTurn = async (bot: BotProfile, id: string, prompt: string): Promise<{ body: BotTurn; status: number }> => {
    const existing = receipt(bot.id, id, prompt)
    if (existing) return { body: existing, status: 200 }
    const execute = resolveExecutor(bot)
    if (active.size >= maxConcurrentTurns) throw new RouteError(429, 'Bot execution capacity reached. Retry the same request later.')
    const { started, turn } = registry.beginTurn(bot.id, id, prompt)
    if (!started) return { body: turn, status: 200 }
    const controller = new AbortController()
    active.set(key(bot.id, id), controller)
    try {
      const reply = await execute(bot, turn.prompt, registry.recentCompletedTurns(bot.id), controller.signal, { turnId: id, onCancelOutcome: outcome => { if (active.has(key(bot.id, id))) cancelOutcomes.set(key(bot.id, id), outcome) } })
      if (typeof reply !== 'string' || !reply.trim() || Buffer.byteLength(reply) > 1_048_576) throw new Error('Invalid executor result.')
      const interrupted = controller.signal.aborted && !cancelOutcomes.get(key(bot.id, id))?.alreadyFinished
      registry.finishTurn(bot.id, id, { status: interrupted ? 'interrupted' : 'completed', ...(interrupted ? {} : { reply }) })
    } catch {
      registry.finishTurn(bot.id, id, { status: controller.signal.aborted ? 'interrupted' : 'failed' })
    } finally { active.delete(key(bot.id, id)); cancelOutcomes.delete(key(bot.id, id)) }
    return { body: registry.findTurn(bot.id, id)!, status: 201 }
  }
  const cancelTurn = (botId: string, id: string) => {
    const turn = registry.findTurn(botId, id)
    if (!turn) return { interruptRequested: false, turn: undefined, cancelledBeforeAdmission: true, uncertainEffects: false, alreadyFinished: false }
    const controller = active.get(key(botId, id))
    let outcome: ClientCancelOutcome = { cancelledBeforeAdmission: false, uncertainEffects: false, alreadyFinished: turn.status !== 'running' }
    if (turn.status === 'running') {
      controller?.abort()
      // Executors synchronously publish a durable ingress cancellation ack, or
      // explicitly report uncertainty for already-started external effects.
      outcome = cancelOutcomes.get(key(botId, id)) ?? { cancelledBeforeAdmission: false, uncertainEffects: true, alreadyFinished: false }
      if (!outcome.alreadyFinished) registry.finishTurn(botId, id, { status: 'interrupted' })
    }
    return { interruptRequested: turn.status === 'running' && Boolean(controller), turn: registry.findTurn(botId, id), ...outcome }
  }
  const dispatchSnapshot = (team: ReturnType<ClientBotRegistry['listTeams']>[number]) => registry.listDispatches(team.id).map(entry => ({
    ...entry,
    active: team.botIds.some(botId => active.has(key(botId, memberTurnId(team.id, entry.id, botId)))),
    results: team.botIds.map(botId => { const turn = registry.findTurn(botId, memberTurnId(team.id, entry.id, botId)); return { botId, body: turn ? projectClientTurn(turn) : { status: registry.isDispatchCancelled(team.id, entry.id) ? 'cancelled' : 'not-started' } } }),
  }))
  const json = (data: unknown, status = 200) => Response.json(data, { status, headers: { 'cache-control': 'no-store' } })
  return async request => {
    const url = new URL(request.url)
    if (url.pathname !== '/api/bots' && !url.pathname.startsWith('/api/bots/')) return undefined
    try {
      if (!['GET', 'POST'].includes(request.method)) return json({ error: 'Method not allowed.' }, 405)
      const parts = url.pathname.slice('/api/bots'.length).split('/').slice(1).map(segment => {
        let id: string
        try { id = decodeURIComponent(segment) } catch { throw new RouteError(400, 'Invalid route ID.') }
        if (!validId(id)) throw new RouteError(400, 'Invalid route ID.')
        return id
      })
      // Root has no segments. A trailing slash is not a second endpoint.
      if (url.pathname === '/api/bots') parts.length = 0
      const input = request.method === 'POST' ? await readInput(request) : {}
      const post = () => { if (request.method !== 'POST') throw new RouteError(405, 'Method not allowed.') }
      if (!parts.length) {
        if (request.method === 'POST') return json(registry.create(profileInput(input) as BotProfileInput), 201)
        const devices = readInventory().map(device => ({ id: device.id, label: device.label ?? (device.id === 'local' ? 'Local device' : device.id), status: device.status, engines: [...device.engines], ...(device.toolScopes ? { toolScopes: [...device.toolScopes] } : {}) }))
        const saved = registry.listDevices()
        for (const device of saved) if (!devices.some(entry => entry.id === device.id)) devices.push({ id: device.id, label: device.label, status: 'offline', engines: [] })
        return json({ bots: registry.listWithPreviews(), devices })
      }
      if (parts[0] === 'devices') {
        if (parts.length === 1) {
          if (request.method === 'GET') return json({ devices: registry.listDevices() })
          schema(input, ['label', 'alias'])
          const device = registry.addDevice({ label: boundedText(input.label, 80, 'device label'), alias: boundedText(input.alias, 80, 'device alias') })
          return json({ id: device.id, label: device.label, status: 'offline', engines: [] }, 201)
        }
        if (parts.length === 3 && parts[2] === 'probe') {
          post(); schema(input, [])
          const device = registry.listDevices().find(device => device.id === parts[1])
          if (!device) throw new RouteError(404, 'Host not found.')
          if (!/^[a-z0-9][a-z0-9._-]{0,79}$/i.test(device.alias)) throw new RouteError(400, 'Invalid saved host alias.')
          if (!probeHost) throw new RouteError(503, 'Host probe unavailable.')
          if (activeProbes >= maxConcurrentTurns) throw new RouteError(429, 'Host probe capacity reached. Retry later.')
          activeProbes++
          try { return json({ reachable: await probeHost(device.alias), runtimeReady: readInventory().some(entry => entry.id === device.id && entry.status === 'ready' && entry.engines.length > 0) }) }
          finally { activeProbes-- }
        }
      }
      if (parts[0] === 'offers') {
        if (parts.length === 1) return request.method === 'GET' ? json({ offers: registry.listOffers() }) : json(registry.propose(profileInput(input) as BotProfileInput), 201)
        if (parts.length === 3 && parts[2] === 'decision') {
          post(); schema(input, ['decision', 'note'])
          if (!['accepted', 'declined'].includes(String(input.decision)) || typeof input.decision !== 'string' || (input.note !== undefined && typeof input.note !== 'string')) throw new RouteError(400, 'Invalid offer decision.')
          return json(registry.decideOffer(parts[1], input.decision, input.note as string | undefined))
        }
      }
      if (parts[0] === 'teams') {
        if (parts.length === 1) {
          if (request.method === 'POST') {
            schema(input, ['name', 'botIds'])
            if (!Array.isArray(input.botIds) || input.botIds.some(id => !validId(id))) throw new RouteError(400, 'Invalid team members.')
            return json(registry.createTeam({ name: boundedText(input.name, 80, 'team name'), botIds: input.botIds as string[] }), 201)
          }
          let teams = registry.listTeams().map(team => ({ ...team, preview: undefined as string | undefined }))
          if (url.searchParams.get('preview') === '1') {
            teams = teams.map(team => {
              const latest = registry.listDispatches(team.id)[0]
              if (!latest) return team
              for (const id of [...team.botIds].reverse()) {
                const turn = registry.findTurn(id, memberTurnId(team.id, latest.id, id))
                if (turn?.status === 'completed' && turn.reply) return { ...team, preview: ((registry.getProfile(id)?.name ?? 'Bot') + ': ' + turn.reply).slice(0, 240) }
              }
              return { ...team, preview: latest.prompt.slice(0, 240) }
            })
          }
          return json({ teams })
        }
        if ((parts.length === 3 && parts[2] === 'dispatch') || (parts.length === 5 && parts[2] === 'dispatch' && parts[4] === 'cancel')) {
          const team = registry.listTeams().find(team => team.id === parts[1])
          if (!team) throw new RouteError(404, 'Team not found.')
          if (parts.length === 5) {
            post(); schema(input, [])
            if (!registry.cancelDispatch(team.id, parts[3])) throw new RouteError(404, 'Dispatch not found.')
            const outcomes = team.botIds.map(botId => cancelTurn(botId, memberTurnId(team.id, parts[3], botId)))
            return json({ cancelledPending: true, interruptRequested: outcomes.some(outcome => outcome.interruptRequested), cancelledBeforeAdmission: outcomes.every(outcome => outcome.cancelledBeforeAdmission), uncertainEffects: outcomes.some(outcome => outcome.uncertainEffects), alreadyFinished: outcomes.every(outcome => outcome.alreadyFinished) })
          }
          if (request.method === 'GET') return json({ dispatches: dispatchSnapshot(team) })
          const { id, prompt } = turnInput(input)
          const saved = registry.listDispatches(team.id).find(entry => entry.id === id)
          if (saved && !saved.executable) throw new RouteError(503, 'Imported dispatch is historical. Create a new dispatch.')
          registry.recordDispatch(team.id, id, prompt)
          const results = await Promise.all(team.botIds.map(async botId => {
            const turnId = memberTurnId(team.id, id, botId)
            if (registry.isDispatchCancelled(team.id, id)) { const turn = registry.findTurn(botId, turnId); return { botId, body: turn ? projectClientTurn(turn) : { status: 'cancelled' }, status: 200 } }
            try { const result = await executeTurn(botById(botId), turnId, prompt); return { botId, status: result.status, body: projectClientTurn(result.body) } }
            catch (error) { const status = error instanceof RouteError ? error.status : error instanceof RangeError ? 409 : 500; return { botId, status, body: { error: status === 500 ? 'Unable to dispatch to this Bot.' : error instanceof Error ? error.message : 'Unable to dispatch.' } } }
          }))
          return json({ results })
        }
      }
      if (parts.length >= 2 && !['teams', 'devices', 'offers'].includes(parts[0])) {
        const bot = botById(parts[0])
        if (parts.length === 2 && parts[1] === 'profile') {
          post()
          const update = registry.updateProfile(bot.id, profileInput(input, true))
          if (update === null) throw new RouteError(409, 'Wait for the running turn before changing runtime or permissions.')
          return json(update)
        }
        if (parts.length === 2 && parts[1] === 'avatar') {
          post(); schema(input, ['avatar', 'avatarBody'])
          if ((input.avatar !== undefined && typeof input.avatar !== 'string') || (input.avatarBody !== undefined && input.avatarBody !== null && typeof input.avatarBody !== 'string')) throw new RouteError(400, 'Invalid avatar.')
          return json(registry.setAvatar(bot.id, input.avatar as string | undefined, input.avatarBody as string | null | undefined))
        }
        if (parts.length === 2 && parts[1] === 'trigger') {
          if (request.method === 'GET') return json({ enabled: false, ...registry.readTrigger(bot.id) })
          schema(input, ['enabled', 'prompt'])
          if (typeof input.enabled !== 'boolean' || (input.prompt !== undefined && typeof input.prompt !== 'string')) throw new RouteError(400, 'Invalid trigger configuration.')
          return json(registry.configureTrigger(bot.id, { enabled: input.enabled, prompt: input.prompt as string | undefined }))
        }
        if (parts.length === 2 && parts[1] === 'turns') {
          if (request.method === 'GET') return json({ turns: registry.history(bot.id).map(turn => projectClientTurn(turn)) })
          const { id, prompt } = turnInput(input)
          const result = await executeTurn(bot, id, prompt)
          return json(projectClientTurn(result.body), result.status)
        }
        if (parts.length === 4 && parts[1] === 'turns' && parts[3] === 'refresh') {
          post(); schema(input, [])
          if (!registry.findTurn(bot.id, parts[2])) throw new RouteError(404, 'Turn not found in this Bot.')
          if (!refreshTurn) throw new RouteError(503, 'Remote status refresh unavailable.')
          return json(projectClientTurn(await refreshTurn(bot.id, parts[2])))
        }
        if (parts.length === 4 && parts[1] === 'turns' && parts[3] === 'cancel') {
          post(); schema(input, [])
          const result = cancelTurn(bot.id, parts[2])
          if (!result.turn) throw new RouteError(404, 'Turn not found in this Bot.')
          return json({ ...result, turn: result.turn ? projectClientTurn(result.turn) : undefined })
        }
        if (parts.length === 3 && parts[1] === 'execution' && parts[2] === 'validate') {
          post(); schema(input, [])
          return json(registry.validateExecution(bot.id))
        }
      }
      return json({ error: 'Route not found.' }, 404)
    } catch (error) {
      if (error instanceof ClientRefreshError) return json({ error: error.message, code: error.code }, error.status)
      if (error instanceof RouteError) return json({ error: error.message, ...(error.status === 429 ? { code: 'client_overloaded', retryable: true } : {}) }, error.status)
      if (error instanceof RangeError) {
        const status = /not found/i.test(error.message) ? 404 : /already|duplicate/i.test(error.message) ? 409 : /unavailable|requires validation/i.test(error.message) ? 503 : 400
        return json({ error: error.message }, status)
      }
      return json({ error: 'Workbench request failed.' }, 500)
    }
  }
}
