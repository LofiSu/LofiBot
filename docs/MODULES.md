# Module reference — M0–M11 (2026-11-02)

The Runtime assembles the modules below on every run. Routing shards, Worker
mesh placement, long-term memory, lifecycle events, and A2A are services inside
their owning M module; they are not a separate feature gate.

| Service | Owning module | Source |
|---------|---------------|--------|
| Router shards | M4 Ingress | `src/ingress/shards.ts` |
| Worker mesh | M1 Harness | `src/harness/mesh.ts` |
| Long-term memory | M6 Memory | `src/memory/long-term.ts` |
| Lifecycle events | M3 Engine | `src/core/lifecycle.ts` |
| A2A | M8 Channels | `src/channels/a2a.ts`, `src/channels/a2a-transport.ts` |

```bash
LOFIBOT_INSTANCE_ID=alpha pnpm lofibot chat "fix the login timeout"
LOFIBOT_INSTANCE_ID=alpha pnpm lofibot memory
LOFIBOT_SHARDS='[{"id":"github","filter":"source:github"}]' pnpm lofibot chat "CI failed"
pnpm bench:bakeoff                            # live model; dual vs single session
```

## M0 — shared

`types.ts` owns the domain contracts, including `TriggerTrust.shards`,
`Disposition.shards`, and `Assignment.node`. `ports.ts`, `errors.ts`,
`events.ts`, `log.ts`, and `boundary.ts` complete the shared layer. No Node I/O
and no imports from higher modules.

## M1 — harness

`loop.ts` runs Router/Worker turns, async jobs, guidance injection, and the
Worker task. `session.ts` maps a shard to `router:<shard>` (the default shard
keeps `router`). `mesh.ts` tracks online nodes, capacity, and in-flight tickets:

- `pickNode(ticketId)` is least-loaded and stable for a ticket.
- The chosen node is written to `Assignment.node` by `Engine.assignmentPlaced`
  (the Engine remains the only writer), which also records the
  `assignment.placed` event. The Harness only supplies the node and includes
  `node=` in the Worker task prompt.
- `release` frees the slot on every terminal ticket path.

Placement is logical: this process still executes the turn. The transport half
of T47 is implemented in `src/harness/remote-node.ts`: `RemoteMeshRegistry`
registers peers with validated https/loopback endpoints, minimum-length secrets,
and no URL userinfo; tracks heartbeat/capacity with a 60 s stale window and
bounded node counts; picks a least-loaded eligible node and releases
stale/offline assignments; and dispatches assignment envelopes fail-closed.
`MeshInbox` / `createRemoteMeshHandler` is the authenticated receiver seam,
bounds inbound nodes and addresses, and rejects peer-registered loopback
endpoints unless the operator opts in; its assignment callback is synchronous.
The module starts no listener and makes no remote-execution claim; mounting it
in Runtime/CLI remains owner-gated.
`WorkerPlacement` (`mesh-runtime.ts`) merges the in-process node with optional
`LOFIBOT_REMOTE_MESH` peers for `pick`/`release`/`dispatch`. Remote nodes may
advertise `capabilities`; `LOFIBOT_MESH_REQUIRED_CAPABILITIES` (comma-separated)
restricts which remote peer may receive a ticket when the local slot is full.
Inbound `assignment_result` is handled via `Runtime.applyRemoteAssignmentResult`
when operators mount `createRemoteMeshHandler` (idempotent on `deliveryKey`;
late results after ticket end are ignored). `releaseMesh` clears remote result
wait timers on ticket end/cancel. Physical multi-machine placement is still
operator-gated; loopback integration tests cover the HTTP path only.

Capacity is enforced in-process with a bounded FIFO queue owned by the Harness
(the registry stays pure accounting):

- When every node is full, `launch` does not start the Worker. It parks the
  ticket and records `mesh.queued`.
- `LOFIBOT_MESH_QUEUE` (default 100) bounds the wait list. A full queue logs
  `mesh.queue-full`, increments `mesh.queue_rejected`, and resolves the launch
  without throwing; the ticket stays open for a later retry.
- On ticket end the host releases the slot and calls `Harness.release`, which
  pumps FIFO. The Engine's assignment-ended hook also releases when a
  `blocked`/`failed`/`waiting` report ends the Assignment but leaves the
  Ticket open.
- The pump re-reads the ticket and skips missing, ended, or paused work.
  Metrics: `mesh.queued`, `mesh.dequeued`, `mesh.queue_rejected`,
  `mesh.queue_drained`.
- `drain()` clears the queue, resolves queued launch promises, logs
  `mesh.queue_drained count=N`, and leaves those tickets open. This is the
  explicit shutdown path; `jobsSettled()` waits for queued Workers to run
  instead of dropping them.

`launch` resolves when the Worker turn completes, when a full queue rejects it,
or when `drain()` releases it.

`mcp-config.ts` validates `LOFIBOT_MCP_SERVERS` (or
`RuntimeOptions.mcpServers`) into server records and rejects bad names
(including `__`), duplicates, and malformed fields. `mcp.ts` starts one stdio
MCP client per record, lists its tools as `mcp__<server>__<tool>`, and
normalizes results: text stays text, image/resource bytes are written under
`<home>/mcp/<server>/` and referenced by path, and JSON over 64 KB is redacted
before being written to spill. Only Worker sessions see or call these tools; a
server that fails or hangs at startup is logged, counted as
`mcp.connect_error`, and omitted without blocking the runtime, and
`Runtime.finish()` closes the child processes.

