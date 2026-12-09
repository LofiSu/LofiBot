# Implementation log

## Inherited verified changes
Previous turn: 27 focused tests passed; typecheck and lint passed. New tracing error attributes and status message; clearer relative path error; write_file absolutePath return; tree folding fix. Not yet proven against new live tasks.

## Current iteration
Read historical task audits and current source. Confirmed Darwin strict policy allows lexical workspace path but hide paths are canonicalized. Next: real regression through symlinked temporary workspace.

## Iteration evidence
- Real macOS alias workspace repro failed with getcwd EPERM; canonical read/write root rules fixed it. A second real Node module repro failed lstat /private; metadata-only ancestor rules fixed it while sibling content remains denied.
- Full offline run: 2281 passed, 4 tests failed, 77 skipped; one suite failed building due to missing typed agent.step_limit metric. Metric registration fixed. Independent channel/lifecycle rerun passed (prior whole-suite failures were timeouts); package tests then revealed lexical/canonical temporary-path assertions, fixed with canonical fixture roots.
- Stocks r1 (private evidence /private/tmp/lofibot-personal-stocks-20261202-r1, trace 28a0e06b3584e8eb51093e98a5a89f82): failed missing timer; Worker silently stopped at ten calls. Added failing regressions, raised Worker default to 32 and made exhaustion explicitly fail with retained journal.
- Stocks r2 (trace a7893e930c110b213c67132f6ec376bd): HTML/JSON generated, but delayed timer call was past due and 32-step budget exhausted. New prompt documents one-shot follow-up capability and persists owner deadlines before lengthy work. Node parent-metadata issue surfaced in actual tool results.
- Stocks r3: failed before Worker startup; malformed thread in dispatch created a queued ticket before subscription threw. Added end-to-end invalid-first/correct-retry regression; fix in progress.
- Integrated existing lifecycle tracing and finite personal-task runner into this worktree, preserving local error-capture and UI changes. Integrated reader/server so viewer no longer needs imports from a different checkout.
- 51 focused prompt/model-harness/memory tests passed. Reader/server/packaging: 25 passed after canonical fixture normalization. Overall goal remains incomplete; no connector or multi-day acceptance asserted.

## Latest reliability fixes
- Dispatch invalid context-thread regression reproduced a stranded queued ticket. Prevalidate exact thread key before the accept decision; corrected retry now starts a Worker (2 integration cases pass).
- Model usage: OpenAI and Anthropic adapters retain provider usage; Anthropic cached input included. Tracer writes measured OpenInference counters. Browser verified r5 trace 74cf2720c40818430a73f97575157376: 917 events, 51/51 model calls, 2,190,955 total Tokens; actual timeout reason visible. 53 focused tests passed.
- R4 had a real timer and local report delivery; runner checked too late and falsely called the past-due timer missing. Runner now observes future timer persistence during the initial run, records initial work overrun, and preserves scheduleDeviationMs. This does not establish deadline correctness.
- R5 persisted a shifted timer (original requested time missed), restarted PID 34139 -> 48760, fired the exact persisted timer, but exceeded 8 minutes. Recovery replayed the already-delivered initial assignment because kind=result did not end it. New report normalization treats ready/result/default terminal reports as waiting while a follow-up is pending. Ticket stays open, assignment ends; 33 waiting/follow-up/ports/recovery regressions pass. Core external report API remains unchanged.
- Complete second suite: 2289 pass /23 failures, predominantly ENOSPC and SQLite disk I/O after disk filled. Confirmed terminal suite before deleting only 224 test scratch roots explicitly referenced in the two terminal test logs. Manifest /private/tmp/lofibot-test-scratch-cleanup.json. Reclaimed disk from ~196 MiB to ~20 GiB; actual Personal Agent evidence retained. All 7 failed files independently rechecked: 66 pass.
- Private candidate corpus created: /private/tmp/lofibot-private-research/task-corpus.jsonl, 4069 records across 31 archive groups, including 433 owner-sent Instinct messages. Candidate message count is not task count; relay provenance and task normalization remain unreviewed. This expands beyond the initial financial/social summaries; no private text committed.
- Current full offline run: /private/tmp/lofibot-reliability-full-r3.log, exec session 5084.
- Current live run: /private/tmp/lofibot-personal-stocks-20261202-r6, exec session 97991. Must poll same process handle; do not restart because a status read times out.
- Local collector exec session 35129, current viewer 8770 session 32769. Old preview 8769 may still exist; use current in-repo viewer via pnpm trace:ui --port 8770.

