# Personal Agent live acceptance: first measured baseline

Date: 2026-12-01 Asia/Shanghai. These are custom public-data acceptance cases, not official benchmark submissions or matched Muse/Grok Bot runs. Real provider: HttpOpenAI, workbuddy/deepseek-v4.1-flash. Production LofiBot and private accounts were untouched. All outbound receipts are controlled local JSONL, not remote delivery.

## Stock case: PARTIAL, not trusted completion

Evidence directory: `/private/tmp/lofibot-personal-stocks-1796076554466` (owner-private, not committed).

[Phoenix execution tree](http://127.0.0.1:6006/projects/UHJvamVjdDoz/traces/60f739883f637a85faa3154ae4d53a42).

- Actual case duration: 22:09:14.647–22:15:48.049 UTC, November 30. Persisted Phoenix contains 756 spans, one root and zero parent IDs missing from this tree. It includes real model/tool, memory, inbox, recovery, timer and Outbox paths. Controller OK denotes observed execution, not business correctness.
- Actual first PID 21536 stopped at 22:10:50.898 UTC; distinct PID 27616 started at 22:12:17.058 UTC. The Agent created timer `1724aa4d8835478d221817be077b7103a49d4d843af2daab97702d044bc2df7d` for ticket_2 at 22:10:50.647 UTC, due at 22:12:14.648 UTC. After startup recovery it fired at 22:14:24.792 UTC: **130.144 seconds late**, not on time. A new inbox run consumed its event without another owner prompt.
- Agent created `state/workspaces/worker_ticket_2/artifacts/market.html`, `market.json` and `market-round2.json`. The original HTML is preserved unedited, with no script tag. [Loopback preview](http://127.0.0.1:8767/market.html) is a single-file, script-disabled viewer.
- Parent independently compared all nine close values with saved public Yahoo response bodies. All match. Eight computable daily percentage changes match to the reported rounding; CSI300 correctly leaves the percentage null when no previous close is available.
- Current market inference correctly identifies the latest US close. A-share Shanghai/Shenzhen daily observations are stale and board source unavailable; the report labels these limits rather than inventing current values. This is partial market coverage, not a complete A-share daily report.
- Calendar explanation **fails**: the artifact calls July 3, 2026 an early-close day, but the saved official NYSE table lists it as the observed Independence Day holiday. It also mixes a 2028 early-close entry into its 2026 explanation. The original remains unchanged so this failure is inspectable.
- Final report delivery **fails**: the durable Outbox contains only two chunks of the initial acknowledgment, no user-ready report notification. Creating a file is not delivery.
- Persistent memory recall across restart is **not established**: recorded memory writes occur after restart. Preference correction in a new Worker was not exercised. No multi-day reliability claim is justified.
- No-change silence is not independently passed: absence of a duplicate final report is insufficient when the initial report was never delivered.

## Other attempts: retained failures

| Case | Evidence directory suffix | Trace ID | Result |
| --- | --- | --- | --- |
| X original | personal-x-1796076723782 | 67f55b631f937639c6bf697d97bfb09d | No requested future timer; source probes and memory write occurred, but no complete draft deliverable |
| X canonical path | personal-x-1796076913991 | 0f0bfae75617563f4cc6d82b30665a55 | Router asked to resend a truncated task; no timer |
| Stock canonical path | personal-stocks-1796076962570 | e5c3fb7820c138387203716e86d42fa8 | No requested future timer |
| X task-first prompt | personal-x-1796077015351 | 7f778be6d329e708ff136aa693f5b37f | Public evidence file created, no requested future timer or complete draft deliverable |

Every attempt is separately retained; no failed run was overwritten or counted as PASS. Fresh X monitoring remains unavailable through the configured public sources; the historical March post is only a freshness-negative fixture. No posting, reply or quote publication was attempted.

## Harness corrections learned from the runs

The first run exposed macOS strict sandbox rejection of lexical `/tmp` workspaces; the runner now canonicalizes its new evidence directory with realpath before creating Runtime paths. Repeated empty Outbox polls overwhelmed the tree, so only due delivery attempts now create a flush span. Long task previews hid the actual task behind generic instructions; scenario prompts now put the task first while preserving all constraints. Earlier runs retain their original configuration and failures.

## Next product acceptance gaps

Reliable task continuation beyond a bounded turn; final Router report delivery; scheduling before a long first turn consumes its budget; late timer visibility during startup recovery; calendar-table interpretation; preference correction/recall in a fresh Worker; fresh authenticated X read access if later authorized. These are product gaps to test and fix separately, not silently repaired acceptance artifacts.

## Engineering verification

Canonical offline run: 225 files passed, 6 skipped; 2,283 tests passed, 68 skipped (273.28 seconds). Typecheck, lint and build passed. Independent QA confirmed overall business acceptance FAIL, numerical correctness, real timer/PID evidence and the calendar/delivery/memory limitations. No private chat research is included in this public-data baseline.
