# Unified LofiBot client implementation

Approved scope: retain the dsh plugin and LofiBot desktop shell, sharing one Web UI, one profile resolver, one resident backend and authoritative `lofibot.db`.

Owner update: remove obsolete code directly. Legacy imports, transition guards and task-created backups are cancelled and deleted. Do not reintroduce migration compatibility code.

## Implemented

- Shared UI for Bots, conversations, projects, files, Git, terminals, drafts, preferences, tasks and approvals.
- Thin dsh adapter and Wry/Tao desktop shell; protected native capability worker.
- One OS-owned backend lease, authenticated loopback transport, common Runtime and scoped client service.
- Unified Store records; bounded history pagination and versioned long-message continuation.
- Durable cancellation and explicit remote receipt reconciliation without replaying execution.
- Deleted independent Dashboard, Rune renderer, desktop stdio Runtime owner, legacy source copies and migration tools.
- Clean builds remove stale outputs and build both hosts from the same shared source.

## Delivery checks

- [x] Scoped service/project/turn regressions: 15 passed.
- [x] Packaging failure regressions: 28 passed.
- [x] Native Rust suite: 28 passed.
- [x] Profile resolver and dsh adapter: 21 passed.
- [x] Real package smoke: 34 checks passed.
- [x] Independent lifecycle review: fixed both findings; failure-injection regression passed.
- [x] Independent UI integration: fixed cross-host history gaps and ordering.
- [x] Awaitable plugin and desktop resource disposal, with native close acknowledgement and regression coverage.
- [x] Latest-main integrated offline gate: 252 files / 2,445 tests passed, 71 explicit skips.
- [x] Independent code/security approval; browser/native draft-close, real worker and package acceptance.
- [ ] PR with required CI; no protected-main bypass. Any high-risk merge requires owner approval.

Implementation branch: `codex/unified-client`. Detailed command evidence is retained in the task and `docs/PR_REVIEW_LOG.md`. Installed app/plugin replacement has not been performed.
