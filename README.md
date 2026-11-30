![LofiBot banner with a cobalt mascot and chartreuse eyes](docs/assets/lofibot-banner.png)

# LofiBot

English · [简体中文](README.zh-CN.md)

LofiBot is a local-first personal AI agent with persistent memory, scheduled tasks, and a native desktop client. A TypeScript runtime routes messages to background Workers, stores state in SQLite, and delivers replies through the desktop, CLI, and connected channels.

## What it does

- **Conversation and execution:** the Router handles incoming messages while Workers execute tasks in separate async ReAct sessions and report results to the Router. The Router sends surfaced replies through a persisted Outbox.
- **Persistent memory:** scoped transcripts, editable notes, linked topic pages, and bounded startup context support recall across sessions. Automatic consolidation checks evidence and publishes versioned memory updates.
- **Proactive tasks:** a resident daemon accepts scheduled routines and channel events; the Watchdog detects stalled assignments.
- **Native desktop:** the Rust/Rune client provides saved conversations, streamed replies, task and approval views, project terminals, and per-conversation drafts.
- **Tools and controls:** sandboxed execution, optional MCP servers, local specialist agents, and owner approval flows extend task execution.
- **Local debugging:** opt-in OpenTelemetry traces send Harness model and tool spans to a local Phoenix collector.

## Quick start

Requires Node.js 22.15+, pnpm, and an OpenAI-compatible model. Replace the example values with your model settings.

```bash
git clone https://github.com/LofiSu/LofiBot.git
cd LofiBot
pnpm install
export LOFIBOT_API_BASE=https://models.example/v1
export LOFIBOT_API_KEY=your-key
export LOFIBOT_API_MODEL=your-model-id
pnpm lofibot init
pnpm lofibot chat "Summarize the open tickets"
pnpm lofibot tasks
```

The package, executable, and source command are all named `lofibot`; configuration uses `LOFIBOT_*`.

See [installation](docs/install.md) for other providers or to migrate an existing checkout. For Feishu and iMessage, run `pnpm lofibot channels check` before `pnpm lofibot serve --imessage --feishu`. See [channel setup](docs/REAL_CHANNELS.md) for details and GitHub.

For a native chat window, see the [Rune desktop client](desktop/README.md). It connects to the same Agent runtime and can render an offline preview without opening a window.

For local model/tool traces, see [Phoenix debugging](docs/PHOENIX.md). It is opt-in and keeps the collector independent of Agent execution.

## Architecture

```mermaid
flowchart TD
  Sources["CLI · Feishu · iMessage · GitHub · A2A"]
  Routines["Daemon routines"]
  Ingress["Ingress · filter and route triggers"]
  Router["Engine · Router batches by Thread and runs Eval"]
  Assign["Ticket → Assignment"]
  Worker["Harness · isolated Worker session · async ReAct"]
  Tools["Model · sandboxed tools · optional MCP"]
  Store[("SQLite · sessions, tasks, memory and Outbox")]
  Watchdog["Watchdog · stalled work"]
  Outbox["Router → Outbox → channel"]

  Sources --> Ingress
  Routines --> Ingress
  Ingress --> Router
  Router -->|actionable| Assign --> Worker
  Router -->|subscribed Thread| Worker
  Worker <--> Tools
  Worker -->|report| Router
  Router --> Outbox
  Router <--> Store
  Worker <--> Store
  Watchdog -.->|nudge or fail| Assign

  classDef input fill:#F9EDF5,stroke:#A73968,color:#17234E
  classDef route fill:#213C83,stroke:#E94D9A,color:#FFFFFF,stroke-width:2px
  classDef work fill:#DEEBFF,stroke:#345EB1,color:#17234E
  classDef support fill:#EBF6A3,stroke:#61751D,color:#222D14
  class Sources,Routines input
  class Ingress,Router,Outbox route
  class Assign,Worker,Tools work
  class Store,Watchdog support
```

The Router owns replies. Workers report their results to it, and the Outbox handles delivery. Scheduled triggers and channel messages share the same ingress path.

The agent reuses scoped notes across sessions and consolidates them automatically. Run `pnpm lofibot memory` to inspect indexes or `pnpm lofibot memory archive` to read historical snapshots. [Memory design](docs/ANTHROPIC_AGENT_MEMORY.md)

[Architecture](docs/architecture.md) · [Module reference](docs/MODULES.md) · [Safety](docs/safety.md) · [MIT license](LICENSE)

## Development

```bash
pnpm typecheck
pnpm lint
pnpm test
pnpm build
```

`pnpm test` runs offline fixtures. Configured-model acceptance is explicit: `pnpm test:live` and `pnpm test:desktop-memory:live`. `pnpm demo` uses real channels and can create GitHub issues and comments; see [channel setup](docs/REAL_CHANNELS.md) before running it.