`lofibot serve` runs the in-process watchdog/daemon timer over persisted SQLite
state and owns one Runtime for the process lifetime. It starts no inbound channel
loop, so triggers written by a separate `emit`/`chat` process are not picked up.
The model is resolved once at `Runtime.create`; changing credentials requires a
restart. With no provider key it falls back to MockModel, and Gate-deferred
assessments stay queued for a live-model start (they run at startup only when a
live model is configured). `chat` and `serve` may run on MockModel;
`demo`/`retry`/`resume` require a live model.

On the first SIGINT/SIGTERM, `serve` calls `Runtime.finish()` — settling Main
Agent assessments and Harness jobs, stopping the daemon timer, and closing SQLite
— then exits 0. A second signal force-exits 1 if that drain hangs. `finish()`
stops the daemon and closes SQLite even when a drain step rejects.

Restart replay remains a boundary: an in-flight turn is not reconstructed after a
restart, and unfinished jobs/sessions are not replayed. This is deliberate and
documented, not hidden behavior.

`prompts.ts` assembles the stable system prompt from 33 ordered sections:
identity and values, the soul and identity files, who built the agent and who it
works for, the owner, standing instructions, discretion, external parties, work
style, evolution, operating notes, proactivity and its preferences,
personalization, memory, context, expression, environment, tools and their
notes, team, skills, scheduled work, heartbeat, channels, runtime files,
filesystem, security, safety, then the role contract. Nine owner files in the
agent home feed named sections: `SOUL.md`, `IDENTITY.md`, `USER.md`,
`INSTRUCTIONS.md`, `AGENTS.md`, `MEMORY.md`, `TOOLS.md`, `HEARTBEAT.md`, and
`PROACTIVE_PREFERENCES.md`. `soul` always renders, using the built-in default
voice when the file and seed are absent. Core file sections always fit; optional
ones are omitted whole when the 20,000-character rendered budget is exceeded,
and each file is capped at 4,000 characters. `PERSONA.md` and
`LOFIBOT_PERSONA` remain deprecated soul fallbacks. The team layer names
configured local specialist agents by id and description only; their command,
environment, and limits stay in `local-agents.json`. The skills layer lists
owner-authored playbooks by id and description only; `read_skill` loads one
body on demand and cannot grant a tool or widen a role. Files never override
the security, safety, or role sections, and the agent has no write path to
them. Turn facts (principal, channel, recalled memory, clock, task) stay in the
turn prompt so the system prefix remains cacheable. `lofibot prompt --layers`
shows the sections and each one's source; see `docs/PROMPTS.md`.

## M2 — store

`sqlite.ts` provides atomic document/spill operations, `replaceSpill` upsert,
`deleteDoc`, and the persisted document tables used by memory (`ltm`) and A2A
(`a2a`). `schema.ts` and `spill.ts` define the tables and spill files.

## M3 — engine

`engine.ts` wires Intake → Evals → Tickets → Assignments → Replies. Persisted
`recovery/latest` documents the last startup recovery boundary (outcome, per-ticket
transitions). `collab.ts`
owns pause/intervene/resume plus the approval hold: a Worker records a pending
action, Worker turns stop while it is pending, the Router may still speak, and
the owner's decision writes guidance before the RESUME turns. A card accepts
`approve`, `deny`, or `dismiss`; `approvalActionId` hashes the exact action text
into a structured `act_*` id, and `decideApproval` recomputes it so a rewritten
action needs a new request. `approval-card.ts` renders the card. `lifecycle.ts`
is the read-model event bus:

- Events: `ticket.created`, `ticket.ended`, `ticket.paused`,
  `ticket.guidance`, `ticket.resumed`.
- `subscribe(kind, listener)` and `snapshot(limit)` serve a panel or CLI that
  never holds a Session.
- The Runtime publishes from `onTicketCreated`/`onTicketEnded` and from
  pause/intervene/resume.
- History is a bounded ring: the newest 1000 events are kept by default
  (constructor-configurable, invalid capacities throw). It is **in-memory only**,
  so a panel can replay the current process but not a process that has exited.

`policy.ts` is the deterministic Gate: it handles stop/ignore/unavailable
commands and the configured auto-accept classes, and defers the rest.
`assessment.ts` then runs the Main Agent, which originates
`accept`/`ignore`/`stop`/`unavailable` (and `title`/`scope`/`strength` on accept)
before any Ticket is created. The Gate is rule/policy based; it is not a model
verdict, and the Main Agent is not consulted when the Gate already decided.

## M4 — ingress

`filter.ts` is the fast path plus the deterministic semantic classifier
(`ruleClassify`), which both `MockModel` and `HttpOpenAI` use; no model-backed
policy classifier is wired, and `test/slow-path-policy.test.ts` pins that
classification is network-free. Admission is computed from the ingress-owned
`TriggerTrust`, never from `trigger.meta`.
`shards.ts` adds ordered predicates over `source`, `thread`, `actor`, `human`,
and `text`; comma joins with AND.

