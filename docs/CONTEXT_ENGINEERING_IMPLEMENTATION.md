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
- [x] Extend src/harness/session.ts, test/context-journal-cursors.test.ts.
- [x] Test legacy raw rows, append IDs, reopen, corruption/duplicates and deferred receipts.
- [x] Do not alter SQLite schema or rewrite historical rows.

### Task 2: context foundation (M1)
- [x] Add src/context/types.ts, budget.ts, builder.ts and test/context-engineering.test.ts.
- [x] Expose buildContext(input), estimateMessages(messages,tools), validated ContextBudgetConfig, ContextBudgetError.
- [x] Test tokenizer failure fallback, UTF-8 text, schemas, arguments, results, image reserve, mandatory core rejection, optional memory budget and tool integrity.
- [x] Add provider output reserve support without changing default legacy direct-client behavior.

### Task 3: persistent compaction and reconstruction (M1)
- [x] Add src/context/compaction.ts and test/context-compaction.test.ts.
- [x] Validate the complete structured summary; tool-free bounded summarizer with timeout and limited retry.
- [x] Persist only successful summaries with stable firstKeptEntryId and parent summary reference.
- [x] Test repeated incremental cuts, missing/corrupt checkpoints, restart and pending tool calls.

### Task 4: invocation integration (M1/M3/M6)
- [x] Route ReAct, assessment, Dream/AutoDream and authorized reply preview through builder/budget.
- [x] Inject existing scoped memory as optional references; preserve latest request and complete tool batches.
- [x] Expose per-runtime context configuration and manual compaction without modifying Ticket lifecycle.
- [x] Test real Harness with deterministic model, no cross-session journal access, failure downgrade and scoped retrieval.

### Task 5: metrics, regression and long-horizon evaluation
- [x] Persist aggregate token/compaction metrics via existing Metrics.
- [x] Add deterministic 500-step benchmark including multiple compactions, large results and restart; report observed timings and limits, never infer semantic summary quality from fixtures.
- [x] Run pnpm typecheck, pnpm lint, pnpm build, pnpm test and formatting check.
- [x] Independent code/security/QA reviews; resolve findings before PR integration.

## Subsequent phase acceptance

Memory integration must demonstrate query-selected Notes/Wiki references and failure downgrade without weakening evidence validation. Multi-agent tests must use separate Router/Worker journals and project scopes; structured worker report propagation reuses existing reports rather than copying transcripts. Adaptive budgeting and optional branch summaries follow only after these core gates.

## Database migration and rollback

No SQL migration is planned: cursor and compaction fields live in existing message JSON payloads. Legacy entries remain readable. Old runtimes ignore role-less compaction entries; roll back code without deleting journal records. UUID rows and legacy cursor computation must agree between active SQLite and closed-store JSONL reads.

## Validation status

Implementation is complete on the feature branch; final whole-suite verification and PR integration are recorded below. No production rollout or live-model summary-quality result is claimed.


## Implementation report (2026-12-01)

### 1. Implemented architecture

M1 Context Builder gates every completion, classifier and visible stream, including custom Model implementations at existing call sites. ReAct rebuilds before each step, using the latest valid journal checkpoint plus recent original history. M6 remains the authority for Notes/Wiki/claims, Dreaming, evidence qualification and hybrid recall. No new orchestration loop or provider compaction API was introduced.

### 2. Changed files

```text
docs/CONTEXT_ENGINEERING_IMPLEMENTATION.md
docs/MODULES.md
src/cli/main.ts
src/context/budget.ts
src/context/builder.ts
src/context/compaction.ts
src/context/index.ts
src/context/invocation.ts
src/context/session.ts
src/context/types.ts
src/core/assessment.ts
src/harness/desktop-reply-preview.ts
src/harness/loop.ts
src/harness/model.ts
src/harness/prompt-sections.ts
src/harness/session.ts
src/harness/tools.ts
src/memory/auto-dream.ts
src/memory/dream.ts
src/memory/long-term.ts
src/memory/notes.ts
src/memory/tools.ts
src/memory/transcript.ts
src/metrics/metrics.ts
src/runtime.ts
test/context-budget.test.ts
test/context-hybrid-retrieval.test.ts
test/context-invocation.test.ts
test/context-journal-cursors.test.ts
test/context-journal-retrieval.test.ts
test/context-memory-selection.test.ts
test/context/compaction.test.ts
test/context/journal-atomic.test.ts
test/context/long-horizon.test.ts
test/context/session.test.ts
test/routines.test.ts
test/visible-model-stream.test.ts
```

