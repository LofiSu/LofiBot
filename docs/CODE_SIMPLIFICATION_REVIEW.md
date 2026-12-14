# LofiBot layered simplification review

Initial review: 0 Important defects, 2 Nit maintenance groups, 1 Pre-existing architecture gap. This is a simplification audit, not proof that all code is minimal.

## Scope

Baseline/head: `36663f6f59d44b5777ff360b1733b6a5a79ab5ab` (current fetched main). User separately authorized adopting layered-code-review and fixing redundant code. Follow CLAUDE.md, M0–M11 boundaries and the pinned upstream skill. Two fresh read-only auditors searched dead code and duplication; the main reviewer challenged their candidates against callers and tests. Initial source diff independently approved by code and security reviewers; expanded dispatch removal independently approved at `d823e81982e1c2408cd0e2793526558d9a2dfe7d`.

## Verification

- `pnpm install --offline --frozen-lockfile`: 211 packages reused, no downloads.
- `pnpm typecheck`: passed.
- `pnpm lint`: passed, 621 tracked files.
- Initial `pnpm test -- --maxWorkers=1 --no-file-parallelism`: 2259 passed, 68 skipped, 2 failed. Both failures compare macOS `/var` temporary paths with canonical `/private/var` paths (evolution-evaluator-packaging:135, sandbox-probe-assets:151). Source edits began while this command was running, so it is not claimed as a fully isolated pristine baseline. Rechecking with canonical TMPDIR; assertions remain unchanged.

## Findings before edits

All findings below are pre-existing on the baseline, not introduced by this change.

1. **Nit — unused alternate entry points.** Repository-wide source/test/script searches find declarations but no callers for Runtime.residentIngressBegin (`src/runtime.ts:3641`), Store.requeueUnknownOutcomeOutbox (`src/store/sqlite.ts:1189`), Store.requeueSending (:1226), DEFAULT_PROACTIVE_CONFIG (`src/harness/proactive.ts:79`), UiCommandRegistrar/registerUi (`src/cli/ui.ts:19/:113`), registerRemoteNodes (`src/harness/mesh-runtime.ts:226`), MockFixtureProposer (`src/evolution/train-proposer.ts:90`), reserveEvalUnits/assertMaxCandidatesNotExceeded (`src/evolution/budget-ledger.ts:62/:146`), loadSearchDataset (`src/evolution/dataset.ts:508`), writeJsonInsideTrustedRoot (`src/evolution/io.ts:71`), assessWithRouter (`src/core/assessment.ts:89`), unrest (`src/gateway/limits.ts:84`) and listMembers (`src/harness/team.ts:117`). Current paths use bounded admission, effect-scoped retry, normalizer-owned defaults, direct runUi, real mesh registration, TrainFailureProposer, search-specific budget/dataset APIs, and getTeam. Remove the unused alternatives and stale references. No tests call these entries; no regression test is deleted. Runtime is exported at the package top level, so residentIngressBegin removal narrows that public class; other removals also narrow undocumented deep APIs; no repository consumer or supported top-level named export uses them.

2. **Nit — duplicated implementation and contracts.** Three identical inspection IIFEs in `src/cli/main.ts:664/:1042/:1108` repeat read-only Store lifetime and native-workflow detection. `src/runtime.ts:2935–3000` splits the same predecessor search across complementary latest-state guards and then a fallback helper. `src/harness/loop.ts:1098/:1127` repeats the same turn-input structural type. Consolidate each at its current owning module; preserve exceptions, close/finally, predecessor precedence and the ended-latest fallback. These are maintenance improvements, not claimed observed failures.