## Sixth live run and whole-suite evidence
- Full r3: 230 files passed, 6 skipped; 2315 tests passed, 68 skipped. This run predates the newly discovered delivery-fallback fix.
- R6 controller completed with trace a9c82c574243000ec2e4225228828550. PIDs 72324 -> 76493. Before restart: assignment ended with waiting report; startup recovery run completed in 5 ms, no duplicate initial Worker. Persisted follow-up fired and follow-up inbox run completed in ~41 s. Requested time shifted by +102810 ms, so exact timing FAIL.
- Independent r6 numeric review: six index values match retained source; five computable percentage changes match; CSI300 missing previous bar correctly cannot be computed. Full sector/calendar/freshness review remains pending; July 3 wording is ambiguous and must be corrected.
- R6 actual local delivery contained ONLY the initial acknowledgement. Both verified result reports were plain internal Router text, not reply_user calls. Added failing protocol regression for this exact behavior. Host fallback now routes the approved Worker report through the same reply_user tool/role checks only if no reply was recorded during that report turn; never forwards the Router's internal prose.
- R6 overall remains PARTIAL/FAIL despite controller completion. New live run still needed after delivery fix. Raw public-only evidence remains outside Git.

## Continuation checkpoint
- Delivery fallback focused regression: 40 tests pass (ports, resident Router, waiting report, speculation). Original plain-internal-text case was observed failing before fix. New fallback passes through existing reply_user tool and role enforcement, suppresses duplicate delivery if Router already recorded any reply, and never sends internal Router prose.
- Full r4 currently running: session 37372, log /private/tmp/lofibot-reliability-full-r4.log. Full r3 is confirmed terminal green.
- Live R7 currently running: session 76868, evidence /private/tmp/lofibot-personal-stocks-20261202-r7. At first observation the persisted timer deadline matches the originally requested deadline. Must verify actual initial report receipt, new PID, exact timer fire, completion, no duplicate unchanged alert and independent content checks before claiming success.
- R6 JSONL artifact: /private/tmp/lofibot-personal-stocks-20261202-r6/trace.jsonl; 628 stored spans, one root, zero missing parents, readerTruncated=false. This is complete saved-event export, not reconstruction of historical capture omissions.
- Current typecheck/lint passed after model usage and waiting changes; final checks after delivery fallback remain to poll from session 83538/32545 or rerun if needed. Lint covers tracked files only; new TS files are included by typecheck/build/tests.
- No commits or pushes made. Full historical corpus, connectors, recurring schedule CRUD, full raw payload capture and complete business acceptance remain open; do not shrink goal to stocks or focused tests.

## Continued reliability audit

Added owner-scoped follow-up list/cancel/update, atomic replacement and queued-event
rechecks; expanded validated current owner evidence; fixed year-aware calendar
projection and pathless memory view. Independent reminder r2 review passed its
explicit one-shot/local-delivery scope (trace 979a1b7afdb7ded57e80bc293fe2bd79).

Scoped reviewer findings fixed: fired-but-unclaimed timer retention, pending-first
listing and durable handled-marker replay suppression. 42 focused tests passed.
R6 full suite is invalid as a success claim: 8 failures, with concurrent source
edits and timing failures. Timing guards increased without removing functional
assertions. R7 full suite and reminder r3 started with frozen source fingerprint
54515361f6d6237403b5e589f8d732cfac349b73ee53ee1170a9966260f44c66.

