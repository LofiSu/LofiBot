> Owner update: legacy migration and task-created backups are explicitly cancelled. Delete obsolete implementations and migration-only code; retain only the unified system. Earlier migration/backup tasks below are superseded.

# Unified LofiBot Client Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use subagent-driven-development to implement independently scoped tasks in isolated worktrees. The main orchestrator owns integration and persistent project state.

**Goal:** Keep the dsh plugin and desktop app as hosts of one shared Web UI, one configuration system, one backend and lofibot.db as the authoritative business database.

**Architecture:** A profile-scoped backend owns Runtime and all business writes. Both hosts load the same versioned frontend bundle and authenticated protocol. Stateless native capability services retain filesystem/Git/PTY protections while Rune views and obsolete dashboards are removed after parity checks.

**Tech Stack:** Node.js 22+, TypeScript, pnpm, node:sqlite, shared Web UI, native WebView desktop shell.

## Global Constraints

- Branch from current main; all implementation uses PRs; no branch-protection bypass.
- Offline checks must not depend on a live model.
- Back up old source/history and business databases before removal or migration; never delete user history as source cleanup.
- Preserve desktop projects/files/Git/terminal, chat/history/approvals/drafts and plugin Bots/teams/devices/offers/triggers behavior through explicit parity acceptance.
- UI/config/Runtime state must not fork by host; caches and credentials are not second business stores.
- Only the root session updates .super-agent/state.json and master coordination docs.

### Task 1: Backups and authoritative inventory (root)
- [x] Archive both legacy source trees excluding dependencies and Git internals; list archive contents and record SHA-256.
- [x] Create and verify a full Git bundle of the nested dsh repository, including all refs.
- [x] Refresh origin/main; create isolated codex/unified-client worktree at 6993588.
- [ ] Record complete feature/API/schema parity inventory, including projects.json and draft files.
- [ ] Complete baseline typecheck, lint and offline suite with actual terminal results.

### Task 2: Shared backend protocol (implementer, independent PR)
Files: new src/client/protocol.ts, src/client/service.ts, src/client/server.ts, test/client-service.test.ts, test/client-server.test.ts. No main.ts/UI/desktop edits.
Interfaces: createClientService({ runtime, home }) exposes async dispatch(conversationId, request, emit); startClientServer({ service, token, port? }) returns address and close(). Reuse chatTurn, history page, tasks and approval handlers. Protocol uses version 1 and frame events; validate conversation/request identity, enforce bounded messages, reject unknown commands. HTTP binds loopback, validates Host/Origin and bearer authentication, never serves secrets or arbitrary files. One Runtime per service; serialize chat turns per conversation and deduplicate clientRequestId through existing durable inbox receipts.
- [ ] Write failing tests for two clients sharing history/tasks and idempotent submissions.
- [ ] Write failing security tests for missing/wrong token, hostile origins/Host, malformed routes/commands, size limits and conversation isolation.
- [ ] Implement service and transport by reusing existing handlers; no alternative business database.
- [ ] Run targeted tests/typecheck/lint; independent review and PR only after full checks.

### Task 3: Configuration and business migration (root after inventory)
Files: src/env/client-config.ts; src/client/migrate.ts; src/store/sqlite.ts and schema migration; test/client-config.test.ts; test/client-migrate.test.ts.
- [ ] Define platform-independent resolver with explicit LOFIBOT_HOME override and a stable default; all hosts and CLI use it, no cwd-dependent implicit profile.
- [ ] Import legacy bot profiles, named teams/members/devices/offers/triggers/turns and native project/draft state into versioned Store records with stable source mappings.
- [ ] Test transaction rollback, repeated import, conflicting identities, interrupted turns, credential references and backup verification; never assume old named teams equal execution TeamRecord.
- [ ] Unify settings loader/version and read/write API; model/permission changes have explicit effective lifecycle semantics.

### Task 4: One shared UI and dsh adapter
Files: src/client/web/*; integrations/deepseek-harness/*; scripts/copy-assets.ts; client frontend tests.
- [ ] Extract tested legacy panel behavior into maintained shared modules, replacing sidecar /api/bots routes with shared backend calls.
- [ ] Add native-client project/files/Git/terminal/draft/approval experiences to the same components and state model.
- [ ] dsh adapter only loads the shared UI and transports authorized host capabilities; no model fallback, bots.db, per-turn home, separate UI renderer or business sidecar.
- [ ] Test keyboard/IME, reconnect/replay, two simultaneous hosts, profile selection, backend shutdown and feature parity.

### Task 5: WebView desktop host
Files: desktop host, bundle scripts, native capability worker and desktop acceptance tests.
- [ ] Replace Rune view layer with WebView loading exactly the shared frontend bundle; retain secured native capability boundaries.
- [ ] Connect to existing profile backend, launching only if absent; prevent duplicate schedulers with OS-backed ownership rather than stale PID assumptions.
- [ ] Verify moved/packaged app, macOS 13 minimum, input method, terminal lifecycle, projects and file/Git security.

### Task 6: Remove obsolete code and integrate
Files: src/ui/*, src/cli/ui.ts, src/gateway/web.ts, legacy MCP dashboard, superseded Rune views/sidecar/config/stores; CLI/docs/tests/build workflows.
- [ ] Delete obsolete routes, command registrations, dependencies and tests of removed products; keep gateway API and CLI operations.
- [ ] Only after replacement parity and source snapshot verification, remove legacy source copies from active workspace; backups remain ignored and restorable.
- [ ] pnpm typecheck; pnpm lint; pnpm test; native build and shared UI dual-host acceptance; independent code/security/QA review.
- [ ] Open scoped PRs and observe required CI. Merge only with necessary owner approval; verify integration and final goal requirements before completion.

## Initial evidence
Source archive SHA-256: d434de22e3bc4026f4c5e341af5e81161a1fa90d1a002aaf5c5d3629d3b1c9eb. Archive and verified full-history bundle are in original workspace .super-agent/unified-client-backup. Baseline typecheck exited 0. Initial sandboxed lint could not create a tsx IPC pipe; retry needs permitted execution. Full offline suite is running; no pass claimed.
