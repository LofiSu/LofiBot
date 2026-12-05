# 修复前复现证据

基线 a91f6435c5811d970d3cecdc316b5bfb8f434d31，2026-12-01。

这些脚本为了审计有意断言当前错误行为。exit 0 证明复现成立，不证明修复通过。实现时必须将相应预期反转，形成真正的失败→通过回归测试。

例外是 `main-contracts.mjs`：它断言应有的安全契约，修复前实跑 exit 1、5项失败，日志为 `main-contracts.txt`。此脚本可直接作为红灯反馈环。

原始运行输出按执行时内容保留。复现脚本的源码导入现指向运行脚本所在的checkout；历史输出仍绑定审计时的基线SHA。

从仓库根目录运行（Node.js 22.15.0+，已执行 `pnpm install --frozen-lockfile`）：

```sh
node --import tsx docs/dev-loop-runs/2026-12-01-tool-system/artifacts/main-repro.mjs "$PWD"
node --import tsx docs/dev-loop-runs/2026-12-01-tool-system/artifacts/main-contracts.mjs "$PWD"
node --import tsx docs/dev-loop-runs/2026-12-01-tool-system/artifacts/main-trace-repro.mjs "$PWD"
node --import tsx docs/dev-loop-runs/2026-12-01-tool-system/artifacts/jobs-audit.mjs
node --import tsx docs/dev-loop-runs/2026-12-01-tool-system/artifacts/boundaries.mjs
node --import tsx docs/dev-loop-runs/2026-12-01-tool-system/artifacts/mcp-audit.mjs
```

`jobs-audit.mjs` 和 `mcp-audit.mjs` 在系统临时目录创建各自的运行目录；MCP服务脚本使用本目录提交的 `server.mjs`。MCP脚本会清理并重建自己命名的mcp-case-*子目录，然后写入临时二进制资源和协议日志；不要指向用户数据目录。jobs脚本用20ms等待fixture timer，再以同session队列barrier控制竞争窗口，输出必须检查pending确实存在，不能只看exit状态。历史复现脚本面向审计基线；当前修复版可能产生不同结果，应以对应SHA和测试断言解释差异。

- `main-repro.*`：真实 registry 分发、stub executor、副作用计数和OpenAI解析。
- `main-trace-repro.*`：真实 SDK、内存exporter、runTurn和原始capture函数。
- `jobs-*`：实际Runtime、队列屏障、持久completion、取消和provider反例。
- `mcp-*`、`server.mjs`：真实stdio协议；取消、发现、版本、落盘、限额。case-*的server.jsonl为原始运行快照。
- `boundaries.*`、`boundaries-output.jsonl`：本地shell的中文输出和临时文件边界。
- `main-existing-tests.txt`：13文件89项通过。`boundaries-tests.txt`：3文件37项通过，与前者部分重叠。

所有凭据样式和 TOKEN_AUDIT_SENTINEL 都是合成字符串，未连接真实模型/外部服务。大二进制fixture未复制入Git；长度和原始协议证据保留在结果文件。
