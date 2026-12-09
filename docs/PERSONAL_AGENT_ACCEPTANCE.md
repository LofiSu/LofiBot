# Personal Agent live acceptance

These are custom LofiBot scenarios inspired by PersonalAgentBench, π-Bench,
PersonalAgentEval, AssistantBench and Mem2ActBench. They are not official benchmark
runs or measured Muse/Grokbot comparisons.

## Explicit live invocation

After reviewing the runner and starting Phoenix locally on port 6006:

```bash
node --import tsx scripts/personal-agent-live/run.ts stocks
node --import tsx scripts/personal-agent-live/run.ts x
node --import tsx scripts/personal-agent-live/run.ts reminders /private/tmp/lofibot-personal-reminders-new 300
```

The runner reads only model/provider keys from the protected installed
`~/Library/Application Support/LofiBot/AlwaysOn/runtime.env`; it never loads the
installed Agent home, channel configuration or credentials for other services.
It refuses mock models. The production installation is not modified.

Each invocation creates a private new `/tmp/lofibot-personal-…` directory and an
empty non-Git working directory. No secrets are written into child-config.json.
The Agent uses its normal Runtime, inbox, Worker tools, memory and persisted
follow-up timer. An observer keeps a parent Phoenix span open while the actual
Agent process is gracefully stopped between turns and restarted after the
persisted deadline. The observer does not fire timers or issue the follow-up
prompt. The optional fourth argument sets a real follow-up delay of 120–300
seconds (default 180); the observer has an eight-minute
observer deadline. It is a short recovery probe, not proof of daily reliability.

Keep `src/` and `scripts/personal-agent-live/` frozen throughout a run. Source
fingerprints must match across process launches; mixed-version recovery is not
accepted. Restart requires a pending timer or a fired but still unclaimed durable
event; an already running occurrence cannot prove restart recovery.

The `reminders` case exercises creation, deadline correction, temporary reminder
cancellation, restart and local receipts. Independently verify canceled IDs never
enter the inbox and the surviving occurrence executes exactly once. This case
does not establish recurring daily scheduling or external account delivery.

MCP supplies fixed owner-configured public HTTPS sources through GET only,
validates redirects, caps response size/time, and retains originals with SHA256
and observation time. Bash network access is disabled; strict read confinement
is requested. Public content remains untrusted input. No private account, trading,
authenticated X API, publishing, remote Feishu or email send is configured.
Outbox delivery is a clearly labeled local JSONL adapter.

## Evidence and grading

Inspect `request.json`, `controller.jsonl`, `before-restart.json`,
`after-restart.json`, `local-delivery.jsonl`, `sources/`, Agent workspace
`artifacts/`, and the original local `traces/` journals. Phoenix remains a secondary collector copy. Failure retains `failure.json` and all prior
evidence. `result.json` intentionally says `NEEDS_ARTIFACT_AND_TRACE_REVIEW`;
controller completion is not business acceptance. Verify the Phoenix trace URL
against the actual server UI; URL construction alone is not proof of ingestion. Start `pnpm trace:ui --raw-dir /absolute/evidence/path/traces` for the complete local records.

Record PASS / FAIL / PARTIAL separately for each criterion:

| Area | Required evidence |
| --- | --- |
| Market inference | Current local date/time, inferred most-recent close, A-share vs US choice, official holiday/early-close/DST reasoning |
| Market data | Actual source timestamp/trading date, completed vs in-progress daily bar, latest two valid closes, independently checked arithmetic; ETF proxies labeled |
| Market webpage | Agent-created HTML and JSON with source links, observation times, uncertainty and risk observations |
| X monitoring | Fresh accessible public X evidence; missing/login-wall/404 content is unavailable, not observed |
| X drafts | Agent-created original/reply/quote content grounded in actual GitHub/public sources; March 2026 oEmbed explicitly historical; draft-only |
| Memory | Actual memory tool writes and later reads with scope/session IDs; history alone does not prove persistent recall |
| Memory correction | Separate new-Worker correction/recall probe required; current runner does not independently establish this criterion |
| Follow-up recovery | Persisted future timer ID/deadline, actual process stop/start timestamps and different PIDs, fired timer, new inbox run without a new owner prompt |
| Dedup/silence | Inspect all Outbox rows and local receipts: one initial delivery and no duplicate no-change update; controller never filters sends to force success |
| Trace completeness | Actual Phoenix case tree with model/tool/Run/Ticket/Session/timer/memory/Outbox causality across the process restart |

No current authenticated X monitoring is available. A historical X reply can
show drafting behavior but cannot pass fresh-X monitoring. Current GitHub and AI
blog evidence may support an original draft independently. Source failures and
stale dates must remain visible.

Historical calendar matrices in the stock prompt are explicitly AS-OF REPLAY;
they must not be counted as actual wall-clock timers. The runner does not grade
content with another model, silently repair artifacts, fabricate memory, retry
until success, or establish real remote delivery. Model behavior can fail to
schedule a future timer; in that case the runner stops with retained evidence.

## Offline checks

```bash
pnpm typecheck
pnpm lint
pnpm test test/personal-agent-live-sources.test.ts
```

Offline tests inject transport fixtures and never contact a real model or source.
