# Existing Rune client development

User direction: preserve the existing Rune client, modify its Grok Bot-style three-column layout, and replace only the connection/storage boundaries needed for the unified backend. The abandoned app.rs/views.rs replacement has been deleted.

Base desktop: 49aad78. Working branch: codex/rune-native-client, based on unified backend delivery55b19cf. PR276 is not merged.

- [x] Restore original Rune workspace, timeline, composer, project inspection and terminal modules.
- [x] Delete abandoned replacement UI and its temporary worktrees.
- [ ] Adjust existing workspace.rs palette, sidebar/search, composer and details panel in place.
- [ ] Relay the existing desktop protocol through the singleton backend; no desktop-owned Runtime.
- [ ] Replace drafts/settings/project JSON persistence with unified backend APIs; keep only ephemeral UI state and OS resource locks.
- [ ] Verify Rust build/tests, shared API regressions, real native window, Chinese text/draft restore and repository gates.
- [ ] Independently review the final diff, package a usable local app and deliver a PR. Do not merge or erase owner data.
