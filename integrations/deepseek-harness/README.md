# Shared Bots client adapter

`client.mjs` registers the dsh sidebar, main panel, and plugin-return overlay.
It imports the same `createClientUI` root used by `src/client/web/desktop.mjs`.
The dsh host supplies its React instance and authenticated `ClientTransport`;
WebView supplies the transport to `mountDesktopClient`. Neither shared component
nor desktop entry accesses a dsh context or native dsh window bridge.

Run `node scripts/build-client.mjs` after installing explicit dependencies React,
React DOM, and esbuild. The two ESM entries share an extracted root chunk. This
adapter intentionally provides no third-party installer or source patcher.
Hosts must call the returned disposer when their panel/plugin is unloaded.
Speech readiness, subscriptions, stream disposal, and dsh plugin navigation stay
in the adapter; absence of speech capability retains the UI's unavailable state.
`HostCapabilities` and `ClientTransport` are documented in `contracts.ts`.

The shared UI preserves Bot profiles/avatars, devices, teams and dispatch,
offers, triggers, templates, Markdown, recording, keyboard shortcuts, inspectors,
and light/dark CSS. Local storage contains only rail/inspector widths. All Bot,
turn, team and offer state is loaded through the transport. Rendering builds
React text/Markdown nodes; raw HTML injection is not enabled.

## Required backend compatibility (not yet supplied by v1 conversations)

The transport accepts legacy `/api/bots` paths and returns browser `Response`
objects with `ok`, `status`, and `json()`. It must honor abort signals and reject
network errors. UI mutations contain JSON bodies. Required operations:

- Inventory: GET `/api/bots` (devices) and `?view=profiles` (profiles), POST `/api/bots`.
- Profiles: POST `/api/bots/:id/profile` and `/api/bots/:id/avatar`.
- Conversations: GET/POST `/api/bots/:id/turns`, POST `/:turnId/cancel` below turns.
- Teams: GET/POST `/api/bots/teams`, GET `?preview=1`, GET/POST
  `/api/bots/teams/:id/dispatch`, POST `/:dispatchId/cancel` below dispatch.
- Offers: GET `/api/bots/offers`, POST `/api/bots/offers/:id/decision`.
- Triggers: GET/POST `/api/bots/:id/trigger`.
- Devices: POST `/api/bots/devices`, POST `/api/bots/devices/:id/probe`.

The v1 `/v1/conversations/:id/requests` chat/history/catalog/tasks/approvals API
alone does not implement this contract. Do not route these calls to that endpoint
without an explicit backend translation. Full dual-host acceptance requires the
registry operations and authenticated WebView/dsh bootstraps from the host work.

Third-party notices remain alongside avatars and embedded Geist font; recording
and workbench source retain their original MIT notices.
