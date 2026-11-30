# M1 local Trace viewer implementation

1. Backend: typed normalized summaries/spans; read-only Phoenix SQLite adapter; bounded list/detail APIs, explicit path CLI and loopback HTTP server. Fixture tests for ordering, metadata decoding, empty/error state, limits and truthful status.
2. UI: self-contained three-pane task/steps/detail view; readable names and input/output; internal-step toggle, search, error navigation, clear execution/delivery/acceptance distinctions. No remote resources or framework.
3. Integrate isolated owned commits, run typecheck/lint/focused tests/build, independently review correctness/security. Launch against current real traces; verify actual browser UI and empty/failed cases. Run required full offline/CI before ordinary PR integration.

Ownership: backend worker owns src/trace-viewer/{reader,server,main}.ts, test/trace-viewer-server.test.ts, test/trace-viewer-reader.test.ts, package script and docs/TRACE_VIEWER.md. UI worker owns src/trace-viewer/view.ts and test/trace-viewer-view.test.ts. Root owns this plan, integration, live UI QA and project state. Workers are isolated and never merge.