### 3. New interfaces

- `buildContext`, `assertToolProtocol`, `ContextBudgetError`, `ContextBuildResult` and validated `ContextBudgetConfig`.
- `createTokenEstimator`, `resolveContextBudget`, `prepareCompletion`, `completeWithContext`.
- `buildSessionContext`, `planCompaction`, `compactSession`, `rebuildContext`, `CompactionSummary`, `CompactionRecord`.
- `Model.contextBudget`, `Model.tokenEstimator`, `CompletionRequest.maxOutputTokens`.
- `SessionJournal.append` returns its stable entry; `appendCompaction` performs transactional compare-and-append.
- Optional scoped hybrid candidate restriction and current-session `read_context_entry` citation tool.

### 4. Database changes and compatibility

No SQL schema version or migration. New IDs, parent IDs, timestamps, spill previews and role-less compaction records use existing journal JSON bodies. Old numeric SQLite evidence IDs and original rows are untouched. Old clients ignore compaction records without a model role. Legacy rows receive deterministic IDs without rewriting stored evidence.

### 5. Context lifecycle and configuration

System/role instructions, current task/request and original tool batches are mandatory. The bound Ticket goal, authorization scope, human guidance and state are reloaded independently on each step and cannot be removed by a generated summary. A valid execution summary precedes recent history as explicitly untrusted reference data. Curated navigation plus task-selected Notes/Wiki/hybrid references are optional and dropped whole when needed. Tools, argument JSON, result JSON, framing and revalidated images all enter the budget. Output and safety reserves remain unavailable to input.

Runtime accepts `RuntimeOptions.contextBudget`. Standalone provider clients and Runtime read `LOFIBOT_CONTEXT_BUDGET`, for example:

```sh
LOFIBOT_CONTEXT_BUDGET='{"contextWindowTokens":32000,"reservedOutputTokens":4000,"safetyMarginTokens":2000,"targetInputTokens":22000,"keepRecentTokens":4000,"maxSummaryTokens":2000}' pnpm lofibot serve
```

The 200K configuration is a configurable example default, not automatic discovery of an unknown model's actual capacity. Operators must configure the actual model/window/output limits. Native provider tokenizers can be supplied through the port; the included fallback is a conservative UTF-8 byte bound, not a learned tokenizer.

Manual operation uses `lofibot compact --session <id> --focus <text>` or `/compact --session <id>`. It uses only Store, Journal and the summarizer, rejects running sessions, and never initializes MCP/execution adapters. In-process callers use the serialized `Harness.compact` API. A raw `/compact` turn also requests compaction at the next safe boundary.

### 6. Memory integration and evidence retrieval

Keep the existing curated index as bounded navigation; select detailed excerpts with shared lexical normalization, scoped vector similarity and one existing Wiki association hop. Detailed selected references take priority over a crowded navigation index. Existing legacy LTM hybrid ranking is reused only for eligible Worker sources, filtering before embedding backfill and spill grants. Cross-ticket sources require exact nonempty original thread provenance contained in the reader scope. Missing/legacy provenance stays Ticket-local; Router legacy recall remains disabled. Retrieval errors preserve basic execution and curated navigation.

Active AutoDream publications and manual note changes share this same retrieval path. `memory_note_vectors` stores only derived scope-local vectors, keyed by source digest and provider identity. Source snapshot writes invalidate the cache transactionally; draft publication, correction, deletion and restoration therefore cannot reuse a stale source vector. Pending drafts are excluded. Missing or failed embeddings fall back to lexical selection, and read-only inspectors do not require cache writes. No AutoDream knowledge is duplicated into legacy `ltm`.

Summaries retain stable original entry references. `read_context_entry` resolves only the caller's own original UUID/legacy entries in redacted pages of at most 2,000 characters; it rejects compaction records, foreign sessions and extra session arguments. Existing memory_transcript, scoped Notes/Wiki and read_object remain available under their original permission rules. Compaction never writes Notes, claims or long-term memory.

### 7. Compaction algorithm

