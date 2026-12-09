# Implementation plan

Execute serially in the current worktree, using real failing regressions and trace-driven integration runs. User requested autonomous iteration; no intermediate plan approval gate. No subagent dispatch.

1. Runtime foundation: reproduce strict macOS workspace denial under /tmp aliases; repair path policy without broadening unrelated access. Files src/env/seccomp.ts and test/sandbox-read-isolation.test.ts. Verify actual shell read/write and denied unrelated reads.
2. Diagnostics and artifact handoff: verify existing changes in src/harness/{tracing,tools}.ts and src/env/local-env.ts; test tool metadata, actionable failures, original exception identity; feed new traces to local viewer.
3. Reusable acceptance runner: inspect existing personal-case runner; run real model/public source tasks and real timed restart. Capture JSONL + assertions + artifacts. Do not replace real tasks with unit-only success.
4. Always-on failures: inspect each missing timer and premature completion, fix root behavior with regressions; retry live cases. Include update/cancel/no-change and memory revisions.
5. Market and X task quality: authoritative session/source dates, delayed NAV, sector availability, correct account and connector capability, content grounding, final report and notification receipts.
6. Expand corpus and connectors to all owner requests in historical exports. Maintain explicit per-task verdict and evidence. Implement missing capabilities in dependency order; authorized manual steps stay visible.
7. Full relevant suite, typecheck/lint, browser verification of trace, inline quality/spec review, repeat acceptance. Overall goal remains active until all historical tasks are verified.
