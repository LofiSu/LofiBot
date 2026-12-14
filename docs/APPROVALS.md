# Approvals

An approval is a Worker asking the owner, mid-task, whether it may perform one
exact action that leaves the workspace or is hard to undo: send a message,
publish, delete, spend, or change something outside the sandbox.

The model can request approval. It cannot approve, deny, dismiss, or edit a
request. The owner decides. A card has three answers: **approve**, **deny**, and
**dismiss**. Deny records a refusal; dismiss closes the card without authorizing
the action. Neither performs it.

Every request also gets a deterministic `actionId` (`act_<16 hex>`) over the
exact one-line action text. The decision recomputes that id, so rewriting the
action after the owner saw the card makes the old card undecidable; the Worker
must request a new approval. The id is an integrity handle, not a token a model
can present to unlock anything.

## Flow

1. The Worker is about to do something on the rules layer's approval boundary.
   Instead of doing it, it calls `request_approval` with the exact action and a
   one-line reason.
2. The Engine records a pending approval on the Ticket and the Worker stops.
   This is a **hold**, not a human pause: the Router can still speak, so it can
   ask the question.
3. The tool asks the Router to tell the owner what needs approval. The Router
   gets the action, the reason, and the approval id.
4. The owner runs `lofibot approvals`, then `lofibot approve`, `deny`, or
   `dismiss` with the ticket id and approval id. The card shows the action id.
5. The decision, Worker guidance, and a resume event commit together. The
   resident inbox worker verifies the saved action before starting the normal
   RESUME turns. The CLI can process its own event immediately when the inbox
   is available, or leave it for the resident worker when a run is active.

```
Worker ── request_approval ──▶ pending on Ticket ──▶ Router asks owner
   ▲                                                      │
   └──── RESUME + decision guidance ◀── approve / deny ◀──┘
```

Workers can set `resume_publish: true` with a structured `publish` request.
The card shows that the host will execute the bound operation after approval.
The inbox worker checks the action, session, and publish parameters, then uses
the existing one-use publisher admission. A denied or dismissed decision
records an outcome without invoking the publisher. An uncertain publisher
result requires verification before further action.

A Worker can ask an owner question with `request_approval` by setting
`clarification: true` and putting the question in `action`. Answer with
`lofibot approve <ticketId> <approvalId> --note "answer"`. The host accepts a
non-empty answer of at most 300 characters and carries it into the original
tool result when the session resumes. Deny and dismiss resume without an
answer. A clarification grants no capability permission. Use the existing
vault flow for credentials.

Only supported continuations run from the inbox. Shell, local agent, MCP and
credential fill tools retain their current manual approval and execution
boundaries. In particular a credential write could have partially changed a
live target before a crash. A later process also needs to verify it has the same
live target before it can safely use any existing UI plan.

## CLI

```bash
lofibot approvals                     # pending cards across live tickets
lofibot approvals --json
lofibot approve <ticketId> <approvalId> [--note "ship it"] [--action-id act_...]
lofibot deny <ticketId> <approvalId> [--note "use the staging bucket"]
lofibot dismiss <ticketId> <approvalId> [--note "not now"]
lofibot collab <ticketId>             # pending and decided requests on one ticket
```

`ticketId` accepts an exact id, a unique prefix, or `latest`.

## Safety semantics

- **One pending request per ticket.** A second request is refused; the Worker
  must wait for the first decision.
- **Requests and pauses are separate.** A human pause (`lofibot pause`) still
  blocks replies. An approval hold does not, because the question has to reach
  the owner. A paused ticket cannot request approval.
- **The decision is checked, not inferred.** Deciding requires the exact
  approval id and only works while it is pending. A second decision is refused.
  Chat text such as "yes, go ahead" does **not** approve anything; the owner
  must run the command. This is deliberate: the model cannot manufacture
  consent from a message it read.
- **The card is bound to its exact text.** The stored `actionId` is derived from
  the action text. A decision recomputes it and refuses a rewritten pending
  action, and `--action-id` lets the owner confirm the id printed on the card.
  A dismissed or denied card cannot be reused; the Worker requests a new one.
- **Guidance is injected once.** Approved: "Proceed with exactly that action."
  Denied: "Do not perform it; report what you did instead and what you need."
  Dismissed: "Do not perform it; report where you stopped and what you need."
- **The Watchdog treats an approval wait as intentional idle.** A Worker waiting
  on the owner is not a stuck worker and is not failed or nudged as stale.
- **Follow-ups are preserved.** The approval wait is recorded as a resume point,
  so messages the owner sends while the request is pending are included in the
  RESUME prompt.
- **No approval token exists.** The Worker cannot present a token to a tool to
  unlock a capability; the hold is enforced by Worker turns stopping before the
  next model or tool call.

## Limits

- Decisions are CLI-only. A channel adapter cannot approve yet; wiring a
  channel reply to the command requires an authenticated owner identity and a
  signed approval, which is a later change.
- Approving resumes the ticket, which starts model turns. Like `lofibot resume`,
  `approve`, `deny`, and `dismiss` require a configured live model; without one
  the command fails before deciding, so guidance is not consumed by a mock.
  There is no "approve but keep paused" mode: while the ticket is paused, all
  three commands refuse and leave the request pending; run `lofibot resume`
  first.
- `lofibot approvals` lists live tickets only. A pending request on an ended
  ticket is stale and is not shown; `collab` still shows the history.
- The structured `actionId` binds the card to its text; it is not a machine
  description of the operation. The Worker is still trusted to describe the
  action it will perform, and the rules layer still governs what tools can do.
- A fill from the credential/payment vault requires an approved card whose exact
  action matches the planned fill. One approved card authorizes one fill, then
  records `usedAt`; a replay needs a new approval. See `src/env/fill-vault.ts`;
  the vault has no read-back tool and is unavailable when its config is missing
  or readable by group/world.
- A routine, local specialist agent, or team does not get its own approval
  channel; if the Work needs one, it goes through the same Worker path.

## Restricted tool mode

Stop instances sharing the same state, including channel and mesh services,
before enabling restricted mode. Start the serving process with
`LOFIBOT_TOOL_PERMISSIONS=restricted`. The setting is saved in SQLite and
applies when any LofiBot Runtime opens that state, including CLI and desktop
processes without the variable. The environment can enable the restriction,
and omitting it does not disable a saved policy. State with no saved policy
and no opt-in keeps the existing defaults.

Restricted mode allows scoped workspace file reads, memory and
transcript reads, local ticket controls, follow-ups, owner clarification, and
the host's exact deferred publisher after owner approval. Role checks, workspace
boundaries, ACLs, and the one-use publisher admission still apply. The model
cannot run Bash or local specialists, write files, modify long-term notes through the memory
tool, execute MCP commands, use browser or vault tools, or invoke the publisher
directly. Unsupported tool calls fail before tool execution. Automatic
Dreaming is disabled in this mode because it can change durable memory.

The policy applies to LofiBot Runtimes and prevents their Outbox from starting
remote sends. It cannot cancel already-running external effects or constrain
commands the owner runs directly. Restricted mode refuses remote mesh,
Google connectors, MCP servers, and resident iMessage, Feishu, or GitHub
Webhook delivery. Provider traffic for inference and the exact approved
publisher operation remains possible.