Count backwards from the newest history to keepRecentTokens, prefer complete user turns, and split huge turns only between complete assistant/tool batches. Retain the current user anchor across repeated split-turn compactions. Incremental summaries consume the previous summary plus newly covered entries and evidence, not all old verification records. Large summarizer inputs shrink to a bounded oldest complete prefix. Validate structured fields, cited source existence and original-evidence eligibility; synthetic TASK/REPORT envelopes cannot establish verified facts. No tools are available to the summarizer. Two bounded attempts use abort signals; failure does not append a checkpoint.

### 8. Recovery mechanism

A checkpoint stores firstKeptEntryId, covered IDs, original-prefix digest and optional retained user anchor/previous checkpoint ID. Recovery checks the cursor and digest and falls back to an older valid checkpoint. An unresolved newer tool batch does not erase a valid older summary. Its replay projection retains real receipts and labels missing outcomes explicitly UNKNOWN, transient and requiring reconciliation; it neither appends a durable receipt nor executes a tool. Ambiguous duplicate/orphan protocol records still fail closed. Rebuild never executes tools or fabricates success. Transient UNKNOWN projections cannot be read as original evidence with read_context_entry. Images bind to stable result entry identity, not reusable provider call IDs.

SQLite compare-and-append uses the existing writer transaction and verifies the journal snapshot before commit. JSONL compaction publication runs only after SQLite commit, so rollback cannot leave a usable phantom checkpoint. If JSONL mirroring itself fails, SQLite retains the committed checkpoint and a diagnostic reports mirror lag. SQLite and JSONL are not a distributed atomic commit; this existing dual-storage limitation remains explicit.

### 9. Verification evidence

- Cursor regression: 71 tests passed during prerequisite development.
- Invocation/memory/provider regression: 106 tests passed before integration.
- Final context/metrics scoped gate: 63 tests across 11 files passed.
- Previously failing desktop/runtime/routine acceptance: 133 tests across 13 files passed.
- Merged Phoenix/context gate: 75 tests across 13 files passed; standalone configuration/Phoenix gate: 34 tests across 4 files passed.
- Independent code review reproduced and verified fixes for split anchors, unfinished tool protocol, reused image call IDs, incremental evidence growth, rollback parity and MCP-free manual execution.
- Independent security review approved the implementation at 579ef4a after source-provenance and synthetic-evidence fixes; the Phoenix integration delta was independently approved at df5f0ca. The final canonical-task pin1494e40 was independently approved by both reviewers; its3session tests passed. All implementation review findings are resolved.
- Final full local gate on code head1494e40: `TMPDIR=/private/tmp pnpm test -- --maxWorkers=1 --pool=threads` exited0:229files passed,6skipped;2320tests passed,68skipped;525.14seconds. `pnpm typecheck`, `pnpm lint` (639tracked files), `pnpm build` and `pnpm format:check` passed. Required PR/CI status is appended below when observed.

### 10. Performance and observability

The deterministic 500-step fixture includes a 100K raw tool result/spill, one verification record per step, failed work, newer constraints, multiple compactions, store reopen and a separate read-only recovery process. Observed run: 4,563 ms, 37 compactions, maximum estimated input 6,985 tokens, 500 unique simulated executions. Timings vary by host load. This is a state-continuity benchmark, not proof of semantic summarization quality or exactly-once external side effects.

Metrics persist cumulative estimated system/tools/task/history/summary/memory/retrieval/input/output-reserve counts, compaction attempts/success/failure/duration and estimated before/summary sizes, memory retrieval timing/empty counts, and overflow rejections. Ratios and empty rates can be derived from aggregate counters. These are estimates, not provider billing usage or quality scores.

### 11. Known limitations

- Live model configuration preflight returned configured=false, so real-model summary quality, learned semantic embedding quality and model-specific cost have not been benchmarked here; default hashed embeddings retain their existing limits.
- An interrupted external side effect without a durable receipt remains an existing Runtime reconciliation problem. Context rebuilding does not establish exactly-once external execution.
- Optional branch summarization is not implemented and is not required for this core release.
- Unsupported/huge mandatory inputs are rejected instead of dropping current constraints or violating the model window. Summarizer failure continues only while the original context fits the hard limit.
- Router tool results remain inline because Router lacks read_object authority; oversized mandatory Router content is rejected safely.
- Journal context reads still load the session history before selection; normal appends use a bounded authoritative physical-tail read under the writer transaction. Month-scale indexing/streaming performance is a separate optimization target.

