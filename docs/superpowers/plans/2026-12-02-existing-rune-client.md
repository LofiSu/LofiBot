# Existing Rune client development

User direction: preserve the existing Rune client, modify its Grok Bot-style three-column layout, and replace only the connection/storage boundaries needed for the unified backend. The abandoned app.rs/views.rs replacement has been deleted.

Base desktop: 49aad78. Working branch: codex/rune-native-client, based on unified backend delivery55b19cf. PR276 is not merged.

- [x] Restore original Rune workspace, timeline, composer, project inspection and terminal modules.
- [x] Delete abandoned replacement UI and its temporary worktrees.
- [x] Adjust existing workspace.rs palette, sidebar/search, composer and details panel in place.
- [x] Relay the existing desktop protocol through the singleton backend; no desktop-owned Runtime.
- [x] Replace drafts/settings/project JSON persistence with unified backend APIs; keep only ephemeral UI state and OS resource locks.
- [ ] Verify Rust build/tests, shared API regressions, real native window, Chinese text/draft restore and repository gates. The bundled backend smoke passes; GUI startup and six late background test errors need repair.
- [ ] Independently review the final diff, package a usable local app and deliver a PR. Focused review found no actionable issues and packaging passed; PR delivery remains.
