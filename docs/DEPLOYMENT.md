# Deployment configuration (offline / loopback)

This document describes **supported** resident paths without exposing public listeners by
default. Real Feishu/GitHub accounts are operator-gated; CI uses simulated loopback HTTP only.

## Process models

| Command | Inbound | Outbound | Shutdown |
|---------|---------|----------|----------|
| `lofibot serve` | Optional iMessage/Feishu poll loops and signed GitHub Webhook | Outbox drain | SIGINT/SIGTERM → `Runtime.finish()` then exit 0; second signal force-exits 1 if drain hangs |
| `lofibot chat` / `emit` | None | CLI only | Process exit after command |
| `lofibot ui` | Loopback HTTP + token | None | Process exit |
| A2A HTTP mesh | **Not started** unless operator mounts `createA2AHttpHandler` or `createRemoteMeshHandler` on `127.0.0.1` | Client transport only | Close server; in-flight requests fail closed |

## Environment (secret-free summary)

| Variable | Purpose |
|----------|---------|
| `LOFIBOT_HOME` | SQLite state directory |
| `LOFIBOT_INSTANCE_ID` | Local mesh / A2A id |
| `LOFIBOT_MESH_CAPACITY` | In-process worker slots |
| `LOFIBOT_MESH_QUEUE` | Bounded wait queue |
| `LOFIBOT_REMOTE_MESH` | JSON array of remote peers (HTTPS or loopback HTTP); secrets in env only |
| `LOFIBOT_UI_TOKEN` | Required for `lofibot ui` (≥16 chars) |
| `LOFIBOT_SANDBOX_READ_ISOLATION` | Opt-in `1`/`true`/`strict` strict read roots |
| `LOFIBOT_SANDBOX_REQUIRED` | **Opt-in.** Comma list (`write`, `read`, `network`, `process`). When set (non-empty), `LocalEnv` runs a host confinement probe at construction using the **same effective sandbox policy** as worker bash (not a stricter probe-only profile). **Fails closed** unless each listed dimension is **`enforced`** under that policy; `not_enforced`, `not_tested`, `unsupported`, and `probe_failed` deny. Required **`read`** also requires effective strict read isolation (`readIsolation: true` / `LOFIBOT_SANDBOX_READ_ISOLATION` or explicit `LocalEnv` option); lax reads refuse without claiming host proof. **`sandbox.enabled: false`** with this env set always refuses (no bypass). Unset env: no required gate at construction (default sandbox contract unchanged). **`process` (Linux):** bwrap adds `--unshare-pid` for the probe; visibility uses an **owned non-destructive child fixture PID**, not `kill -0 $PPID` (that targets the sandbox parent shell). Darwin: `unsupported`. **`network`** probes use a child loopback fixture, require an in-wrapper startup marker, and treat any HTTP response as connected rather than denied. |
| `LOFIBOT_ALLOW_MOCK_FIXTURE` | Offline CI only; must be `1` with `CI=true` in automation |

## Resident inbound adapters

| Adapter | Resident poll/webhook in `serve` | Notes |
|---------|----------------------------------|-------|
| Feishu | `--feishu` (opt-in poll) | SQLite cursor; loopback-tested dedupe |
| iMessage | `--imessage` (opt-in poll) | Local `chat.db` only |
| GitHub | Opt-in signed Webhook | Loopback only, one configured repository |
| Generic webhook listener | **Unsupported** | No public HTTP listener by default |

## Channel loops (M11)

- **Feishu (`--feishu`)**: poll one chat; cursor in SQLite (`feishu_cursor`); transient pull errors use capped exponential backoff (`maxBackoffMs`, default 30s), while any retryable ingress error restores the current pull window before retry; does not open a webhook listener.
- **iMessage (`--imessage`)**: polls `chat.db`; admission errors fail closed; `AbortSignal` stops the loop and `outbox.stop()` ends the flush timer.
- **GitHub** uses the loopback Webhook when configured. Existing GitHub source tooling remains available for manual pulls.
- **Combined serve**: independent `AbortController` per loop; one loop failure is logged, not fatal to the other.
- **Dedupe / backpressure**: Feishu/iMessage cursors prevent re-ingest of the same row; ingress dedupe on triggers; outbox retries with cap (5 attempts); mesh queue bounded by `LOFIBOT_MESH_QUEUE` (`mesh.queue-full` rejects).

## GitHub Webhook

`lofibot serve` starts the listener only when `LOFIBOT_GITHUB_WEBHOOK_PORT` is
set. Set `LOFIBOT_GH_REPO` explicitly to the GitHub repository. Supply
`LOFIBOT_GITHUB_WEBHOOK_SECRET` (a random secret of at least 32 bytes)
through the service manager's secret configuration. Set
`LOFIBOT_GITHUB_WEBHOOK_ACTORS` to a comma-separated allowlist of trusted
GitHub logins. Set `LOFIBOT_GITHUB_OUTBOX_LOGIN` to a dedicated service
account outside that allowlist and set `LOFIBOT_GITHUB_OUTBOX_TOKEN` to its
fine-grained, repository-scoped token with Issues write permission. Startup
verifies that identity against `api.github.com` before opening the listener.

Use a repository whose rules permit comments from the dedicated account.
This PAT-backed sender is unsuitable for repositories that accept comments
only from owners and GitHub Apps when the owner must be an inbound actor.

Configure the repository's Webhook for JSON, the same secret, and Issues
and Issue comments. Forward only `POST /webhooks/github` from a TLS proxy
to `127.0.0.1:<port>`. The proxy must preserve the raw body and GitHub
signature and event headers. LofiBot opens no listener by default.

The adapter accepts newly opened issues and newly created issue comments from
allowlisted repository owners, members, and collaborators. It ignores bot
events, pull requests, edits, and other actions. Accepted events are deduplicated by the
stable GitHub issue/comment ID within the repository namespace. Both the inbox
route and outbound reply target are repository-bound. HTTP 202 means the event
was durably accepted. HTTP 204 covers a duplicate or an ignored event. Failed
persistence returns 503. Check the repository's recent deliveries and
redeliver any transient failures after recovery. If an outbound POST may
have succeeded without a receipt, its Outbox row remains in
`unknown_outcome` for reconciliation before any retry.

[GitHub Webhook setup and response deadline](https://docs.github.com/en/webhooks/using-webhooks/best-practices-for-using-webhooks)

## Simulated acceptance (CI)

```bash
CI=true LOFIBOT_ALLOW_MOCK_FIXTURE=1 pnpm exec vitest run test/deployment-loopback-integration.test.ts
```

Uses `127.0.0.1` ephemeral ports only. No real credentials.

## Longitudinal LTM measurement (parent cron)

```bash
CI=true LOFIBOT_ALLOW_MOCK_FIXTURE=1 pnpm t48:long
```

(See `docs/T48_MONTH_SCALE_PROTOCOL.md` when `t48:long` is on `main` via PR #166.)

## Sandbox honesty

Worker bash uses OS wrappers (`sandbox-exec` / `bwrap`) when present. **PATH presence alone is not enforcement.**
Use `probeSandboxConfinement()` (`src/env/sandbox-probe.ts`) for a host-safe positive exec + negative write-outside-workspace check;
outcomes are `enforced`, `not_enforced`, `unsupported`, or `probe_failed` — never implied kernel guarantees beyond what the probe observed.
PR #163 remains the dedicated health/sandbox track; this PR does not claim full seccomp coverage. Opt-in read isolation is in `docs/CONTAINER.md`.