`filter.ts` also owns the T16 admission rules (`AdmissionRules`): an actor
allowlist, a group/chat allowlist, and a drop-self deny list. They run on the
fast path before mention/keyword, so a denied trigger cannot be admitted by an
@-mention. The group id comes from the channel address
(`trigger.channel.address.group`); `trigger.meta` is never consulted, and a
missing group is denied while the group list is active. The shipped Feishu
adapter maps `message.chat_id` to both `address.chat_id` and `address.group`;
other adapters must populate `address.group` if they want group admission,
otherwise every trigger they emit is denied while the list is active. These
are admission filters, not authentication: a channel adapter must still verify
its peer.
A trigger that failed admission is persisted with `Disposition.filtered`.
Assessment (`Runtime.assessPending`) and Eval (`Evals.evaluateDue`) skip and
clear such an id from `Thread.pending`; handback throws a `UserError`, and
eval-driven accept (`Evals.commitAssessed`/`decide`) refuses as well. A denied
trigger therefore cannot become a Ticket without a fresh admission decision.
Configure with `RuntimeOptions.admission` or the comma-separated
`LOFIBOT_ACTOR_ALLOWLIST`, `LOFIBOT_GROUP_ALLOWLIST`, and
`LOFIBOT_DROP_SELF` variables; explicit options win, entries are trimmed and
empty entries are dropped for both env and explicit options, and unset lists
leave the fast path unchanged. An explicit `[]` still disables that rule.
Active rules are logged once at `Runtime.create` as
`[ingress] admission ...` (empty lists are not logged); a non-noise drop logs
`[ingress] dropped reason=<layer>:<reason>`.

- `RouterShardRegistry.route(trigger)` returns every matching non-default shard
  in priority order, or `['default']`.
- The shard list is stored in `TriggerTrust.shards` and `Disposition.shards`.
- The Harness runs one Router session per matching shard, then starts the Worker.
- `Runtime.start()` arms every shard as a resident Session before recovery or
  assessment. The `sessions` row persists across Tickets; a later process keeps
  its `createdAt` and journals `session.resumed`.
- Configure with `LOFIBOT_SHARDS` (JSON) or `RuntimeOptions.routerShards`.
  Malformed JSON is logged and ignored, leaving the default shard.

## M5 — subscribe

`core/subscribe.ts` implements handback: it removes the ticket from the Thread,
requeues the trigger for Eval, and drops `bypass=subscription` for that ticket.
It throws `UserError` for a trigger whose `Disposition.filtered` is defined
instead of requeueing it (the requeue would bypass admission).
`intake.ts` handles fan-out, context-only subscriptions, and the human follow-up
bypass. `tickets.ts` owns `subscribe`/`hide` and `Engine.subscribe`.

## M6 — memory

Owner-managed personal context lives in `src/memory/personal-context.ts`.
The CLI imports individual snapshots from the existing connector index with
`lofibot context import <connector-id> [project]`. Search and show return
source provenance and immutable revisions. Removing a Google service from
the active connector configuration hides its imported context in this CLI.
`lofibot context revoke-source google:<service>` durably stops new imports
and detaches existing items from context search and reads. It does not
modify the connector's own index. Each successful Google sync stamps records
with an opaque OAuth credential generation. Unbound records and records
from another generation require a new sync before context import.
Reimporting the same provider ID with new credentials starts a separate
context history. Changing any configured OAuth credential, including
refresh-token rotation within an account, hides the previous history.
Local context reads check the configured credential generation and enabled
services. Upstream consent is validated when syncing. This path is available
to the local owner through the CLI. Connector polling keeps per-generation cursors
and pending wake events. Restart the runtime after changing credentials.
The new generation backfills quietly and overlapping historical revisions
stay silent.

Use `lofibot context grant-agent <ticket> <peer> <attempt> <generation>
<item>@<revision> [...]` to record local owner approval for up to eight exact
context revisions for 15 minutes. Issuance requires a live linked outbound
generation and confirmed Main Agent delivery with the current peer policy,
endpoint, and both peer credentials pinned at dispatch. `lofibot context revoke-grant <grant-id>` removes the approval.
Add `--allow-cached-export` to explicitly allow a future authenticated peer
pull to return up to 4,096 UTF-8 bytes from each selected cached revision during
the grant lifetime. This choice authorizes cached data independently of the
original Google resource's live access controls. Current connector credentials,
service configuration and local revocations still apply. Existing grants and
grants created without the flag provide no cached export permission. The owner
CLI records this permission locally. To expose the separate signed endpoint,
run `lofibot agents listen <port> --allow-cached-context` on the owner
instance. This listener binds to numeric loopback. A remote connection
requires an owner-managed HTTPS frontend to the listener. HTTPS pulls require
Node certificate verification.

The receiver can explicitly request an excerpt with
`lofibot agents pull-context <owner-peer> <ticket> <attempt> <generation>
<grant> <item>@<revision>`. It uses the configured owner peer endpoint and
key and prints the excerpt as JSON to standard output. Keep the command's
output private. The endpoint verifies the signed request, checks the live
outbound attempt and applies current revocations on each pull. Its responses
use `Cache-Control: no-store`.

To require current access to a Gmail message, issue the grant with
`--require-live-gmail` and start the owner listener with
`--allow-live-gmail-context`. The receiving Agent adds `--require-live-gmail`
to its pull command. This mode accepts only exact revisions imported from a
successful Gmail metadata lookup. Reindex and reimport older messages to create
a proven revision. The signed pull names its destination owner. Each pull
checks that current Gmail metadata reproduces the approved projection, then
rechecks local peer, Ticket, source and grant
authorization. A failed live check denies release, including when Gmail omits
part of the original projection. Cached grants require their own explicit
owner permission and use a separate endpoint.

