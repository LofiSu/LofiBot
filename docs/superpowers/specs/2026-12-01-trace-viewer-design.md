# M1 local Trace viewer

Approved owner choice: local task list, clear execution steps, input/output; data remains on this computer. Replace Phoenix as the user-facing debugger, retaining existing OTel instrumentation and saved collector data for this first version.

Three panes: task/run list; chronological meaningful steps with nesting; selected step input/output/error. Show actual tool and model names, wall-clock duration, scheduling and restart boundaries. Hide empty polling and storage internals by default, with a visible Show internal steps control and counts. Search and error navigation help locate failures. Responsive layout, readable typography, no dashboard charts, evaluator setup or cloud sign-in.

Execution status, tool error count and delivery evidence are separate. No green business-success badge from a fulfilled observer span. Unknown task acceptance is labeled ungraded; a handled tool error does not mean the whole task failed. Final delivery is not inferred from an arbitrary acknowledgment receipt.

One Node.js 22 local server, read-only SQLite reader against an explicitly selected existing Phoenix database; default current owner-local installation path. No Python SDK, Docker, cloud service or new runtime instrumentation dependency for the viewer. Collector remains a background data source, not the UI. CLI `pnpm trace:ui`; loopback only, GET-only APIs, same-origin requests, bounded queries, no arbitrary file endpoint, HTML/JSON escaped, restrictive CSP. Source unavailable yields a useful empty/error screen. Never modify collector rows or Agent state.

Backend owns reader/server/main and neutral normalized contracts. Frontend owns a single self-contained HTML renderer consuming those contracts. Verify SQL parentage/bounds/status meaning and server constraints with fixture tests, then open the real stock/X traces and visually verify usability. Existing raw traces and original failures remain unchanged.
