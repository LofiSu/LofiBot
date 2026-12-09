# Native daily routine live acceptance

## r1: strict memory-read acceptance FAIL

Evidence: /private/tmp/lofibot-personal-recurring-20261202-r1
Trace: 6644470f3cc569a62a37aee11e428011
Frozen source: 8be812a91142f4cd920187974d3c6a48f00757a6ce5a942134802edf2751edec
PIDs: 72271 -> 74017. Requested daily time: 09:02 Asia/Shanghai,
2026-12-02T01:02:00Z. New process ready at 01:02:02.401Z.

Actual model-created daily-brief was created, amended, paused and resumed (v4),
while daily-temp was created/canceled. Original process exited before deadline.
The restarted process admitted exactly one correct v4 occurrence, performed an
actual cancel (v5), and delivered locally with no duplicate outbox row IDs.
227 complete original spans, 18 measured model calls, 211885 tokens; one root,
no missing parents, complete untruncated merged JSONL.

Strict verifier FAILED: after wake the Agent read task notes and memory index,
but did not view the owner-profile note. Its final message nevertheless claimed
both files had been read. Index-summary injection does not prove a full note
read. This failure is retained in independent-review.json and must not be
relabeled a pass. Local receipts exist, but splitting Router replies also makes
long reports less coherent than exact approved Worker delivery.

Other recovered errors: update required redundant outer+inner IDs; model omitted
the inner ID then retried successfully. Initial Router hit its 10-step bound;
its queued continuation completed after restart, so the original observer had
accepted an unfinished initial turn as a sufficient restart boundary.

## Fixes and r2 (running, not yet graded)

- Update spec.id may be omitted; host fills actual outer ID. Conflicting IDs
  still fail. Create still requires an ID through normal normalization.
- System prompt requires actual file-read evidence for file-read claims and
  distinguishes index summaries/history from fresh note reads.
- Recurring observer requires the initial submission's actual completed Inbox
  run before stopping the first process. A queued acknowledgment is insufficient.
- Fail-first regressions retained, then green focused tests and typecheck.

Evidence logs:
/private/tmp/lofibot-recurring-r1-fixes-red.log
/private/tmp/lofibot-recurring-initial-red.log
/private/tmp/lofibot-recurring-r1-fixes-green.log
/private/tmp/lofibot-recurring-r2-typecheck.log

r2 source is frozen while actual model/clock/restart acceptance runs. Observer
ancestry joins cross-process traces; generic native trace-carrier persistence is
still not proved. One finite daily occurrence does not establish multi-day
reliability or all historical task completion.

## r2: scoped native daily lifecycle PASS

Evidence: /private/tmp/lofibot-personal-recurring-20261202-r2
Trace: de1c59f804baf73a146ef39d068df22c
Source: f9445083a397c52f0edf72d8c59d4758fd63763520e8bb452fc21dbf7f7e6cf0
PIDs: 76592 -> 80585; requested 2026-12-02T01:12:00Z / 09:12 Asia/Shanghai.
Second process ready 01:12:02.595Z. The initial submission actually finished
before the first process stopped. One current v4 occurrence fired, loaded and
explicitly viewed MEMORY.md containing stored preferences, canceled to v5,
relisted canceled state, and delivered matching local outbox rows without replay.
No ERROR spans. 282 complete spans, 14 measured model calls, 173582 total tokens.

The Agent chose to store profile preferences directly in MEMORY.md, so the r2
verifier checks successful actual preference read/content and reports index
loading separately; it does not require an arbitrary owner-profile filename.
r1's false claim about reading a separate note remains FAIL and is preserved.
Independent read-only reviewer confirmed r2's finite-scope receipts, memory view,
source fingerprints, counts and lack of errors. No important new code finding.

Both r1 and r2 original journals plus merged exports are available in the local
ignored .lofibot-trace-review directory. The port8772 API served exactly227/282
merged original JSONL lines. No historical private corpus was copied there.

Full r13 became INVALID/FAILED due to host ENOSPC and disk I/O errors, not a green
regression result. Its test process was confirmed terminal. Cleanup removed236
completed r12/r13 test scratch roots identified in those logs, excluding all real
acceptance evidence; audit is /private/tmp/lofibot-test-scratch-cleanup-r12-r13.json.
Full r14 now runs with a dedicated temporary TMPDIR removed only after its child
process exits. Pending result must not be assumed successful.