Direct-chat Router sessions and Workers can use the `memory` tool to manage
text notes in a virtual `/memories` directory backed by SQLite. Router scopes
follow the direct-chat shard. A Worker can reuse notes from other tickets
with the same thread set while its historical and current scopes agree.
Speculative Workers can't write persistent notes. `memory_transcript`
pages through the current session's redacted user and assistant messages,
with stable evidence IDs.

A short `/memories/MEMORY.md` index is loaded as reference data before the
current prompt. Topic pages under `/memories/wiki/` are loaded on demand.
Run `pnpm lofibot memory dream --session <id>` to review a session's notes
against its transcript using the configured live model. The manual pass has only memory and transcript tools and requires user evidence
before edits. Runtime also schedules bounded background consolidation through
the existing Daemon, with an opt-out via `LOFIBOT_AUTO_DREAM=0`. See [Anthropic memory design](ANTHROPIC_AGENT_MEMORY.md).

`src/connectors/index-store.ts` keeps connector source records under the
separate `connector` document kind. It is a queryable index, not long-term
memory: indexing a Gmail message, calendar event, or document never writes an
`ltm` row and never grants a spill. Its retention is bounded by
`connectors.json` (`index.maxRecords`, `index.maxAgeDays`), and
`pnpm lofibot connectors query` reads it without a model or network call.

`recall.ts` stores large bodies as spill and returns an inline summary plus a
separate `refs` list. `graph.ts` gives every context object a stable `kind:id`
handle and builds one-hop ref lists for Trigger, Thread, Ticket, Decision,
Session, Channel, and Actor. Spill rows persist those refs (`spills.refs`,
schema v4). Router/Worker task lines carry `refs=`; the trigger text itself
stays clean for user-facing acknowledgements.

`long-term.ts` implements the historical Ticket and Decision snapshot format.
Runtime keeps the original Tickets, Decisions and journals as evidence and
stops generating `ltm` snapshots or injecting their summaries in tasks.
`pnpm lofibot memory archive` reads existing snapshots without migrating,
deleting or feeding them into a model.

The Router is a resident Session, not a per-Ticket artifact. `Runtime.start()`
arms every Router shard; each shard keeps one `sessions` row and one journal.
Admitted/filtered Triggers, Decisions, Ticket created/ended events, and
assessment outcomes are appended as redacted, bounded `observe.*`/`assessment`
entries. Router turns and assessment are serialized on that shard's session
chain, and assessment receives the last 12 entries as `routerSession`. The
entries carry no model role, so replay does not treat a journal event as a user
turn.

Recall requires the reader ticket id; an `ltm` id alone is not a capability.
`read_object` accepts a spill id or a `kind:id` handle. Every hop re-checks
the reader ticket: a trigger/thread/ticket/decision is readable only when the
reader owns or shares its Thread; a session only when it is the caller's own
session. A handle is a pointer, never a grant.

The archive's deterministic lexical, graph and optional semantic retrieval
contracts are recorded in ADR-010 and ADR-016. Existing library callers can
still inspect historical snapshots.


## M7 — speculate

`speculate/silent.ts` creates silent Assignments; `gate.ts` decides deliver or
discard with a clause-local verdict. A discarded ticket ends without outbox;
a delivered one clears `speculative` and emits `speculate.delivered`.

## M8 — channels

`norms.ts` enforces channel formatting; `cli.ts`, `feishu.ts`,
`github-source.ts`, and `outbox-adapter.ts` are the real adapters. `a2a.ts` and
`a2a-transport.ts` are the inter-instance channel:

- `feishu.ts` maps an inbound message to a Trigger and sets
  `channel.address.group` to `message.chat_id` (alongside `chat_id`), so
  `LOFIBOT_GROUP_ALLOWLIST=<chat id>` admits that chat. Other adapters must
  populate `address.group` themselves to opt into group admission; `meta` is
  never read.

- `outbox-adapter.ts` drains the durable outbox. Transient send errors retry
  with exponential backoff up to 5 attempts; a `PermanentDeliveryError` (for
  example, an iMessage group row with no `chatGuid`) marks the row `failed` on
  the first attempt with no retry scheduled. Both terminal paths leave the
  reply `pending`; only a successful send marks it `sent`.
- `A2ARouter` validates non-empty `from`/`to`, serializable bodies, and a 64 KiB
  UTF-8 byte cap. `send` copies only `{ from, to, body }`, assigns a fresh
  `id`/`at`, drops caller-supplied `id`/`at` and unknown fields, and persists
  the normalized envelope. `route` remains the trusted local path.
- Delivery status is `delivered | unroutable | failed`.
- `a2a-transport.ts` exports the `A2ATransport` contract: `send(envelope)` may
  return an `A2ADelivery` or a promise of one, and an optional
  `receive(listener)` supplies inbound envelopes. A transport moves bytes only;
  it does not validate, persist, admit, or mint identity.
- `LocalA2ATransport` is the in-repo reference implementation and test double.
  It wraps `A2ARouter.send`, so it inherits validation, the 64 KiB UTF-8 byte
  cap, persistence, and delivery statuses. It is not an authentication boundary.
