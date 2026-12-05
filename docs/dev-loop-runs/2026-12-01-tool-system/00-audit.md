# M1 Tool 系统逐项复核

日期：2026-12-01（Asia/Shanghai）。基线：`a91f6435c5811d970d3cecdc316b5bfb8f434d31`，已从用户指定的 `LofiSu/LofiBot` 拉取 `origin/main` 核对。本文是修复前的审计，不是修复完成报告。

## 结论

问题不只是代码组织松散。已实际复现跨 Worker 修改 job、取消后继续执行、重复 call ID 执行两次、参数错误进入执行器、未发现 MCP 工具被调用、MCP 文本资源绕过落盘脱敏，以及 trace 掩盖失败和丢失工具目录。

另有明确的产品语义问题：`start_job` 和 `spawn_team` 不执行输入任务，到时直接标记成功；`create_worker` 只记日志。现有测试把计时器完成作为成功标准，不能证明这些工具完成了真实工作。这是设计契约缺陷，不应伪称为某次变更引入的回归。

用户附件中的结论不能全部照收。Runtime 已拒绝非法 follow-up 日期；PR/fill 已有精确且一次性的审批绑定；LocalEnv 已拦截测试中的 `../` 与 symlink 文件读取。Browser SSRF 尚未证明可利用；MCP SDK 也不是永不取消、无限接收单包。

没有证据证明远程任意代码执行、任意文件读取、真实付款/邮件重复发生或 PR/fill 审批被绕过。因此不使用附件的“五项 P0”作为已证实严重度。

## 方法与边界

- 主审计加三个独立的只读专项审计：工具调用与 MCP、job/队列/模型协议、执行与审批边界。
- 使用真实 TypeScript 实现、临时 SQLite、脚本模型、fetch stub、本地 stdio MCP fixture、真实锁定版本 OpenTelemetry SDK 和内存 exporter。
- MCP 副作用仅为 fixture 的本地时间戳记录；未联系实际外部 MCP、真实模型、真实浏览器 driver，未发送邮件/发布 PR/操作生产数据。
- 已安装工作区锁文件依赖：`pnpm install --frozen-lockfile --ignore-scripts`，exit 0，版本未修改。
- 证据脚本的 exit 0 表示“审计断言和复现成功”，不表示产品正确或问题已修复。
- 本文不宣称完整测试套件、coverage 或生产验收通过。

## 现有调用链

```text
Runtime.create
  └─ ToolRegistry(deps)
      ├─ 内置 tools.ts: ToolSpec + roles + run
      ├─ memory/tools.ts: 单独拼接和分发
      └─ MCP: 单独拼接和按名字前缀分发

runTurn
  ├─ specsFor(role, sessionId)：每 turn 一次
  ├─ model.complete(messages, tools)
  │    ├─ HttpOpenAI：转换 function tools；JSON.parse 参数后直接断言类型
  │    └─ HttpAnthropic：已有 input object 检查和响应内 call ID 去重
  ├─ 对模型参数脱敏
  ├─ tool.invoke trace（仅位于 loop）
  ├─ ToolRegistry.invoke
  │    ├─ restricted 当前权限检查
  │    ├─ memory / MCP 快速分支
  │    └─ 内置角色检查 → handler → EnvPort / role ports
  └─ 结果或 {error: string} → journal → 下一个模型步骤
```

参考：`src/runtime.ts:2007`；`src/harness/tools.ts:121,152,189`；`src/harness/loop.ts:1179,1203,1259`；`src/harness/model.ts:368,393,578,618`。

当前有 35 个内置名字定义在 tools.ts，另有 memory、memory_transcript，共 37 个。MCP 另外增加。角色、配置、session 和 restricted 权限决定可见集合；源码名字总数不等于某一运行进程的可用工具数。

## 已复现的优先问题

### B01 — 未验证 schema，错误参数进入执行器（P1）

位置：`src/harness/tools.ts:107,189,639,654`。

`bash({command:{oops:true}})` 被 `String()` 转为 `[object Object]` 后传给 EnvPort；`write_file({path:'existing.txt'})` 把缺失 body 转为空字符串传给写入层。后者可能清空已存在文件，不只是错误信息不好看。复现使用可计数 stub executor，没有触碰真实文件。

通用 schema 没有 required，允许额外字段；执行入口没有验证类型、必填、嵌套结构。MCP inputSchema 也只做类型断言。具体 handler 的 ACL、路径、审批检查仍然有价值，但不能代替输入验证。

证据：`artifacts/main-repro.txt`。修复要求：在任何 handler/I/O 运行前验证，禁止隐式类型转换；错误只返回字段路径和受控码，不回显参数值。

