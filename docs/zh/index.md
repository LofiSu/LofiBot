---
layout: default
title: LofiBot
lang: zh-CN
nav: home
home: true
alt: /
description: "支持后台 Worker 和持久任务状态的本地 TypeScript 助手。"
permalink: /zh/
---

# LofiBot

命令行是 `lofibot`，许可是 MIT。

LofiBot 把消息和定时事件转成任务。Router 负责对话，Worker 在独立会话中执行任务。

## 两层

- **Harness。** Session 日志、异步 ReAct、OpenAI 兼容调用、按角色挂工具、daemon。
- **Engine。** Intake → Eval → Ticket → Assignment → Reply。领域状态只写在这里。

Router 负责说话和分派。Worker 负责执行。Trigger 驱动循环。Watchdog 在这条链路外面，卡住的任务由它 nudge。

## 跑起来

需要 Node.js 22+ 和 [pnpm](https://pnpm.io/)。`pnpm test` 运行离线测试。配置真实模型后可运行 `pnpm test:live`。运行 GitHub demo 时，还需要把 `LOFIBOT_GH_REPO` 指向可写的仓库。

[安装和运行]({{ '/zh/install/' | relative_url }}) · [架构]({{ '/zh/architecture/' | relative_url }}) · [安全]({{ '/zh/safety/' | relative_url }})

逐条对照清单在 [README]({{ site.repository_url }}/blob/main/README.zh-CN.md)。