- The Runtime registers its instance id as a local recipient. An envelope body
  `{ text, thread? }` (or a plain string) becomes a normal `a2a` source Trigger;
  it still passes the ingress filter and cannot self-admit. `human` is always
  false here: the in-repo A2A ingress always produces a non-human Trigger.
  Attributing a human identity through this contract is not supported, and an
  adapter must not do it by bypassing ingress through `runtime.ingest` either.
  Peer authentication is external and fail-closed.
- `runtime.sendA2A(to, body)` is the local outbound API. For cross-process
  delivery, `a2a-http.ts` provides a signed HTTP transport and handler.
  The process owner supplies per-peer secrets and mounts the handler.
  Generic inbound envelopes go through `A2ARouter.send` for normalization
  and routing. Do not expose the local endpoint over an unauthenticated wire.

The process owner can opt into typed Agent correspondence through
`runtime.agentCollaboration(peers)`. The embedding process mounts the
returned `handler` on its own server at `/a2a` and supplies an inbound
secret for each peer. Configure the outbound URL and signing secret on each
side that sends. Secrets cannot be shared across peer identities. Follow the
signed A2A transport requirements for unique verifier-node secrets. Each
peer must opt into generic A2A separately on this handler.

Call `submit(peerId, { attemptId, generation, messageId, objective })` to send
an explicit task objective. At the receiving end, it appears in
`listAttempts()` only when the peer has `acceptTaskMessages`. An operator
can use `sendEvent` to report progress, request input, or record a terminal
outcome. Replies must match the local instance, signed peer, attempt, and
current generation. Instances sharing a state directory see their own attempts.
Stable message IDs make matching retries idempotent across restarts. A
conflicting body or late event for a closed generation is rejected. A higher
generation replaces the current view while completed events remain in storage.
Each local instance can retain 32 incoming and 32 outgoing attempts per peer.
Each attempt supports generations 1 through 4 and up to 64 events over its
lifetime. Every generation has up to 15 nonterminal events and a reserved
terminal event. Capacity errors reject new records and preserve history
without automatic eviction. Matching retries still succeed at capacity.

The task submitter can call
`sendAnswer(peerId, { attemptId, generation, messageId, inReplyTo, message })`
with the exact message ID of the pending `needs_input` event in `inReplyTo`.

For a signed question on a confirmed Main Agent dispatch, Always On records
the question's identity under the original owner Ticket. A question received
before the task acknowledgment becomes visible when the matching acknowledgment
is confirmed, as long as the question and grant are still current. Inspect it locally
with `lofibot agents question <ticket> <peer> <attempt> <generation> <message>`.
A direct reply, later peer event, superseded generation, or changed grant can
make the question stale. The command reports status and identity only.

An owner can send a reply to the exact pending question with
`lofibot agents reply-question <ticket> <peer> <attempt> <generation> <message> < reply.txt`.
The command accepts up to 4,000 UTF-8 bytes. It records the redacted signed reply
and its stable ID before contacting the peer. HTTPS replies require certificate
verification. The result shows
`delivery_confirmed` after a matching acknowledgment or `delivery_unknown`
when the outcome cannot be verified. Repeating the command returns that
reply's receipt. Use `agents question` to read the receipt locally.


The peer can inspect the latest durable answer in `listAttempts()`.
The service accepts one answer per input request. Identical retries within
the same generation preserve the stored answer. Fresh answers to stale or
terminal attempts are rejected. Answers use a separate record budget bounded
by the input requests and leave the terminal event slot available.

A task may offer one to eight unique `allowedProfiles` with lowercase
`harness` and `model` aliases. These fields carry aliases only. A profiled
attempt needs an `accepted` event with one offered `profile` before the
peer reports progress, requests input, declares an artifact, or completes. A peer can still fail
or cancel before accepting. Later generations may change the offered list
and must negotiate again. A profiled attempt cannot drop its offers in a
later generation. Unprofiled tasks retain their normal lifecycle.
The stored selection is marked `peer_declared`. It records the peer’s
choice and provides no attestation of the tools or model it used.

A signed `artifact` event declares metadata with an opaque ID, a redacted
display label, a lowercase media type, a size in bytes, and a SHA-256 digest.
`listAttempts()` exposes these declarations with their generation, message
ID, reporting party, and selected profile when applicable. Artifact IDs
are immutable within a generation. Each new declaration spends one
nonterminal event slot and leaves the current question and terminal slot
available. Historical declarations remain visible after a restart or a new
generation. The digest describes bytes according to the reporting party.
The declaration carries metadata in a signed event with no URLs or file contents.

For a declared artifact received from a configured Agent peer, the owner can
import independently obtained bytes and read them again through the CLI.

```bash
lofibot agents artifact-import <peer> <attempt> <generation> <ticket-id> <artifact-id> < report.bin
lofibot agents artifact-read <peer> <attempt> <generation> <ticket-id> <artifact-id> > verified-report.bin
```

Both commands require an exact Ticket link and the current outbound attempt
generation. Import accepts up to 8 MiB and commits only after the bytes match
the signed size and SHA-256. Importing the same verified bytes again returns
the existing receipt. Read verifies the stored chunks before emitting bytes.
Imported bodies stay in the owner's local Store.

A producing Agent operator may register bytes after sending the corresponding
artifact event. The receiving owner may then fetch them over a separately
enabled route.

