# Native durable Trace continuation design

Problem: current live controllers explicitly pass the same host parent to both
Runtime instances. This proves collection, but does not prove that an ordinary
production restart retains task ancestry. Production currently persists no
operation-specific parent for recurring schedules or Inbox admission.

Use explicit trusted per-operation parent carriers, not a global replacement
provider or incoming message metadata. The tracing port's run/runSync methods
will accept an optional normalized parent carrier. Existing callers keep their
current ALS parent. Invalid instrumentation metadata must not break work.

Persist the current host carrier on successful managed schedule creation or
meaningful mutation. Retain it across no-op changes and restart. A scheduled fire
runs under that saved carrier. Inbox admission atomically records its current
host carrier keyed by the actual committed source/source-event identity. User
meta and model tool arguments never provide these values.

Process each Inbox event under its own saved parent; a mixed batch must not
reparent all events to the first task. Deferred assessment for each thread must
also retain the event's host context. The outer batch receipt remains an
operational trace; it is not allowed to overwrite business-task ancestry.
Schedule and queue documents without carriers remain compatible and still run.
Tracing-disabled runtimes keep identical business behavior.

Verification required:
- Two independent tracing providers, explicit per-operation parent, nested async
  children, independent concurrent tasks and invalid-carrier fallback.
- Persisted recurring record across Store reopen without passing a Runtime-wide
  parent to the second instance.
- Real Runtime Inbox recovery, full raw spans for the same trace, original parent
  present, no missing parent links; forged incoming carrier-shaped meta ignored.
- Mixed Inbox event batch retains separate task roots; deferred model evaluation
  continues the matching event's trace.
- Failed commit does not retain phantom carrier receipt. Duplicate delivery
  cannot replace a committed receipt's parent.
- Legacy/disabled tracing continues working with no new runtime dependency.

Follow-ups and approval continuations need their own trusted schedule/action
bindings; this first implementation must not claim all asynchronous continuation
paths are covered until each has an independent restart test. Cross-Worker
memory-correction and multi-day business acceptance remain separate requirements.

This is an implementation design under the owner's existing complete-trace and
fix-all authorization. No new account access or external messages are involved.

## Current implementation and evidence

Implemented explicit normalized per-operation parents and standard span links.
Local JSONL uses the actual selected SDK parent, including explicit resumes.
Managed routine records persist host-only parents on meaningful changes; no-op
updates do not replace them. Accepted Inbox rows atomically record host parents;
duplicate rows cannot replace them, and message meta cannot supply them.

Runtime emits routine.fire under its saved parent, restores each Inbox event's
own context, and carries that context through deferred evaluation. A same-thread
batch coalesces multiple causes: evaluation retains the first parent and links
all contributors; other original trees contain reciprocal inbox.coalesced
references. This preserves coalescing without pretending there is only one
cause. Structured links survive original reading, JSONL export and frontend
reconstruction. The single JSONL tree has buttons to open linked executions;
shared model usage is not duplicated into each contributing trace.

Independent review found the same-thread overwrite bug; fail-first regressions
now cover both shared and separate threads plus SDK links. Reviewer confirmed
that the causal-reference fix addresses the finding, with no additional important
finding. Presentation navigation was added afterward and tested separately.

Evidence:
- /private/tmp/lofibot-native-parent-red.log
- /private/tmp/lofibot-native-routine-parent-red.log
- /private/tmp/lofibot-native-runtime-red.log
- /private/tmp/lofibot-native-runtime-green.log (caught incorrect JSONL parent)
- /private/tmp/lofibot-native-runtime-green2.log: 51 passed
- /private/tmp/lofibot-native-coalesced-red.log
- /private/tmp/lofibot-native-coalesced-green.log: 57 passed
- /private/tmp/lofibot-native-links-ui-red.log
- /private/tmp/lofibot-native-links-ui-green.log: 24 passed
- /private/tmp/lofibot-native-final-typecheck.log
- /private/tmp/lofibot-native-final-lint.log

These are Runtime/Store reopen regressions. A fresh real-model run with no second
caller parent remains required. Follow-up timers, approval continuations and
outbox sending need separate native parent bindings; no complete production
asynchronous-trajectory claim is made yet.

## Previous frozen full regression r14

2386 tests passed, 1 desktop cancellation test timed out, 68 skipped. Dedicated
test TMPDIR was removed after the test process exited (controller audit retained).
The cancellation test then passed alone with the default TMPDIR (1.8s), alone
with a custom long TMPDIR (1.7s), and as part of its complete 19-test file. The
full failure remains retained; these reruns do not erase the unresolved
load/order-sensitive timeout. Logs:
/private/tmp/lofibot-reliability-full-r14.log
/private/tmp/lofibot-reliability-full-r14-controller.json
/private/tmp/lofibot-desktop-cancel-repro-default.log
/private/tmp/lofibot-desktop-cancel-repro-tmpdir.log
/private/tmp/lofibot-desktop-cancel-repro-suite.log

Final scoped verification after UI navigation/type fixes:
/private/tmp/lofibot-native-final-regression.log: 117 passed across16files,
including report delivery, Inbox, desktop approvals, local original traces,
reader/export and UI interactions. Final typecheck passed and all-files lint
checked675files with zero violations. This is scoped verification, not a new
full-suite pass or fresh real-model native-parent acceptance.

## Native Outbox and one-shot continuation implemented

Outbox insertion now commits the original row and trusted parent receipt
atomically. A reopened dispatcher wraps each row's claim/send/receipt under that
saved parent; mixed rows retain separate roots. Retry and uncertain-send control
flow is preserved and regression-tested. ScheduleFollowUp similarly saves only
accepted timer parents; duplicates cannot replace them. Reopened due scheduling
uses each timer's parent and commits the corresponding Inbox parent receipt.

Deferred afterCommit trace events now capture the operation context before the
transaction leaves that context. Their eventual receipt spans therefore use the
same task ancestry rather than the outer scheduler's default context.

Independent read-only review found no important code regression and requested
two coverage additions. Added Runtime reopen through actual Worker execution,
approved report, controlled local IM adapter and receipt; also added reopened
retry/unknown-outcome Outbox ancestry checks. The initial end-to-end fixture
failed because it omitted the origin's ownership disposition and used CLI local
replies, which intentionally bypass Outbox. The corrected fixture preserves
ownership guards and validates the IM Outbox path; no production routing rule
was relaxed. Temporary debug instrumentation was removed.

Evidence:
- /private/tmp/lofibot-native-outbox-red.log
- /private/tmp/lofibot-native-outbox-green.log:43passed
- /private/tmp/lofibot-native-followup-red.log
- /private/tmp/lofibot-native-followup-green.log:45passed
- /private/tmp/lofibot-native-timer-delivery-complete3.log:12passed
- /private/tmp/lofibot-native-live-preflight.log:49passed
- /private/tmp/lofibot-native-live-typecheck.log:passed
- /private/tmp/lofibot-native-live-lint.log:677files,zero violations

Real native runs recurring r3 and reminders r6 are in progress. Their second
child config omits the observer parent and source-version records explicitly
mark nativeContinuation=true. They must be graded from raw spans and actual
receipts; their runner does not auto-PASS. Approval continuation remains separate
and unimplemented for native ancestry.
