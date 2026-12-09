# Personal Agent reliability requirements

Goal: 修复所有bug并测试成功，目标是能完成用户给 Instinct、Grokbot 的所有派发过的任务，持续查看 Trace 并迭代。

Historical task summaries are owner-authorized local research under /private/tmp/lofibot-private-research; raw private records stay outside Git. These summaries are not a complete corpus: completion requires checking the remaining exported owner requests.

## Acceptance matrix (all initially unverified)
- Market and portfolio: holdings corrections, distinct as-of/NAV dates, A/HK/US exchange sessions, holiday and early close, current sector data, stable private report, delivery receipt.
- X operations: correct persona/account, current author timelines, twenty distinct creators, three grounded English originals, Chinese review summary, preference revisions, nightly schedule, dedup, authorized publication or explicit handoff.
- GitHub maintenance: actual repository changes, documentation/license/CI, current Trending evidence, concrete PR and check receipts, respect no-merge instructions.
- Mail and files: account-bound authorization, read/search, draft with verified attachment, stable private artifact links; distinguish drafts from sending.
- Registration/research: official-source research, deadlines/timezones, verification/manual holds, actual external receipts, finite follow-up/update/cancel.
- Always-on: persisted schedule, restart, due execution, bounded lateness, idempotency and no-change silence, cancellation, memory shared with successor workers.
- Trace: one complete local JSONL trajectory; hierarchical colored UI; per-step and total actual usage, explicit missing usage; actionable errors and task outcome separated from step status.

## Constraints
Keep current user changes. No fabricated success, timer, live-source result, token count or external receipt. Historical authority does not authorize new messages, publishing, registration or trades. User may view local trace contents without added display redaction. Missing connections remain explicit prerequisites, not passing cases.

## Repository baseline
Branch codex/trace-viewer-ui, base fe05be50b242742fc052ddee478513057ddc76db. Existing uncommitted UI, tracing and path diagnostics fixes are related and preserved.
