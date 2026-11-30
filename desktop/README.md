# LofiBot desktop

The macOS/Linux desktop shell uses Wry 0.58.2 and Tao 0.38.0 to load the same Web UI served to the dsh host. It invokes `client --connect` on the built CLI and validates its versioned loopback discovery response. The token enters the page only through the initial URL fragment. Navigation is restricted to the exact discovered origin; popups are denied. No native capability IPC is installed in the WebView.

Build the shared backend with Node 22+ and pnpm, then run:

```sh
pnpm build
cargo run --locked --manifest-path desktop/Cargo.toml
```

Linux requires GTK3 and WebKitGTK 4.1 development packages. macOS supports 13.0+. `LOFIBOT_DESKTOP_CLI` may select an executable built CLI launcher. Otherwise the source build invokes Node with this checkout's `dist/cli/main.js`. All configuration, projects, drafts and business state belong to the shared Node backend; Rust writes no business JSON files.

`desktop/scripts/bundle-macos.sh` produces a portable app with Node, its license, compiled shared assets and production dependencies. It preserves the macOS 13.0 floor and verifies the staged native worker before publishing. The local signature is ad hoc; distribution still requires Developer ID signing and notarization.

## Native capability worker, protocol version 1

A trusted local parent can spawn `lofibot-desktop --native-worker CANONICAL_PROJECT_ROOT [--approved-root VALIDATED_PRIMARY_ROOT]` with private stdin/stdout pipes. The root is fixed for the worker lifetime and must come from an explicit authorized user project selection. Never forward model-generated requests to this worker. This is not an HTTP service and is not exposed to page content. There is no arbitrary command execution or root-changing operation.

Requests are sequential JSON lines, at most 128 KiB including newline, with no unknown fields:

- `{"op":"validate_project"}`: validate Git metadata without evaluating configuration or running Git. Canonical no-follow HEAD/objects/refs checks work on macOS and Linux. Git inspection remains macOS sandbox only; Linux returns an explicit unsupported capability error.
- `{"op":"files","path":""}`: bounded directory page (`entries`, `has_more`), keeping an open no-follow directory iterator.
- `{"op":"files_next"}`: next page from the same open directory iterator. A new `files` request replaces the iterator.
- `{"op":"preview","path":"src/main.ts"}`: bounded regular-file preview (`kind`, optional `text`).
- `{"op":"git_status"}`: bounded status with `changes`, `filters_disabled`.
- `{"op":"git_diff","path":"src/main.ts","staged":false}`: patch as `bytes`.
- `{"op":"terminal_open","rows":24,"cols":80}`: one local login shell in the fixed root, explicit user action only. The shell program cannot be supplied by a request.
- `{"op":"terminal_input","bytes":[108,115,13]}`: bounded raw user input.
- `{"op":"terminal_resize","rows":30,"cols":100}`.
- `{"op":"terminal_poll"}`: one bounded event: `output` with `bytes`, `exit` with `code`, `error`, or `idle`. Poll to retain transport backpressure.
- `{"op":"terminal_close"}`: drop/reap the current shell. EOF also closes it.

Each response is `{"version":1,"ok":true,"result":...}` or `{"version":1,"ok":false,"error":"..."}` with sanitized errors. Spawn separate workers for independent terminal tabs. Non-UTF8 filenames have a null name in listings; Git status with non-UTF8 paths fails closed. Linked-worktree metadata is admitted only beneath primary roots passed at worker startup from enabled validated Store records. Exact metadata child paths, backlinks and commondir are verified; JSON requests cannot extend this authority. Existing no-follow file handling, Git filtering/time/output limits and PTY process-group cleanup remain intact.

## Acceptance limits

The worker protocol is implemented and tested, but shared frontend/backend wiring for project files, Git and terminal capabilities remains an integration task. The desktop window has no separate native views. This replacement does not by itself demonstrate feature parity, GUI/IME acceptance, migration acceptance or simultaneous-host acceptance. The relocated bundle smoke verifies portable discovery and shared assets, not visual rendering or model behavior.
