# M1 Tool System Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use subagent-driven-development or executing-plans to implement task-by-task, with TDD and independent review.

**Goal:** Implement owner-approved 01-design.md and close audit B01–B15 with executable evidence.
**Architecture:** Catalog is the sole discovery/authorization source; executor validates, claims and observes calls. Domain handlers retain ACL/approval checks. Real bounded child executions replace timer-only success.
**Tech Stack:** Node22, TypeScript, pnpm, Vitest, MCP SDK, OpenTelemetry, SQLite.

## Global constraints

Owner approved design on 2026-12-02. Implementation base origin/main 49aad78c9f09816be71e1f161790d9f025410d00; audit remains historical a91f643. One concern per PR, no main commits/force pushes/protection bypass. Runtime policies, memory ACL, PR/fill approvals remain enforced. No production restart or external sending. Only root updates state/master plans. Existing PR274/276/278/279 are independent; trace changes must preserve compatible APIs. Every behavior change starts with a failing real-path test. No hidden scope reduction: all tasks remain required until acceptance.

## File ownership and task order

### Task A — Tool-call protocol (parallel independent slice)
Files: src/harness/model.ts, src/harness/loop.ts, new src/harness/tool-calls.ts, test/tool-call-protocol.test.ts. Owner protocol implementer in .worktrees/tool-call-protocol.
Interfaces: validateToolCalls(value: unknown): ToolCall[]; throws safe protocol error for malformed/duplicate IDs. Both adapters and runTurn consume it; reject the entire malformed batch before execution. A turn must not execute a repeated call ID on a later step. No global dedup across turns. Preserve valid images/replay and provider conversion.
- [ ] Write fetch-stub HttpOpenAI/Anthropic tests for null/arrays/scalars/empty names/IDs, duplicate IDs, mixed batches; real runTurn fixture counts executor calls and verifies zero side effects for invalid batches.
- [ ] Run pnpm run test test/tool-call-protocol.test.ts and save expected failures under /private/tmp/lofibot-tool-implementation/protocol-red.txt.
- [ ] Implement shared parser/batch validation, apply before journal/tool dispatch, add structured safe error code without raw args.
- [ ] Run focused model, memory/approval replay, Phoenix suites; typecheck/lint/full offline test before PR.
- [ ] Commit scoped implementation and report SHA/evidence; independent review before PR integration.

### Task B — M9 bounded UTF8 output (parallel independent slice)
Files: src/env/local-env.ts, new src/env/bounded-output.ts if justified, test/local-env-output.test.ts. Owner env implementer in .worktrees/tool-env-output. No approval or file-path behavior changes.
Interfaces: shell return code/stdout/stderr preserved; maxOutputBytes bounds each returned stream including marker, UTF8 remains valid at chunk/truncation boundaries.
- [ ] Write subprocess tests split UTF8 across chunks, CJK byte caps, stdout/stderr independent limits, exact cap/zero output, timeout existing semantics.
- [ ] Run focused test and preserve RED output.
- [ ] Implement byte-bound per-stream decoder; preserve process-group cleanup and redaction.
- [ ] Run LocalEnv/symlink/hardening tests and all required gates before PR; commit only owned files.

### Task C — MCP discovery/cancellation (parallel independent slice)
Files: src/harness/mcp.ts, test/mcp-source.test.ts, test/mcp-invoke.test.ts, new test/fixtures MCP protocol fixtures. Owner MCP implementer .worktrees/tool-mcp-runtime. Artifact security is separate subsequent commit/PR; do not mix.
Interfaces: existing McpToolSourceLike compatible, optional refresh/diagnostics only if needed. Invoke requires a discovered exact name; failed discoveries retry; list_changed invalidates catalog. Deadline propagates AbortSignal and timeout is controlled OUTCOME_UNKNOWN, retryable false after request sent. No claim that server cancellation undoes effects.
- [ ] Write stdio fixture tests undiscovered name zero calls, discovery recovery/change invalidation, on-deadline cancellation and ignored-cancel late result classification.
- [ ] Run and preserve RED tests.
- [ ] Implement discovery state/allowlist and cancellation without duplicate requests or automatic retries of unknown work. Keep schema names stable for integration; aliases handled later in catalog.
- [ ] Run MCP config/source/runtime/invoke suites and required gates, scoped commits separating discovery and cancellation; report evidence.

