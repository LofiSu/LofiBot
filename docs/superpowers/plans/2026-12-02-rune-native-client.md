# Rune Native Client Implementation Plan

> **For agentic workers:** Use executing-plans to implement the approved scope with review checkpoints.

**Goal:** Deliver a usable Rust/Rune three-column desktop client backed exclusively by the shared LofiBot backend.

**Architecture:** Native Rune views consume a bounded background transport. Existing discovery and HTTP/NDJSON endpoints remain authoritative; no desktop Runtime or business persistence is introduced.

**Tech Stack:** Rust, pinned Rune, serde, existing TypeScript client service and SQLite Store.

## Global Constraints

- One backend/configuration/lofibot.db; no legacy import or backups.
- Reference screenshots guide layout only; no copied private messages or third-party brand assets.
- Native worker protections and supported platform floors remain intact.

## Execution sequence

- [ ] Inspect pinned Rune APIs and old input/layout implementation; verify dependency cache and compilation before implementing views.
- [ ] Branch separately from unified-client delivery, preserve existing changes and record its PR dependency.
- [ ] Add transport contract regressions for frame scope, bounded streaming, error handling and draft revisions; implement transport against current endpoints.
- [ ] Implement native three-column views in focused Rust modules: app state, Bot list, message timeline/composer, Bot details/tasks/approvals and settings.
- [ ] Verify Bot creation/search, session switching, streaming/cancel, history pagination and draft CAS restoration against a disposable real shared backend.
- [ ] Remove replaced Wry/Tao window code and dependencies; retain native worker entry point and update packaging documentation/checks.
- [ ] Run Rust tests/build and repository typecheck/lint/offline suite, then inspect an actual macOS window for layout and Chinese input.
- [ ] Apply layered independent code/security review, fix concrete findings and create a PR with observed evidence and explicit acceptance limits.
