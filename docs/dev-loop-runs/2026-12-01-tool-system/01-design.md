# M1 工具系统重新设计（待 owner 审阅）

日期：2026-12-01。依据：同目录 `00-audit.md`，main a91f643。范围：M1 Harness 工具契约、M9 Env 执行/输出、M2 Store 执行记录，以及它们与 M3 Engine/M6 Memory/M8 Channels 的既有边界。

本文是可审阅方案；尚未实现，也没有宣称部署/合并。目标不是把所有能力搬进一个万能对象，而是让“模型看到的工具、调用时允许的工具、实际执行和审计事实”一致。

## 方案选择

| 方案 | 收益 | 代价/问题 |
|---|---|---|
| 原文件补丁 | 最快挡stop_job和坏参数 | 分支式memory/MCP、假job、trace遗漏仍会反复漂移 |
| 统一契约与执行入口，保留领域执行器（推荐） | 一份目录生成spec/诊断；一个入口负责验证/授权/记录；保留已证明的ACL和审批 | 需要分阶段迁移和回归测试，尤其job与恢复 |
| 全新插件/远程执行平台 | 可彻底替换旧实现 | 迁移过大，新增网络与进程边界，无法靠当前证据合理化 |

选第二种。以小PR逐项交付，不混入 UI 重写、连接器功能或上下文工程PR274的重构。

## 必须达到的行为

1. `lofibot tools --role worker --json` 能回答该进程有哪些工具、何时不可用、为什么受限、属于哪个模块/来源；不是静态名字清单。不探测服务时显式说明discovery未运行；显式发现模式才启动owner配置的MCP子进程。
2. 给模型的目录与调用允许集合来自相同catalog；执行时再检查当前权限和依赖，旧spec不能授权新调用。
3. 所有provider、memory和内置工具接受同样的输入边界；非法schema/未知名字/重复call身份在副作用前拒绝。
4. 无依赖不公开可执行工具；没有真实执行不能标任务成功；不存在的job不能返回已停止。
5. 停止覆盖排队、执行和恢复；无法证明停止的外部动作明确为unknown/cancel_requested。
6. trace显示真实tool、step、结果、错误码和因果ID；打开trace能判断是在等审批、工具失败、达到预算还是完成。它不能凭span OK宣称领域任务成功。
7. 保留现有memory ACL、speculation隔离、精确PR/fill审批与restricted持久防降级检查。

## 分层与调用路径

```text
ToolProvider（builtins / memory / MCP）
         ↓ definitions + availability
ToolCatalog → snapshot/version → provider spec / CLI diagnostics
         ↓ resolve
ToolExecutor
  envelope/identity → current authorization → validate input
  → claim execution → handler → normalize outcome → durable receipt
  → journal / trace（同一份执行事实）
         ↓
RolePorts / EnvPort / Memory ACL / MCP adapter
         ↓
Engine / OS / owner-configured external server
```

`src/harness/tools.ts` 保留兼容facade，现有import逐步迁移。新实现位于 `src/harness/tools/`：

- `types.ts`：定义、调用身份、结果、错误码和安全元数据。
- `catalog.ts`：合并provider、重名检测、availability和snapshot。只发现与解释，不执行。
- `validation.ts`：schema编译/缓存和安全错误转换；不做类型强转/default注入。
- `executor.ts`：所有模型调用和host deferred调用的唯一入口。
- `builtin/{router,worker,watchdog,approval,vault,browser,delegation}.ts`：按领域拆handler；不复制Engine逻辑。
- `memory-provider.ts` / `mcp-provider.ts`：将原有快速分支纳入相同契约。
- `audit.ts`：把执行事实映射到trace/journal，collector故障不阻止业务。

M9仍拥有shell/文件/浏览器适配；M3是领域状态唯一写者；M2负责事务/执行receipt；M6仍拥有记忆授权与数据模型。此改造不扩大模型权限。

## 唯一工具定义与目录

每个定义包含：`id/name`、module、source、description、roles、inputSchema、effect类别、`availability(context)`、handler以及实现支持的执行能力。执行能力声明例如supportsAbort、idempotencySupport，不能把仅有timeout配置冒充可取消。

effect为只读、本地写、领域变更、外部副作用或unknown；MCP默认unknown，server annotations只是提示，不能作为可信授权。策略显式决定是否允许，默认不因annotation而自动重试或并行。

目录区分 available、disabled、unconfigured、restricted、discovery_failed，并给受控原因码。给模型只投影available；CLI可看其余原因但不暴露命令环境、token或敏感路径。角色/scope/当前ticket可影响availability，业务handler仍有最终检查。

