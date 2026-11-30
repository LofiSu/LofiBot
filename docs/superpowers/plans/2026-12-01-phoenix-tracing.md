# M1 Phoenix tracing implementation plan

Approved scope: local Phoenix plus opt-in OpenTelemetry model/tool tracing, redacted by default, asynchronous bounded export, and no Agent dependency on collector availability. No breakpoint UI, replay, evaluation, or production deployment is included.

Architecture: one private OpenTelemetry provider per Runtime, with AsyncLocalStorage carrying explicit parent contexts (no process-global registration). A turn is an OpenInference CHAIN; model and tool operations are LLM and TOOL children with ticket/session/assignment correlation. The runtime redactor and telemetry-specific sensitive-key/binary filters run before attributes enter the exporter queue. Model and tool objects are never wrapped or mutated.

- [x] Add failing offline tests for hierarchy, concurrent isolation, secret/binary redaction, capture bounds, disabled startup, original operation errors, and unavailable collector.
- [x] Implement M1 tracing adapter with bounded BatchSpanProcessor and OTLP HTTP exporter; only explicit loopback configuration is accepted.
- [x] Wire turn/model/tool calls and bounded runtime shutdown. Preserve Anthropic image authorization and existing execution semantics.
- [x] Document persistent local Phoenix launch, opt-in configuration, scope, redaction limits, and diagnosis.
- [x] Run focused tests, typecheck, lint, and complete offline suite; independently review before PR integration.

Acceptance: the same Agent operation completes whether tracing is disabled, Phoenix is healthy, or its endpoint refuses connections; exported model/tool children share the correct parent and contain no supplied credential or image bytes. Application errors retain identity while trace status is ERROR without raw exception payloads. Tests need no live model or Phoenix server.

## Validation

Final complete offline suite used a dedicated canonical temporary directory and sequential files: 219 files passed, six skipped; 2,255 tests passed, 68 skipped; no failures (576.23 seconds). Typecheck, lint (621 tracked files), build and all 34 package smoke checks passed. Independent code and security reviews approved the implementation. Real Phoenix 22.1.0 ingestion was independently verified by the main orchestrator, including actual Harness model/tool children, parent relationships and credential omission. Earlier parallel host runs had timing flakes, and one serial run exhausted disk; only completed assistant-owned test fixtures were removed before the successful final run. Live provider and external-channel acceptance are outside this change.
