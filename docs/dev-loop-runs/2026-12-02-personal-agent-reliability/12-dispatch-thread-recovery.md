# Dispatch thread recovery

Real reminder r6 failed before creating any timer. Router supplied the channel-local
ID feishu:oc_acceptance instead of the full im:feishu:oc_acceptance key. The tool
correctly rejected the key, then the model only stated it would retry and emitted
no tool call. The failed evidence remains in /private/tmp/lofibot-personal-reminders-20261202-r6.

Added fail-first actual conversation/dispatch regression for a bare channel ID.
Normalization now resolves only a unique suffix match among the authorized
conversation's own threadKeys. Unknown keys still fail before creating a work
Ticket. It never searches other conversations for a fallback destination.

Red: /private/tmp/lofibot-dispatch-bare-red.log
Green: /private/tmp/lofibot-dispatch-bare-green2.log (13 tests passed)
Typecheck: /private/tmp/lofibot-dispatch-typecheck.log (passed)
One intermediate attempt changed the wrong variable declaration; retained as
lofibot-dispatch-bare-green.log, not counted as successful verification.

Reminder r7 real-model retry is running. Failure recovery when a model promises a
retry but makes no tool call remains a separate unresolved Harness behavior;
this interface correction does not claim to solve every tool-failure recovery.

Recurring r3 native-parent verifier reports SCOPED_PASS for finite daily lifecycle,
real restart with no second observer parent, persisted memory read and actual
local send/receipt ancestry. Trace47a2e0e75017f06a74c80cc64166c8cb,205 spans,
18 model calls,206526 tokens. There were recovered 10-step-limit errors; do not
claim zero-error execution. This is not multi-day/all-historical-task acceptance.

## r7 native reminder receipt acceptance

Strict review PASS: trace882b869f528261cb4c9cc12c7ad84cc9,318spans,
22 measured model calls,252234tokens. Exactly one amended pending reminder before
restart, two canceled identities never queued, correct surviving occurrence once,
actual initial/final local receipts with full timer IDs and unchanged approved
reports. Second child had no observer parent; native timer/Worker/Outbox spans
belong to the original full chain. One recovered minimum-deadline validation
error remains visible; no zero-error claim. Evidence and independent-review.json:
/private/tmp/lofibot-personal-reminders-20261202-r7.

## Bounded failed-dispatch recovery

A new regression reproduced the remaining failure: tool throws, model says it
will retry without calling tools, and runTurn silently returned success. Harness
now gives one TOOL_RECOVERY_REQUIRED prompt, preserving original tool receipts
and avoiding host-side replay. A corrected dispatch may proceed. If it still
stops without dispatch or an actual owner-facing failure explanation, the turn
throws an explicit unfinished error. Successful unrelated tools do not clear
failed dispatch state. A delivered reply after the recovery prompt can resolve
the interaction by explaining why dispatch cannot proceed.

Fail-first log: /private/tmp/lofibot-dispatch-stall-red.log
20 related tests passed: /private/tmp/lofibot-dispatch-stall-green.log
Additional actual failure-explanation test: /private/tmp/lofibot-dispatch-stall-complete.log
Typecheck: /private/tmp/lofibot-dispatch-stall-typecheck.log
Lint: /private/tmp/lofibot-dispatch-stall-lint.log
Independent code review requested; no fresh real-model run after this loop change
or full-suite passing result is claimed yet.

Independent review found that a resolved dispatch_work could return ignore/stop
without creating any Ticket. Added failing resolved-ignore regression, then fixed
clearing to require decision=accept and a nonempty ticketId. Final review confirmed
the correction and found no further important issue in this change.
Final verification:22tests/3files passed, typecheck passed,679files lint clean.
Logs:lofibot-dispatch-result-red.log,lofibot-dispatch-final-green.log,
lofibot-dispatch-final-typecheck.log,lofibot-dispatch-final-lint.log under /private/tmp.
