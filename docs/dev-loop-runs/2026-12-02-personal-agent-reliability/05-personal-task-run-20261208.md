# Personal Agent actual run — 2026-12-08

## Execution

The owner requested execution of the proposed Personal Agent scenarios. A live
model preflight and a native stock-close standing instruction were executed in
new isolated state directories. Neither uses a mock model. Model route:
`workbuddy/deepseek-v4.1-flash`.

- Model preflight: `/private/tmp/lofibot-personal-preflight-20261208-new1`.
  Failed with HTTP 429: WorkBuddy credits exhausted.
- Stock standing instruction: `/private/tmp/lofibot-personal-stock-task-20261208-new1`.
  Main trace `16393349c895407d3bc4d3caa033d8a6`: 13 spans,
  4 ERROR spans. Router and Worker model calls both received HTTP 429;
  their parent turns also inherit ERROR. This does not mean four separate
  underlying causes. No managed routine was created, no report generated,
  and only an acknowledgement was delivered. Acceptance failed, exit code 1.
  Original start/end JSONL is saved in `trace.jsonl` and `all-traces.jsonl`.

## Public-source checks

Direct host source checks, not successful Agent executions, were saved under
`/private/tmp/lofibot-personal-sources-20261208-new1`. Raw responses and
`result.json` retain URLs, retrieval times and failure reasons.

| Source | Result |
| --- | --- |
| Shanghai Composite | Readable and parsed |
| CSI 300 | Readable and parsed |
| S&P 500 | Readable and parsed |
| NYSE calendar | Readable |
| LofiSu/LofiBot public commits | Readable |
| Public AI blog | Readable |
| AIMETO A-share boards | Failed: trading date unavailable to parser |
| Public X profile | Failed: HTTP 404 |

Readable does not establish freshness or sufficient coverage for a complete
report. An authenticated X connector remains necessary for reliable account
operations. Gmail and calendar were disabled in the isolated Runtime, so mail
commitment and meeting preparation scenarios were not executed. No external
posts, emails, trades or repository writes were performed.

## Remaining prerequisites

Restore model gateway quota or configure an authorized working model route
before further model-driven acceptance. Then run the stock, X-draft, mail and
meeting scenarios with their required connectors. Multi-day persistence,
restart recovery, amendments, cancellation and quiet operation remain unproven
by this run. Token billing was not inferred from failed requests.

## Follow-up: sector parser repaired

The captured AIMETO page uses a React Router serialized reference table.
`tradingDay` points to the same date entry as `today`; it is not followed by a
literal date. The former regex therefore rejected valid metadata. The parser
now reads the JSON string and resolves field references without executing page
scripts, rejecting ambiguous or invalid references. Existing date consistency,
row count, uniqueness and ranking checks remain enforced.

Reprocessing the exact captured response succeeded: trading day 2026-12-08,
updated at 05:46:39.061Z (13:46 Shanghai), 30 visible industry rows. This is
intraday evidence, not a closing report. Parsed evidence is saved in
`/private/tmp/lofibot-personal-sources-20261208-new1/sector-reparsed.json`.
The original failed fetch result remains intact. Source and market tool tests:
20 passed; typecheck and diff check passed. GitHub reader and market tool
regressions separately passed all 12 tests. Real model acceptance remains
blocked by the verified gateway quota failure.

## Desktop and Feishu regression follow-up

The previously failing desktop approval and deployment channel lifecycle files
passed all 12 tests when run together. Desktop chat, Feishu serving and resident
desktop preview then passed all 46 tests when run together. These results do
not prove the earlier full-suite failures were fixed; they establish that the
failures did not reproduce in these smaller batches.

A fresh full suite with `--maxWorkers=2` was started with output at
`/private/tmp/lofibot-standard-suite-20261208-two-workers.log`. Disk availability
fell from 1.7 GiB to 840 MiB. Process inspection showed a separate full Vitest
run already active with multiple workers. Only this run's Vitest PID 27552 was
sent SIGINT to avoid exhausting disk. The independent run was left untouched.
The interrupted suite is not a passing full-suite result.

## Failure delivery audit

Code inspection of `runTurnBody` confirms that a transport failure records
`model error:` and marks the model and turn spans ERROR, then returns without
ending the running Assignment. The host waits for Watchdog stale detection.
Watchdog preserves the underlying reason in the failed Assignment, but
`Engine.watchdogFail` submits `deliver: false`. Consequently an acknowledgement
alone is not proof that the owner will receive a later failure explanation.
The native live failure above exhibits exactly that acknowledgement-only
state; immediate failure delivery is an outstanding requirement.

