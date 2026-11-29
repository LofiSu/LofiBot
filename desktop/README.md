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

On macOS, run `desktop/scripts/bundle-macos.sh` and double-click the resulting app under `desktop/target`. The app icon is generated from `desktop/assets/app-icon.png`. The development bundle uses the checkout's built CLI and local Node installation. Configure the model through the CLI's persisted configuration for Finder launches. The window shows the configured default model or a configuration error. Individual Agent roles may have their own configured models. To use the offline fixture explicitly, launch from the terminal with `LOFIBOT_ALLOW_MOCK_FIXTURE=1`. The headless example below needs no model setup.

Open **Workspace details → Tasks** to view desktop tasks from the current Agent profile. Select a row to return to its conversation, or refresh the list to see newly saved task state.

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

See [third-party notices](THIRD_PARTY_NOTICES.md) for upstream sound and terminal input code.