Map按内部ID索引；注册阶段拒绝冲突。MCP保留server原名，provider-facing名称规范化为供应商可接受的稳定别名，超长名字用hash后缀并检测碰撞，反向映射只允许来自本次snapshot的别名，不能猜前缀分派。

MCP发现按server保存状态，失败可重试，显式刷新与tools/list_changed更新版本。刷新中的失败不能静默把已撤销工具继续当作可用。调用绑定本地schema digest/version；变化后要求新spec，不悄悄用新schema执行旧请求。不能承诺不配合的server保持远端语义原子性。

## 输入验证与调用身份

使用直接声明且锁定版本的JSON Schema validator（例如Ajv），不是依赖MCP的传递依赖。内置schema有明确required、additionalProperties:false、enum/范围和嵌套结构。兼容旧members字符串只放在明确的旧版解析入口；新spawn_team使用对象数组，不隐式接受任意格式。

MCP支持明确的schema方言；拒绝/标不可用不支持的方言或远程ref，不能静默忽略安全约束。不联网加载schema。限制schema大小/深度和验证资源；不启用任意format代码或不受控regex。编译失败只影响该工具，并在diagnostics可见。

所有模型适配器在解析后统一检查非空id/name和plain object args。每次completion的重复call ID整批拒绝，避免执行首个后才发现冲突。executor再次防御，host调用也不能绕过。

调用身份是runtime生成的turn/step/execution ID加原始call ID，不是只信任模型字符串。单turn重复身份拒绝；持久执行receipt匹配同一身份与args digest。新turn里同一个短call ID本身不等于重放；deferred审批引用原始执行关系，另有执行attempt ID。

外部副作用提交前写running receipt，返回后写结果；崩溃留下unknown。只读或有可靠幂等协议的调用才能按策略重试。不能自动重放unknown shell/MCP动作，也不承诺任意系统exactly-once。

## 结果与错误

统一内部 `ToolOutcome`：status、data/artifact refs、errorCode、retryable、executionId、duration和有限summary。状态区分 succeeded、failed、blocked、cancel_requested、cancelled、unknown。shell非0是execution_failed并保留exitCode；失败不必抛掉可诊断stdout/stderr。

框架拒绝码例如 INVALID_ARGUMENTS、NOT_AVAILABLE、PERMISSION_DENIED、DUPLICATE_CALL、STALE_CATALOG；业务错误码例如 APPROVAL_REQUIRED、EXECUTION_FAILED、OUTCOME_UNKNOWN。错误描述受控且不包含原始参数/exception；模型允许收到的业务解释与trace导出策略分离。

迁移期间保留原工具结果payload，旁挂受控状态，避免一次性改坏memory images、Anthropic tool_result.is_error、审批续接与旧journal。版本化新journal事件；旧journal只读兼容。

工具执行成功、子Agent结束、领域ticket完成是三个事实；由Engine决定ticket终态，executor不擅自把ticket标成功。

## Job/Team：用真实工作替换计时器成功

`create_worker` 从模型目录移除；router使用真实dispatch_work。回放历史中的旧tool消息仍可读取，新的create_worker调用返回迁移错误，不返回假成功。

`start_job` 必须携带明确task，启动受预算约束的子Worker执行，返回jobId/executionId。子执行拥有独立session、自己的模型循环和journal；继承父ticket授权范围与workspace隔离规则。不得借子session提升到router权限；子执行禁止无限递归start_job/spawn_team。默认串行副作用，有限并发只作用于已定义的独立成员。

`spawn_team` 必须给每个成员name/task/role说明；role说明不是运行时权限。每个成员是真实子执行，其工具集合是父范围的子集。运行产生的summary/artifacts可追溯；无执行器时目录不可用，不退回定时假成功。

子执行的授权与数据交接作如下明确限制：

- child session使用host生成的独立ID，禁止复用/伪装父workerSessionId。调用上下文包含host登记的parentExecution关系，由Store查验，模型不能自行填写。
- 当前memory工具只认可规范父session。此次不通过放宽该检查给child继承所有记忆：child目录不含memory/memory_transcript/read_object。父worker在自身ACL下读取后，仅把任务相关、已脱敏且有来源的片段作为child输入。child结果中的候选记忆由父审核后写入；这是一项明确能力限制，不宣传child已拥有完整记忆。
- M9为child创建独立WorkspaceLease。父通过有尺寸/数量预算的输入manifest给定文件，由host检查父可读权限、路径和symlink后复制到child；不复制credentials、runtime state、.git或整个owner HOME。不同child不共享可写目录，命令运行受与父相同或更窄的真实sandbox约束。
- child产出先登记为ticket+execution拥有的artifact，父通过受控读取/显式apply才能写入父workspace；不自动promotion，不接受模型返回的任意绝对路径。不把子目录可写性等同于OS级隔离；缺少所需sandbox时不得宣称其已隔离。
- speculative父ticket本次不开放start_job/spawn_team，返回受控NOT_AVAILABLE；避免现有仅settle父session的逻辑遗留child scratch。将来开放需另行设计整个workspace lease树的promotion/discard，不能在本次隐式开启。
- 父结束/停止先原子撤销child lease与新工具调用权限，再传播取消，收集结果后清理临时workspace；子进程未退出不删除仍在用的目录并不返回已停止。进程重启后接管登记的lease清理与unknown记录，不自动重放可能已产生副作用的任务。