3. **Pre-existing — disconnected dispatch subsystem.** `src/dispatch/**` is 1,521 lines, imported by a dedicated test but no other production module or script. Open PRs #177/#187 target its integration. The owner explicitly chose “删除未接入实现，当前项目优先轻量” on 2026-12-01. Remove all six dispatch modules, their exclusive test file and configuration guide; retain actual GitHub channel ingress and remote mesh dispatch. The 414-line deleted test file covers only this removed feature: DNS pinning/redirect limits, bounded fetch, GitHub auth/config validation, dedupe, low-risk proposal ingestion and bounded scheduler behavior. Those dispatch-only regression guarantees are intentionally retired with the feature, not claimed to remain tested. Existing persisted documents/config files are not deleted or migrated.

## Filtered

- Barrel/public exports are not dead solely because internal source does not import them.
- A deliberately tested batching benchmark is not a runtime feature to delete.
- recentDecisions is uncalled but explicitly promised in PLAN/ROADMAP/ADR: a documented behavior mismatch needs a scoped decision.
- Large runtime/store files are a review signal, not evidence every branch is redundant. No arbitrary file-size or helper-count rules were adopted.
- Avoid desktop consolidation while PR #276 replaces that UI.

## Risk and uncovered

TypeScript source and callers were searched; this is not an exhaustive semantic proof over every path. Rust desktop, live providers, OS-specific acceptance and external deep-import consumers are uncovered. No performance improvement or full-repository minimality is claimed. Remote recovery changes require its existing crash/interleaving regressions and an independent code/security review. No production data/schema migration, credentials, branch protection or deployment change is authorized by this report.

## Next

Apply the separately authorized removals and equivalent consolidations; run affected tests and the full offline gate, independently review the exact code head, then open a normal PR. Do not merge high-risk runtime changes without owner approval and green required CI.

## Checkpoint after owner direction

Initial focused regressions: 6 files / 98 tests passed. Rechecking the two macOS temp-path-sensitive files with `TMPDIR=/private/tmp` passed 14/14 unchanged tests. Typecheck, lint and build passed. The subsequent full run was deliberately interrupted after the owner expanded deletion scope; it is not a pass. Final gate after all deletions passed; see below.

## Final verification and review

Code reviewed: `d823e81982e1c2408cd0e2793526558d9a2dfe7d`, against initial base `36663f6`. Rebased onto `a91f6435c5811d970d3cecdc316b5bfb8f434d31` as `8e5a262f431e5430b0803fe6ef576f1edd8c9e7a`; `git diff d823e81 HEAD -- src test scripts pnpm-lock.yaml tsconfig.json vitest.config.ts` is empty. Upstream changed README/site text and package description only.

- `TMPDIR=/private/tmp pnpm test -- --maxWorkers=1 --no-file-parallelism`: exit 0; 218 files passed, 6 skipped; 2,224 tests passed, 68 skipped (486.11 s). The 37 removed dispatch-only cases explain the count reduction; no surviving tests were changed.
- `pnpm typecheck`, `pnpm lint`, `pnpm build`: exit 0.
- `pnpm tsx scripts/package-smoke.ts`: 34/34 passed. Removed dispatch output is absent from dist.
- `git diff --check`: passed. No runtime dependency change.
- Independent code reviewer and independent security reviewer: APPROVE exact `d823e81`, 0 Important / 0 Nit retained; each rechecked the owner-authorized feature deletion and surviving consumers. Their discovery/challenge occurred within each reviewer context; they were independent of the author.
- Source change: 28 added / 1,735 deleted, net 1,707 TypeScript lines removed. Initial commit including the imported skill and documentation: net 1,953 lines removed.

The initial two maintenance groups are resolved; the disconnected feature is removed under explicit owner direction. No full-repository “absolute minimality”, live-provider acceptance, desktop Rust audit or external API compatibility proof is claimed. PR/hosted CI/integration status is tracked separately from these local results.

## Duplicate implementation pass — 2026-12-02

Base: `b24bb6b4632132a4ceb38f020345082bd5a26abf` (main already included context engineering when this branch was created). Three isolated task branches initially used `6190f44`; their scoped commits were cherry-picked, preserving newer main code. User authorized removing equivalent duplicate implementations, not reducing behavior or deleting unique regressions.

