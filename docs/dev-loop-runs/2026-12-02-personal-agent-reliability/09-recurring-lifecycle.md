# Recurring lifecycle work in progress

Two lifecycle regressions were reproduced before fixes:

- Dynamic resident routines: the scheduler accepted only its startup array. A new regression supplies a current-spec provider, adds a job while resident, then removes it and verifies no further occurrence. The red run failed with `this.specs is not iterable`. Scheduler now accepts an array or a provider; each tick reads a current snapshot. Runtime/tool integration is still pending.
- Timer rearm: saving an existing canceled routine after reopening SQLite retained `canceled`. The red regression expected the new next due time and received null. The upsert now restores `pending`; the test checks the persisted last-run position too.

Evidence:
- /private/tmp/lofibot-dynamic-red.log
- /private/tmp/lofibot-rearm-red.log
- /private/tmp/lofibot-routine-lifecycle-green.log: 50 tests passed across 5 files.
- /private/tmp/lofibot-routine-lifecycle-typecheck.log
- /private/tmp/lofibot-routine-lifecycle-lint.log

This does not prove owner-scoped routine CRUD, stale occurrence rejection, daily standing work, or live process-restart acceptance. Those remain required. No live recurring success is claimed.

## Managed standing tasks implemented (live acceptance pending)

Store-backed ManagedRoutines records immutable owner/conversation destination,
normalized daily or interval specs, state and monotonically increasing revision.
Mutations use immediate transactions. Create/update/resume reset the cursor to
host time and clear obsolete retry slots; no-op changes preserve the cursor.
Canceled identities remain reserved. Configured-file ID collisions fail loudly,
including collisions introduced after reopening the database.

The existing Runtime/Daemon scheduler now discovers current managed specs even
when startup had no routines. Each managed occurrence has a versioned stable ID
and host-persisted instruction receipt. Durable rules-only admission rechecks its
active revision and exact payload inside the ingestion transaction. An obsolete
occurrence is suppressed with an explicit trace event. The original channel
address is retained. All scheduler-created work has persisted provenance,
including configured-file routines, so it cannot create extra recurring jobs.
Already-started work is not undone by canceling future occurrences.

manage_routine is available to Router/Worker with the same ticket/shard checks as
follow-up management. The host resolves owner and destination from the active
human-origin Ticket, checks resident mode, and rejects speculative/paused/ended
Tickets. The prompt now directs owner-requested recurring tasks to this tool;
manual file routines remain read-only. `lofibot routines` reads persisted task
state/revision/timezone with a read-only database and does not create absent DBs.

Independent reviewer managed_routine_review found two important issues: file
routine self-replication and reopened configuration ID collisions. Both received
failing tests before fixes; final review found no additional important issues.
118 focused tests passed before adding one additional positive host-lifecycle
case. Full r12 and final typecheck are running; their results are not assumed.

Evidence logs retained under /private/tmp:
- lofibot-managed-runtime-red.log
- lofibot-managed-occurrence-red.log
- lofibot-routine-route-red.log
- lofibot-routine-inspect-red.log
- lofibot-routine-collision-red.log
- lofibot-routine-self-replication-red.log
- lofibot-managed-review-green.log
- lofibot-managed-typecheck.log
- lofibot-managed-lint.log
- lofibot-reliability-full-r12.log

Still required: real-model standing task creation and amendment, real wall-clock
wake across process restart, explicit cancellation and no-duplicate receipts,
and full merged original local trace. This implementation does not establish
exchange holidays/fund NAV correctness, authenticated X operation, or all-task
acceptance against the private historical corpus.

## Verification outcome

Full r12 finished: 2374 tests passed; 1 packaging suite failed before its 9 tests
ran because the newly added suppression trace supplied `reason` inside
TraceOutcome instead of event data. This is a real introduced type/build error,
not a passing full run. The reason now lives in event data. After that correction,
final typecheck passed, and the failed packaging suite plus managed-routine and
trace-runtime-wire suites passed: 22 tests / 3 files. The retained full-r12 log
still reports its original failure. No complete full-r13 pass is claimed.

Final checks:
- /private/tmp/lofibot-managed-final-typecheck.log
- /private/tmp/lofibot-managed-build-recheck.log
- /private/tmp/lofibot-managed-final-lint.log

The positive host lifecycle case also verifies actual owner-origin resolution,
resident mode, injected host clock and create/list/pause/resume/cancel receipts.
All 12 managed-routine tests passed in the final scoped rerun.