### Task D — Catalog/schema/executor foundation (after A, can prepare while A–C run)
Files: src/harness/tools.ts facade; new src/harness/tools/{types,catalog,validation,executor}.ts; package.json/pnpm-lock.yaml; builtin extraction files; test/tool-catalog.test.ts and test/tool-validation.test.ts. Root coordinates implementer.
Interfaces: ToolCatalog snapshots definitions/status/reasons; ToolExecutor resolve→current permission→schema→handler, compatibility invoke returns original payload. One direct locked validator, no remote refs/defaults/coercion. Memory/MCP pass same boundary. Execution context is host-built, not model args.
- [ ] Convert audit main-contracts into Vitest failures: wrong command/missing body, unknown MCP, unavailable teams/publisher, stopped foreign jobs; assert handler I/O remains zero.
- [ ] Implement strict per-tool required/optional schemas; nested approval schemas, memory schemas and members array/legacy replay compatibility; controlled errors.
- [ ] Extract handlers by domain preserving ACL/approval logic; remove create_worker from new model surface; false capabilities unavailable with diagnostics.
- [ ] Add CLI tools --role/--json with no-discovery default and explicit discovery mode, no model/network runs by default.
- [ ] Run matrix role/config/restriction/sessions, validation error secret tests, full gates and independent code/security review.

### Task E — Job/Team real execution and cancellation
Files: src/harness/jobs.ts (new), team.ts, loop.ts, tools/builtin/worker.ts, src/shared/{types,ports}.ts, src/store/{schema,sqlite}.ts, runtime.ts, env workspace lease adapter, job/team/regression tests. Serial ownership after protocol and catalog integration.
Interfaces: durable Job execution identity/task/owner/executor, lifecycle outcome distinct from completion delivery; bounded child session uses host authorization. Child cannot parent-report/approve/publish/subscribe/delegate recursively or access memory/read_object; explicit input manifests/artifact handoff. Speculative spawn disabled.
- [ ] Port jobs-audit queue barriers to deterministic Vitest (wait for pending condition, no fixed sleep as proof); foreign stop, pending stop, restarted stopped pending, team/job mismatch all RED.
- [ ] Implement cancellation/receipt CAS and dequeue checks; preserve normal succeeded pending recovery. Stop returns actual terminal or cancel_requested status.
- [ ] Add schema migration for real child attempts; legacy timer-only running records become unavailable, never auto-success; preserve historical rows.
- [ ] Implement bounded child model turn task with own session/workspace; at least two tasks produce distinct real outputs. Parent termination revokes leases and cancels. On restart, interrupted child turns are unknown unless an explicit durable checkpoint proves safe continuation; the current text-only executor has no such checkpoint, so it must not replay them. The parent can inspect the retained result/unknown state before starting a new task.
- [ ] Team aggregates job facts; complete_team refuses running members. Add failure/budget/cancel/sandbox/artifact/memory denial tests.
- [ ] Run full gates, independent code/security/QA; small PRs for ownership, state machine, child execution, team aggregation.

### Task F — Artifact security and provider names
Files: new src/harness/artifacts.ts or M9 artifact adapter, src/harness/mcp.ts, catalog integration, M2 metadata storage/tests. Serial ownership after C.
- [ ] RED fixture tests unredacted resource text, symlink directory escape, unsafe modes, per-call and cumulative limits, MIME mismatch classification, long-name mapping/collisions.
- [ ] Implement predecode bounds, private no-follow storage, quota and ACL artifact metadata, retention references and cleanup; no automatic deletion of referenced artifacts. Maintain spill/image compatibility.
- [ ] Normalize provider names to stable bounded aliases with collision checks; schema snapshots reject stale calls rather than silently adapting.
- [ ] Add LocalEnv read-size cap without weakening descriptor checks. Run all artifact/MCP/memory/path suites and full gates; independent security review.

### Task G — Executor facts, trace and diagnostics
Files: tools/executor.ts, tools/audit.ts, harness/tracing.ts, loop.ts, runtime.ts, cli diagnostics, versioned desktop tool events if compatible with PR276, docs/PHOENIX.md; tracing/transport tests.
- [ ] RED real runTurn tests model_failed/exit1/approval_wait/budget_exhausted and complete manifest under long history; host deferred call must have exactly one tool execution span.
- [ ] Add host turn/step/execution IDs and durable receipts; trace registered tool name, safe error/outcome, separate catalog/history budgets. No raw exception/secret export.
- [ ] Expose requested/initialized/export_failed diagnostics without requiring collector success for execution. Preserve approved PR278/279 APIs when integrated separately.
- [ ] Verify CLI diagnostics and desktop start/result/hold events independently from Phoenix; no invented historic payloads.
- [ ] Full offline tests/typecheck/lint/build/coverage as required CI, independent code/security/QA review. Record live limitations, PR URLs/CI and postmerge verification.

## Review and delivery

Each small concern gets RED/GREEN evidence, scoped commit, independent spec/code review (security for untrusted input/I/O). Required local typecheck/lint/test before opening PR; observe exact-head CI before ordinary merge, retain owner merge gate for high-risk changes. Do not present a partial slice as entire redesign complete. Final acceptance maps each B01–B15 to code/test/review/PR/integration evidence.
