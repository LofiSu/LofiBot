import { option } from './args.ts'
import { compactSession } from '../context/compaction.ts'
import { resolveContextBudget } from '../context/budget.ts'
import { SessionJournal } from '../harness/session.ts'
import { createHash, randomUUID } from 'node:crypto'
import { MAX_MEMORY_IMAGE_BYTES } from '../memory/image.ts'
import fs from 'node:fs'
import path from 'node:path'
import { githubTrigger } from '../channels/github.ts'
import { resolveBennySlackConfig, startBennySlackListener } from '../channels/benny-slack.ts'
import { BennyReports, type BennyScope } from '../core/workflow-benny-report.ts'
import { classifyBennyReport, redactBennyText } from '../core/workflow-benny-triage.ts'
import { resolveLiveApi } from '../harness/providers.ts'
import { createGithubWebhookOutboxAdapter, resolveGithubWebhookConfig, startGithubWebhook } from '../channels/github-webhook.ts'
import { Outbox } from '../channels/outbox-adapter.ts'
import { cliTrigger } from '../channels/cli.ts'
import { imTrigger } from '../channels/im.ts'
import { formatApprovalCard } from '../core/approval-card.ts'
import { approvalActionId } from '../core/collab.ts'
import { Engine } from '../core/engine.ts'
import { ensureCollaboration } from '../core/collab.ts'
import {
  resolveUnknownOutcomeEffects,
  retryableUnknownEffectIds,
  unknownEffectIds,
} from '../core/external-effects.ts'
import type { Host } from '../core/host.ts'
import { executionView, formatExecution } from '../core/panel.ts'
import { ticketStage } from '../core/stage.ts'
import { createLiveModel, createModelFromEnv, requireLiveModelFromEnv, type Model } from '../harness/model.ts'
import { buildSystemPrompt, describePromptSections, loadPrompts } from '../harness/prompts.ts'
import { parseMcpServers } from '../harness/mcp-config.ts'
import { redactSecrets, secretValues } from '../env/sanitize.ts'
import { rejectLegacyConfig } from '../env/legacy-config.ts'
import { LOCAL_AGENTS_FILE, loadLocalAgents } from '../env/local-agents.ts'
import { SKILLS_DIR, SKILL_FILE, SkillRegistry } from '../env/skills.ts'
import { loadRoutines, ROUTINES_ENV, ROUTINES_FILE } from '../harness/routines.ts'
import { CONNECTORS_FILE, loadConnectorConfig } from '../connectors/config.ts'
import { ConnectorIndex } from '../connectors/index-store.ts'
import { loadConnectorWakeState } from '../connectors/wake.ts'
import { CONNECTOR_KINDS, isGoogleService, type ConnectorKind } from '../connectors/types.ts'
import { aggregateReportOf, describeTopologyOf, type TeamRecord } from '../harness/team.ts'
import { formatMetricsJson, Metrics } from '../metrics/metrics.ts'
import { executionReceipt, formatExecutionReceipt } from '../core/receipt.ts'
import type { A2AEnvelope } from '../channels/a2a.ts'
import { dreamMemory } from '../memory/dream.ts'
import { SessionMemory, supportsSessionMemory } from '../memory/tools.ts'
import type { LongTermMemoryEntry } from '../memory/long-term.ts'
import { Runtime, type RuntimeOptions } from '../runtime.ts'
import { createLocalBugFixProfile } from '../env/native-workflow-config.ts'
import { visibleTickets } from '../speculate/index.ts'
import { threadKey, type JobRow, type Role, type SessionRow, type Ticket, type Trigger } from '../shared/types.ts'
import { readPublishAdmissionsReadOnly, Store, type ReceiptTicket } from '../store/sqlite.ts'
import { healthProbe } from '../watchdog/health.ts'
import { startEmbeddedGateway } from '../gateway/embedded.ts'
import { defaultHome, runDemo } from './demo.ts'
import { runGatewayCommand } from './gateway.ts'
import { runImessageCommand } from './imessage.ts'
import { preflightToolPermissions } from '../harness/tool-permissions.ts'
import { resolveServeChannelConfigs, runChannelsCheck, startServeChannels } from './channels.ts'
import { backupUsage, runBackupCli } from './backup.ts'
import { runUi } from './ui.ts'
import { runDesktopChat } from './desktop-chat.ts'
import { runProfileCommand, runWireCommand } from './wiring.ts'
import { runSetupCommand } from './setup.ts'
import { readPackageVersion } from './version.ts'
import { runEvolutionCommand } from './evolution.ts'
import { parseApprovalActionId } from './approval-args.ts'


/** Positional arguments after `start`, skipping flags (and the value of a value-flag). */
function bare(start: number, valueFlags: readonly string[] = []): string[] {
  const out: string[] = []
  const args = process.argv.slice(start)
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!
    if (arg.startsWith('--')) {
      if (!arg.includes('=') && valueFlags.includes(arg.slice(2))) index += 1
      continue
    }
    out.push(arg)
  }
  return out
}

function meshCapacity(): number {
  const n = Number(process.env.LOFIBOT_MESH_CAPACITY)
  return Number.isSafeInteger(n) && n > 0 ? n : 4
}

function readLocalMemoryImage(filename: string): Buffer {
  const fd = fs.openSync(filename, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | fs.constants.O_NOFOLLOW)
  try {
    const stat = fs.fstatSync(fd)
    if (!stat.isFile() || stat.size === 0 || stat.size > MAX_MEMORY_IMAGE_BYTES) {
      throw new Error('Memory image import requires a regular file up to 128 KiB')
    }
    const bytes = Buffer.alloc(stat.size)
    let offset = 0
    while (offset < bytes.length) {
      const read = fs.readSync(fd, bytes, offset, bytes.length - offset, null)
      if (!read) throw new Error('Memory image changed while reading')
      offset += read
    }
    if (fs.readSync(fd, Buffer.alloc(1), 0, 1, null) !== 0) throw new Error('Memory image changed while reading')
    return bytes
  } finally {
    fs.closeSync(fd)
  }
}

function openInspectStore(home: string): Store {
  return Store.openReadOnly(home)
}

function assertDatabaseExists(home: string): void {
  if (!fs.existsSync(path.join(home, 'lofibot.db'))) {
    throw new Error('local state database does not exist')
  }
}

function resolveTicket(store: Store, raw: string | undefined): Ticket {
  const all = store.listDocs<Ticket>('ticket')
  const live = all.filter(ticket => !ticket.ended)
  const hint = live.length > 0
    ? live.map(ticket => `${ticket.id} (${ticketStage(ticket)})`).join(', ')
    : 'none'
  if (!raw) throw new Error(`ticket id required; live tickets: ${hint}`)
  if (raw === 'latest') {
    const latest = [...live].sort((left, right) => left.createdAt.localeCompare(right.createdAt)).at(-1)
    if (!latest) throw new Error('no live ticket to select')
    return latest
  }
  const exact = all.find(ticket => ticket.id === raw)
  if (exact) return exact
  const matches = all.filter(ticket => ticket.id.startsWith(raw))
  if (matches.length === 1) return matches[0]!
  if (matches.length > 1) {
    throw new Error(`ambiguous ticket ${raw}; matches: ${matches.map(ticket => ticket.id).join(', ')}`)
  }
  throw new Error(`unknown ticket ${raw}; live tickets: ${hint}`)
}

function inspectTicket(home: string, ticketRef: string | undefined): { resolved: Ticket; native: boolean } {
  const store = openInspectStore(home)
  try {
    const resolved = resolveTicket(store, ticketRef)
    return { resolved, native: Boolean(store.workflows.ticketProgress(resolved.id)) }
  } finally {
    store.close()
  }
}

/**
 * Offline engine for pause/intervene/collab. These commands only touch SQLite,
 * so they never construct a model (and never fall back to MockModel).
 */
function withEngine<T>(
  work: (engine: Engine, store: Store) => T,
  opts: { verbose?: boolean } = {},
): T {
  const home = defaultHome()
  assertDatabaseExists(home)
  const store = new Store(home)
  const metrics = new Metrics(home)
  const host: Host = {
    repo: store,
    now: () => new Date().toISOString(),
    metrics,
    log: line => {
      if (opts.verbose) console.error(line)
    },
    scope: { admit: () => ({ listened: true, reason: 'cli' }) },
  }
  const engine = new Engine(host)
  try {
    return work(engine, store)
  } finally {
    store.close()
  }
}

/**
 * The same secret list the runtime redacts with: secret-named environment
 * values plus the env blocks of configured MCP servers. Prompt files are owner
 * text, so inspection output must not leak a credential the owner pasted in.
 */
function promptRedactor(env: NodeJS.ProcessEnv): (text: string) => string {
  let mcpEnvs: NodeJS.ProcessEnv[] = []
  const raw = env.LOFIBOT_MCP_SERVERS?.trim()
  if (raw) {
    try {
      mcpEnvs = parseMcpServers(JSON.parse(raw)).map(config => config.env)
    } catch {
      mcpEnvs = []
    }
  }
  const secrets = [...new Set([
    ...secretValues(env),
    ...mcpEnvs.flatMap(values => secretValues(values)),
  ])].sort((a, b) => b.length - a.length)
  return text => redactSecrets(text, secrets)
}