### B02 — OpenAI 接纳非对象 args；重复 ID 可执行两次（P1）

位置：`src/harness/model.ts:393–397`；`src/harness/loop.ts:1217–1282`。

实际 HttpOpenAI.complete 接纳 JSON `null`、`[]`、字符串和数字作为 ToolCall.args；重复 `id:'same'` 的两条调用也都保留。实际 runTurn 对重复 ID 调用计数 executor 两次：`sideEffectCount=2`，journal 中两条 resultEntries 都是 same。

这证明同一次响应没有调用身份完整性防护；不表示给任意 shell 自动加一个 ID 就能实现外部 exactly-once。Anthropic 同一响应的这些输入已经受防护，不能泛称所有 provider 都有同样 parser 缺陷。

证据：`artifacts/main-repro.txt`、`artifacts/jobs-output.json`。

### B03 — stop_job 跨 session/ticket 修改状态（P1）

位置：`src/harness/tools.ts:928–935`；`src/store/sqlite.ts:1384–1388`。

worker_attacker 调用 stop_job，实际把 worker_foreign/ticket_foreign 的 job_1 改为 stopped。handler 没有 ctx，也不检查 owner。不存在的 job 也返回 stopped。

不能靠 job ID 难猜保证权限；当前 ID 还是递增格式。需要 session/ticket 双重所有权检查，存在性、状态和真实取消结果必须一致。

证据：`artifacts/main-repro.txt`。

### B04 — stop/complete 后，排队或恢复的 continuation 仍执行（P1）

位置：`src/harness/loop.ts:854,875–887`；`src/harness/tools.ts:932–935`。

占住同 session 的队列，等待 timer 写 job_completion，再 stop_job，最后释放队列：工具返回 stopped，但 DB 仍 succeeded，JOB_DONE 仍执行。原因之一是 timer 已标记 succeeded，而 completeJob 只更新 running；另一个是已排队闭包没有在执行前重查取消。

另外两个复现：stopped row 加持久 job_completion 后 scheduleJob 仍执行；complete_team 发生在成员 completion 已排队后，也无法阻止 TEAM_MEMBER_DONE。

timer 触发前、没有 pending 的停止已有保护。修复不能简单删除 pending 恢复逻辑，否则会破坏正常 succeeded-but-undelivered 的恢复。

证据：`artifacts/jobs-output.json` 中 queuedStop、persistedStoppedPending、queuedCompleteTeam。

### B05 — Team 与 Job 两份终态互相矛盾（P1）

位置：`src/harness/team.ts:145–177`；`src/harness/tools.ts:928–935`。

stop_job 停止成员后：job=stopped，member=running；再 completeTeam 后：job=stopped，member=succeeded。两个状态源分别更新，没有同一事务和一致的状态机。

应由真实执行记录决定终态；team 是其聚合。complete_team 不能通过改缓存制造成功。

证据：`artifacts/jobs-output.json` 的 teamStopMismatch。

### B06 — 工具“成功”与真实能力脱节（P1 产品正确性 / P2 可用性）

位置：`src/harness/tools.ts:335–342,484,854–884,1328–1338`；`src/harness/loop.ts:843–899`；`src/harness/team.ts:161`。

- create_worker：只记日志，返回 engine-assigns。名字应退出模型表面，真实派工用 dispatch_work。
- start_job：只收 name，不收任务/命令；计时器直接把 job 标记 succeeded。
- spawn_team：成员 job 都挂父 session；计时器写固定 report='member done'，没有独立成员工作执行。
- complete_team：可把未完成成员直接标成功，这是当前实现语义而非任务执行证据。
- 不配置 teams/publisher 时，仍公开 spawn_team/team_status/complete_team/publish_feature_pr，调用才失败。
- nudge callback 缺失仍返回 nudged；dispatch_work 可在 launchWork 缺失时返回派工结果。默认 Runtime.create 始终注入这两个 callback（runtime.ts:2053,2061）；缺 callback 是自定义 ToolRegistry 配置缺口，不是默认生产 Runtime 必现。dispatch_work 缺 callback 未单独构造完整派工复现。

现有 team-harness 测试明确断言固定 member done，job 测试明确断言到点成功。测试是绿的，产品承诺却没有被验证。

证据：源码、`artifacts/main-repro.txt`、现有 `test/job.test.ts`、`test/team-harness.test.ts`。

### B07 — MCP 未发现工具照样到达 server（P1）

位置：`src/harness/tools.ts:214–218`；`src/harness/mcp.ts:145–160`。