```bash
lofibot agents artifact-register <owner-peer> <attempt> <generation> <artifact-id> < report.bin
lofibot agents listen <port> --serve-artifacts
lofibot agents artifact-fetch <producer-peer> <attempt> <generation> <ticket-id> <artifact-id>
```

The listener binds to loopback and enables the body route only with
`--serve-artifacts`. Registration and serving require a configured inbound
task peer with `serveArtifacts: true` in `agent-peers.json` and its current
incoming attempt. The body route reads that peer policy again before serving
each request, so an operator can revoke access without restarting the listener. Fetching requires the
owner's exact Ticket link and current outbound attempt. Each signed request
binds the peer, recipient, HTTP method and route to the declaration ID, size,
digest, attempt and generation. Both sides verify the full body before
responding or storing it, respectively. Registration and fetch recheck the
configured peer and credentials before committing the body. Fetch uses the configured HTTPS
endpoint or numeric HTTP loopback. It declines redirects, content encodings,
and responses with unexpected sizes. The CLI keeps execution and external
actions under operator control.

For Main Agent–delegated attempts, the receiving owner can also set
`allowMainArtifactFetch: true` on the producer peer in `agent-peers.json`.
The Main Agent can then use `fetch_agent_artifact` during an active human
Ticket turn with the exact owner delegation grant. The tool accepts the peer,
attempt and artifact IDs. It resolves the Ticket, generation, and endpoint
from trusted state. The tool may fetch only the generation dispatched under
that grant. A later generation requires its own authorization even when it
shares the Ticket. Changes to the Ticket, grant, or peer credentials are
checked again before storing the body. The tool returns the verification
status, size, and digest. The owner can retrieve the bytes using
`agents artifact-read`.


This API stores correspondence. It does not start work, create a Ticket,
or attach workspace data, credentials, or personal context. The runtime
redactor runs before transmission and storage. Submit only material
authorized for the destination. Outbound calls store local state before making
the request. Local state alone cannot prove delivery. A delivered result reports
the receiving handler’s acknowledgment of the exact protocol, kind, attempt,
generation, and message identifier. Unmatched acknowledgments return failed
delivery with the local, redacted message. The transport returns no echoed
remote body. An operator still controls execution and any shared task context.

The owner CLI reads `agent-peers.json` from `LOFIBOT_HOME`. Configure each
peer with its instance ID and the environment-variable names for signing or
verification. Configure a URL only for peers this instance sends to.

```json
{
  "peers": [
    {
      "id": "research-peer",
      "url": "https://research.example/a2a",
      "outboundSecretEnv": "RESEARCH_OUTBOUND",
      "inboundSecretEnv": "RESEARCH_INBOUND",
      "acceptTaskMessages": false
    }
  ]
}
```

Set the referenced secret values in the environment. `lofibot agents peers`
prints IDs and direction flags. `lofibot agents list [limit]` reads local
correspondence for the configured peers and instance without signing
credentials. Use `lofibot agents submit <peer> <task.json>` and
`lofibot agents answer <peer> <answer.json>` with the message fields above.
Use `lofibot agents event <peer> <event.json>` to send a typed event manually.
Use the same attempt and generation, plus a message ID and event `kind`.
Events `accepted`, `progress`, `needs_input`, `completed`, `failed`,
and `cancelled` carry a `message`. For a negotiated task, its `accepted`
event must include the selected `profile`.

An `artifact` event carries `artifact: { id, label, mediaType, sizeBytes,
sha256 }` after the peer selects a profile. The caller computes the byte
count and SHA-256 digest over the original file. The event records a
declaration and leaves pending questions open. URLs, file paths, and
inline bytes are outside the message schema. The receiving instance lists
the declaration as `peer_declared`; the reporting instance lists it as
`local_declared`.

Save the message in a local JSON file and reuse its ID for a retry.
`lofibot agents listen <port>` starts an explicit loopback-only receiver
at `127.0.0.1`. Port `0` chooses an available port and prints its URL.
There is no CLI receiver unless the owner starts this command. The CLI
receiver accepts signed typed messages and does not run a model or Worker.

For an already recorded outbound collaboration, the local owner can run
`lofibot agents attach <peer> <attempt> <generation> <ticket-id>` to show
its lifecycle in `lofibot receipt <ticket-id>`. The command uses an exact
Ticket ID and an explicitly configured peer. The association is immutable
per attempt generation. Receipts only display scoped metadata, distinguish
locally recorded attempts from peer events, and mark a newer generation as
superseded. Attachment does not send a message, disclose an objective or
response body, change the Ticket's state, or start an Agent.

To let the Main Agent send a preauthorized public task, create
`agent-delegations.json` in `LOFIBOT_HOME` with a `grants` array. Each
grant fixes an exact `ticketId`, `peerId` from `agent-peers.json`,
`expectedEndpoint` matching that peer, already public `objective`, and
`allowedProfiles` list. Restart to load new grants.
Dispatch checks the active grant, endpoint, and signing configuration again. A Router turn scoped to the matching live
Ticket may call `delegate_public_task` with only the peer ID. The tool
persists the dispatch, outbound task, and local Ticket link in one
transaction before sending. It records the dispatch under one opaque attempt ID and never sends it again automatically. An unconfirmed
delivery requires owner reconciliation. The peer receives no Ticket ID,
prompt, workspace, or personal context. This tool does not start a receiver or remote execution.