function help(): void {
  console.log(`LofiBot — local agent with proactive task execution

  pnpm lofibot --version   print the package version (also -V, version)
  pnpm demo                 real GitHub issues/comments + live model (acceptance)
  pnpm demo -- --only watchdog
  pnpm demo:local           in-memory fixture baseline (not channel acceptance)
  pnpm demo:feishu          real Feishu message API smoke (needs app creds)
  pnpm lofibot init
  pnpm lofibot tasks
  pnpm lofibot panel            # Panel · Execution (tickets, mandate, executor, outbox)
  pnpm lofibot workflow bug-fix <project> <task> # start the owner-configured native repair
  pnpm lofibot receipt <ticketId> [--json] # read-only execution evidence from local state
  pnpm lofibot retry <ticketId> # new Assignment on the same Ticket
  pnpm lofibot status
  pnpm lofibot health
  pnpm lofibot always-on <pause|resume>
  pnpm lofibot benny triage <reportId> # classify an authorized Slack report
  pnpm lofibot serve [--imessage] [--feishu] [--handle <id>] [--chat <id>]
                            [--allow-any] [--allow-groups] [--interval <ms>]
                            [--since <epoch-ms>] [--once]
                            # daemon timer over persisted state; optional inbound iMessage
                            # and/or Feishu poll loop; the two loops share one Runtime but
                            # keep independent cursors, outboxes, and abort controllers
  pnpm lofibot channels check [--imessage] [--feishu] [--network] [--check-chat]
                            # offline preflight: no model, no SQLite, no message send;
                            # --network checks token only; --check-chat implies it and reads chat metadata + one history item;
                            # send capability remains unverified
  pnpm lofibot chat "fix the login timeout"
  pnpm lofibot gateway [--port 4319] [--host 127.0.0.1]  # local OpenAI-compatible model gateway
  pnpm lofibot setup [--write] [--url http://host:port/v1]  # discover local LLMs, write gateway.config.json
  pnpm lofibot ui [--host 127.0.0.1] [--port <n>] [--token <token>]
                            # read-only loopback dashboard over existing state; does not
                            # create state; requires LOFIBOT_UI_TOKEN or --token (16+ chars)
  pnpm lofibot backup --out <file.db>  # WAL-safe snapshot of the SQLite store
  pnpm lofibot restore <file.db> [--force]
                            # replace the store from a snapshot; --force is required
                            # when a store already exists (the old one is kept aside)
  pnpm lofibot imessage [--handle <id>] [--allow-any] [--allow-groups] [--once] [--interval 2000]
                            # two-way iMessage channel; sender admission is default-deny
  pnpm lofibot wire <file> --set KEY=VALUE [--env]  # merge gateway settings into an agent config
  pnpm lofibot profile list|save <name>|use <name>|rm <name>  # gateway config profiles
  pnpm lofibot emit im --thread bug-login --text "login still 500"
  pnpm lofibot emit github --pr 42 --text "CI failed on auth test"
  pnpm lofibot metrics
  pnpm lofibot memory [--session <id>] [--limit 10]   # current memory scopes and index
  pnpm lofibot memory archive [--limit 10]  # old Ticket and Decision snapshots
  pnpm lofibot compact --session <id> [--focus <text>]  # compact an idle session
  pnpm lofibot memory dream --session <id> [--draft] [--focus <text>]  # consolidate or prepare a reviewable draft
  pnpm lofibot memory import-image --session <id> --file <local-file> --path <memory-path>
  pnpm lofibot memory drafts --session <id>  # list Dreaming drafts
  pnpm lofibot memory draft --session <id> --id <draft-id> [--action <show|accept|discard|restore>]
  pnpm lofibot a2a [--limit 10]      # persisted A2A envelopes
  pnpm lofibot prompt [--role router|worker|watchdog] [--layers] [--json]
                            # the layered system prompt and where each layer comes from
  pnpm lofibot agents [--json]  # local specialist agents configured for delegation
  pnpm lofibot skills [--json]  # owner-authored playbooks the agent can load
  pnpm lofibot routines [--json]  # owner-defined recurring work and its channel
  pnpm lofibot evolution run|approve|rollback|status  # offline deliver-gate strategy evolution (fixture dataset)
  pnpm lofibot recovery-effects <ticketId> [retry|acknowledge <effectId>] [--json]
                            # inspect or resolve one uncertain external effect on an ended Ticket
  pnpm lofibot publish-outcome <ticketId> [--json]
                            # read-only facts for consumed feature-PR approvals; never retries
  pnpm lofibot connectors [status] [--json]  # Google Workspace connector config and index stats
  pnpm lofibot connectors query "invoice" [--service gmail] [--kind message]
                            [--since ISO] [--wake-only] [--limit 10] [--json]
                            # read the connector data index; separate from long-term memory
                            # connectors.json is absent/off by default; no network is used here

Mid-task collaboration (persisted in SQLite):
  pnpm lofibot pause <ticketId> [--reason "waiting on staging"]
  pnpm lofibot stop <ticketId> [--reason "no longer needed"]
  pnpm lofibot intervene <ticketId> "use the staging db" [--no-pause]
  pnpm lofibot resume <ticketId> [--reason "human verified"]
  pnpm lofibot collab <ticketId>          # pause state + guidance audit
  pnpm lofibot approvals [--json]         # pending three-answer approval cards
  pnpm lofibot approve|deny|dismiss <ticketId> <approvalId>
                            [--note "..."] [--action-id <id>]
  <ticketId> accepts an exact id, a unique prefix, or "latest".
  A card is bound to its exact action text; rewriting the action needs a new
  approval. The model can request a card, never answer it.

Worker-internal teams (persisted in SQLite, offline reads):
  pnpm lofibot team <teamId|ticketId>     # topology, aggregate, member status
  pnpm lofibot teams [--ticket <id>] [--session <id>]  # list teams
  <teamId> accepts an exact id or a unique prefix.

pause freezes Router/Worker turns, reports, and outbound replies.
stop ends a ticket for good (an operator veto); pause is for a resumable hold.
intervene records guidance and pauses by default, so the note lands before more work.
resume clears the pause and continues with the unseen guidance in the next turn.
tasks prints one tab-separated line per ticket: <id> <stage> <title>.
panel prints Mandate, Executor Session, directory, report, and Outbox
pending/sent/failed counts. A paused ticket is person/paused in tasks and
paused in panel. The Watchdog does not nudge or fail it, and the pause is
still there after a process restart. chat returns after its ticket ends, so
pause an in-progress ticket from a second terminal that shares LOFIBOT_HOME.
Pausing an already-paused ticket prints "already paused" and keeps the
original pause. Resuming a ticket that is not paused prints "not paused" and
does not rewrite it. An unknown id exits with an error and leaves other
tickets unchanged.
demo/retry/resume/approve/deny/dismiss need a live model; chat may use MockModel.
pause/intervene/collab/team/teams/approvals are offline.

imessage refuses to start (default-deny) without --handle/LOFIBOT_IMESSAGE_HANDLE
or a non-empty LOFIBOT_ACTOR_ALLOWLIST. --allow-any is an explicit opt-out that
accepts any 1:1 sender; --allow-groups opens group ingestion, and group messages
are never marked direct.

serve starts the in-process watchdog/daemon timer over persisted SQLite state. By
default it has no inbound channel loop: triggers written by a separate emit/chat
process are not picked up. Pass --imessage to run the same inbound iMessage poll
loop as "lofibot imessage" alongside the daemon; it uses that command's
default-deny sender admission, cursor, and outbox, and refuses to start before
chat.db is opened. --allow-groups opens group ingestion; group messages are never
marked direct. Pass --feishu to poll one Feishu chat: it requires
FEISHU_APP_ID/FEISHU_APP_SECRET and FEISHU_CHAT_ID or --chat <id>, validates them
before SQLite is opened, and stores its cursor in SQLite as
{ chatId, lastCreateTimeMs }. --since <epoch-ms> overrides the stored cursor for
one start; otherwise the stored cursor for that chat seeds the poll, otherwise
the source starts at now-5min. Feishu group messages keep the chat id in
channel.address.group, so LOFIBOT_GROUP_ALLOWLIST admits by chat. Set
LOFIBOT_FEISHU_P2P_DIRECT=1 to mark messages whose Feishu chat_mode is verified
as p2p as direct, allowing short 1:1 messages through the noise filter; only a
real bot mention otherwise sets addressed=mention. Connector wake polling requires
im:chat:readonly to resolve trusted chat_mode (im:chat:read or im:chat also
satisfy this scope), regardless of whether direct mode is enabled; lookup failures
keep messages conservative, not direct. The group allowlist applies to groups;
actor allowlists still apply to P2P senders. Group and unknown chat modes keep
their group identity and are not promoted to direct.
--imessage and --feishu may be combined: both configurations are resolved before
Runtime.create, one Runtime/SQLite store is shared, and each loop keeps its own
AbortController, cursor, and outbox. If either configuration is absent or
invalid, serve fails before opening SQLite, chat.db, or the Feishu network and
names every missing item; it never starts with only one half configured. A loop
failure is logged and does not kill the other loop or the daemon. Feishu
inbound is polling only: one chat per process, with no webhook server or
long-connection listener. Poll errors are logged and retried with bounded
backoff, so they do not kill the loop or the daemon. A Full Disk Access denial
is terminal for the iMessage loop and includes the exact System Settings path;
serve keeps the daemon and any other channel running. The model is fixed at
Runtime.create, so mount credentials before starting and restart to change them.
With no provider key the idle daemon uses MockModel, and Gate-deferred
assessments stay queued for a live-model start.
The first SIGINT/SIGTERM aborts every inbound loop, waits for both drains, closes
the iMessage API, then drains through Runtime.finish() (assessments, jobs,
daemon timer, SQLite), and exits 0; a second signal force-exits 1 if it hangs.

Run "lofibot channels check" before serve. It needs no model and opens no
SQLite. For iMessage it opens chat.db read-only, checks the required columns,
prints count/latest ROWID (never message text), reports admission and osascript
presence, and prints the exact manual Automation command without running it. For
Feishu it reports paired credentials, chat id, base URL, and scopes without
printing secrets; connector wake polling requires im:chat:readonly for chat_mode
lookup (im:chat:read or im:chat also work), even with direct mode off. --network adds one real tenant_access_token call and still
sends no message. Exit 0 means every selected channel is ready. A safe no-send
smoke is: run channels check (optionally --network), run the printed iMessage
Automation command manually, then stop; the first real Router reply is the first
real send. TCC errors are reported with "Grant Full Disk Access to your
terminal" and System Settings > Privacy & Security > Full Disk Access; allow the
terminal to control Messages under System Settings > Privacy & Security >
Automation.

Feishu setup: create a custom app with the Bot capability, add scopes im:message,
im:message:send_as_bot, im:message:readonly, im:message.group_msg (for group
history), and im:chat:readonly (required for connector wake chat_mode lookup even
when direct mode is off; im:chat:read or im:chat also work; LOFIBOT_FEISHU_P2P_DIRECT
also needs it to resolve chat_mode). Publish an app version, add the bot to exactly
one target chat, copy its oc_... chat id, then set FEISHU_APP_ID, FEISHU_APP_SECRET,
and FEISHU_CHAT_ID (or pass --chat). Inbound CLI delivery is one-chat polling only;
webhook servers and long-connection/WebSocket delivery are not implemented.

State lives in LOFIBOT_HOME or ./.lofibot (SQLite).
Section 7 counters are written to <stateDir>/metrics.json and printed by metrics.
Cloud model: LOFIBOT_API_BASE + LOFIBOT_API_KEY + LOFIBOT_API_MODEL,
or one provider key: DEEPSEEK_API_KEY, OPENAI_API_KEY, OPENROUTER_API_KEY,
XAI_API_KEY / GROK_API_KEY, MOONSHOT_API_KEY / KIMI_API_KEY, ZHIPU_API_KEY / GLM_API_KEY,
GEMINI_API_KEY / GOOGLE_API_KEY, ANTHROPIC_API_KEY.
Optional LOFIBOT_PROVIDER picks a preset when several keys are set.
pnpm demo always requires a live model and authenticated gh (MockModel/fake IM/GitHub forbidden).
Real GitHub repo: LOFIBOT_GH_REPO (default LofiSu/LofiBot).
Incomplete explicit model configuration fails instead of falling back.`)
}