### 12. Recommended next iteration

Run a separately authorized real-model summary-quality evaluation with an exact-identifier/constraints/evidence rubric; tune per-model budgets/tokenizers from actual capacities. Measure month-scale journal selection and retrieval quality, then add optional branch summaries without changing the evidence or Memory/Compaction boundaries.

## Follow-up decision: token policy and active-memory retrieval

The owner delegated the policy choice after comparing 80%/six turns/2K with the current design. Keep token-driven selection: a 75% window trigger, 70% post-compaction target, approximately20K recent tokens with complete tool batches, and an8K summary maximum. A2K summary cap is configurable. A fixed-six-turn policy is not implemented or presented as an existing configuration switch; it is intentionally not the default. Turn sizes vary; a maximum is not a required generated summary size. This is an architectural trade-off, not a claimed live-model quality result.

Correct the existing min(trigger,target) conflation. Crossing the trigger starts compaction; subsequent rounds work toward the lower target. The hard input capacity and200-entry secondary trigger still apply.

Close the active memory loop within the existing Notes source of truth, rather than copying knowledge into the legacy ltm store. Add a SQLite-derived vector cache keyed by exact authorized scope, content digest and embedding provider identity. AutoDream, manual edits, corrections, deletion, draft publication and restoration use the same source snapshots; retrieval invalidates/rebuilds derived vectors from current content. Unpublished drafts are not indexed. Never query another scope to find candidates. Provider failures fall back to lexical selection without serving stale content.

### Follow-up execution and acceptance

- [x] Add red tests separating trigger from target and proving compaction begins at the configured threshold.
- [x] Update builder/session policy, keeping hard limits and protocol validation.
- [x] Add red active Notes tests for vector-only recall, SQLite reopen, content/provider invalidation, deletion, unpublished draft isolation and lexical fallback.
- [x] Add derived vector cache and reuse existing EmbeddingPort/cosine in Notes selection; route runtime embeddings configuration to SessionMemory as well as legacy LTM.
- [x] Add AutoDream integration: evidence-backed publication, semantic-only retrieval, explicit correction, deletion and denied other scope. Hash vectors remain the deterministic offline baseline; injected semantic providers are tested separately without claiming live provider quality.
- [x] Run affected memory/context/Runtime tests, typecheck, lint, build and full offline suite; obtain independent review. PR publication follows the verified gate.


### Follow-up review corrections

Automatic review findings were checked against source and reproduced before fixes. The update also preserves the Anthropic8,192 output default through invocation wrappers, propagates forced compaction errors, inherits manual compaction model budgets, keeps persistence errors outside summarizer retries, handles zero recent-token budgets, and preserves memory category metrics after image accounting. New cold digests carry complete archived-ticket provenance; legacy/mixed unknown digests remain denied. Dreaming trims optional inputs and splits evidence before the hard gate; unchanged irreducible inputs are explicitly blocked until context/configuration changes, while unfinished manual writes remain pending drafts.


### Follow-up validation (2026-12-01)

Independent code and security reviews approved the follow-up source changes, including legacy-prefix mirror ordering. Typecheck passed; lint passed with all 644 tracked files (including the five newly staged files). Build TypeScript compilation and asset copying passed; asset copying used `node --import tsx scripts/copy-assets.ts` because the tsx CLI IPC socket is unavailable inside the restricted sandbox. Format checks passed. The original two remote-progress tests passed in isolation.

A restricted full-suite run could not exercise loopback/socket and nested sandbox probes; it is not a passing acceptance gate. The full host-capable verification then passed: 233 test files passed, 6 skipped; 2,355 tests passed, 68 skipped; exit 0 in 419.41 seconds. No live-model evaluation was performed.

Updated deterministic 500-step fixture: 4,621 ms, 37 compactions, maximum estimated input 10,461 tokens, 500 unique simulated executions. These numbers supersede the earlier benchmark for the follow-up policy; they do not measure real-model summary quality.

## Real-provider merge acceptance (2026-12-02)

### Provider and configuration