父ticket级动作（report_to_router、request_approval、订阅、发布）由父worker处理；成员通过执行结果向父返回，不可用共享ticket直接冒充父发报告/授权发布。确需审批时，成员blocked结果由父创建绑定于实际操作的请求。

Job持久记录区分ownerSession、executorSession、ticket、task、attempt/lease、执行终态与completion delivery状态。利用M2事务实现CAS：running→succeeded/failed/cancelled/unknown；completion pending→claimed→delivered/cancelled/unknown。claim记录owner进程；回调dequeue时重查lease、取消和ticket状态。若进程在claimed后、delivered前终止，无法证明父turn未产生副作用：保留子任务结果，将delivery标记unknown，并在父session的持久journal中一次性登记带jobId的恢复提示。启动恢复先扫描并原子处理遗留的claimed记录，将unknown提示写入父session的持久journal，再由既有Engine.recoverInterrupted为仍在运行的父ticket启动新的恢复assignment。新turn从journal读取提示并通过read_job_result核实；不能重放先前父turn或JOB_DONE完成回调。宿主若在恢复turn前再次退出，下一次启动仍从持久journal读取同一条提示，不能重复写入。即使尚无工具回执，也不能把“未观察到副作用”当成安全重试证明。

stop_job只允许owner或明确授权父控制自己的成员。queued/pending原子取消并清除待投递；running传播AbortSignal。只有合作执行器确认停止才能返回cancelled，否则cancel_requested/unknown。停止不能把已经成功的结果改写为从未发生；返回already_terminal及真实状态。

Team状态从job真实结果聚合；complete_team仅在全部terminal时完成聚合，成员仍运行就返回unfinished，不能制造成功。取消团队显式走成员取消，保留失败与unknown。

升级恢复：新版本不把旧timer-only running job恢复成成功；标为legacy execution unavailable并停止自动续跑，要求新任务。旧已succeeded记录保留历史且注明无真实执行证据，不追认成功、不删除审计。迁移以新的schema版本和回归用例实现。

## 审批与副作用边界

保留PR/fill原有exact binding、durable一次性claim、unknown不重放，逐步将其receipt关联到executor。审批digest必须由host对规范化结构生成，不能信任模型提供digest。

通用request_approval明确是协作hold，不宣传为任意bash命令的授权防火墙。需要机器强制授权的操作走有明确执行器的结构化plan；只给shell命令加hash并不能阻止命令借网络、文件或子进程扩大行为。

restricted持久策略与执行时检查保留。若希望把默认bash也改为每次审批，这是权限产品行为变更，不能在本次bug修复中暗中引入。

## MCP与Artifact

host deadline与SDK signal使用同一取消控制器，向server发送取消；将已发出且无可靠完成证据的副作用超时标unknown。绝不从“abort已发”推导“外部动作已撤销”。unknown需要核验/owner处理；提供可信幂等key和服务回执时才能重试。

MCP结果在解码前限制base64编码长度，解码后限制单artifact尺寸、单call和server累计字节。SDK的10MiB消息上限只作为额外边界，不能代替存储配额。失败清理未引用临时文件；有引用资源不因TTL被删。

文本先按策略脱敏再保存；目录0700、文件0600，写入前校验路径与目录身份，不跟随symlink。MIME是声明信息，识别不到真实类型就标unverified，不用后缀当安全证明；不自动执行/渲染活动内容。

逐步统一受控ArtifactStore，记录owner ticket/session、大小、声明/检测MIME、hash、引用和保留状态。模型得到artifact ID和有限preview；读取/导出重新检查ACL。保留已有spill的授权，不把本地裸路径当能力。二进制用私有存储，不能为“脱敏”破坏原始格式。

MCP stderr使用bounded/redacted尾部buffer，仅用于诊断，不注入模型指令。描述和结果明确为外部不可信元数据，长度受限，权限由owner策略决定。

Browser的网络防护仍由实际driver落实；诊断说明owner host allowlist不是firewall。不在未验证driver前声称已经防DNS rebinding，也不无条件禁止owner明确允许的localhost。

