# LofiBot desktop

The desktop client uses Rune for native GPU drawing, text shaping, layout, animations, and headless rendering. It launches the existing Node Agent over a private standard-input/output pipe when the window opens. Responses appear as the Agent produces complete reply messages. Task status and approval notices appear within the turn.

## Run from source

Install Node 22+, pnpm, and Rust 1.99.1 or later. From the repository root:

```sh
pnpm install --frozen-lockfile
pnpm build
cargo run --locked --manifest-path desktop/Cargo.toml
```

Use the same local home and model configuration as `lofibot chat`. The bridge reads the built CLI relative to this checkout. Set `LOFIBOT_DESKTOP_CLI` to an executable path to use an alternate CLI built from the same revision as the desktop client. The desktop lists saved conversations in the sidebar and loads up to 100 recent messages for the selected conversation. Finish the current turn and clear or send a draft before switching to another conversation. The default desktop conversation also keeps its memory when the child or desktop restarts. Set `LOFIBOT_DESKTOP_CONVERSATION` to a different ID when launching the desktop to open an isolated conversation. IDs use up to 64 ASCII letters, digits, underscores, or hyphens and start with a letter or digit. The foreground bridge automatically processes memory for its own conversation. Sound is off by default. The Sound button enables the synthesized completion and attention cues.

On macOS, run `desktop/scripts/bundle-macos.sh` and double-click the resulting app under `desktop/target`. The development bundle uses the checkout's built CLI and local Node installation. Configure the model through the CLI's persisted configuration for Finder launches. The window shows the configured default model or a configuration error. Individual Agent roles may have their own configured models. To use the offline fixture explicitly, launch from the terminal with `LOFIBOT_ALLOW_MOCK_FIXTURE=1`. The headless example below needs no model setup.

## Headless preview

The example scene runs offline and renders the same view as the desktop window.

```sh
cargo run --locked --manifest-path desktop/Cargo.toml -- --scene example --snap /tmp/lofibot.png --tree /tmp/lofibot-tree.json
cargo run --locked --manifest-path desktop/Cargo.toml -- --scene example --script desktop/scripts/chat-smoke.json --at 0.5 --tree /tmp/lofibot-chat.json
```

The script presses Send in the example scene. The element tree should contain the fixture reply `2 tasks completed, 1 pending`.

## Verify memory with a configured model

Run the explicit acceptance test from the repository root with provider environment variables or a running gateway configured in the environment.

```sh
pnpm run test:desktop-memory:live
```

This verifies Worker memory with desktop conversation scopes in an isolated temporary store and synthetic data. It checks paraphrased recall, continuity after reopening the store, selection between similar records, replacement of an old value, and isolation from a new conversation. The test calls the configured model directly without starting the desktop window or an embedded gateway. The offline test command skips this live acceptance.

See [third-party notices](THIRD_PARTY_NOTICES.md) for the upstream sound code.
