---
layout: default
title: LofiBot
lang: en
nav: home
home: true
alt: /zh/
description: "Local TypeScript agent with background Workers and durable task state."
---

# LofiBot

CLI: `lofibot`. License: MIT.

LofiBot turns incoming messages and routines into tasks. Its TypeScript runtime lets a Router handle the conversation while Workers run tasks in separate sessions.

## Two layers

- **Harness.** Session log, async ReAct loop, OpenAI-compatible calls, tools by role, daemon.
- **Engine.** Intake → Eval → Ticket → Assignment → Reply. Domain writes stay in the Engine.

Router talks and dispatches. Workers execute. Triggers drive the loop. Watchdog sits outside that path and nudges stuck work.

## Run it

Install Node.js 22+ and [pnpm](https://pnpm.io/). Run `pnpm test` for offline checks. Configure a live model for `pnpm test:live`. The GitHub demo also needs a writable repository in `LOFIBOT_GH_REPO`.

[Install and run]({{ '/install/' | relative_url }}) · [Architecture]({{ '/architecture/' | relative_url }}) · [Safety]({{ '/safety/' | relative_url }}) · [Skills]({{ site.repository_url }}/blob/main/docs/SKILLS.md) · [Routines]({{ site.repository_url }}/blob/main/docs/ROUTINES.md) · [Approvals]({{ site.repository_url }}/blob/main/docs/APPROVALS.md) · [Gateway]({{ site.repository_url }}/blob/main/docs/GATEWAY.md) · [iMessage]({{ site.repository_url }}/blob/main/docs/IMESSAGE.md)

The long checklist lives in the [README]({{ site.repository_url }}/blob/main/README.md).