The intended repair must persist a host-generated failure receipt independently
of model availability, keep the Ticket retryable, deduplicate notifications
across restart, and avoid surfacing speculative tasks or notifying canceled
tasks. Reusing the durable report delivery path is preferred over asking the
failed Router model to explain its own error. Do not relabel this audit as a
completed notification fix.

## Failure notification repair and real replay

The Worker harness now passes the exact model failure to a host-generated
`report_to_router` failed report. It uses the existing atomic report receipt
and deterministic assignment-based call ID, skips speculative or held/ended
tasks, and retains the Ticket for retry. The report is composed by the host;
no working Router model is needed. Delivery errors remain recorded and pending
receipts use the existing recovery mechanism. The host-generated tool call is
also instrumented as a tool span.

A new regression exercises a real Runtime with an injected throwing model:
the failed Assignment retains the reason, one result receipt is delivered,
the Ticket remains open, and repeated receipt recovery does not duplicate it.
This injected failure is a regression test, not live-model acceptance.

The live stock instruction was rerun at
`/private/tmp/lofibot-personal-stock-failure-receipt-20261208-r1`.
WorkBuddy still returned HTTP 429 for both Router and Worker. This time the
local owner received an explicit Chinese failure result including the quota
reason and retry guidance, in addition to the acknowledgement. No routine
was created. Trace `2c9dfac95bb2092b8eef69f305fb45a1` has 15 spans;
the script correctly exits 1 because the requested standing task did not
succeed. The host tool-span instrumentation was added after that replay.
Failure delivery succeeded; the underlying stock task did not.

Post-instrumentation validation: report delivery, native approval trace and
waiting-report tests passed all 24 tests. The enhanced failure regression
verifies the host-generated report tool span and exact error input in local
JSONL, then closes/reopens Runtime and proves recovery does not duplicate the
notification or close the retryable Ticket. Report delivery and trace carrier
tests passed all 21 tests before the additional owner pause/cancel cases.
The earlier ENOSPC run loaded no affected suites and is not counted as a
business regression. No temporary directories of uncertain ownership were
deleted; the recent fixture inventory contains many 25–80 MiB workspaces.
Final focused run passed all 19 report-delivery tests, including pause/cancel
during the failing model request. The canceled-task fixture must use the Router
host authority for cancellation; attempting it from the Worker model callback
without switching roles exercises a forbidden Worker stop instead. The host
failure path now also explicitly rejects ended Tickets. Typecheck and diff
check passed after the final change.

## Historical market replay leakage repair

The Tencent CSI 300 endpoint always returns recent daily bars. Unlike the
Yahoo request, it was not bounded by the scheduled occurrence. A regression
demonstrated that a December 4 replay could use a December 7 close. The host
now filters Tencent bars after the occurrence's Shanghai date before computing
latest/previous and the daily move. Fewer than two remaining bars produces an
explicit unavailable result, with the original response preserved unchanged.

Reprocessing the December 8 captured response for
`2026-12-04T07:25:00Z` changed the latest bar from December 8 (4015.86) to
December 4 (4005.79), previous December 3 (4059.93), move -1.3335205286790663%.
Evidence: `/private/tmp/lofibot-personal-sources-20261208-new1/csi300-asof-reparsed.json`.
This is captured-source reprocessing, not a successful new live Agent task.
Same-day bars still require session/finality verification; this repair only
excludes later dates and does not establish historical intraday fidelity.

A second regression proved malformed latest Tencent closes were silently
skipped, allowing an older daily pair to appear valid. Invalid dated rows or
nonpositive/nonfinite closes now fail explicitly rather than falling back.

## Notification transaction interruption and stale-turn protection

A new Runtime regression injects an exception after the notification reply
write, proving the transaction rolls the reply back while the failed Assignment
and pending report receipt remain durable. After closing/reopening Runtime,
receipt recovery delivers exactly one notification without a working model
and leaves the Ticket open. All 20 report-delivery tests passed at this stage.

A second regression demonstrated an old failing model request could attach
its failure to a replacement Assignment created while the request was pending.
The turn now captures its Assignment ID before invoking the model; the host
failure path requires that same Assignment still be current and running.
This prevents an obsolete request from failing a newly retried task.
The desktop approval regression now expects the newly delivered provider
failure explanation in its failed continuation, rather than the former empty
reply list. Final report-delivery, Worker mesh and desktop approval run passed
all 54 tests. Typecheck and diff check passed.

## Superseded pending failure delivery

A further regression demonstrated that an already-persisted but delayed
failure notification could still be sent after the owner retried the Ticket.
Report receipts now retain `reportKind`; the reply transaction suppresses
failed reports when their Assignment has been replaced, using reason
`superseded-failure`. Older receipts without this field resolve their kind from
the persisted original Assignment report. Successful reports retain their
existing delivery behavior, and original error evidence is not removed.
Both new and legacy receipt shapes are covered by the regression.