async function withRuntime(
  work: (runtime: Runtime) => Promise<void> | void,
  model?: Model,
  foregroundThread?: string,
  nativeBugFix?: RuntimeOptions['nativeBugFix'],
): Promise<void> {
  const runtime = Runtime.create({
    home: defaultHome(),
    nativeBugFix,
    model: model ?? createModelFromEnv(),
    jobDelayMs: 20,
    watchdogIntervalMs: 60_000,
  })
  if (foregroundThread === undefined) runtime.start({ memoryOnExit: true })
  else runtime.startForegroundChat(foregroundThread)
  try {
    await work(runtime)
    await runtime.finish()
  } finally {
    if (runtime.store.isOpen) {
      runtime.daemon.stop()
      runtime.store.close()
    }
  }
}

async function submitForeground(trigger: Trigger): Promise<void> {
  await withRuntime(async runtime => {
    const result = await runtime.submitInboxTrigger(trigger)
    if (result === 'queued') console.log('Message queued in the owner inbox.')
    if (result === 'failed') throw new Error('The Agent could not process this message.')
  }, undefined, threadKey(trigger.threads[0]!))
}

/**
 * If a gateway.config.json exists and no LOFIBOT_GATEWAY_URL is set, start the
 * gateway in-process for the duration of `run`, so chat/imessage need no
 * separate gateway process.
 */
async function runWithEmbeddedGateway(home: string, run: () => Promise<void>): Promise<void> {
  const embedded = await startEmbeddedGateway(home)
  if (embedded) {
    process.env.LOFIBOT_GATEWAY_URL = embedded.url
    process.env.LOFIBOT_GATEWAY_TOKEN = embedded.token
  }
  try {
    await run()
  } finally {
    if (embedded) await embedded.close()
  }
}

const BENNY_MODEL_HTTP_OPTIONS = { rejectRedirects: true, maxResponseBytes: 64 * 1024 }

function requireBennyModelApi(env: NodeJS.ProcessEnv) {
  // Resolve a direct provider separately from Runtime's optional forwarding gateway.
  const api = resolveLiveApi(env)
  const allowed = env.LOFIBOT_BENNY_MODEL_BASE?.trim().replace(/\/+$/, '')
  if (!api || !allowed || api.base.replace(/\/+$/, '') !== allowed) {
    throw new Error('Benny classification requires an explicitly authorized model base')
  }
  const endpoint = URL.parse(allowed)
  if (!endpoint || !['http:', 'https:'].includes(endpoint.protocol)
    || endpoint.username || endpoint.password || endpoint.search || endpoint.hash) {
    throw new Error('invalid Benny model endpoint')
  }
  return { ...api, base: allowed }
}

function authorizeBenny(config: ReturnType<typeof resolveBennySlackConfig>, scope: Readonly<BennyScope>): boolean {
  const binding = config?.channels.get(scope.origin.channel)
  return !!config && scope.origin.workspace === config.workspace
    && binding?.owner === scope.owner && binding.project === scope.project
}

function bennyRedactor(env: NodeJS.ProcessEnv) {
  const secrets = secretValues(env)
  return (text: string) => redactBennyText(redactSecrets(text, secrets))
}

/**
 * Daemon timer over persisted SQLite state: one Runtime for the process lifetime.
 *
 * Scope: starts the in-process watchdog/daemon timer and, when a live model is
 * configured, assesses Gate-deferred threads already in SQLite at startup. By
 * default no inbound channel loop, so triggers written by a separate
 * `emit`/`chat` process are never picked up. With `--imessage` it also runs the
 * same inbound iMessage poll loop as `lofibot imessage`, sharing that command's
 * default-deny admission, cursor, and outbox. With `--feishu` it runs an
 * inbound Feishu poll loop over `FEISHU_CHAT_ID`/`--chat`, with a durable
 * `feishu_cursor` document. Both may run together: each config is validated
 * before Runtime.create, one Runtime/SQLite store is shared, and each loop has
 * its own abort controller, cursor, and outbox. The model is resolved once at
 * Runtime.create; changing credentials requires a restart. A keyless process
 * falls back to MockModel and leaves deferred assessments queued for a
 * live-model start. chat and serve may run on MockModel;
 * demo/retry/resume require a live model.
 *
 * Shutdown is signal-driven. The first SIGINT/SIGTERM aborts every inbound poll
 * loop, waits for both drains, closes the iMessage API, then runs
 * Runtime.finish(), which waits for Main Agent assessments and Harness jobs,
 * stops the Daemon timer, and closes SQLite before exiting 0. A second signal
 * force-exits 1 in case a live turn or finish() itself hangs. In-flight turns
 * are not reconstructed after a restart; that boundary is documented in
 * docs/MODULES.md.
 */
