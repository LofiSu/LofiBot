---
layout: default
title: 架构设计
lang: zh-CN
nav: architecture
alt: /architecture/
description: "从 Trigger 到 Outbox：深入理解 LofiBot 的 Router、Worker、Engine、Harness、SQLite 与安全边界。"
permalink: /zh/architecture/
---

<style>
.arch-page{--ink:#17233d;--muted:#64718a;--line:#dce3ed;--blue:#3158c8;--cyan:#dff4f4;--lime:#e9f2c4;--pink:#f8e4ed;color:var(--ink)}
.arch-page .eyebrow{font:700 .75rem/1.4 ui-monospace,SFMono-Regular,monospace;letter-spacing:.13em;text-transform:uppercase;color:var(--blue)}
.arch-page .hero{padding:2.2rem 0 1.5rem;border-bottom:1px solid var(--line)}
.arch-page .hero h1{font-size:clamp(2.4rem,7vw,4.7rem);line-height:1.02;letter-spacing:-.055em;max-width:850px;margin:.65rem 0 1rem}
.arch-page .hero p{font-size:1.12rem;line-height:1.8;max-width:760px;color:var(--muted)}
.arch-page .stats{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:.75rem;margin:1.5rem 0}
.arch-page .stat,.arch-page .panel,.arch-page .module,.arch-page .flow-step{border:1px solid var(--line);border-radius:14px;background:#fff;padding:1rem}
.arch-page .stat strong{display:block;font-size:1.35rem;letter-spacing:-.04em}
.arch-page .stat span,.arch-page .muted{color:var(--muted);font-size:.88rem}
.arch-page h2{font-size:1.75rem;letter-spacing:-.035em;margin:3rem 0 .7rem}
.arch-page h3{font-size:1.08rem;margin:.2rem 0 .45rem}
.arch-page .lead{color:var(--muted);line-height:1.75;max-width:780px}
.arch-page .architecture{margin:1.4rem 0 1rem;padding:1.1rem;border:1px solid var(--line);border-radius:18px;background:#f8fafc}
.arch-page .arch-lane{display:grid;grid-template-columns:repeat(5,minmax(0,1fr));gap:.55rem;align-items:stretch}
.arch-page .node{padding:.85rem .6rem;text-align:center;border-radius:12px;background:#fff;border:1px solid #cfd9e8;min-width:0}
.arch-page .node b{display:block;font-size:.92rem}
.arch-page .node small{display:block;color:var(--muted);font-size:.74rem;margin-top:.3rem;line-height:1.4}
.arch-page .node.entry{background:var(--pink);border-color:#e8c2d3}
.arch-page .node.control{background:#e4eaff;border-color:#b9c8f4}
.arch-page .node.exec{background:#e1f2f2;border-color:#b7dede}
.arch-page .node.state{background:var(--lime);border-color:#d3dfa0}
.arch-page .arrow{display:flex;align-items:center;justify-content:center;color:var(--blue);font-size:1.35rem;font-weight:800}
.arch-page .lane-caption{font:700 .7rem/1.4 ui-monospace,monospace;letter-spacing:.1em;color:var(--muted);margin:.2rem 0 .55rem}
.arch-page .sub-lane{display:grid;grid-template-columns:1fr auto 1fr;gap:.7rem;align-items:center;margin-top:.8rem}
.arch-page .sub-lane .node{background:#fff}
.arch-page .note{border-left:3px solid var(--blue);padding:.75rem 1rem;background:#f1f5ff;border-radius:0 10px 10px 0;color:#354361;line-height:1.7;margin:1rem 0}
.arch-page .grid-2{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:.85rem}
.arch-page .module{height:100%}
.arch-page .module .tag{font:700 .68rem/1.4 ui-monospace,monospace;color:var(--blue);letter-spacing:.08em}
.arch-page .module p,.arch-page .panel p{line-height:1.7;margin:.4rem 0;color:var(--muted);font-size:.93rem}
.arch-page code{font-size:.85em;overflow-wrap:anywhere}
.arch-page .sequence{counter-reset:step;display:grid;gap:.65rem;margin:1.2rem 0}
.arch-page .flow-step{display:grid;grid-template-columns:2.2rem 1fr;gap:.7rem;align-items:start}
.arch-page .flow-step:before{counter-increment:step;content:counter(step,decimal-leading-zero);font:700 .8rem ui-monospace,monospace;color:var(--blue);padding-top:.2rem}
.arch-page .flow-step p{margin:.2rem 0;color:var(--muted);line-height:1.65}
.arch-page .matrix{width:100%;border-collapse:collapse;margin:1rem 0;font-size:.9rem}
.arch-page .matrix th,.arch-page .matrix td{padding:.75rem .65rem;text-align:left;border-bottom:1px solid var(--line);vertical-align:top}
.arch-page .matrix th{color:var(--muted);font-size:.78rem;letter-spacing:.04em}
.arch-page .code-links{display:flex;flex-wrap:wrap;gap:.5rem;margin:.75rem 0}
.arch-page .code-links a{display:inline-block;border:1px solid var(--line);border-radius:999px;padding:.35rem .7rem;text-decoration:none;font: .78rem ui-monospace,monospace}
.arch-page .code-links a:hover{border-color:var(--blue);color:var(--blue)}
.arch-page .footnote{font-size:.83rem;color:var(--muted);line-height:1.7}
@media(max-width:680px){.arch-page .stats{grid-template-columns:repeat(2,minmax(0,1fr))}.arch-page .arch-lane{grid-template-columns:1fr}.arch-page .arrow{transform:rotate(90deg);height:1rem}.arch-page .grid-2{grid-template-columns:1fr}.arch-page .sub-lane{grid-template-columns:1fr}.arch-page .sub-lane .arrow{transform:rotate(90deg)}.arch-page .matrix{font-size:.8rem}}
</style>

<div class="arch-page">
  <section class="hero">
    <div class="eyebrow">SYSTEM DESIGN / 2026</div>
    <h1>一个会记住、会执行、<br>也知道何时停下的 Agent。</h1>
    <p>LofiBot 是一个 local-first 的个人 AI 助手。它把「接收事件、判断是否处理、分配执行、持久化状态、可靠回复」拆成清晰的运行时边界：Router 负责协调和对话，Worker 负责具体工作，Engine 负责领域状态，Harness 负责模型与工具执行。</p>
    <div class="stats">
      <div class="stat"><strong>Local-first</strong><span>本地运行 · SQLite 持久化</span></div>
      <div class="stat"><strong>Router / Worker</strong><span>协调与执行分离</span></div>
      <div class="stat"><strong>ReAct</strong><span>异步任务执行循环</span></div>
      <div class="stat"><strong>Outbox</strong><span>持久化回复投递</span></div>
    </div>
  </section>

  <h2>01 / 一张图看懂系统</h2>
  <p class="lead">所有外部消息和定时事件都汇入统一入口。Engine 决定事件如何成为任务；Harness 启动 Worker 完成任务；最终由 Router 生成回复并交给 Outbox 投递。</p>
  <div class="architecture" role="img" aria-label="LofiBot architecture: Sources to Ingress to Engine to Assignment to Harness Worker, with SQLite Store, Env, Watchdog and Outbox">
    <div class="lane-caption">INPUT · 事件入口</div>
    <div class="arch-lane">
      <div class="node entry"><b>Channels</b><small>CLI · Feishu<br>iMessage · GitHub · A2A</small></div>
      <div class="arrow">→</div>
      <div class="node entry"><b>Routines</b><small>定时例程<br>Daemon tick</small></div>
      <div class="arrow">→</div>
      <div class="node control"><b>Ingress</b><small>过滤 · Admission<br>Thread key · Shards</small></div>
    </div>
    <div class="arrow" style="height:2rem">↓</div>
    <div class="lane-caption">CONTROL PLANE · 领域编排</div>
    <div class="arch-lane">
      <div class="node control"><b>Engine</b><small>Intake · Eval<br>路由与批处理</small></div>
      <div class="arrow">→</div>
      <div class="node control"><b>Ticket</b><small>任务状态<br>Decision / Policy</small></div>
      <div class="arrow">→</div>
      <div class="node control"><b>Assignment</b><small>分配 · 生命周期<br>容量与放置</small></div>
    </div>
    <div class="arrow" style="height:2rem">↓</div>
    <div class="lane-caption">EXECUTION PLANE · 执行平面</div>
    <div class="arch-lane">
      <div class="node exec"><b>Harness</b><small>Session · Context<br>异步任务循环</small></div>
      <div class="arrow">→</div>
      <div class="node exec"><b>Worker</b><small>async ReAct<br>独立执行会话</small></div>
      <div class="arrow">→</div>
      <div class="node exec"><b>Tools</b><small>Model · Bash<br>MCP · Local Agents</small></div>
    </div>
    <div class="sub-lane">
      <div class="node state"><b>SQLite Store</b><small>Tickets · Sessions · Memory<br>Journals · Outbox · Routines</small></div>
      <div class="arrow">↔</div>
      <div class="node state"><b>Env / Watchdog</b><small>沙箱与工作区<br>停滞检测 · Nudge / Fail</small></div>
    </div>
    <div class="note"><strong>关键约束：</strong>Worker 不直接向信道发送消息。Worker 把执行结果回报给 Router；Router 决定如何表达，再通过持久化 Outbox 交付。这让「做事」和「对外承诺」保持分离。</div>
  </div>

  <h2>02 / 核心设计：两个角色，两个平面</h2>
  <div class="grid-2">
    <article class="module">
      <div class="tag">ROUTER · CONTROL</div>
      <h3>Router：系统的协调者</h3>
      <p>常驻 Session 按 Thread / Shard 组织上下文。它接收新事件、参与 Eval、分派任务，并负责面向用户的回复。Router 是系统的序点（serialization point）：入口事件和出口消息都由它协调。</p>
      <div class="code-links"><a href="https://github.com/LofiSu/LofiBot/tree/main/src/core">src/core/</a><a href="https://github.com/LofiSu/LofiBot/tree/main/src/ingress">src/ingress/</a></div>
    </article>
    <article class="module">
      <div class="tag">WORKER · EXECUTION</div>
      <h3>Worker：任务的执行者</h3>
      <p>每个执行任务拥有独立的 async ReAct Session。Worker 读取任务上下文，调用模型与工具，持续推进任务并汇报状态。它不拥有信道发送权，也不能自行批准敏感操作。</p>
      <div class="code-links"><a href="https://github.com/LofiSu/LofiBot/tree/main/src/harness">src/harness/</a><a href="https://github.com/LofiSu/LofiBot/tree/main/src/context">src/context/</a></div>
    </article>
  </div>
  <div class="note">把 Router 看作控制平面（Control Plane），把 Harness / Worker 看作执行平面（Execution Plane）。Engine 持有任务状态的写入权，Harness 提供执行能力；这避免多个角色同时修改同一份领域状态。</div>

  <h2>03 / 一条消息如何变成一次任务</h2>
  <p class="lead">以用户在聊天渠道里提出一个请求为例，主路径可以拆成以下步骤。不是每条消息都会创建 Ticket：过滤、策略判断和评估都可能提前结束流程。</p>
  <div class="sequence">
    <div class="flow-step"><div><h3>Channel Adapter 归一化事件</h3><p>CLI、飞书、GitHub 等适配器把各自的消息格式映射为统一 Trigger，并保留来源、Thread、Actor 等可信地址信息。</p></div></div>
    <div class="flow-step"><div><h3>Ingress 过滤与准入</h3><p>Fast path 执行 allowlist、drop-self、mention / keyword 等规则；必要时按 shard predicate 将事件路由到对应 Router Session。未通过准入的 Trigger 会被记录为 filtered。</p></div></div>
    <div class="flow-step"><div><h3>Engine Intake / Eval</h3><p>Engine 对同一 Thread 的事件做路由与批处理。Gate 先执行确定性的策略判断；需要进一步理解的事件再交给 Main Agent assessment，产生 accept / ignore / stop 等决定。</p></div></div>
    <div class="flow-step"><div><h3>Ticket → Assignment</h3><p>被接受的工作形成 Ticket，再创建 Assignment。Harness 可提供节点选择与容量信息；Assignment 的领域状态仍由 Engine 写入。</p></div></div>
    <div class="flow-step"><div><h3>Harness 启动 Worker Session</h3><p>Worker 在独立会话中执行异步 ReAct：读取上下文、调用模型、选择工具、观察结果并继续迭代。Context Engine 为每次模型调用控制上下文预算。</p></div></div>
    <div class="flow-step"><div><h3>Worker 回报，Router 组织回复</h3><p>任务状态和结果回到 Engine / Router。Router 结合会话上下文决定是否回复、回复什么，以及投递到哪个 Thread。</p></div></div>
    <div class="flow-step"><div><h3>Reply + Outbox 可靠交付</h3><p>回复记录与 Outbox 记录在同一个 Engine transaction 中写入。Dispatcher 调用真实渠道 API；成功后记录 provider message id，失败则保留可见状态并按策略重试。</p></div></div>
  </div>

  <h2>04 / 模块边界：职责由谁拥有</h2>
  <p class="lead">源码以 M0–M11 模块边界组织。下面按架构职责归类；具体模块实现与服务归属以模块参考文档为准。</p>
  <div class="grid-2">
    <article class="module"><div class="tag">M0 · FOUNDATION</div><h3>Shared Contracts</h3><p>领域类型、Ports、Errors、Events 与边界约束。作为低层契约，不依赖上层模块。</p><div class="code-links"><a href="https://github.com/LofiSu/LofiBot/tree/main/src/shared">src/shared/</a></div></article>
    <article class="module"><div class="tag">M1 · EXECUTION</div><h3>Harness</h3><p>运行 Router / Worker turns、Session、异步任务、Context 注入、Worker mesh 与 MCP 工具生命周期。</p><div class="code-links"><a href="https://github.com/LofiSu/LofiBot/tree/main/src/harness">src/harness/</a></div></article>
    <article class="module"><div class="tag">M2 · PERSISTENCE</div><h3>Store</h3><p>SQLite schema、原子文档与 spill 操作，为任务、会话、记忆和 Outbox 提供持久化基础。</p><div class="code-links"><a href="https://github.com/LofiSu/LofiBot/tree/main/src/store">src/store/</a></div></article>
    <article class="module"><div class="tag">M3 · ORCHESTRATION</div><h3>Engine</h3><p>串联 Intake → Eval → Ticket → Assignment → Reply；拥有领域状态变更、协作控制、审批与生命周期事件。</p><div class="code-links"><a href="https://github.com/LofiSu/LofiBot/tree/main/src/core">src/core/</a></div></article>
    <article class="module"><div class="tag">M4–M5 · ROUTING</div><h3>Ingress & Subscribe</h3><p>Trigger 过滤、Admission、Router Shards、Thread 订阅与 handback。保证事件在进入任务执行前经过统一准入。</p><div class="code-links"><a href="https://github.com/LofiSu/LofiBot/tree/main/src/ingress">src/ingress/</a><a href="https://github.com/LofiSu/LofiBot/tree/main/src/core">src/core/</a></div></article>
    <article class="module"><div class="tag">M6 · KNOWLEDGE</div><h3>Memory</h3><p>作用域记忆、Transcript 证据、主题页与 Dreaming 整理。Connector 索引与长期记忆分开存储，不因索引内容而自动获得记忆写权限。</p><div class="code-links"><a href="https://github.com/LofiSu/LofiBot/tree/main/src/memory">src/memory/</a></div></article>
    <article class="module"><div class="tag">M7–M8 · INTEGRATION</div><h3>Speculate & Channels</h3><p>静默任务的交付判定，以及 CLI、Feishu、GitHub、A2A 等信道适配。出站统一经过 Outbox。</p><div class="code-links"><a href="https://github.com/LofiSu/LofiBot/tree/main/src/channels">src/channels/</a><a href="https://github.com/LofiSu/LofiBot/blob/main/docs/REAL_CHANNELS.md">Channel design</a></div></article>
    <article class="module"><div class="tag">M9 · CAPABILITIES</div><h3>Env & Tools</h3><p>工作区、受限 Bash、Local Agents、Browser Errands、Skills、凭据脱敏与 Vault。工具可用性受运行配置与权限边界约束。</p><div class="code-links"><a href="https://github.com/LofiSu/LofiBot/tree/main/src/env">src/env/</a></div></article>
    <article class="module"><div class="tag">M10 · RESILIENCE</div><h3>Watchdog & Daemon</h3><p>定时例程、follow-up、Inbox、连接器唤醒与停滞任务检测。Watchdog 在主执行链之外观察进展并执行 nudge / fail。</p><div class="code-links"><a href="https://github.com/LofiSu/LofiBot/tree/main/src/watchdog">src/watchdog/</a></div></article>
    <article class="module"><div class="tag">M11 · INTERFACE</div><h3>CLI & Runtime Surface</h3><p>命令入口、运行时装配、初始化、状态查看与演示流程；原生桌面端以 Rust 客户端复用同一套 Agent Runtime。</p><div class="code-links"><a href="https://github.com/LofiSu/LofiBot/tree/main/src/cli">src/cli/</a><a href="https://github.com/LofiSu/LofiBot/tree/main/desktop">desktop/</a></div></article>
  </div>

  <h2>05 / 状态与记忆：SQLite 是事实底座</h2>
  <p class="lead">LofiBot 不把对话历史当作唯一状态。任务、会话、决策、日志、记忆文档与投递记录各自有明确的持久化模型。</p>
  <div class="grid-2">
    <article class="panel"><h3>任务状态</h3><p>Trigger、Thread、Decision、Ticket、Assignment 和 Session 形成可追踪的领域对象。Engine 负责状态转换；Harness 不越权写领域状态。</p></article>
    <article class="panel"><h3>执行证据</h3><p>Journal 记录有界、脱敏的观察与执行事件。大对象可进入 spill，引用通过稳定的 kind:id handle 传递，读取时再次校验调用者的 Thread 范围。</p></article>
    <article class="panel"><h3>长期记忆</h3><p>Memory 工具管理虚拟 /memories 下的笔记。索引页作为轻量参考，主题页按需读取；Dreaming 基于 transcript 证据审阅与整理。</p></article>
    <article class="panel"><h3>交付状态</h3><p>Reply 与 Outbox 同事务写入。只有渠道 API 接受发送后才标记 sent；失败保留错误与重试状态，避免把「已生成」误报为「已送达」。</p></article>
  </div>
  <div class="code-links"><a href="https://github.com/LofiSu/LofiBot/blob/main/src/store/sqlite.ts">sqlite.ts</a><a href="https://github.com/LofiSu/LofiBot/blob/main/src/store/schema.ts">schema.ts</a><a href="https://github.com/LofiSu/LofiBot/blob/main/src/core/replies.ts">replies.ts</a><a href="https://github.com/LofiSu/LofiBot/blob/main/src/channels/outbox-adapter.ts">outbox-adapter.ts</a></div>

  <h2>06 / 安全与可靠性：能力必须经过边界</h2>
  <table class="matrix">
    <thead><tr><th>边界</th><th>机制</th><th>架构意义</th></tr></thead>
    <tbody>
      <tr><td>入口准入</td><td>Actor / Group allowlist、drop-self、可信地址字段</td><td>不可信事件不能仅凭正文或 mention 绕过 Admission。</td></tr>
      <tr><td>工具执行</td><td>Worker workspace、受限 Bash、输出上限、超时与环境变量白名单</td><td>模型决策与宿主能力之间有执行隔离层。</td></tr>
      <tr><td>高风险动作</td><td>Approval hold、精确 action id、Owner 决策</td><td>模型可以提出申请，但不能伪造用户同意。</td></tr>
      <tr><td>外部发送</td><td>Router-only outbound、持久化 Outbox、失败重试</td><td>生成回复不等于发送成功，投递结果可追踪。</td></tr>
      <tr><td>后台健康</td><td>Daemon、Watchdog、stale assignment 检查</td><td>对停滞任务进行提醒或终止，而不是无限等待。</td></tr>
    </tbody>
  </table>
  <div class="note">部署边界需要如实理解：仓库中的 Worker 沙箱主要约束写入和网络；底层文件读取隔离仍依赖外部容器或宿主策略。不要把「本地运行」误解为「天然安全」。</div>

  <h2>07 / 桌面端与运行时</h2>
  <p class="lead">桌面客户端不是另一套 Agent。它提供原生交互、会话与草稿管理、流式回复、任务与审批视图、项目终端；Agent 的核心执行仍复用 TypeScript Runtime。</p>
  <div class="grid-2">
    <article class="module"><div class="tag">RUNTIME</div><h3>TypeScript / Node.js</h3><p>运行时负责 Engine、Harness、SQLite、渠道、Daemon 和 Worker 生命周期。CLI 与桌面端共享核心 Agent 能力。</p><div class="code-links"><a href="https://github.com/LofiSu/LofiBot/blob/main/src/runtime.ts">src/runtime.ts</a><a href="https://github.com/LofiSu/LofiBot/blob/main/src/index.ts">src/index.ts</a></div></article>
    <article class="module"><div class="tag">NATIVE CLIENT</div><h3>Rust / Rune Desktop</h3><p>原生客户端承载用户体验与本地工作区交互；会话、草稿、任务与审批界面面向同一运行时状态。</p><div class="code-links"><a href="https://github.com/LofiSu/LofiBot/tree/main/desktop/src">desktop/src/</a><a href="https://github.com/LofiSu/LofiBot/blob/main/desktop/README.md">Desktop README</a></div></article>
  </div>

  <h2>08 / 从哪里开始读源码</h2>
  <table class="matrix">
    <thead><tr><th>阅读顺序</th><th>文件 / 文档</th><th>建议关注</th></tr></thead>
    <tbody>
      <tr><td>01</td><td><a href="https://github.com/LofiSu/LofiBot/blob/main/README.zh-CN.md">README.zh-CN.md</a></td><td>项目能力与全局架构图</td></tr>
      <tr><td>02</td><td><a href="https://github.com/LofiSu/LofiBot/blob/main/src/runtime.ts">src/runtime.ts</a></td><td>Runtime 装配与服务生命周期</td></tr>
      <tr><td>03</td><td><a href="https://github.com/LofiSu/LofiBot/blob/main/docs/MODULES.md">docs/MODULES.md</a></td><td>M0–M11 的边界、职责与实现说明</td></tr>
      <tr><td>04</td><td><a href="https://github.com/LofiSu/LofiBot/tree/main/src/core">src/core/</a> · <a href="https://github.com/LofiSu/LofiBot/tree/main/src/ingress">src/ingress/</a></td><td>Ingress、Engine、Ticket 与 Assignment 状态流</td></tr>
      <tr><td>05</td><td><a href="https://github.com/LofiSu/LofiBot/tree/main/src/harness">src/harness/</a> · <a href="https://github.com/LofiSu/LofiBot/tree/main/src/context">src/context/</a></td><td>Session、Worker、ReAct 与上下文预算</td></tr>
      <tr><td>06</td><td><a href="https://github.com/LofiSu/LofiBot/blob/main/docs/ANTHROPIC_AGENT_MEMORY.md">Memory design</a> · <a href="https://github.com/LofiSu/LofiBot/blob/main/docs/APPROVALS.md">Approvals</a></td><td>记忆读写边界与人类审批机制</td></tr>
    </tbody>
  </table>

  <h2>设计总结</h2>
  <p class="lead">LofiBot 的架构核心不是「把模型接上工具」，而是围绕 Agent 的长期运行建立一套可控的系统：Ingress 决定什么能进入，Engine 决定什么成为任务，Harness 决定任务如何执行，Store 保存可追溯状态，Router 与 Outbox 控制对外表达和交付，Watchdog 负责在主链路之外发现停滞。</p>
  <p class="footnote">本文根据仓库当前 README、架构说明与 M0–M11 模块参考整理。部分能力受运行配置或 operator mounting 条件约束；模块边界不等于所有可选服务默认启用。<a href="https://github.com/LofiSu/LofiBot/blob/main/docs/MODULES.md">查看模块参考</a> · <a href="https://github.com/LofiSu/LofiBot">GitHub Repository ↗</a></p>
</div>