真实 fixture 的两次 specs 都为空，invoke(mcp__fixture__unlisted_delete,{}) 仍到达 handler。fixture 仅回显名字，没有执行 delete。入口只检查 role/server 前缀，不检查 discovered set。

配置 server 不应隐式等于允许尝试 server 的任意方法。目录刷新和调用再授权需要共用同一份允许集合。

证据：`artifacts/mcp-results.json` 的 discovery-cache-and-unlisted；对应原始协议日志。

### B08 — MCP host 超时后，实际副作用仍可能发生（P1，取决于启用工具）

位置：`src/harness/mcp.ts:102,159–172`。

timeoutMs=60：host 约 61–62ms 返回普通超时错误，返回时无 cancellation。250ms fixture 在 252ms 记下副作用；1300ms fixture 在约 1061ms 收到 SDK cancellation，忽略通知后 1301ms 仍记下副作用。

SDK 确实会在其 timeoutMs+1000 的期限发送取消，不应说“完全不会取消”。问题是 host 截止时间没有同步取消、结果没有 unknown 语义。停止等待、发送取消、杀本地进程、撤销外部操作是四种不同保证。不能把超时当作可安全重试的普通失败。

证据：`artifacts/mcp-results.json` 的 timeout-250/1300，`artifacts/mcp-case-1/server.jsonl`、`mcp-case-2/server.jsonl`。

### B09 — MCP 部分发现永久缓存；list_changed 后 schema 陈旧（P2）

位置：`src/harness/mcp.ts:140–142,219–240`。

首次 tools/list 超时后，等 server 恢复，第二次 specs 仍为空，协议只有一次 list。另一个 fixture 更新 value:string 到 value:number 并发送 tools/list_changed，第二次 specs 仍旧，旧参数继续被发送。

已证明缓存陈旧和通知不生效；没有验证 server 重启后的自动重连。仅加本地 hash 不能强迫外部 server 在调用时使用旧语义，需要刷新、撤销规则及 server 配合的版本协议。

证据：`artifacts/mcp-results.json` 的 discovery-cache-and-unlisted、schema-snapshot-and-name。

### B10 — MCP 文本 resource 原文落盘，返回值脱敏为时已晚（P1）

位置：`src/harness/mcp.ts:272–275,289–294`。

配置将 TOKEN_AUDIT_SENTINEL 替换为 [redacted] 的 redact，resource.text 文件仍保存原文。ToolRegistry 只脱敏返回对象，不会反向修改文件。umask022 时文件0644、目录0755；是否其他用户可读还取决于父目录权限，未证明跨用户泄露。

文本应按存储策略先脱敏后写；二进制不能盲目字符串替换，应使用私有存储和明确访问策略。

证据：`artifacts/mcp-results.json` 的 resource-redaction-and-permissions。

### B11 — MCP 资源配额与存储约束不足（P2；带前置条件的边界问题）

位置：`src/harness/mcp.ts:265–275,289–294`。

三次合法响应各写 7MiB，共22,020,096字节，无累计配额/生命周期；ASCII A 字节可声明 image/png 并写成 png。预置 workspace/fixture 指向 outside 的 symlink 后，UUID文件写到了 workspace 之外。

symlink 前置条件是本地同用户有目录控制；stdio server 本来已有 owner OS 权限。这不是“纯远程任意路径覆盖”的证明。MIME 不匹配也未证明文件执行/XSS。

附件的“单包无限”不成立：锁定 SDK 默认10MiB消息缓冲上限，11MiB decoded payload 在实验中被 Connection closed 拒绝。adapter 仍应增加更小的 artifact 限制、累计配额、私有权限和 symlink 防护。

证据：`artifacts/mcp-results.json` 的 binary-size-and-type、symlink-artifact-escape、sdk-oversize-message。

### B12 — LocalEnv 输出字节契约与 UTF‑8 解码错误（P2）

位置：`src/env/local-env.ts:205–209`。

maxOutputBytes=10 时中文输出实际42字节：内容30字节、标记12字节。实现按 UTF‑16 length 截断，不是 UTF‑8 bytes。它仍有有限上界，不能夸大成无限内存泄漏。

将“你”的三字节拆成两个 stdout chunk，实际得到三个替换字符。每 chunk String(buffer) 导致解码丢失。stdout/stderr 都需要独立 decoder、字节预算和截断语义。

证据：`artifacts/boundaries-output.jsonl`。

### B13 — Trace 把模型失败与 shell 失败显示为 OK（P2 调试正确性）

位置：`src/harness/loop.ts:1207–1213,1269–1271`；`src/harness/tracing.ts:127–140`。

