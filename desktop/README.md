# LofiBot desktop

The Rust/Rune desktop client renders a native three-column Bot workspace: Bot list, chat timeline/composer, and details/tasks/approvals. It connects to the same resident backend as the dsh host through versioned loopback HTTP/NDJSON. Rune owns rendering and transient interaction state; the shared backend owns configuration, Bots, messages, drafts, tasks and approvals in `lofibot.db`.

Build the shared backend with Node 22+ and pnpm, then run:

```sh
pnpm build
cargo run --locked --manifest-path desktop/Cargo.toml
```

`LOFIBOT_DESKTOP_CLI` may select an executable built CLI launcher. Otherwise the source build invokes Node with this checkout's `dist/cli/main.js`. The native client validates private discovery from `client --connect`; credentials remain in memory and are never embedded in a page or written to a desktop configuration file. Network operations run off the Rune UI thread. dsh retains its Web renderer and uses the same backend and business records.

macOS supports 13.0+. Linux requires the Rune graphics/font dependencies installed by the native desktop workflow; PTY cleanup requires procfs and pidfd support (Linux 5.3+).

`desktop/scripts/bundle-macos.sh` produces an app with the native executable, Node, its license, compiled backend and production dependencies. The local signature is ad hoc; distribution requires Developer ID signing and notarization. The bundle smoke verifies relocation, discovery, authenticated backend access and the protected worker; it does not substitute for actual native GUI acceptance.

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

## Basic client scope

The basic release covers native Bot creation/search, conversation history, sending/cancelling messages, draft restoration, settings, task status and approvals. Voice calls, app connections and new routine/library editors are separate follow-up features. Controls only appear for supported operations. Platform, model and GUI acceptance evidence must be recorded per delivered commit; a compile or backend smoke is not proof of visual or IME behavior.
