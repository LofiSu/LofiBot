![LofiBot 横幅，绘有钴蓝色、亮黄绿色眼睛的吉祥物](docs/assets/lofibot-banner.png)

# LofiBot

[English](README.md) · 简体中文

LofiBot 是一个本地优先的个人 AI 助手，支持持久记忆、定时任务和原生桌面客户端。TypeScript runtime 把消息交给后台 Worker，使用 SQLite 保存状态，再通过桌面、CLI 和已连接信道投递回复。

## 主要能力

- **对话与执行：** Router 接收和处理消息，Worker 在独立的 async ReAct 会话里执行任务，向 Router 回报结果，再由 Router 通过持久化 Outbox 投递可展示的回复。
- **持久记忆：** 按作用域管理会话记录、可编辑笔记、互链主题页和有界启动上下文，支持跨会话检索。自动整理核查证据，发布带版本的记忆更新。
- **主动任务：** 常驻 Daemon 接收定时例程和信道事件，Watchdog 检查停滞的任务。
- **原生桌面：** Rust/Rune 客户端提供持久会话、流式回复、任务与审批视图、项目终端，以及按会话保存的草稿。
- **工具与控制：** 支持沙箱执行、可选 MCP 服务、本地专业 Agent 和所有者审批流程。
- **本地调试：** 按需启用 OpenTelemetry，将 Harness 的模型与工具调用追踪发送至本地 Phoenix。

## 快速开始

需要 Node.js 22.15+、pnpm 和 OpenAI 兼容模型。将下列示例值替换成你的模型配置。

```bash
git clone https://github.com/LofiSu/LofiBot.git
cd LofiBot
pnpm install
export LOFIBOT_API_BASE=https://models.example/v1
export LOFIBOT_API_KEY=your-key
export LOFIBOT_API_MODEL=your-model-id
pnpm lofibot init
pnpm lofibot chat "总结当前未关闭的任务"
pnpm lofibot tasks
```

包名、可执行命令和源码运行命令统一为 `lofibot`，配置使用 `LOFIBOT_*`。

更换模型服务商或迁移已有安装，请看[安装指南](docs/zh/install.md)。同时启用飞书和 iMessage 时，先运行 `pnpm lofibot channels check`，再运行 `pnpm lofibot serve --imessage --feishu`。详细配置和 GitHub 接入见[信道文档](docs/REAL_CHANNELS.md)。

[桌面客户端](desktop/README.md)和 [dsh 插件](integrations/deepseek-harness/README.md)共享一份 Web UI、后台、配置目录和 lofibot.db。

## 架构

```mermaid
flowchart TD
  Sources["CLI · Feishu · iMessage · GitHub · A2A"]
  Routines["定时任务"]
  Ingress["Ingress · 过滤并路由事件"]
  Router["Engine · Router 按 Thread 批处理并评估"]
  Assign["Ticket → Assignment"]
  Worker["Harness · 独立 Worker 会话 · async ReAct"]
  Tools["模型 · 沙箱工具 · 可选 MCP"]
  Store[("SQLite · 会话、任务、记忆与 Outbox")]
  Watchdog["Watchdog · 检查停滞任务"]
  Outbox["Router → Outbox → 信道"]

  Sources --> Ingress
  Routines --> Ingress
  Ingress --> Router
  Router -->|可执行| Assign --> Worker
  Router -->|已订阅的 Thread| Worker
  Worker <--> Tools
  Worker -->|回报| Router
  Router --> Outbox
  Router <--> Store
  Worker <--> Store
  Watchdog -.->|提醒或标记失败| Assign

  classDef input fill:#F9EDF5,stroke:#A73968,color:#17234E
  classDef route fill:#213C83,stroke:#E94D9A,color:#FFFFFF,stroke-width:2px
  classDef work fill:#DEEBFF,stroke:#345EB1,color:#17234E
  classDef support fill:#EBF6A3,stroke:#61751D,color:#222D14
  class Sources,Routines input
  class Ingress,Router,Outbox route
  class Assign,Worker,Tools work
  class Store,Watchdog support
```

Router 负责回复，Worker 向它回报执行结果，由 Outbox 负责投递。定时事件和信道消息共用同一条入口链路。

Agent 在授权范围内跨会话复用笔记并自动整理。运行 `pnpm lofibot memory` 查看索引，运行 `pnpm lofibot memory archive` 查看历史快照。[记忆架构详解](docs/ANTHROPIC_AGENT_MEMORY.md)

[架构说明](docs/zh/architecture.md) · [模块参考](docs/MODULES.md) · [安全说明](docs/zh/safety.md) · [MIT 许可证](LICENSE)

### 可视化调试

参见 [Phoenix 本地调试](docs/PHOENIX.md)：查看每轮模型输入输出、工具调用和耗时，默认脱敏，调试服务不可用不影响 Agent 执行。

## 开发验证

```bash
pnpm typecheck
pnpm lint
pnpm test
pnpm build
```

`pnpm test` 使用离线 fixture。配置模型后的验收需显式运行 `pnpm test:live` 或 `pnpm test:desktop-memory:live`。`pnpm demo` 使用真实信道，可能创建 GitHub issue 和评论，运行前请阅读[信道文档](docs/REAL_CHANNELS.md)。