## M9 — env

`local-env.ts` confines work to `<stateDir>/workspaces`, caps output, and kills
the process group on timeout. `local-agents.ts` exposes an opt-in,
owner-configured list of local specialist CLIs (`local-agents.json` or
`LOFIBOT_LOCAL_AGENTS`); a Worker can only name an id and pass a task, and the
runner uses `spawn(command, argv)` with `shell: false`, the Worker workspace as
cwd, a timeout, an output cap, and an allowlisted environment. `browser-errands.ts`
adds an owner-gated browser adapter (`browser-errands.json` or
`LOFIBOT_BROWSER_ERRANDS`): the owner configures a local command driver or a
remote HTTP driver, and Workers can only ask for `navigate`, `read`, `fill`, or
`extract` inside a Ticket. Missing config registers no tools; malformed config,
a missing executable, or an unset token env fails startup. The adapter rejects
irreversible action names, never submits or confirms, bounds output, does not
follow driver-endpoint redirects, and is not Instinct's hosted browser. `skills.ts` reads
owner playbooks from `skills/<id>/SKILL.md`: regular files only (symlinks are
skipped), a 2000-character prompt index, a 16000-character body cap, and a
`read_skill` tool that is documentation, not a capability. `sanitize.ts`
keeps credential values out of tool output and prompts. `vault.ts` exposes
FileVault names only; it is the env-injection store, not the fill store.
`fill-vault.ts` is a separate fill-only credential/payment store: it reads
`vault.json` (`LOFIBOT_VAULT_FILE`), requires group/world bits to be clear,
and exposes entry
names, kinds, field names, and a receipt but no read operation. `fill()` hands a
value to a trusted `FillTarget` (a local helper via `LOFIBOT_FILL_COMMAND`, or
an injected adapter), never returns it, and the Runtime adds its values to the
redaction list at any length so `bash`/`read_file` cannot replay them. Missing,
insecure, or malformed config means no fill. The Worker tool sequence is
`list_vault_entries` → `prepare_fill` → `request_approval` → `fill_credential`:
listing and planning are read-only and need no approval, `prepare_fill` returns
the exact action text for `request_approval`; only `fill_credential` requires an approved card whose exact action matches. `seccomp.ts` wraps every worker bash: `sandbox-exec` on
macOS, `bwrap` on Linux; a missing wrapper is a hard error, never a plain-bash
fallback. `LOFIBOT_SANDBOX` no longer changes the policy. The wrapper confines
writes and network (denied unless the policy allows it), but not reads: macOS
allows broad `file-read*` and Linux uses `--ro-bind / /`, so the host read
boundary (including the SQLite DB) remains external and needs a container or
default-deny profile. The bash wrapper does not sandbox an arbitrary local
specialist CLI; that agent's own permission policy is part of the owner's trust
decision (see `docs/LOCAL_AGENTS.md`).

## M10 — watchdog

`routines.ts` reads owner-defined `routines.json` and checks UTC and interval
plans on the Daemon pulse. The first check arms the plan, and a long gap fires
at most one slot. On `lofibot serve`, the SQLite timer row and the due event's
inbox insertion commit together. Existing `routine` documents supply initial
progress for plans that have yet to migrate. The inbox worker runs the
standard rules-only ingress for these events.

A resident Worker can use `schedule_follow_up` to set one future check on
its current routed ticket. At the requested time the Daemon queues a ticket
event, and the inbox worker returns it to that ticket's Worker session.
A held ticket keeps its scheduled check, and closing the ticket cancels
pending checks. Follow-up instructions use the existing Worker tool and
approval boundaries when the session resumes.

CLI chat, desktop chat, and emitted IM/GitHub test events also persist before
processing. Foreground commands can claim their own event while the owner
inbox is idle. If an owner run is active, they leave the event queued for
the resident worker.

Inbox claims retain the event IDs for each run. Jobs created during a run
are linked in the same SQLite transaction as their job row. When an
interrupted event is retried, the worker schedules any linked unfinished
job under its existing ID. A job attached to an ended ticket is stopped.

`src/connectors/wake.ts` uses that same Daemon pulse for connector/event wake.
It owns no timer: the first round backfills the connector index, later rounds
may hand at most one concrete event to the resident inbox, and quiet hours come
from the existing `proactive.json` window. The target must be an already-admitted
private thread; DROP_SELF, actor/group allowlists, min-interval, and daily caps
are applied before fire. A connector wake is a one-turn Router envelope, never
a Worker.

`watchdog.ts` runs the timer, detects stalled assignments, repeated job
failures, and marker-based goal drift (a running report that says it left the
ticket scope), and emits nudge/fail actions. `health.ts` is the offline probe.
`rules.ts` + `rules.json` hold the NL-maintainable rules.

## M11 — CLI and demo

