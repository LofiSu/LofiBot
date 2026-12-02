![LofiBot 横幅，绘有钴蓝色、亮黄绿色眼睛的吉祥物](docs/assets/lofibot-banner.png)

# LofiBot

[English](README.md) · 简体中文

LofiBot 是一个在本地运行的个人 AI 助手。它能跨会话记住上下文、处理定时任务，并提供原生桌面客户端。TypeScript 运行时把消息交给后台 Worker，用 SQLite 保存状态，再通过桌面端、CLI 和已连接的信道回复用户。

## 主要能力

- **对话与执行：** Router 接收消息并分派任务。Worker 在独立的 async ReAct 会话中执行任务，再把结果交回 Router；Router 通过持久化 Outbox 投递需要展示的回复。
- **跨会话记忆：** LofiBot 按作用域保存会话记录、可编辑笔记、互链主题页和有限的启动上下文。自动整理记忆时，它会先核对来源，再发布新版本。
- **定时任务：** 常驻进程处理定时例程和信道事件，Watchdog 检查长时间没有进展的任务。
- **原生桌面端：** Rust/Rune 客户端保存会话和草稿，显示流式回复、任务与审批，并提供项目终端。
- **工具与控制：** 任务可以使用沙箱工具、可选 MCP 服务和本地专业 Agent；敏感操作可以交给所有者审批。
- **本地调试：** 可以选择启用 OpenTelemetry，把 Harness 中的模型与工具调用记录到本地 Phoenix。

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

包名、可执行命令和源码运行命令都是 `lofibot`。配置变量以 `LOFIBOT_*` 开头。

更换模型服务商或迁移已有安装，请看[安装指南](docs/zh/install.md)。同时启用飞书和 iMessage 时，先运行 `pnpm lofibot channels check`，再运行 `pnpm lofibot serve --imessage --feishu`。详细配置和 GitHub 接入见[信道文档](docs/REAL_CHANNELS.md)。

[Rune 桌面客户端](desktop/README.md)和 [dsh 插件](integrations/deepseek-harness/README.md)共用后台、配置目录和 lofibot.db；桌面保留原有 Rune 原生界面。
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

Worker 把执行结果交给 Router，Router 负责生成回复，再由 Outbox 投递。定时事件和信道消息从同一个入口进入系统。

LofiBot 会在授权范围内跨会话复用笔记，并自动整理记忆。运行 `pnpm lofibot memory` 查看索引，运行 `pnpm lofibot memory archive` 查看历史快照。[记忆架构详解](docs/ANTHROPIC_AGENT_MEMORY.md)

[架构说明](docs/zh/architecture.md) · [模块参考](docs/MODULES.md) · [安全说明](docs/zh/safety.md) · [MIT 许可证](LICENSE)

### 可视化调试

参见 [Phoenix 本地调试](docs/PHOENIX.md)：它可以显示每轮模型输入输出、工具调用和耗时，记录前默认脱敏。即使调试服务不可用，Agent 仍会继续执行。

## 开发验证

```bash
pnpm typecheck
pnpm lint
pnpm test
pnpm build
```

`pnpm test` 使用离线 fixture。配置模型后的验收需显式运行 `pnpm test:live` 或 `pnpm test:desktop-memory:live`。`pnpm demo` 使用真实信道，可能创建 GitHub issue 和评论，运行前请阅读[信道文档](docs/REAL_CHANNELS.md)。