X r2 controller completed but business verdict remains PARTIAL/BLOCKED. One
follow-up executed after restart without duplicate outbox sends; live X remained
unavailable. New bug recorded: Router incorrectly generalized its own lack of
schedule_follow_up to whole-Agent inability before Worker scheduling succeeded.
Stable artifact delivery is also still missing.

R7 completed: 2336 passed, 68 skipped, 231 files passed/6 skipped. Reminder r3
independent scope PASS: trace 571029591879bd742dd58ec5d86e49db, 380 spans,
2144 ms start lateness, distinct PIDs, exact requested time, canceled events never
queued, one final occurrence and actual local receipts. Verifier initially failed
on an abbreviated delivered ID; corrected to require the full Worker report and
matching delivered ID prefix/suffix, exact time and fired status.

After both frozen runs ended, clarified Router scheduled-work prompt: delegate
one-shot creation to Worker before asserting inability; verify actual timer receipt.
No new live-model acceptance claimed for this prompt-only correction.

## Original JSONL and historical-source decoding

Added local original-value JSONL journals, local-first reader/server, merged
per-trace JSONL download and UI source labels. Collector filtering remains
separate. Original model/tool inputs/outputs, actual usage and full thrown
Error/JSON values survive without local display redaction or capture-size limits.
Focused before-live verification: 56 tests; typecheck and all-files lint passed.
Scoped independent review found full-error/getter gaps; failing regressions
preceded fixes and re-review reported no important remaining defects.

Real reminder r4 retained original trace ed82b9d4c8692b8be9741f9990b32b63:
398 complete spans, 24/24 measured model calls, 245496 tokens, max original input
47816 characters, matching collector IDs and frozen source across restart.
Raw capture/export PASS. Scheduler occurrence starts 2293 ms late and executes
once, but business scope FAIL: Router shortens real IDs and misstates one
canceled-ID suffix. Do not loosen the verifier to count this as success.
Browser confirmed all398 JSON bodies, full token coverage and working fold/unfold.

Full r8 FAILED: 2345 pass, 2 desktop failures, 68 skip and one worker RPC timeout.
Desktop's complete 19-test file then passed independently. Shutdown-test cleanup
now awaits child close before removing its home. Full r9 launched after completed
owned scratch cleanup, with source frozen and no concurrent cleanup/live run.

Historical iMessage corpus exposed real production decoder failure: longest
printable archive run is often formatting metadata. Replaced heuristic with
NSString byte-length parsing (short/16bit/32bit lengths, terminator, fatal UTF8).
60 channel tests passed. Actual production decoder matched independent strict
reference on all433 authorized owner-sent rows; 432 old texts differed. Scoped
read-only review found no important defect. Private records stay outside repo.

Grok corpus direction corrected: 2614 outbound Agent messages and176 relayed
Agent-context messages were not new owner tasks. Private v3 retains them as
context while separating1279 user-side message candidates (still not distinct
tasks). Representative private coverage keeps fund/holdings/NAV timing,
constituent exposures, detailed daily webpages, X daily 3 originals/20 interactions,
competition registration and account verification requirements explicitly open.

Full r9 FINAL:232 files passed,6 skipped;2349 tests passed,68 skipped; no
unhandled errors. Duration372.23seconds. Source stayed frozen throughout.

Exact-report delivery implemented and reviewed; details and evidence in08-report-delivery.md. Full r11 PASSED2361/68 skipped after replacing obsolete Router-rewrite expectations; final all-files lint and typecheck passed. Real reminder r5 strict report delivery PASS; current-source X r3 remains PARTIAL with all original local receipts and raw trace intact. Original traces persisted privately in ignored .lofibot-trace-review, one viewer port8772. Broader historical-task goal remains active.
