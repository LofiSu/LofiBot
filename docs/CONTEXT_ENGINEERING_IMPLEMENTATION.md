# LofiBot Context Engineering System Implementation Plan

**Goal:** Build bounded, recoverable model context for Always-on agents without merging session compaction into cross-session memory.

**Architecture:** M1 owns Context Builder, token allocation and compaction. M5 retains append-only journal persistence; M6 retains evidence-backed memory, Notes/Wiki and AutoDream. Runtime configures and coordinates these services. A compaction entry is derived data in the same journal, never a new knowledge claim or a replacement for original messages.

**Tech stack:** Node 22+, TypeScript, SQLite, existing Vitest offline fixtures.

## Constraints

- Original journal and existing tool receipts remain intact.
- Preserve role/session/project ACLs and Engine Ticket/Assignment semantics.
- All implementation changes use independently reviewed PRs from current main; no shared force-push or protection bypass.
- Offline tests never require a live model; summary quality requires a separate explicit live benchmark.
- Branch summarization is optional after the core phases.

## Architecture mapping and reusable components

Audited baseline: origin/main 6993588 (2026-12-01). Previous conversation inspected an older local feature branch; that description does not describe current main.

| Component | Current source | Reuse / required extension |
|---|---|---|
| ReAct | src/harness/loop.ts | Rebuild through Context Builder before every step, not just turn startup. Remove history slicing as primary policy. |
| Journal | src/harness/session.ts | JSONL plus messages SQLite rows; currently no entry cursor. Add persisted UUID and deterministic legacy cursor, no old-row rewrite. Preserve deferred clarification recovery. |
| SQLite | src/store/sqlite.ts | Existing ordered messages and doc transactions. Compaction fits existing journal body JSON; no new SQL table or migration required. |
| Model port | src/harness/model.ts | ModelMessage includes toolCalls, arguments and transient image attachments. Add optional provider-independent budget/tokenizer capabilities and bounded output request. |
| Assessment | src/core/assessment.ts | Tool-free structured decision, no transcript compaction. Still requires input budget gate. |
| Memory | src/memory/notes.ts, claims.ts, tools.ts | Scoped index, evidence-backed claims and transcript tools already exist. Use existing ACL-aware SessionMemory; never copy its database into prompts. |
| Dream | src/memory/dream.ts, auto-dream.ts | Existing manual and leased automatic consolidation. Keep writes, validation, evidence and leases independent of compaction. Budget calls without adding compaction events to memory evidence. |
| Spill | src/store/spill.ts, harness/tools.ts | Reuse existing scoped read_object and tool spill behavior. Do not duplicate persistence/search. |
| Streaming | src/harness/desktop-reply-preview.ts | Exact authorized reply preview; budget preflight, no history compaction. |
| Metrics | src/metrics/metrics.ts | Persist bounded aggregate context counters/usage, no prompt bodies or secrets. |

## Decisions and compatibility risks

1. Journal cursor is session-scoped and stable across SQLite/JSONL reopen. Invalid or duplicate entries are reported without logging their contents. Compaction must reject unresolved cursor boundaries and fall back to an older valid entry.
2. Summary is untrusted execution reference data in a user-role data message, never system instructions. Verified facts require resolvable source IDs from the compacted journal prefix; generated summaries never establish independent evidence.
3. Cut only at complete user turns initially; exceptionally large individual turns split at complete assistant/tool batches with the current request retained. Pending calls prevent compaction; the runtime stops before an over-budget provider call rather than silently exceeding limits.
4. Incremental summarization consumes the previous valid summary plus newly covered journal prefix. Validation, timeout, retry and post-summary budget checks precede append. Failure leaves original history and previous summary untouched.
5. No universal 200K assumption: use configured context/output limits with conservative fallback. Count system, serialized tool schemas/arguments/results, framing and images. Output and safety reserves are hard bounds.
6. Existing SessionMemory already has scoped Notes/Wiki/Claims. Builder receives selected reference data from that API; schema and evidence authority remain unchanged.
7. Context recovery is not exactly-once external side effects. Preserve existing verified tool receipts, never execute tools during rebuild; interrupted unreceipted side effects remain an existing runtime ambiguity and must not be advertised as solved by compaction.

## Implementation order and tests

### Task 1: stable journal cursors (M1/M5)
- [ ] Extend src/harness/session.ts, test/context-journal-cursors.test.ts.
- [ ] Test legacy raw rows, append IDs, reopen, corruption/duplicates and deferred receipts.
- [ ] Do not alter SQLite schema or rewrite historical rows.

### Task 2: context foundation (M1)
- [ ] Add src/context/types.ts, budget.ts, builder.ts and test/context-engineering.test.ts.
- [ ] Expose buildContext(input), estimateMessages(messages,tools), validated ContextBudgetConfig, ContextBudgetError.
- [ ] Test tokenizer failure fallback, UTF-8 text, schemas, arguments, results, image reserve, mandatory core rejection, optional memory budget and tool integrity.
- [ ] Add provider output reserve support without changing default legacy direct-client behavior.

### Task 3: persistent compaction and reconstruction (M1)
- [ ] Add src/context/compaction.ts and test/context-compaction.test.ts.
- [ ] Validate the complete structured summary; tool-free bounded summarizer with timeout and limited retry.
- [ ] Persist only successful summaries with stable firstKeptEntryId and parent summary reference.
- [ ] Test repeated incremental cuts, missing/corrupt checkpoints, restart and pending tool calls.

### Task 4: invocation integration (M1/M3/M6)
- [ ] Route ReAct, assessment, Dream/AutoDream and authorized reply preview through builder/budget.
- [ ] Inject existing scoped memory as optional references; preserve latest request and complete tool batches.
- [ ] Expose per-runtime context configuration and manual compaction without modifying Ticket lifecycle.
- [ ] Test real Harness with deterministic model, no cross-session journal access, failure downgrade and scoped retrieval.

### Task 5: metrics, regression and long-horizon evaluation
- [ ] Persist aggregate token/compaction metrics via existing Metrics.
- [ ] Add deterministic 500-step benchmark including multiple compactions, large results and restart; report observed timings and limits, never infer semantic summary quality from fixtures.
- [ ] Run pnpm typecheck, pnpm lint, pnpm build, pnpm test and formatting check.
- [ ] Independent code/security/QA reviews; resolve findings before PR integration.

## Subsequent phase acceptance

Memory integration must demonstrate query-selected Notes/Wiki references and failure downgrade without weakening evidence validation. Multi-agent tests must use separate Router/Worker journals and project scopes; structured worker report propagation reuses existing reports rather than copying transcripts. Adaptive budgeting and optional branch summaries follow only after these core gates.

## Database migration and rollback

No SQL migration is planned: cursor and compaction fields live in existing message JSON payloads. Legacy entries remain readable. Old runtimes ignore role-less compaction entries; roll back code without deleting journal records. UUID rows and legacy cursor computation must agree between active SQLite and closed-store JSONL reads.

## Validation status

Audit and implementation in progress. No production rollout, live-model summary-quality result, PR completion or integrated feature is claimed by this plan.