`EmbeddingPort` keeps its synchronous cache-read API and adds optional asynchronous `prepare(texts)`. The worker/router harness awaits scoped Notes preparation before building context. `HttpEmbedding` calls an OpenAI-compatible embeddings endpoint in bounded batches, normalizes finite nonzero vectors, validates indexes/dimensions and bounds response size/time. HTTPS is required except loopback HTTP; redirects are rejected. Provider identity includes endpoint/model/dimensions, never API credentials. The memory redactor runs before transmission. Source and authorization are rechecked after awaits; retrieval failures degrade to lexical selection.

To enable a learned embedding service, set these in the Runtime environment:

```sh
LOFIBOT_EMBEDDING_PROVIDER=openai
LOFIBOT_EMBEDDING_BASE=https://your-embedding-service.example/v1
LOFIBOT_EMBEDDING_MODEL=your-model-id
LOFIBOT_EMBEDDING_API_KEY=your-service-key
LOFIBOT_EMBEDDING_TIMEOUT_MS=15000
```

`LOFIBOT_EMBEDDING_DIMENSIONS` is optional (1–4096). `LOFIBOT_EMBEDDING_FLOOR` retains the configurable cosine floor; `LOFIBOT_SEMANTIC_RECALL=0` disables retrieval vectors. Explicit `RuntimeOptions.embeddings` still wins. Incomplete explicit HTTP configuration fails at startup; absent configuration keeps the offline hashed default and makes no network requests. Production credentials/endpoints are never silently inferred from chat-model credentials, and the evaluation does not install a permanent service or change a running deployment.

The SQLite cache retains unchanged vectors across updates and reopen. Full redacted source content plus the embedding-prefix policy determines invalidation; model input uses a deterministic 24K-character prefix, including path, to bound cost without allowing one large valid Note to disable the entire scope. Pending drafts and foreign scopes are excluded. Remote preparation currently serves active Notes/Wiki/Claims retrieval; legacy synchronous LTM remains a compatibility path and degrades to lexical recall on unprepared vectors.

### Observed learned-model quality

Reports are committed under `docs/evaluations/`; inputs contain synthetic data only.

- `scripts/context-quality-eval.ts` uses the configured real model, runs two incremental compactions, closes/reopens SQLite and checks recovery. With `auto/minimax-m3.1-flash`, all 23 fixture checks passed in 55,651 ms. Goals, exact identifiers, constraints, the E_LOCKED failure, pending work, corrected deadline and evidence references survived. Summaries used 5,692 and 7,066 conservative estimated tokens (UTF-8 byte fallback), within the selected 8K cap. This is a small state-preservation fixture, not a broad benchmark or provider billing measurement.
- `scripts/memory-semantic-eval.ts` uses the HTTP provider against a real pretrained `sentence-transformers/paraphrase-multilingual-MiniLM-L12-v2` (384 dimensions, CPU). Six English paraphrase/Chinese-to-English queries over six scoped Notes achieved 6/6 top-1 matches, compared with 0/6 for the hashed baseline on this deliberately semantic fixture. SQLite reopen, deletion and foreign-scope isolation passed. This sample does not establish general retrieval accuracy.
- The learned model was downloaded into temporary evaluation storage and exposed only on a loopback HTTP fixture. The Python evaluation environment used sentence-transformers 3.4.1; it is not a production dependency. Both TypeScript evaluation scripts accept ordinary configured endpoints and can be rerun against a production-selected provider.
- Initial live attempts also surfaced gateway 502/timeouts, output truncation with a smaller cap, and ambiguous verified-evidence instructions. Failed runs were not counted as passing. The prompt now explicitly restricts verifiedFacts citations to the supplied evidence array; tool/assistant originals remain available only for permitted non-verification references.

### Final review corrections

Nested summary extensions are stripped before budgeting/persistence. A target above the trigger is clamped below it to avoid immediate repeated compaction. Appends validate the physical tail and update only the indexed session heartbeat. Synthetic interrupted/recovered records remain replayable but cannot be cited as original evidence; `read_context_entry` uses raw original records rather than projected deferred answers. Dream preserves error/write receipts, rejects replacement promotions when their existing index was omitted, and keeps assertions outside caught model callbacks. Replacing an expanded cold digest revokes previous body grants in the same transaction, preventing old capabilities from exposing newly unauthorized sources.

The final full-suite and PR review outcomes are recorded below after verification.
