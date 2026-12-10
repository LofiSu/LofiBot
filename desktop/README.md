# LofiBot desktop

The desktop client uses Rune for native GPU drawing, text shaping, layout, animations, and headless rendering. It launches the existing Node Agent over a private standard-input/output pipe when the window opens. Responses appear as the Agent produces complete reply messages. Task status and approval notices appear within the turn.

The native window has a persisted conversation sidebar, an OpenCode Rune session timeline with Markdown and highlighted code, a fixed composer, and a collapsible details panel. Its activity tab lists events from the current process. The app embeds five pixel avatars, with LofiBot as the main identity and four status faces for idle, working, approval, and completion.

## Run from source

Install Node 22+, pnpm, and Rust 1.99.1 or later. From the repository root:

```sh
pnpm install --frozen-lockfile
pnpm build
cargo run --locked --manifest-path desktop/Cargo.toml
```

The macOS and Linux terminal builds use the pinned OpenCode Rune Ghostty VT library. Its upstream build script fetches the pinned source and Zig toolchain on a cold build. For an offline build, supply a matching static archive through `GHOSTTY_VT_LIB` or reuse the upstream cache with `GHOSTTY_VT_CACHE_DIR`.

Use the same local home and model configuration as `lofibot chat`. The bridge reads the built CLI relative to this checkout. Set `LOFIBOT_DESKTOP_CLI` to an executable path to use an alternate CLI built from the same revision as the desktop client. The desktop loads up to 100 recent saved messages for the selected conversation when it opens. The default desktop conversation also keeps its memory when the child or desktop restarts. Set `LOFIBOT_DESKTOP_CONVERSATION` to a different ID when launching the desktop to open an isolated conversation. IDs use up to 64 ASCII letters, digits, underscores, or hyphens and start with a letter or digit. The foreground bridge automatically processes memory for its own conversation. Sound is off by default. The Sound button enables the synthesized completion and attention cues.

On macOS, run `desktop/scripts/bundle-macos.sh` and double-click the resulting app under `desktop/target`. The app icon is generated from `desktop/assets/app-icon.png`. The bundle embeds the builder's Node executable, the compiled Agent, and production dependencies. Use an official Node 22+ distribution that supports macOS 13.0 and includes its LICENSE file when building. The recipient can move the .app independently of the build checkout and does not need a separate Node installation. Project-backed jobs use the system Git command. The default bundled Agent profile is at `~/Library/Application Support/LofiBot/Agent`. To reuse a checkout profile, close the Agent first, then either launch the app with `LOFIBOT_HOME` pointing at that profile or copy its complete state directory to the default location before first launch. To run setup against the bundled profile, invoke `LofiBot.app/Contents/Resources/backend/launch-cli setup`. The window shows the configured default model or a configuration error. Individual Agent roles may have their own configured models. To use the offline fixture explicitly, launch from the terminal with `LOFIBOT_ALLOW_MOCK_FIXTURE=1`. The headless example below needs no model setup.

The bundle declares macOS 13.0 as its minimum deployment target, matching the Ghostty terminal library. The local build uses an ad-hoc app signature. Public distribution requires a Developer ID signature and notarization.

Run `sh desktop/scripts/smoke-macos-bundle.sh` after packaging to verify a relocated copy. The check uses only the bundled Node runtime, an isolated home and the offline model fixture. Pass the current and previous app paths as the first and second arguments to exercise upgrade and rollback. The previous app must be a portable bundle containing the bundled Node launcher.

Open **Workspace details → Tasks** to view desktop tasks from the current Agent profile. Select a row to return to its conversation, or refresh the list to see newly saved task state.

## Background tasks and late results

The bridge answers a message as soon as the Router has replied and dispatched the work; it does not
wait for the task. A window negotiates this with the `chat.async` and `replies.poll` capabilities in
the bridge's `hello`. When both are present the window sends `"async": true` on each chat request and,
after a turn, asks the bridge for anything that arrived since with a `replies.poll` request:

```json
{"type":"replies.poll","requestId":"replies-1"}
{"type":"replies.snapshot","requestId":"replies-1","replies":[{"id":"reply_9","taskId":"ticket_2","text":"...","createdAt":"...","purpose":"result"}],"open":1}
```

`open` is the number of this conversation's tasks still running. The window asks again while it is above
zero, 1 second apart at first and backing off to 15 seconds when nothing new arrives, and stops when a
poll finds nothing running. A result is delivered once per window connection; a reload of the conversation
shows the same reply from the saved history under the same id, never twice. A bridge that does not
advertise the capabilities keeps the original contract: one request, one response after the work is done.
If the window was closed while a background Agent CLI session finished, its result is reported when the
window next opens and arrives through the same poll.

Supported providers stream the final wording for foreground turns and single-claim resident tasks in the desktop timeline. The transcript stores the accepted completed reply. Combined Inbox batches can display committed reply updates.

Select a project, open **Terminal**, then choose **New shell** to start a shell in that project. Each tab keeps its original directory and process when you switch projects or hide the panel. **Close shell** ends the selected shell. Drag the panel edge to resize it. Terminal paste currently accepts a single line.

Composer drafts are stored per conversation in the active Agent profile. If another window saved a newer version, **Recovered drafts** keeps the conflicting text available to copy. Quitting gives pending draft writes a short flush window.

## Headless preview

The example scene runs offline and renders the same view as the desktop window.

```sh
cargo run --locked --manifest-path desktop/Cargo.toml -- --scene example --snap /tmp/lofibot.png --tree /tmp/lofibot-tree.json
cargo run --locked --manifest-path desktop/Cargo.toml -- --scene example --script desktop/scripts/chat-smoke.json --at 0.5 --tree /tmp/lofibot-chat.json
```

The script presses Send in the example scene. The element tree should contain the conversation sidebar, the composer, and the fixture reply `2 tasks completed, 1 pending`.

## Verify memory with a configured model

Run the explicit acceptance test from the repository root with provider environment variables or a running gateway configured in the environment.

```sh
pnpm run test:desktop-memory:live
```

This verifies Worker memory with desktop conversation scopes in an isolated temporary store and synthetic data. It checks paraphrased recall, continuity after reopening the store, selection between similar records, replacement of an old value, Chinese recall of an English note, and isolation from a new conversation. The test calls the configured model directly without starting the desktop window or an embedded gateway. The offline test command skips this live acceptance.

See [third-party notices](THIRD_PARTY_NOTICES.md) for upstream sound and terminal input code.
