# LofiBot native client

This is the sole desktop UI. It uses [NSH](https://github.com/longbridge/nsh) 0.8.1 in pure Rust mode. The dsh plugin and desktop client connect to the same TypeScript backend, configuration profile, and SQLite state.

## Run locally

From the repository root, build the shared backend with `pnpm build`. From this directory, run `cargo run --bin nsh-app-lofibot`. The client starts the shared backend through `desktop-bridge` when it is not already running. Configure a live model in the shared backend profile before use.

For a Finder-launchable development app, run `native-client/scripts/bundle-macos.sh` from the repository root. It builds `native-client/target/macos/LofiBot.app`, including its avatar and native worker. The development bundle uses this checkout's compiled backend and installed Node; rebuild it after moving the checkout or changing Node. Open that app to use the client.

Build the native project helper with `cargo build --bin lofibot-native-worker`. The backend discovers it at `native-client/target/debug/lofibot-native-worker`, or accepts an absolute path in `LOFIBOT_NATIVE_WORKER_BIN`.

On macOS systems whose current SDK fails to link NSH, set `SDKROOT=/Library/Developer/CommandLineTools/SDKs/MacOSX15.4.sdk` and `MACOSX_DEPLOYMENT_TARGET=14.0` for Cargo commands.

## Code

- `src/lib.rs`: root component, signals, and native event loop.
- `src/workspace.rs`: three pane interface and interaction handlers.
- `src/ui.rs`: shared color and control primitives.
- `src/bridge.rs`: JSONL adapter to the resident backend. It keeps no persistent business state.
- `src/bin/lofibot-native-worker.rs` and `src/worker/`: confined project file, Git, and terminal operations called by the backend.

The client state is an in-memory projection of backend frames. The backend owns configuration, conversations, tasks, projects, and persistence.

The desktop has a 240 point conversation sidebar, a flexible chat pane, and a 320 point inspector. The layout follows the Grok Bot desktop reference and shows LofiBot conversations, tasks, and project files.