Discovery covered TypeScript source, scripts, tests and desktop Rust: AST function-body comparison, normalized block comparison, caller tracing, and separate domain audits. Text equality is a candidate, not proof. Checks of larger normalized bodies/blocks found no further actionable exact clones after these consolidations; this is not an assertion that all semantic duplication has been proved absent.

| Repeated implementation | Single owner / retained contract |
|---|---|
| Channel abort-resolving delay | `cli/abortable-sleep.ts`; abort resolves, timers/listeners clear |
| CLI option-value readers | `cli/args.ts`; validation stays with each command |
| Desktop request/action ID grammar | `cli/desktop-protocol.ts`; conversation grammar stays narrower |
| Exact loopback hostname matching | `shared/network.ts`; only the original CLI/UI callers trim whitespace |
| Owner-selected child environment | `env/sanitize.ts`; explicit secret opt-in stays separate from strict worker allowlisting |
| Provider preset lookup | `harness/providers.ts`; aliases and precedence unchanged |
| Feishu mode normalization | One implementation, both exported names retained |
| Decision observer and trigger strength | `core/host.ts` and existing `core/policy.ts`; hook timing/logs preserved |
| Intake after-commit conversation observer | One private scheduler; deferDelivery and captured arguments retained |
| Assignment-ended recovery notification | Existing `notifyEnded(ticket, true, false)`; no ticket-ended notification added |
| Shared role subscription operations | Independently sealed/branded ports; router-only authority stays separate |
| SQL JobRow conversion | `jobFromRow`; conversion and row order unchanged |
| Remote transport result sanitization | One send helper; caller-specific reservation/factory-failure policy retained |
| Synchronous mesh callback contract | One check; async rejected before invocation, thenables handled, exact errors retained |
| Post-dispatch state reread | One helper, invoked at the original success/failure positions; effects stay separate |
| Server-side HTML escaping | Existing escaper reused; separate browser implementation unchanged |
| Gateway test fixtures | Per-suite cleanup-aware factory; all assertions retained |
| Boundary test snapshots | Retained newer coverage, plus both intake-recovery marker variants |
| Desktop draft directory setup | One redundant consecutive directory creation removed |

Before deleting tests, compared every scenario: the prior boundary file's six cases remain in the newer file (five identical; Calendar has additional assertions); the duplicated intake first case remains, and the second is parameterized with marker absent/present. Targeted tests changed from 30 to 23 executions, removing seven duplicates, not unique cases. The stale `evolution-two-cli-rounds.mjs` is unreferenced and fails on its missing `.mjs` dataset import before running; the supported/documented `.ts` runner remains. Its diagnostic logs are not claimed identical.

Filtered candidates: strict/owner-opted environment policies are different; backup flag validation differs from raw option reading; filesystem writers differ in exclusive creation, mode, locks and failure cleanup; browser-rendered JavaScript cannot rely on host-only closures; state-owned driver teardown and tiny local predicates do not justify an added framework. Separate routing, approval, cancellation and recovery scheduling policies remain intact. No production capability, public API, dependency or persistent schema was removed.

Independent code and security reviewers inspected `5ab0988` against this base and retained zero Important/Nit findings. One EOF blank-line gate issue was corrected. Authoring and review contexts were independent; each reviewer's candidate discovery/refutation used its own shared context. Full gate evidence and final PR status are recorded below when observed; no unrun desktop build or live-provider result is implied.

Verification for this pass: `TMPDIR=/private/tmp pnpm test -- --maxWorkers=1 --no-file-parallelism` exited 0: 231 files passed, 6 skipped; 2,327 tests passed, 68 skipped (641.38 s). Typecheck, lint and build passed. Local Rust toolchain is unavailable, so native verification is explicitly deferred to CI. Production TypeScript net removal is 144 lines; tests remove seven redundant executions with unique scenarios retained. Final exact-head review, package and hosted CI results are tracked separately until observed.