真实 SDK 与 InMemorySpanExporter 复现：model.complete 抛错时 child status=ERROR(2)，agent.turn=OK(1) 且没有 model_failed outcome。bash 返回 code1 时 tool.invoke=OK，只有打开 output 才知道失败。达到 maxSteps 也没有结构化终态。

SDK span OK 可以仅表示函数正常返回，但当前没有额外业务 outcome，UI 很容易把它解释成任务成功。应保留 transport/handler/business/turn/task 的区别，而不是把所有错误都粗暴抛出。

证据：`artifacts/main-trace-repro.txt`。

### B14 — Trace 的输入预算会挤掉工具列表（P2）

位置：`src/harness/tracing.ts:18–57`；`src/harness/loop.ts:1203`。

整个请求共享256次访问和16KiB预算，messages 在 tools 前。使用原始 capture 代码与64条短消息、20个工具，实际只保留12个名字；消息各500字符时20个全部不见，只剩 preview。保留数量取决于输入结构，不是固定阈值。

这只影响 trace，不说明模型实际没有拿到 tools。修复应单列有效 tool 名单、计数、schema digest；历史内容用独立预算，明确截断。

证据：`artifacts/main-trace-repro.txt`。

### B15 — 调试事实不完整，不能用局部 trace 解释整个任务（P2 缺口）

位置：`src/runtime.ts:3568`；`src/harness/loop.ts:1266`；`src/harness/tracing.ts:76–88,136–151`。

- deferred publish 直接 tools.invoke，绕过只放在 loop 中的工具埋点。源码已确认缺口，未执行真实发布来验收。
- 全部 span 叫 tool.invoke，真实名字在属性；没有 turn/step/trigger 的完整因果数据。
- 原始异常不导出是正确的保密策略，但连受控错误码/阶段也没有，只有 ERROR 难以诊断。
- tracing 请求启用但配置/依赖失败可静默返回 undefined。根工作区曾缺 SDK；隔离工作区按 lock 安装后初始化正常。依赖未安装不是必然产品 bug，静默无诊断是产品缺口。
- intake、后台 memory、visible stream、Outbox、外部 driver 不在当前 trace 范围；docs/PHOENIX.md 已声明，不能当作这些功能从未运行的证据。
- desktop timeline 并非 Phoenix viewer；只修 exporter 不会自动补桌面的 tool-start/result 展示。

## 对用户附件全部事项的裁定

“确认”含代码证实和动态证实；具体证据强度见上文。P0/P1 等左列编号沿用附件，右列结论不沿用其严重度。

| 附件项目 | 裁定 | 说明 |
|---|---|---|
| P0-01 统一 schema validation | 确认缺陷 | B01；不能由此直接推导路径穿越 |
| P0-02 timeout/cancel | 部分成立、已复现 | B08；SDK会延迟取消，外部结果仍未知 |
| P0-03 MCP文件资源安全 | 部分成立、已复现 | B11；有SDK单包上限，缺累计预算/类型/路径防护 |
| P0-04 Browser SSRF | 未证实利用 | 页面网络在owner driver；host allowlist不是网络防火墙 |
| P0-05 Approval绑定 | 泛化结论不成立 | 通用card只hold；PR/fill已有exact binding/one-use |
| P1-01 stop_job ownership | 确认缺陷 | B03 |
| P1-02 stop_job cancellation | 确认缺陷 | B04，精确到pending/dequeue窗口 |
| P1-03 follow-up日期 | 生产路径已有防护 | runtime.ts3316–3327拒绝NaN/过去/太近；工具边界可改善 |
| P1-04 MCP discovered set | 确认缺陷 | B07 |
| P1-05 resource文本脱敏 | 确认缺陷 | B10 |
| P1-06 discovery不重试 | 确认缺陷 | B09 |
| P1-07 schema snapshot | 确认陈旧缓存 | B09；不能仅加hash就保证远端语义不变 |
| P1-08 输出bytes | 确认缺陷 | B12；附带UTF8乱码 |
| P2-01 required | 确认契约缺失 | B01 |
| P2-02 execution policy | 设计建议 | 可统一元数据，不能取代各执行器实际边界 |
| P2-03 全串行 | 设计选择 | 无并行本身不是bug；应先保证副作用和审批顺序 |
| P2-04 通用幂等 | 设计边界 | 不可为任意shell/外部服务承诺exactly-once |
| P2-05 artifact生命周期 | 确认设计缺口 | B10/B11；现有文件可读性与引用还需兼容 |
| P2-06 turn快照固定 | 稳定性选择 | invoke有再次权限检查；不是单凭旧spec就可越权 |
| P2-07 结构化错误 | 确认设计缺口 | B08/B13/B15，unknown不能表现成可重试失败 |
| P3-01 tools.ts太集中 | 维护性建议 | 拆文件不能替代修正执行契约 |
| P3-02 stderr忽略 | 确认诊断缺口 | mcp.ts194–202；必须bounded/redacted再记录 |
| P3-03 description注入 | 信任风险、未复现利用 | 描述直传；系统prompt已有外部内容不可信规则 |
| P3-04 sync I/O | 资源/响应性风险 | readFile无尺寸上限；未跑大文件压测，不声称已发生OOM |
| P3-05 metrics | 观测设计建议 | 当前没有统一工具维度统计 |
| 额外1 array.find | 优化建议 | 当前几十项不是主要性能瓶颈，Map有利于冲突检测 |
| 额外2 provider工具名 | 确认兼容性缺口 | 113字符带点名字原样暴露；未验证live provider拒绝 |
| 额外3 context budget | 设计风险 | 单结果和条数限制不等于全turn token预算；与PR274协调 |