async function serve(home: string): Promise<void> {
  // Resolve and validate every opt-in inbound channel before Runtime.create
  // opens SQLite (and long before ChatDbImessageApi opens chat.db or a Feishu
  // client makes a network call). A missing allowlist or app credential must
  // leave every permissioned resource untouched.
  const restricted = preflightToolPermissions(home, process.env)
  if (restricted && process.env.LOFIBOT_GITHUB_WEBHOOK_PORT?.trim()) {
    throw new Error('restricted tool permissions do not support resident channel delivery')
  }
  const configs = resolveServeChannelConfigs(process.argv, process.env, restricted)
  const githubConfig = resolveGithubWebhookConfig()
  const bennyConfig = resolveBennySlackConfig()
  if (restricted && bennyConfig) throw new Error('restricted tool permissions do not support Benny Slack intake')
  const autoBenny = process.env.LOFIBOT_BENNY_AUTO_TRIAGE === '1'
  if (autoBenny && !bennyConfig) throw new Error('automatic Benny triage requires Slack intake configuration')
  const bennyApi = autoBenny ? requireBennyModelApi(process.env) : undefined
  const bennyModel = bennyApi && createLiveModel(bennyApi, process.env, BENNY_MODEL_HTTP_OPTIONS)
  const redactBenny = bennyRedactor(process.env)

  const runtime = Runtime.create({
    home,
    nativeBugFix: createLocalBugFixProfile(home),
    bennyTriage: bennyApi && bennyModel && bennyConfig && {
      admission: createHash('sha256').update(JSON.stringify([
        bennyConfig.appId, bennyConfig.workspace, [...bennyConfig.channels.entries()].sort(),
        bennyApi.protocol, bennyApi.base, bennyApi.model,
        createHash('sha256').update(bennyApi.apiKey).digest('hex'),
      ])).digest('hex'),
      async classify(store, id, signal) {
        const reports = new BennyReports(store, scope => authorizeBenny(bennyConfig, scope))
        const scope = reports.findForClassification(id)
        if (!scope) return 'ignored'
        const result = await classifyBennyReport(reports, scope, bennyModel, signal, redactBenny)
        return result?.classification ? 'classified' : 'retry'
      },
    },
    jobDelayMs: 20,
    watchdogIntervalMs: 60_000,
  })
  const canAssess = runtime.model.name !== 'MockModel'
  // Independent loops: each channel owns its AbortController and Outbox, but
  // both run over this one Runtime and SQLite store.
  let channels: ReturnType<typeof startServeChannels> | undefined
  let githubAdapter: Awaited<ReturnType<typeof createGithubWebhookOutboxAdapter>> | undefined
  let github: ReturnType<typeof startGithubWebhook> | undefined
  let githubOutbox: Outbox | undefined
  let benny: Awaited<ReturnType<typeof startBennySlackListener>> | undefined
  let stopping = false
  const shutdown = (signal: NodeJS.Signals): void => {
    if (stopping) {
      runtime.log.info(`[serve] second signal=${signal}; force exit`)
      process.exit(1)
    }
    stopping = true
    // Stop polling first so no new Trigger is ingested while finish() drains.
    channels?.abort()
    runtime.log.info(`[serve] shutdown signal=${signal}; draining (send again to force exit)`)
    void (async () => {
      // The loops own their outbox and cursor writes; let both finish before
      // the iMessage API closes and Runtime.finish() closes SQLite.
      await Promise.all([github?.close(), benny?.close()])
      githubOutbox?.stop()
      await githubOutbox?.flush()
      if (channels) {
        await channels.wait()
        channels.close()
      }
      await runtime.finish()
    })()
      .then(() => {
        runtime.log.info('[serve] stopped')
        // Let the event loop drain so buffered stdout is flushed; the daemon
        // timer is stopped, so nothing keeps the process alive.
        process.exitCode = 0
      })
      .catch(error => {
        console.error(`[serve] shutdown failed: ${error instanceof Error ? error.message : String(error)}`)
        // Runtime.finish() releases both on its own, but keep shutdown safe if
        // a future finish() path rejects before it reaches that block.
        channels?.close()
        githubOutbox?.stop()
        runtime.daemon.stop()
        if (runtime.store.isOpen) {
          try {
            runtime.store.close()
          } catch {
            // The signal path is already failing; preserve the exit code.
          }
        }
        process.exitCode = 1
      })
  }
  // Install handlers before start() so a signal cannot race the ready line.
  process.on('SIGINT', shutdown)
  process.on('SIGTERM', shutdown)
  try {
    if (githubConfig) githubAdapter = await createGithubWebhookOutboxAdapter(githubConfig)
    if (stopping) return
    // Only the long-lived serving process ticks owner routines, the
    // owner-gated idle wake, and connector polling. One-shot commands
    // (approve, retry, chat, resume, emit) must not fire them.
    if (bennyConfig) {
      benny = await startBennySlackListener(bennyConfig, new BennyReports(
        runtime.store, scope => !stopping && authorizeBenny(bennyConfig, scope),
        id => runtime.acceptBennyReport(id),
      ), id => runtime.log.info(`[benny] report=${id}`))
      if (stopping) {
        await benny.close()
        return
      }
      runtime.log.info(`[benny] Slack intake listening on 127.0.0.1:${benny.port}`)
    }
    runtime.start({ assessPending: canAssess, routines: true, proactive: true, connectors: true, inbox: true })
  } catch (error) {
    await benny?.close().catch(() => undefined)
    channels?.abort()
    channels?.close()
    await runtime.finish().catch(() => undefined)
    throw error
  }
  if (!canAssess) {
    runtime.log.info('[serve] MockModel: deferred assessments left queued until a live-model start')
  }
  if (configs.imessage && !stopping) {
    if (configs.imessage.allowAny) {
      runtime.log.info(
        '[imessage] WARNING: --allow-any is active; any sender in a 1:1 chat can trigger work. '
        + 'Prefer --handle or LOFIBOT_ACTOR_ALLOWLIST unless this is intentional.',
      )
    }
    if (configs.imessage.allowGroups) {
      runtime.log.info(
        '[imessage] WARNING: --allow-groups is active; group messages are ingested, '
        + 'but they are never marked direct and still pass normal admission.',
      )
    }
  }
  if (!stopping) {
    try {
      channels = startServeChannels({ runtime, ...configs })
      if (githubConfig && githubAdapter) {
        github = startGithubWebhook(githubConfig, (trigger, namespace) => runtime.acceptInboxTrigger(trigger, namespace))
        const port = await github.ready
        if (!stopping) {
          githubOutbox = new Outbox(runtime.store, [githubAdapter], {
            channels: ['github'],
            log: line => runtime.log.info(line),
          })
          githubOutbox.start()
          runtime.log.info(`[github] Webhook listening on 127.0.0.1:${port}`)
        }
      }
    } catch (error) {
      if (stopping) return
      channels?.abort()
      await github?.close()
      githubOutbox?.stop()
      await channels?.wait()
      channels?.close()
      await runtime.finish().catch(() => undefined)
      throw error
    }
  }
  if (stopping) return
  runtime.log.info(`lofibot serve ready home=${home} pid=${process.pid} model=${runtime.model.name}`)
  // Keep the CLI promise pending; the daemon timer keeps the process alive and a
  // signal handler exits after the drain.
  await new Promise<void>(() => undefined)
}

function getReceiptTicket(store: Store, id: string): ReceiptTicket | undefined {
  try {
    return store.getReceiptTicket(id)
  } catch (error) {
    if (error instanceof SyntaxError) throw new Error('ticket payload is malformed JSON')
    throw error
  }
}

