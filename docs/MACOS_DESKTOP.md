# macOS desktop control

LofiBot can use a local MCP server to open a configured macOS application, inspect its focused window and operate Accessibility controls. The server starts from the LofiBot runtime in the logged-in macOS session. It uses AppKit and Accessibility directly. The Worker calls typed MCP actions through the existing M1 tool source.

## Setup

Build the TypeScript application and the macOS native helper from the repository root:

```sh
pnpm build
mkdir -p .lofibot/bin
swiftc desktop/macos/accessibility.swift -o .lofibot/bin/accessibility
```

Start LofiBot in the logged-in macOS session. Give the launcher responsible for the helper macOS Accessibility permission in System Settings under Privacy & Security. For a terminal launch that may be the terminal application. For background operation use a per-user LaunchAgent in the GUI session. Use a dedicated local instance and an app account and visible conversation suitable for agent access. Keep mutation lists empty in resident or channel-enabled instances. Every Worker in a configured instance can call its MCP tools, and visible application text can influence model decisions.

Set `LOFIBOT_MCP_SERVERS` to an array with this entry, replacing the paths and app bundle identifier:

```json
[
  {
    "name": "desktop",
    "command": "/absolute/path/to/node",
    "args": [
      "/absolute/path/to/lofibot/dist/env/macos-desktop-mcp.js",
      "/absolute/path/to/lofibot/.lofibot/bin/accessibility",
      "com.example.app",
      "/Applications/Example.app"
    ],
    "timeoutMs": 15000
  }
]
```

The worker tools are `mcp__desktop__open_app`, `mcp__desktop__inspect_window`, `mcp__desktop__act_on_control` and `mcp__desktop__capture_window`. An inspection gives short control labels, including visible static text. Each action consumes the current inspection. The native process matches the foreground application, unique on-screen window number and control before acting. The bridge supports Accessibility press and replacement of editable text only for labels the owner explicitly enables for the operation. Both lists default to empty and disable control mutations. Opening and activating the configured app is still available. In a dedicated owner-operated test instance, add the JSON arrays `LOFIBOT_DESKTOP_PRESS_LABELS` and `LOFIBOT_DESKTOP_TEXT_LABELS` to the MCP server’s `env` to enable only the intended labels. It refuses secure fields. Running an action may trigger the application’s normal effects, such as opening a link or sending a message, so use a task and account where those actions are authorized.

For an initial smoke test, ask LofiBot to open the configured app and report its focused window, then operate a clearly labeled control in a test conversation. If the application exposes no usable Accessibility tree, the bridge reports the failure. On macOS 14 or later, Screen Recording permission enables a single-window screenshot artifact saved by the MCP client. The Worker receives a local artifact path under `$LOFIBOT_HOME/mcp/<server>`. Image pixels are not redacted or sent as model vision input. Inspection text can reach the live model and be recorded with task history. Use a window containing only data you intend to make available to LofiBot. Coordinate clicks and global keyboard input are unavailable.