## Trace folding keyboard focus

Attempted browser QA could not use the browser automation provider, which is
unavailable in this chat. Native Chrome was on an unrelated Feishu launch
confirmation and was left unchanged. No actual browser visual signoff is
claimed.

A DOM regression reproduced focus loss: folding rebuilt all row elements but
left keyboard focus on the removed toggle. The tree now restores focus to the
same span's replacement toggle without scrolling. Fold/unfold focus assertions
pass, along with all 27 viewer rendering, reader and server tests, including
original JSONL download fidelity. Typecheck and diff check passed.

## Token rendering accuracy

A new view regression reproduced two issues: output usage with only
`totalTokens` was ignored, while a fractional token attribute was accepted.
The viewer now accepts only nonnegative safe integers and reads the normalized
`totalTokens` field. The test also proves parent totals are excluded, calls
without usage mark the aggregate incomplete, input/output remain unknown when
only total usage exists, and filtering steps does not change the full total.
All 28 viewer, model-usage and reader tests passed; typecheck and diff check
passed. No failed-request usage was estimated.

## Production connection prerequisite audit

Read-only inspection of the actual AlwaysOn state on December 8 confirms:
the model configuration remains `workbuddy/deepseek-v4.1-flash` and its env file
was last modified November 30. `AlwaysOn/state/connectors.json` is absent;
Google connectors and wake are disabled and no configured credential source
is ready. The fallback `~/.lofibot` also has no connector configuration.
No credentials were printed or transferred.

The chat's Gmail and Google Calendar plugin permission inspection separately
confirms existing Primary connections with recorded read-capable grants.
Those grants belong to the chat's connectors and do not establish LofiBot
OAuth credentials or an autonomous runtime bridge. They are not counted as
successful LofiBot account tasks. The installed bot task-list connector
returned an empty visible task list; this says nothing about task completion
in the isolated replay stores. X plugin discovery returned a social publishing
integration but no verified account/timeline bridge for this runtime.

A user clarification is pending on restoring WorkBuddy credits versus
configuring another authorized model route locally. Keys are not requested in
chat. Account authorization and the running model remain prerequisites for
the proposed mail/meeting/X end-to-end acceptance.

## X public timeline implementation

Added a host-side `XTimelineReader` and the `read_x_timeline` Worker tool.
This replaces the public-profile probe as an available implementation path,
but does not make the old 404 probe successful. Runtime requires explicit
bearer token, fixed author list and local owner thread configuration. Missing
or partial configuration is not treated as an authorized connection.

The reader performs fixed-origin GETs, verifies public user identity and post
authors, preserves exact text/date/post URLs, returns explicit pagination,
and fails on partial API errors or result-count mismatches. It distinguishes
401/402/403/404/429 without exposing provider error bodies. The tool is hidden
from Router and forged owner tickets. Native scheduled occurrences require
host provenance, current revision and active routine state; cancellation
revokes access. Existing intake may enrich stored Trigger fields, so admission
compares stable host provenance/identity rather than full serialized Trigger
equality after intake.

X, GitHub account and managed-routine tests passed all 41 tests with typecheck
and diff check passing. These are offline API/Runtime tests, not live X
acceptance. Read-only inspection confirms no X bearer token, author list or
owner thread is configured in the actual AlwaysOn environment. Setup and
limitations are documented in `docs/X_TIMELINE.md`. No external posting or
new account authorization was performed.

The initial CLI-only X admission has now been extended to an explicitly
configured `desktop-<conversation-id>` destination. The entire Ticket channel
list, originating human trigger and desktop marker must agree. Its managed
routine inherits that exact destination; foreign/shared conversations are
rejected and canceled occurrences lose access. This makes the implementation
usable by the desktop flow after actual account/model configuration, without
claiming that live authorization has occurred.

A full offline X task regression now drives the actual Worker harness with a
scripted model and an injected public timeline response, then delivers a
clearly labeled test-only draft through the real report gate. It verifies one
original trace includes the X tool input/output, exact source text and date,
model calls and `reply_user`, with no missing parent span and no bearer token
in either model messages or JSONL. All 14 X tests and typecheck passed. This
tests the execution/trace plumbing and must not be reported as live X access.
Broader regression across X, GitHub account, Google Worker access, native
routines, role ports, hardening, prompts and report delivery passed all 134
tests in eight files. The first restricted invocation was intentionally
interrupted because this batch includes HTTP listeners; the completed run used
the established local-listener test permission. No full-suite pass is claimed.