async function main(): Promise<void> {
  const [cmd, sub] = process.argv.slice(2)
  if (cmd === '--version' || cmd === '-V' || cmd === 'version') {
    console.log(readPackageVersion())
    return
  }
  if (!cmd || cmd === 'help' || cmd === '--help') {
    help()
    return
  }
  rejectLegacyConfig(process.env)
  const home = defaultHome()
  if (cmd === 'demo') {
    // Legacy local fixture flow. `pnpm demo` is the real-channel acceptance runner.
    await runDemo(home)
    console.log('demo:local ok (fixture baseline; use pnpm demo for real channels)')
    return
  }
  if (cmd === 'init') {
    const store = new Store(home)
    store.close()
    console.log(`initialized ${home}`)
    return
  }
  if (cmd === 'tasks') {
    const store = openInspectStore(home)
    const tickets = visibleTickets(store.listDocs<Ticket>('ticket'))
    if (tickets.length === 0) console.log('no tickets')
    for (const ticket of tickets) console.log(`${ticket.id}\t${ticketStage(ticket)}\t${ticket.title}`)
    store.close()
    return
  }
  if (cmd === 'panel' || cmd === 'execution') {
    const store = openInspectStore(home)
    try {
      console.log(formatExecution(executionView(store, home)))
    } finally {
      store.close()
    }
    return
  }
  if (cmd === 'receipt') {
    const refs = bare(3)
    if (refs.length !== 1) {
      throw new Error('usage: lofibot receipt <ticketId> [--json]')
    }
    const ticketRef = refs[0]!
    const store = Store.openReadOnly(home)
    try {
      const exact = getReceiptTicket(store, ticketRef)
      const matches = exact ? [] : store.listDocIdsByPrefix('ticket', ticketRef)
      if (!exact && matches.length > 1) throw new Error('ambiguous ticket id prefix')
      const ticket = exact ?? (matches[0] ? getReceiptTicket(store, matches[0]) : undefined)
      if (!ticket) throw new Error('unknown ticket id')
      const receipt = executionReceipt(store, ticket)
      if (process.argv.includes('--json')) {
        console.log(JSON.stringify(receipt, null, 2))
      } else {
        console.log(formatExecutionReceipt(receipt))
      }
    } finally {
      store.close()
    }
    return
  }
  if (cmd === 'retry') {
    const ticketRef = bare(3)[0]
    const { resolved, native } = inspectTicket(home, ticketRef)
    await withRuntime(async runtime => {
      const ticket = await runtime.withOwnerInboxClaim(() => runtime.retry(resolved.id, option('reason') ?? 'manual retry'))
      if (!ticket) {
        console.log(`unknown ticket ${resolved.id}`)
        return
      }
      if (native) {
        console.log(`native workflow retry requested for ${ticket.id}`)
        return
      }
      console.log(`retry queued ${ticket.id} "${ticket.title}" (new Assignment, stage ${ticketStage(ticket)})`)
    }, native ? undefined : requireLiveModelFromEnv(), resolved.threadKeys[0] ?? `ticket:${resolved.id}`,
    native ? createLocalBugFixProfile(home) : undefined)
    return
  }
  if (cmd === 'always-on') {
    if (sub !== 'pause' && sub !== 'resume') throw new Error('usage: lofibot always-on <pause|resume>')
    const store = new Store(home)
    try {
      store.setInboxClaimsPaused(sub === 'pause')
      console.log(JSON.stringify(store.alwaysOnStatus()))
    } finally {
      store.close()
    }
    return
  }
  if (cmd === 'health') {
    const store = openInspectStore(home)
    try {
      console.log(JSON.stringify(healthProbe(store, home)))
    } finally {
      store.close()
    }
    return
  }
  if (cmd === 'channels') {
    if (sub !== 'check') {
      throw new Error('channels needs "check": lofibot channels check [--imessage] [--feishu] [--network] [--check-chat]')
    }
    const report = await runChannelsCheck({
      network: process.argv.includes('--network'),
      checkChat: process.argv.includes('--check-chat'),
    })
    for (const line of report.lines) console.log(line)
    process.exitCode = report.code
    return
  }
  if (cmd === 'benny' && sub === 'triage') {
    const id = process.argv[4]
    if (!id || !/^[a-f0-9]{64}$/.test(id) || process.argv.length !== 5) {
      throw new Error('usage: lofibot benny triage <reportId>')
    }
    const config = resolveBennySlackConfig()
    if (!config) throw new Error('Benny Slack configuration is required')
    const authorize = (scope: Readonly<BennyScope>) => authorizeBenny(config, scope)
    const inspect = openInspectStore(home)
    let report: ReturnType<BennyReports['findForClassification']>
    try {
      report = new BennyReports(inspect, authorize).findForClassification(id)
    } finally {
      inspect.close()
    }
    if (!report) throw new Error('Benny report is missing or outside the configured scope')
    let classification = report.classification
    if (!classification) {
      const api = requireBennyModelApi(process.env)
      const model = createLiveModel(api, process.env, BENNY_MODEL_HTTP_OPTIONS)
      const store = new Store(home)
      try {
        const result = await classifyBennyReport(new BennyReports(store, authorize), report, model,
          AbortSignal.timeout(30_000), bennyRedactor(process.env)).catch(() => undefined)
        classification = result?.classification
      } finally {
        store.close()
      }
    }
    if (!classification) throw new Error('Benny classification is unavailable')
    console.log(JSON.stringify({ reportId: id, classification }, null, 2))
    return
  }
  if (cmd === 'serve') {
    await serve(home)
    return
  }
  if (cmd === 'metrics') {
    console.log(formatMetricsJson(home))
    return
  }
  if (cmd === 'compact' || cmd === '/compact') {
    const sessionId = option('session')
    if (!sessionId || sessionId.startsWith('--')) throw new Error('compact requires --session <id>')
    // A minimal journal operation must not initialize MCP or execution adapters.
    const store = new Store(home)
    try {
      const session = store.listSessions().find(row => row.id === sessionId)
      if (!session) throw new Error('Unknown context session')
      if (session.status === 'running') throw new Error('Session is busy; request compaction through its active Runtime')
      const model = requireLiveModelFromEnv()
      model.contextBudget = resolveContextBudget(process.env.LOFIBOT_CONTEXT_BUDGET ? JSON.parse(process.env.LOFIBOT_CONTEXT_BUDGET) : undefined)
      const journal = new SessionJournal(path.join(home, 'sessions'), store, () => {})
      const checkpoint = await compactSession({
        sessionId, role: session.role, journal, model, redact: promptRedactor(process.env),
        instructions: option('focus') ?? bare(3, ['session', 'focus']).join(' '),
      })
      console.log(JSON.stringify({ sessionId, compacted: Boolean(checkpoint) }))
    } finally { store.close() }
    return
  }
  if (cmd === 'memory' && (sub === 'dream' || sub === 'draft' || sub === 'drafts' || sub === 'import-image')) {
    const sessionId = option('session')
    if (!sessionId || sessionId.startsWith('--')) throw new Error(`memory ${sub} requires --session <id>`)
    const draftId = sub === 'draft' ? option('id') : undefined
    const action = sub === 'draft' ? option('action') ?? 'show' : 'show'
    if (sub === 'draft' && (!draftId || !/^[0-9a-f-]{36}$/i.test(draftId))) {
      throw new Error('memory draft requires --id <draft-id>')
    }
    if (action !== 'show' && action !== 'accept' && action !== 'discard' && action !== 'restore') {
      throw new Error('Unknown memory draft action')
    }
    const store = sub === 'drafts' || (draftId && action === 'show') ? openInspectStore(home) : new Store(home)
    try {
      const session = store.listSessions().find(row => row.id === sessionId)
      if (!session || !supportsSessionMemory(session.role, session.id)) {
        throw new Error('No direct-chat Router or Worker session with that ID')
      }
      try {
        const redact = promptRedactor(process.env)
        const memory = new SessionMemory(store, redact)
        const scope = { sessionId: session.id, role: session.role, ticketId: session.ticketId ?? undefined }
        if (sub === 'import-image') {
          const filename = option('file')
          const destination = option('path')
          if (!filename || filename.startsWith('--') || !destination || destination.startsWith('--')) {
            throw new Error('memory import-image requires --file <local-file> and --path <memory-path>')
          }
          console.log(memory.importImage(scope, destination, readLocalMemoryImage(filename)))
          return
        }
        if (sub === 'drafts') {
          console.log(JSON.stringify(memory.listDrafts(scope), null, 2))
          return
        }
        if (draftId) {
          console.log(JSON.stringify(memory.reviewDraft(scope, draftId, action), null, 2))
          return
        }
        await runWithEmbeddedGateway(home, async () => {
          console.log(JSON.stringify(await dreamMemory(
            requireLiveModelFromEnv(), memory, session, redact, process.argv.includes('--draft'), option('focus'),
          ), null, 2))
        })
      } catch (error) {
        const redact = promptRedactor(process.env)
        throw new Error(redact(error instanceof Error ? error.message : String(error)))
      }
    } finally {
      store.close()
    }
    return
  }
  if (cmd === 'memory' || cmd === 'a2a') {
    const limit = Math.max(1, Number(option('limit') ?? 10) || 10)
    const store = openInspectStore(home)
    try {
      const instance = process.env.LOFIBOT_INSTANCE_ID ?? 'local'
      if (cmd === 'memory' && sub !== 'archive') {
        const scopeId = option('session')
        const memory = new SessionMemory(store, promptRedactor(process.env))
        const eligible = store.listSessions().filter(row =>
          supportsSessionMemory(row.role, row.id) && (!scopeId || scopeId === row.id))
        console.log(JSON.stringify({
          instance,
          sessions: eligible.slice(-limit).map(row => ({
            sessionId: row.id,
            role: row.role,
            index: memory.index({ sessionId: row.id, role: row.role, ticketId: row.ticketId }),
          })),
        }, null, 2))
      } else if (cmd === 'memory') {
        const memories = store.listDocs<LongTermMemoryEntry>('ltm')
        console.log(JSON.stringify({
          instance,
          meshCapacity: meshCapacity(),
          memories: memories.length,
          recent: memories.slice(-limit).map(entry => ({
            id: entry.id,
            ticketId: entry.ticketId,
            kind: entry.kind ?? 'note',
            tier: entry.tier ?? 'hot',
            refs: entry.refs?.map(ref => ref.id) ?? [],
            text: entry.text,
          })),
        }, null, 2))
      } else {
        const envelopes = store.listDocs<A2AEnvelope>('a2a')
        console.log(JSON.stringify({
          instance,
          envelopes: envelopes.length,
          recent: envelopes.slice(-limit).map(envelope => ({
            id: envelope.id,
            from: envelope.from,
            to: envelope.to,
          })),
        }, null, 2))
      }
    } finally {
      store.close()
    }
    return
  }
  if (cmd === 'status') {
    const store = openInspectStore(home)
    const sessions = store.listSessions()
    const jobs = store.listJobs()
    console.log(`db ${store.path}`)
    console.log(`sessions ${sessions.length}`)
    for (const session of sessions) console.log(`  ${sessionLine(session)}`)
    console.log(`jobs ${jobs.length}`)
    for (const job of jobs) console.log(`  ${jobLine(job)}`)
    console.log(`tickets ${visibleTickets(store.listDocs<Ticket>('ticket')).length}`)
    store.close()
    return
  }
  if (cmd === 'team') {
    const ref = bare(3)[0]
    const store = openInspectStore(home)
    try {
      const teams = store.listDocs<TeamRecord>('team')
      if (!ref) {
        if (teams.length === 0) console.log('no teams')
        for (const team of teams) console.log(teamLine(team))
        return
      }
      const byId = uniqueTeam(teams, ref)
      if (byId) {
        printTeam(byId)
        return
      }
      const byTicket = teams.filter(team => team.ticketId === ref || team.ticketId.startsWith(ref))
      if (byTicket.length === 0) {
        console.log(`no team matches ${ref}; use "pnpm lofibot teams" to list all teams`)
        return
      }
      console.log(`ticket ${ref}: ${byTicket.length} team(s)`)
      for (const team of byTicket) printTeam(team)
    } finally {
      store.close()
    }
    return
  }
  if (cmd === 'teams') {
    const ticket = option('ticket')
    const session = option('session')
    const store = openInspectStore(home)
    try {
      let teams = store.listDocs<TeamRecord>('team')
      if (ticket) teams = teams.filter(team => team.ticketId === ticket)
      if (session) teams = teams.filter(team => team.parentSessionId === session)
      if (teams.length === 0) console.log('no teams')
      for (const team of teams) console.log(teamLine(team))
    } finally {
      store.close()
    }
    return
  }
  if (cmd === 'approvals') {
    const store = openInspectStore(home)
    const pending: {
      ticketId: string
      title: string
      approvalId: string
      actionId: string
      action: string
      reason?: string
      requestedBy: string
      at: string
    }[] = []
    try {
      for (const ticket of store.listDocs<Ticket>('ticket')) {
        if (ticket.ended) continue
        for (const approval of ticket.collab?.approvals ?? []) {
          if (approval.status !== 'pending') continue
          pending.push({
            ticketId: ticket.id,
            title: ticket.title,
            approvalId: approval.id,
            actionId: approval.actionId || approvalActionId(approval.action),
            action: approval.action,
            requestedBy: approval.requestedBy,
            at: approval.at,
            ...(approval.reason ? { reason: approval.reason } : {}),
          })
        }
      }
    } finally {
      store.close()
    }
    if (process.argv.includes('--json')) {
      console.log(JSON.stringify(pending, null, 2))
      return
    }
    if (!pending.length) {
      console.log('no approvals pending')
      return
    }
    for (const item of pending) {
      console.log(`${item.ticketId}  ${item.approvalId}  ${item.action}`)
      console.log(`  ${item.title}${item.reason ? ` — ${item.reason}` : ''}`)
      console.log(`  action-id: ${item.actionId}`)
      console.log(`  requested by ${item.requestedBy} at ${item.at}`)
      console.log('  answers: approve | deny | dismiss')
    }
    return
  }
  if (cmd === 'publish-outcome') {
    const [ticketId] = bare(3)
    if (!ticketId) throw new Error('usage: lofibot publish-outcome <ticketId> [--json]')
    // Resolve directly against the immutable ledger key using SQLite read-only
    // open semantics. Do not construct Store, migrate, or derive identity from Ticket.
    const { admissions, admissionLedgerAvailable } = readPublishAdmissionsReadOnly(home, ticketId)
    const guidance = {
      safeNextStep: 'Inspect the recorded repository, branch, commit, and PR details remotely. If uncertain, do not retry this approval; after resolving the remote state, request a fresh explicit owner approval with a new approval id.',
      remoteInspectionPerformed: false,
      retryPerformed: false,
      approvalChanged: false,
      ...(!admissionLedgerAvailable || admissions.length === 0
        ? { historicalEvidenceNote: admissionLedgerAvailable
          ? 'No admission row is recorded; this does not establish whether older publication activity occurred.'
          : 'The admission ledger is unavailable; historical publication activity cannot be determined from this state.' }
        : {}),
    }
    const diagnosis = { ticketId, admissions, guidance }
    if (process.argv.includes('--json')) {
      console.log(JSON.stringify(diagnosis, null, 2))
      return
    }
    if (admissions.length === 0) {
      console.log(`no publication admission recorded for ticket ${ticketId}`)
      console.log(guidance.historicalEvidenceNote)
    }
    for (const item of admissions) {
      console.log(`${item.approvalId}  state=${item.observationState}  admitted=${item.admittedAt}`)
      if (item.binding) {
        console.log(`  repo=${item.binding.repo} branch=${item.binding.branch} head=${item.binding.head} base=${item.binding.base}`)
        console.log(`  title=${item.binding.title}${item.binding.body ? ` body=${item.binding.body}` : ''}`)
      } else {
        console.log('  binding unavailable (legacy admission predates immutable binding evidence)')
      }
      if (item.observationState === 'returned' && item.result) {
        console.log(`  publisher returned PR #${item.result.number} branch=${item.result.branch} remote=${item.result.remote}`)
      } else if (item.observationState === 'admitted') {
        console.log('  publisher entry was not recorded; admission remains consumed')
      } else if (item.observationState === 'legacy_unrecorded') {
        console.log('  publisher outcome was not recorded; no result can be inferred from this admission')
      } else if (item.observationState === 'unsupported') {
        console.log('  observation state is unsupported; publisher outcome cannot be inferred and this admission remains consumed')
      } else {
        console.log('  publisher result is unconfirmed; an external effect may or may not have happened')
      }
    }
    console.log(guidance.safeNextStep)
    return
  }
  if (cmd === 'recovery-effects') {
    const [ticketRef, resolution, effectId] = bare(3)
    if (!ticketRef) {
      throw new Error('usage: lofibot recovery-effects <ticketId> [retry|acknowledge <effectId>] [--json]')
    }
    const resolving = resolution === 'retry' || resolution === 'acknowledge'
    if (resolving && !fs.existsSync(path.join(home, 'lofibot.db'))) {
      throw new Error('local state database does not exist')
    }
    const store = resolving ? new Store(home) : openInspectStore(home)
    try {
      const ticket = resolveTicket(store, ticketRef)
      if (!ticket.ended) {
        throw new Error(`ticket ${ticket.id} is still live; decide its recovery approval with lofibot approve or deny`)
      }
      const effectIds = unknownEffectIds(ticket.id, store)
      if (!resolution) {
        if (process.argv.includes('--json')) {
          console.log(JSON.stringify({ ticketId: ticket.id, ended: ticket.ended, effectIds }, null, 2))
        } else if (effectIds.length === 0) {
          console.log(`no unknown effects for ended ticket ${ticket.id}`)
        } else {
          console.log(`unknown effects for ended ticket ${ticket.id}:`)
          for (const id of effectIds) console.log(`  ${id}`)
          console.log(`resolve one: pnpm lofibot recovery-effects ${ticket.id} retry|acknowledge <effectId>`)
        }
        return
      }
      if (resolution !== 'retry' && resolution !== 'acknowledge') {
        throw new Error('recovery-effects action must be retry or acknowledge')
      }
      if (!effectId) {
        throw new Error(`usage: lofibot recovery-effects ${ticket.id} ${resolution} <effectId>`)
      }
      if (!effectIds.includes(effectId)) {
        throw new Error(`unknown uncertain effect ${effectId} on ended ticket ${ticket.id}`)
      }
      if (resolution === 'retry' && !retryableUnknownEffectIds(ticket.id, store).includes(effectId)) {
        throw new Error(
          `effect ${effectId} has no durable retry path after ticket end; acknowledge it after verifying the remote result`,
        )
      }
      const changed = resolveUnknownOutcomeEffects(store, ticket.id, [effectId], resolution, new Date().toISOString())
      if (changed === 0) throw new Error(`could not resolve effect ${effectId}; inspect recovery-effects again`)
      console.log(`${resolution} ${effectId} on ended ticket ${ticket.id}`)
    } finally {
      store.close()
    }
    return
  }
  if (cmd === 'approve' || cmd === 'deny' || cmd === 'dismiss') {
    const rest = bare(3, ['note', 'action-id'])
    const ticketRef = rest[0]
    const approvalId = rest[1]
    if (!ticketRef || !approvalId) {
      throw new Error(`usage: lofibot ${cmd} <ticketId> <approvalId> [--note "..."] [--action-id <id>]`)
    }
    const note = option('note')
    const expectedActionId = parseApprovalActionId(process.argv.slice(3))
    const { resolved, native } = inspectTicket(home, ticketRef)
    await withRuntime(async runtime => {
      const decision = cmd === 'approve' ? 'approved' : cmd === 'deny' ? 'denied' : 'dismissed'
      const outcome = await runtime.decideApproval(
        resolved.id,
        approvalId,
        decision,
        note,
        expectedActionId,
      )
      console.log(`${decision} ${approvalId} on ${resolved.id} "${resolved.title}"`)
      console.log(formatApprovalCard(outcome.approval, '  '))
      if (note) console.log(`  note: ${note}`)
      console.log(`  stage: ${ticketStage(outcome.ticket)}`)
    }, native ? undefined : requireLiveModelFromEnv(), resolved.threadKeys[0] ?? `ticket:${resolved.id}`,
    native ? createLocalBugFixProfile(home) : undefined)
    return
  }
  if (cmd === 'pause') {
    const ticketRef = bare(3, ['reason'])[0]
    const reason = option('reason')
    withEngine((engine, store) => {
      const ticket = resolveTicket(store, ticketRef)
      const outcome = engine.pause(ticket.id, { reason })
      if (!outcome.changed) {
        console.log(`ticket ${ticket.id} is already paused.`)
      } else {
        console.log(`paused ${ticket.id} "${ticket.title}"${reason ? ` — ${reason}` : ''}`)
      }
      console.log(`  stage: ${ticketStage(outcome.ticket)}`)
      console.log(`  next:  pnpm lofibot resume ${ticket.id}`)
    }, { verbose: process.argv.includes('--verbose') })
    return
  }
  if (cmd === 'intervene') {
    const rest = bare(3, ['text', 'reason'])
    const ticketRef = rest[0]
    const text = option('text') ?? rest.slice(1).join(' ')
    if (!text.trim()) throw new Error('intervene needs guidance text: lofibot intervene <ticketId> "your note"')
    const noPause = process.argv.includes('--no-pause')
    withEngine((engine, store) => {
      const ticket = resolveTicket(store, ticketRef)
      const outcome = engine.intervene(ticket.id, text, {
        pause: !noPause,
        reason: option('reason'),
      })
      console.log(`guidance ${outcome.guidance.id} added to ${ticket.id}: "${outcome.guidance.text}"`)
      if (outcome.paused) {
        console.log(`  task is paused; resume with: pnpm lofibot resume ${ticket.id}`)
      } else {
        console.log('  task is running; the next Router/Worker turn will include this guidance.')
      }
    }, { verbose: process.argv.includes('--verbose') })
    return
  }
  if (cmd === 'resume') {
    const ticketRef = bare(3, ['reason'])[0]
    const reason = option('reason')
    const { resolved, native } = inspectTicket(home, ticketRef)
    await withRuntime(async runtime => {
      const outcome = await runtime.withOwnerInboxClaim(() => runtime.resume(resolved.id, { reason }))
      if (!outcome.resumed) {
        console.log(`ticket ${resolved.id} is not paused; nothing to resume.`)
        console.log(`  stage: ${ticketStage(outcome.ticket)}`)
        return
      }
      console.log(`resumed ${resolved.id} "${resolved.title}"${reason ? ` — ${reason}` : ''}`)
      console.log(`  stage: ${ticketStage(outcome.ticket)}`)
      const pending = outcome.ticket.collab?.guidance.filter(item => !item.seenByWorker).length ?? 0
      if (pending > 0) console.log(`  guidance delivered in this turn: ${pending}`)
    }, native ? undefined : requireLiveModelFromEnv(), resolved.threadKeys[0] ?? `ticket:${resolved.id}`,
    native ? createLocalBugFixProfile(home) : undefined)
    return
  }
  if (cmd === 'collab') {
    const ticketRef = bare(3)[0]
    const store = openInspectStore(home)
    try {
      const ticket = resolveTicket(store, ticketRef)
      const collaboration = ensureCollaboration(ticket)
      console.log(`ticket ${ticket.id} [${ticketStage(ticket)}] ${ticket.title}`)
      const paused = collaboration.paused
      console.log(
        paused
          ? `paused: ${paused.at} by ${paused.by}${paused.reason ? ` — ${paused.reason}` : ''}`
          : 'paused: no',
      )
      const approvals = collaboration.approvals ?? []
      if (approvals.length === 0) {
        console.log('approvals: none')
      } else {
        console.log('approvals:')
        for (const approval of approvals) console.log(formatApprovalCard(approval, '  '))
      }
      if (collaboration.guidance.length === 0) {
        console.log('guidance: none')
      } else {
        console.log('guidance:')
        for (const item of collaboration.guidance) {
          const seen = [item.seenByWorker ? 'worker' : '', item.seenByRouter ? 'router' : '']
            .filter(Boolean)
            .join('+') || 'pending'
          console.log(`  ${item.id} [${seen}] ${item.text}`)
        }
      }
      if (collaboration.resumes.length > 0) {
        console.log('resumes:')
        for (const item of collaboration.resumes) {
          console.log(`  ${item.at} by ${item.by}${item.reason ? ` — ${item.reason}` : ''}`)
        }
      }
    } finally {
      store.close()
    }
    return
  }
  if (cmd === 'desktop-bridge') {
    await runWithEmbeddedGateway(home, () => runDesktopChat(home))
    return
  }
  if (cmd === 'workflow') {
    const project = process.argv[4]
    const task = process.argv.slice(5).join(' ').trim()
    if (sub !== 'bug-fix' || !project || !task) {
      throw new Error('usage: lofibot workflow bug-fix <project> <task>')
    }
    const profile = createLocalBugFixProfile(home)
    if (!profile || profile.projectId !== project) throw new Error('no native bug-fix workflow configured for that project')
    const origin = cliTrigger({ id: `trg_workflow_${randomUUID()}`, text: `workflow bug-fix ${project} ${task}` })
    origin.threads = [{ source: 'cli', id: origin.id }]
    origin.channel = { source: 'cli', thread: origin.id }
    let admission: Awaited<ReturnType<Runtime['submitInboxTrigger']>> | undefined
    await runWithEmbeddedGateway(home, () => withRuntime(async runtime => {
      admission = await runtime.submitInboxTrigger(origin, 0, { requireNativeWorkflow: true })
    }, undefined, threadKey(origin.threads[0]!), profile))
    if (admission === 'queued') {
      console.log('Workflow request queued in the owner inbox.')
      return
    }
    if (admission !== 'stored') throw new Error('the native workflow request could not be processed')
    const store = Store.openReadOnly(home)
    try {
      const ticket = store.listDocs<Ticket>('ticket').find(item => item.originTriggerId === origin.id)
      const receiptTicket = ticket && store.getReceiptTicket(ticket.id)
      if (!receiptTicket || !store.workflows.ticketProgress(receiptTicket.id)) {
        throw new Error('the workflow request did not create a Ticket with a native run')
      }
      console.log(formatExecutionReceipt(executionReceipt(store, receiptTicket)))
    } finally {
      store.close()
    }
    return
  }
  if (cmd === 'chat') {
    const text = process.argv.slice(3).filter(part => !part.startsWith('--')).join(' ').trim()
    if (!text) throw new Error('chat needs text')
    await runWithEmbeddedGateway(home, () => submitForeground(cliTrigger({ text })))
    return
  }
  if (cmd === 'imessage') {
    if (preflightToolPermissions(home, process.env)) {
      throw new Error('restricted tool permissions do not support resident channel delivery')
    }
    await runWithEmbeddedGateway(home, () => runImessageCommand(home))
    return
  }
  if (cmd === 'gateway') {
    await runGatewayCommand(home)
    return
  }
  if (cmd === 'setup') {
    await runSetupCommand(home)
    return
  }
  if (cmd === 'wire') {
    runWireCommand()
    return
  }
  if (cmd === 'profile') {
    runProfileCommand(home)
    return
  }
  if (cmd === 'ui') {
    // Token enforcement (>=16 chars, --token or LOFIBOT_UI_TOKEN) and the
    // loopback-only bind stay in runUi; this dispatch only forwards options.
    const rawPort = option('port')
    const port = rawPort === undefined ? undefined : Number(rawPort)
    if (port !== undefined && (!Number.isInteger(port) || port < 0 || port > 65535)) {
      throw new Error(`invalid ui port: ${rawPort}`)
    }
    await runUi(home, {
      host: option('host'),
      port,
      token: option('token'),
    })
    return
  }
  if (cmd === 'backup' || cmd === 'restore') {
    if (process.argv.includes('--help') || process.argv.includes('-h')) {
      console.log(backupUsage())
      return
    }
    if (cmd === 'backup') {
      const out = option('out')
      if (out === undefined) {
        console.error(backupUsage())
        process.exitCode = 1
        return
      }
      process.exitCode = runBackupCli(['--home', home, '--out', out])
      return
    }
    const backupPath = bare(3, ['home', 'input'])[0]
    if (backupPath === undefined) {
      console.error(backupUsage())
      process.exitCode = 1
      return
    }
    process.exitCode = runBackupCli([
      '--home', home,
      '--input', backupPath,
      ...(process.argv.includes('--force') ? ['--force'] : []),
    ])
    return
  }
  if (cmd === 'emit' && sub === 'im') {
    const thread = option('thread') ?? 'topic/general'
    const text = option('text')
    if (!text) throw new Error('emit im needs --text')
    await submitForeground(imTrigger({ thread, text, addressed: option('mention') !== 'false' }))
    return
  }
  if (cmd === 'emit' && sub === 'github') {
    const pr = Number(option('pr') ?? '0')
    const text = option('text')
    if (!text || !Number.isFinite(pr) || pr <= 0) throw new Error('emit github needs --pr and --text')
    await submitForeground(githubTrigger({ pr, text, speculate: option('speculate') === 'true' }))
    return
  }
  if (cmd === 'prompt') {
    const role = option('role') ?? 'router'
    if (role !== 'router' && role !== 'worker' && role !== 'watchdog') {
      throw new Error('role must be router, worker, or watchdog')
    }
    const agents = loadLocalAgents(home, process.env).map(agent => ({
      id: agent.id,
      ...(agent.description ? { description: agent.description } : {}),
    }))
    const skills = SkillRegistry.fromHome(home)
    const { files, sources } = loadPrompts(home, process.env, line => console.error(line))
    const input = {
      role: role as Role,
      ...files,
      sources,
      ...(agents.length ? { localAgents: agents } : {}),
      ...(skills.size ? { skills: skills.list() } : {}),
    }
    const redact = promptRedactor(process.env)
    const sections = describePromptSections(input)
      .map(section => ({ ...section, text: redact(section.text) }))
    if (process.argv.includes('--json')) {
      console.log(JSON.stringify(sections, null, 2))
      return
    }
    if (process.argv.includes('--layers')) {
      const width = Math.max(20, ...sections.map(section => section.id.length + 2))
      for (const section of sections) {
        console.log(`${section.id.padEnd(width)}${section.text.length} chars  ${section.source}`)
      }
      return
    }
    console.log(redact(buildSystemPrompt(input)))
    return
  }
  if (cmd === 'connectors') {
    runConnectorsCommand(home, sub)
    return
  }
  if (cmd === 'routines') {
    const routines = loadRoutines(home, process.env)
    if (process.argv.includes('--json')) {
      console.log(JSON.stringify(routines, null, 2))
      return
    }
    if (!routines.length) {
      console.log(`no routines configured (${ROUTINES_FILE} or ${ROUTINES_ENV})`)
      return
    }
    for (const routine of routines) {
      const schedule = 'at' in routine
        ? `${routine.at} UTC days ${routine.days.join(',')}`
        : `every ${routine.everyMinutes}m`
      console.log(
        `${routine.id.padEnd(24)}${schedule}  ${routine.source}:${routine.thread}  ${routine.prompt}`,
      )
    }
    return
  }
  if (cmd === 'skills') {
    const skills = SkillRegistry.fromHome(home, line => console.error(line))
    if (process.argv.includes('--json')) {
      console.log(JSON.stringify(skills.list(), null, 2))
      return
    }
    const list = skills.list()
    if (!list.length) {
      console.log(`no skills configured (${SKILLS_DIR}/<id>/${SKILL_FILE} in ${home})`)
      return
    }
    for (const skill of list) console.log(`${skill.id.padEnd(24)}${skill.description}`)
    return
  }
  if (cmd === 'agents') {
    const agents = loadLocalAgents(home, process.env)
    if (process.argv.includes('--json')) {
      console.log(JSON.stringify(agents, null, 2))
      return
    }
    if (!agents.length) {
      console.log(`no local agents configured (${LOCAL_AGENTS_FILE} or LOFIBOT_LOCAL_AGENTS)`)
      return
    }
    for (const agent of agents) {
      const description = agent.description ? `  ${agent.description}` : ''
      console.log(`${agent.id.padEnd(14)}${agent.command}${description}`)
    }
    return
  }
  if (cmd === 'evolution') {
    await runEvolutionCommand(home, process.argv.slice(3))
    return
  }
  throw new Error(`unknown command ${cmd}`)
}

