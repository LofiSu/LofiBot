# LofiBot dsh plugin

This is a thin DeepSeek Harness plugin for the same LofiBot backend and shared Web UI used by the desktop WebView. It creates no Runtime, business database, sidecar HTTP server, per-turn home or configuration namespace. Host speech readiness and plugin navigation remain in the adapter.

## Build and install

Use Node.js 22.15+ and a complete matching LofiBot checkout or installed main package. In the main package root:

```sh
pnpm install --frozen-lockfile
pnpm build
test -s integrations/deepseek-harness/dist/dsh.js
```

In Harness **Plugins → Add plugin → Install third-party plugin**, select the absolute local directory `integrations/deepseek-harness` beneath that built main package. The supported local installation uses the host's normal profile dependency/link and bundle manager. Do not edit application bundles, patch vendor source, or copy the old plugin's generated client/server files. Keep the main package and its production dependencies in place while the plugin is linked.

The package exports `server.mjs` and its generated `dist/dsh.js` client. `manifest.json` is a Cordis loader patch list, expressed as JSON (valid YAML), referenced by the observed `dsh.bundle.patch` field. It inserts `@lofibot/dsh-client`. The client uses the observed `window.__ModuleLoader__.load({id,factory})` registration, with React supplied by the host. These contracts were checked read-only against installed Harness `0.2.2-rc.5` sources and its existing local linked-plugin installation.

The main build must produce a **self-contained classic IIFE** from `client.mjs`, embed the exact installed `@xterm/xterm/css/xterm.css` text through `__LOFIBOT_XTERM_CSS__`, and place that same build output at `dist/client/assets/dsh.js` and `integrations/deepseek-harness/dist/dsh.js`. Both hosts call the same `createClientUI` implementation and use the same xterm dependency and stylesheet. A split ESM asset is not a compatible ModuleLoader entry. The main package's published files must include this integration and its generated output. The browser asset is self-contained; the server delegates to the owning main package's compiled connector/configuration modules and `dist/cli/main.js`.

When installed separately from the owning checkout, install the matching `lofibot` main package alongside it so `lofibot/package.json` resolves. Merely copying this adapter directory without its matching main runtime is unsupported and reports a clear error.

## Native project capabilities

Chat, settings and business state use Node only. Project registration, files, Git and PTY require the protected native helper; the npm package does not contain a native executable. For a plugin-only checkout installation, build it without launching the desktop window:

```sh
cargo build --locked --manifest-path desktop/Cargo.toml
```

The shared backend discovers `desktop/target/debug/lofibot-desktop` in the checkout. With an installed npm package, set `LOFIBOT_NATIVE_WORKER_BIN` to the absolute native executable from a matching LofiBot desktop distribution before starting the backend. A backend already running must be stopped and restarted to pick up this host capability. Linux also needs GTK3/WebKitGTK 4.1 libraries to build the helper; confined Git inspection currently reports unsupported there. Without the helper, project operations return an explicit unavailable message; chat remains usable.

## Connection and trust boundary

The server requires authenticated `ctx.connection.rpc.handle` and Cordis lifecycle effects. It registers only private channel `/lofibot-client`, endpoint `connect`. This channel is not registered with Typert, MCP, commands or model tools. Only an authenticated owner Peer with interactive `answer` participation receives a connection descriptor. Requests cannot choose a home, executable, backend address or launch arguments.

The server calls the shared `resolveClientHome()` and `connectClient(home, {entryPath})`, with an explicitly resolved compiled CLI path. Default profile selection and explicit `LOFIBOT_HOME` therefore match desktop.

The client requires a local owning host connection, validates an exact HTTP `127.0.0.1` origin and bounded bearer token, then fetches the shared `/api/` and `/v1/` operations. Tokens stay in a plugin closure, never URLs, local storage, model tools or logs. Fetch omits cookies and rejects redirects. A 401 or safe read reconnect obtains a fresh descriptor after backend restart. Ambiguous failed mutations are never replayed automatically.

Unload removes slots/styles, speech subscriptions, polling and in-flight transport access. It leaves the shared profile daemon running for other hosts. Missing supported host services or incomplete built terminal assets produces an explicit error.

## Acceptance and replacement

Offline tests emulate the actual host RPC/ModuleLoader shape, execute the self-contained browser build, verify compiled CLI resolution, exercise backend credential refresh and reject untrusted peers/addresses/launch parameters. They do not mutate an installed Harness profile.

Install the built plugin and disable the former `@local/ds-super-agent-tab` and separate MCP runtime. Legacy data import and migration backups are intentionally omitted. Host restart and live speech/GUI acceptance remain installation checks.
