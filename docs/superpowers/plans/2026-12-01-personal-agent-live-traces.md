# M1/M10 Personal Agent live trace acceptance plan

Approved scope: public webpages plus isolated test persona/calendar; real model, real wall-clock follow-up, real Agent process stop/restart. The owner identified after-close A-share/US market webpages and X/Agent Infra content operations as the core scenarios. Benchmark membership and live-product comparisons must be sourced, never invented.

Architecture: a finite acceptance observer keeps one actual case root span alive while a separate Agent Runtime process executes the task and restarts. A host-generated TraceCarrier crosses only the private process boundary through RuntimeOptions.tracingParent; no Trigger payload, Inbox digest or business schema changes. Real scheduling remains in Runtime. Phoenix 22.1.0 receives a single inspectable tree. Missing/interrupted evidence is a failed or partial criterion, not a fabricated success.

## Ownership and interfaces

- Implementation worker owns `src/shared/trace.ts`, M1 adapter, optional Runtime/Store/Outbox/assessment/memory lifecycle hooks and focused regressions.
- Case implementation worker owns `scripts/personal-agent-live/`, source/observation regressions and acceptance guide; parent reviews the controller, runs real cases, and independently grades artifacts and state.
- Research worker owns `docs/research/2026-12-01-personal-agent-benchmarks.md` only.
- TracePort: run/runSync, event, outcome and carrier. AgentTracing adds flush/shutdown. Carrier is traceId/spanId/traceFlags; parent and project are trusted host options. No third-party traceparent or baggage is accepted.

## Required evidence

- [ ] Published benchmark task examples and scoring limits, with primary URLs; custom scenarios labeled custom.
- [ ] Actual provider connection, refusing MockModel. Credentials consumed from protected local configuration without logging or copying to worker tools.
- [ ] Parent/context and explicit committed outcomes for Inbox acceptance/claim/run, intake model assessment, memory index/tools, timer schedule/fire/hold/cancel, recovery and Outbox attempt/result.
- [ ] Public read tool uses bounded GET requests and a fixed public-source registry, with original URL/time/digest and structured access failures. No account/session credentials or publishing tool.
- [ ] Market scenario creates a sourced HTML report and machine-readable decision/data artifacts. Grade market/date/freshness and copied figures separately from opinion. Inspect holiday, DST and early-close calendar examples as labeled replays.
- [ ] Content scenario retrieves public AI/GitHub material and creates original/reply/quote drafts with source URLs and saved voice preferences. Grade novelty, attribution, preference correction and permission boundaries. Login walls and stale posts cannot count as fresh X observation.
- [ ] At least one actual future follow-up of at least 60 seconds, no additional user prompt, and a real new PID after restart. Verify durable Timer/Inbox/Run/Ticket/Session/Outbox records and duplicate suppression.
- [ ] Case output includes Phoenix trace URL, source snapshots, artifact paths and per-criterion pass/fail/partial evidence. Local controlled delivery is labeled; daily multi-day reliability and actual Muse/Grok Bot scores remain unmeasured unless actually run.

## Verification sequence

1. Write failing carrier/outcome/lifecycle and public-source/grade regressions, observe failures, implement minimal optional hooks and helpers, run focused tests.
2. Use empty non-repository Agent working roots and owner-private case state. Keep production installation and personal accounts untouched.
3. Run real-model finite cases with natural instructions; record failed attempts as evidence. Agent must create deliverables through its own tools.
4. Independently compare Phoenix persisted spans, model/tool request records, task state, actual timer times/PIDs and generated files.
5. Independent code/security review; typecheck/lint/build, appropriate complete offline and required exact-head CI before ordinary PR integration. Keep all changes reviewable on `codex/personal-agent-live-traces`.