function runConnectorsCommand(home: string, sub: string | undefined): void {
  const store = new Store(home)
  try {
    const config = loadConnectorConfig(home, process.env)
    if (sub === 'query') {
      const text = bare(4, ['service', 'kind', 'since', 'limit']).join(' ').trim()
      const service = option('service')
      if (service !== undefined && !isGoogleService(service)) {
        throw new Error(`unknown connector service ${service}`)
      }
      const kind = option('kind')
      if (kind !== undefined && !CONNECTOR_KINDS.includes(kind as ConnectorKind)) {
        throw new Error(`unknown connector kind ${kind}`)
      }
      const since = option('since')
      const limitRaw = option('limit')
      const limit = limitRaw === undefined ? undefined : Number(limitRaw)
      if (limit !== undefined && !Number.isFinite(limit)) throw new Error('--limit must be a number')
      const records = new ConnectorIndex(store).query({
        ...(text ? { text } : {}),
        ...(service !== undefined ? { service } : {}),
        ...(kind !== undefined ? { kind: kind as ConnectorKind } : {}),
        ...(since !== undefined ? { since } : {}),
        ...(limit !== undefined ? { limit } : {}),
        ...(process.argv.includes('--wake-only') ? { wakeOnly: true } : {}),
      })
      if (process.argv.includes('--json')) {
        console.log(JSON.stringify(records, null, 2))
        return
      }
      if (records.length === 0) {
        console.log('no connector records')
        return
      }
      for (const record of records) {
        console.log(`${record.occurredAt}\t${record.service}:${record.kind}\t${record.id}\t${record.title}`)
      }
      return
    }
    if (sub !== undefined && sub !== 'status') {
      throw new Error('connectors needs "status" or "query": lofibot connectors [status] | query "text"')
    }
    const stats = new ConnectorIndex(store).stats()
    const state = loadConnectorWakeState(store)
    const credentialSource = config.google.credentialsFile ?? config.google.credentialsEnv ?? '-'
    const credentialReady = config.google.credentialsFile !== undefined
      ? fs.existsSync(path.isAbsolute(config.google.credentialsFile)
        ? config.google.credentialsFile
        : path.join(home, config.google.credentialsFile))
      : config.google.credentialsEnv !== undefined
        ? Boolean(process.env[config.google.credentialsEnv]?.trim())
        : false
    const summary = {
      home,
      configFile: `${CONNECTORS_FILE}${fs.existsSync(path.join(home, CONNECTORS_FILE)) ? '' : ' (absent)'}`,
      enabled: config.enabled,
      services: config.google.services,
      credentialSource,
      credentialReady,
      poll: config.poll,
      index: config.index,
      wake: config.wake,
      stats,
      wakeState: {
        lastCheckAt: state.lastCheckAt === undefined ? undefined : new Date(state.lastCheckAt).toISOString(),
        lastWakeAt: state.lastWakeAt === undefined ? undefined : new Date(state.lastWakeAt).toISOString(),
        wakes: state.wakes.length,
        notified: state.notified.length,
      },
    }
    if (process.argv.includes('--json')) {
      console.log(JSON.stringify(summary, null, 2))
      return
    }
    console.log(`connectors ${config.enabled ? 'enabled' : 'disabled'} (${summary.configFile})`)
    console.log(`  services: ${config.google.services.join(',')}`)
    console.log(`  credentials: ${credentialSource} ${credentialReady ? 'present' : 'missing'}`)
    console.log(`  poll: every ${config.poll.intervalMinutes}m max=${config.poll.maxRecordsPerPoll}`)
    console.log(`  index: ${stats.count} records maxRecords=${config.index.maxRecords} maxAgeDays=${config.index.maxAgeDays}`)
    console.log(
      `  wake: ${config.wake.enabled ? 'enabled' : 'disabled'} `
      + `services=${config.wake.services.join(',')} target=${config.wake.source}:${config.wake.thread}`,
    )
    if (state.lastCheckAt !== undefined) {
      console.log(`  lastCheckAt: ${new Date(state.lastCheckAt).toISOString()}`)
    }
  } finally {
    store.close()
  }
}