### 已有保护的实测反证

- follow-up：NaN、过去、未来1秒均被 Runtime 拒绝；未来2分钟可调度。
- Anthropic：null/array/string tool input 拒绝；同响应重复ID只保留一条。
- LocalEnv：`../outside` 与 symlink 文件读取拒绝；不能把MCP artifact写路径问题套到LocalEnv。
- PR/fill：已有精确绑定、一次性消费和unknown拒绝重放；相关30项现有测试通过（另有7项LocalEnv symlink测试），未发现绕过。这不是对任意攻击的形式证明。
- restricted：invoke会重新检查持久权限，现有定向测试覆盖并通过；保留这一点。

## 已运行检查

新增安全契约复现命令：

```sh
node --import tsx docs/dev-loop-runs/2026-12-01-tool-system/artifacts/main-contracts.mjs "$PWD"
```

实跑 exit 1：5项契约全部失败，包含非法bash参数、缺body写入、跨worker停止、未知MCP执行和无依赖仍公开工具；stub执行器实际被调用2次，MCP stub被调用1次。`artifacts/main-contracts.txt` 保存红灯结果。这是预期在修复前失败、修复后通过的反馈环，不是把漏洞复现exit0误当成回归通过。

```sh
pnpm run test test/mcp-config.test.ts test/mcp-registry.test.ts \
  test/mcp-invoke.test.ts test/mcp-source.test.ts test/mcp-runtime.test.ts \
  test/restricted-tool-permissions.test.ts test/fill-tools.test.ts \
  test/publish-feature-pr-tool.test.ts test/tool-spec-schema.test.ts \
  test/job.test.ts test/team-harness.test.ts test/phoenix-tracing.test.ts \
  test/phoenix-harness.test.ts --no-file-parallelism
```

结果：13 files passed，89 tests passed，11.80s。完整输出：`artifacts/main-existing-tests.txt`。

独立边界检查：fill、publish、local-env-symlink，3 files / 37 tests passed（其中fill/publish与89项有重叠，不相加）。输出：`artifacts/boundaries-tests.txt`。

首次 `pnpm test ... --no-file-parallelism` 被 pnpm 自己的参数解析拒绝，未执行测试；改为上述 pnpm run test 后才通过。未将失败命令算为通过。

原有测试通过与复现出缺陷并不矛盾：测试缺少未知MCP调用、重复call ID、非法参数执行前拒绝、pending后的取消窗口和真实成员执行断言。

## 复现材料

原始运行目录：`/private/tmp/lofibot-tool-audit/`。本目录 artifacts 保存脚本、结果和MCP原始协议快照，避免临时目录清理后丢证据。脚本中的固定工作区/临时目录是本次审计上下文，详见 `artifacts/README.md`。

不提交真实凭据、实际用户数据或生产副作用。所有 sentinel 均为人工测试字符串。

## 修复顺序与退出条件

1. M1 调用边界：schema/envelope/重复ID/统一catalog和invoke授权；stop_job owner检查。先写能在本基线上失败的回归测试。
2. M1 Job/Team：真实执行与completion状态分离，取消覆盖timer前、pending后、dequeue前、运行中、重启；移除假成功。
3. M1 MCP/M2 存储：发现刷新、未知结果、取消、私有与受控artifact；保留已有审批/ACL边界。
4. M1 Trace：在executor边界记录真实执行，安全错误码、outcome、工具目录独立预算；通过真实runTurn与deferred执行测试。
5. M9 输出：字节预算、StringDecoder、文件读取上限。

每一项都需要实现证据、回归测试、独立审查、PR状态和集成验证。当前仅完成审计；没有修复代码、没有声称全套门禁或集成完成。