`src/cli/main.ts` exposes `init`, `tasks`, `status`, `health`, `channels check`,
`serve`, `chat`, `emit`, `metrics`, `memory`, `a2a`, `pause`, `intervene`,
`resume`, `collab`, `team`, `teams`, `agents`, `skills`, `routines`, `connectors`, `approvals`, `approve`, `deny`, `dismiss`, `prompt`, `ui`, `backup`, and `restore`. `src/cli/demos/run.ts` drives the
acceptance scenarios against the
real GitHub/Feishu channels and a live model; `src/cli/demo.ts` is the offline
fixture baseline used by `demo:local`. `src/cli/bakeoff.ts` compares the
dual-layer path with `RuntimeOptions.singleSession`. `serve` runs the daemon
timer over persisted state and fixes its model at startup. By default it has no
inbound channel loop; `--imessage` (via `channel-loop.ts`) and/or `--feishu`
(via `cli/feishu.ts`) opt into one inbound poll loop per configured channel,
with independent abort controllers, durable cursors, and Outboxes over the same
Runtime/SQLite store, and the same abort → await both loops → close iMessage →
`Runtime.finish()` shutdown ordering. Both flags may be combined; both configs
are resolved and validated before `Runtime.create`, and a loop failure is
logged without stopping the other loop or daemon. `cli/channels.ts` owns that
startup plus `channels check`, the no-model/no-send preflight. `--feishu` stores
`feishu_cursor/cursor = { chatId, lastCreateTimeMs }` and seeds from `--since`,
the stored value, or FeishuSource's now-5min default; it polls one chat and
does not run a webhook or long-connection listener.

`lofibot memory [--limit N]` prints persisted long-term memories;
`lofibot a2a [--limit N]` prints persisted A2A envelopes. Both are offline
reads over SQLite.

The read-only local UI is a self-contained module: `src/ui/server.ts`
(`buildSnapshot`, `startUiServer`, required token auth, loopback bind,
Host/method guards, SSE), `src/ui/render.ts` (server-rendered HTML and escaping),
and `src/cli/ui.ts` (`runUi`, `registerUi`). It reads visible tickets, threads,
outbox metadata for visible tickets (never message bodies), health, metrics, and
whitelisted lifecycle-event fields without a Session, model, or daemon.
`lofibot ui` is wired through `main.ts` and stays fail-closed: it needs
`LOFIBOT_UI_TOKEN` or `--token` (at least 16 characters) and binds loopback
only; see `docs/UI.md` for the endpoints and security model.

`lofibot backup --out <file.db>` and `lofibot restore <file.db> [--force]`
call `src/cli/backup.ts` over `src/store/backup.ts`: backup is a WAL-safe
`VACUUM INTO` snapshot, and restore refuses to replace an existing store
without `--force`, keeping the old database and WAL sidecars under
`<state-dir>/backups/pre-restore-<timestamp>.db*`.

## T45 — metrics and bake-off

- `model.call` counts every completion alongside the existing counters and
  `curveSamples` latency samples.
- `compareBakeoff` reports extra model calls, tickets per call, and the
  wall-clock ratio.
- `pnpm bench:bakeoff` runs the same IM trigger through both modes with a live
  model and prints the comparison; `LOFIBOT_BAKEOFF_DEADLINE_MS` bounds each
  run (default 60 s).

## T51 — security and privacy

In-repo controls: env allowlist, redaction before spill and memory storage,
`[redacted]` tool output, FileVault names only, default-on fail-closed OS
sandbox, spill ACL, and untrusted `meta` rejection. Managed credentials and
host-level seccomp stay external as PLAN §9 says.

## Tests

```text
npx vitest run test/runtime-integration.test.ts   8 tests: shards, mesh, memory, lifecycle, A2A, bake-off
npx vitest run test/router-shards.test.ts          route/priority/filter contracts
npx vitest run test/worker-mesh.test.ts            capacity/least-loaded/release
npx vitest run test/long-term-memory.test.ts       persistence, normalization, tag/hop recall, ACL, redaction
npx vitest run test/memory-graph.test.ts           refs persistence, trigger→thread→ticket hops, decision memory, cold digest
npx vitest run test/memory-recall-eval.test.ts     offline recall@3, held-out, determinism, 1000-entry bound
npx vitest run test/lifecycle-a2a.test.ts          lifecycle bus + envelope delivery
npx vitest run test/runtime-wiring.test.ts         default-path service construction
npx vitest run test/cli-memory-a2a.test.ts         offline operator views
npx vitest run test/metrics-curve.test.ts          percentiles + bake-off math
pnpm typecheck                                     pass
pnpm lint                                          pass
pnpm format:check                                  pass
pnpm test:coverage                                 451 passed, 54 files; statements/lines 82.39%, branches 80.93%, functions 90.11% (no threshold)
offline CI (LOFIBOT_ALLOW_MOCK_FIXTURE=1)         452 passed, 15 skipped, 467 tests in 58 files (55 active, 3 fully skipped)
pnpm test:live (local Magpie, 2026-11-03)          22 passed, 3 files (195.34 s)
pnpm test (live Magpie, `bb11c96` + fixes)         384 passed, 3 skipped, 55 files (622.33 s)
```

The service contract suite is deterministic and offline; none of it needs a
model key. The live run above used the local Magpie gateway at
`http://127.0.0.1:3425/v1` with `auto/deepseek-v4.1-flash`; its 3 skips are
`test/demos-real-channels.test.ts`, which needs `gh auth` and real channel peers.

Live reference run (Magpie, 45 s deadline per mode):

```text
pnpm bench:bakeoff                               dual 10 / single 7 model calls
                                                 wall 34.5 s vs 24.9 s (1.39x)
                                                 verdict: dual paid 3 extra calls for Router sequencing
```