function sessionLine(session: SessionRow): string {
  return `${session.id} role=${session.role} status=${session.status} ticket=${session.ticketId ?? '-'}`
}

function jobLine(job: JobRow): string {
  return `${job.id} status=${job.status} ticket=${job.ticketId} name=${job.name}`
}

function teamLine(team: TeamRecord): string {
  return `${team.id}\t${team.completedAt ? 'completed' : 'active'}\tticket=${team.ticketId}\tmembers=${team.members.length}`
}

function printTeam(team: TeamRecord): void {
  console.log(`team ${team.id} [${team.completedAt ? 'completed' : 'active'}]`)
  console.log(`  ticket:    ${team.ticketId}`)
  console.log(`  session:   ${team.parentSessionId}`)
  console.log(`  created:   ${team.createdAt}`)
  if (team.completedAt) console.log(`  completed: ${team.completedAt}`)
  console.log(`  topology:  ${describeTopologyOf(team)}`)
  for (const member of team.members) {
    const report = member.report ? ` — ${member.report}` : ''
    console.log(`  member ${member.name} (${member.role}) job=${member.jobId} status=${member.status}${report}`)
  }
  console.log('  aggregate:')
  for (const line of aggregateReportOf(team).split('\n')) console.log(`    ${line}`)
}

function uniqueTeam(teams: TeamRecord[], ref: string): TeamRecord | undefined {
  const exact = teams.find(team => team.id === ref)
  if (exact) return exact
  const matches = teams.filter(team => team.id.startsWith(ref))
  if (matches.length === 1) return matches[0]
  if (matches.length > 1) throw new Error(`ambiguous team ${ref}; matches: ${matches.map(team => team.id).join(', ')}`)
  return undefined
}

main().catch(error => {
  console.error(error instanceof Error ? error.message : error)
  process.exitCode = 1
})