## Trace与调试

executor统一产生tool执行事件，模型循环和host deferred publish都经过同入口，恰好记录一份执行事实。span名用已验证工具名，如tool.bash；拒绝未知模型名时用固定tool.rejected而不创建任意高基数名称。

属性至少包含role/session/ticket/assignment/turn/step/call/execution ID、catalog digest、受控outcome、errorCode、exitCode、artifact refs和因果parent/link。tool根据发起它的model step关联，不只是靠列表顺序猜。

Turn返回结构化outcome：completed、model_failed、paused、approval_wait、budget_exhausted、cancelled。completed仅表示模型循环正常结束，不等于task成功。错误可恢复时保留attempt failed及最终turn outcome，不能丢失中间失败。

有效tool名字/数量/schema digest单独捕获，不与history共用裁剪预算；messages独立预算，优先当前输入、最近步骤、明确截断计数。继续过滤已知秘密、二进制与原始异常。safe errorCode不走全字段error脱敏而消失。

tracing状态显示disabled/requested/initialized/export_failed及受控原因；collector不可用不影响工具执行，也不伪称collector已收到。跨进程重启以持久执行ID和因果记录连接，不把JSON载荷里的任意trace parent当可信输入。

CLI diagnostics先落地；桌面工具时间线通过现有协议添加版本化start/result/hold事件，与PR276共享前后端工作协调。Phoenix测试与桌面UI验收分开，不能相互替代。

## M9输出与资源

stdout/stderr分别使用StringDecoder，按实际接受字节预算截断；不把半个UTF8字符flush成误导性内容，截断标记的预算另行明示。保留进程组timeout终止与现有路径/descriptor检查。

文件读取先fstat并限额，必要时分段返回/受控artifact，不同步加载任意大文件。不要为了异步化丢失symlink/TOCTOU防护。全turn context预算与PR274对齐，工具只提供可信长度/引用/截断信息，避免两套独立context重写。

## 实施分块与验收

分块是交付顺序，不是允许只做一半后称完成：

1. **调用契约与授权**：schema/envelope/duplicate ID、catalog与可用性、stop_job scope，工具诊断CLI。先写漏洞回归再迁移定义。
2. **Job/Team真实执行**：子session、预算、执行/投递状态机、取消/恢复/旧数据迁移；更新不真实的成功测试与prompt。
3. **MCP与Artifact/M9**：发现刷新/别名、同deadline取消与unknown、落盘脱敏/配额/路径/模式、UTF8和read cap。
4. **统一审计与trace/展示**：executor事实、outcome、step因果、独立预算、初始化诊断，CLI及必要的桌面协议联调。

四块是工作流，不是四个大PR。每个小PR一个concern，使用独立worktree/分支：调用envelope与身份、内置schema、目录与诊断、job ownership、job执行/恢复、team真实执行、MCP发现/别名、MCP取消/unknown、artifact存储、M9输出、trace事实、桌面协议分别按依赖串行交付。共享文件在前一PR集成后交接所有权；只有同时运行的agent不得重叠文件。现有PR274/276不自动引入或合并。安全边界改动必须独立security review；遵守仓库高风险owner merge gate。

关键回归矩阵：

- 每个role×config×restricted×session的catalog/spec/invoke一致；被拒绝时handler计数为0。
- 每个内置schema缺字段/错类型/额外字段/边界值；memory/Anthropic兼容。
- 各provider非法envelope、重复ID、混合合法非法batch；未知tool和deferred host调用。
- job stop在timer前、pending后、dequeue前、运行中、terminal后、restart；team状态与job一致。
- 至少两个成员真实执行不同task且输出不同artifact；失败/超限/取消成员不能标成功。
- MCP迟到响应、忽略取消、动态撤销、发现恢复、schema变更、长名碰撞、超大/重复binary、文本secret、symlink和private mode。
- 真实runTurn的模型失败、shell非0、审批hold、maxSteps、恢复后的publish；所有路径有唯一executor记录、正确outcome和敏感数据反例。
- 长history下完整tool manifest仍可见；trace collector失败不影响业务，桌面事件另做验收。
- UTF8每种字节边界、stdout/stderr合约、read cap与原有路径隔离不回归。

PR前本地必须有 `pnpm typecheck`、`pnpm lint`、`pnpm run test --no-file-parallelism` 的真实输出；受影响包构建/coverage与专项检查按仓库CI执行。CI通过和独立review后再按风险进行owner批准/集成；合并后重跑受影响检查。

真实外部服务的幂等与取消不能用offline fixture替代证明；完成报告必须分别列出offline、live和未验证边界。本文没有把任意第三方工具的安全性当作本次可保证结果。
