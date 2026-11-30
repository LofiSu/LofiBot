# 审计与设计复核记录

2026-12-01，main a91f643。仅审计与设计，不是实现验收。

## 审计独立复核

Reviewer: audit_review，code-reviewer，结论 APPROVE。

独立重跑 main-repro.mjs 与 main-trace-repro.mjs，均 exit0，核对核心结论与保存输出一致，37工具计数正确。修正入口引用为tools.ts107/152/189；补明默认Runtime注入launchWork/nudge，缺callback属于自定义Registry配置缺口；补齐artifact重跑README。

新增main-contracts.mjs由主审计运行：5项正确行为契约均失败，exit1。原始脚本和失败输出已保存。复现脚本exit0与安全契约exit1不可混为产品通过。

## 架构审查

Reviewer: design_review，architect。

第一轮 REQUEST_CHANGES：

1. 模块归属错误：M2=Store、M9=Env，不能写成M2=Env/M5=Store。
2. 子session不能隐式继承父memory与speculative工作区；需要明确授权、输入/产出交接和父终止清理。
3. 四个工作流不应合成四个过大PR，应逐concern交付，共享文件串行交接。

修订：模块归属已更正；child使用独立host身份，memory/read_object不开放，父按ACL提供任务片段；WorkspaceLease与受控manifest/artifact交接；speculative父禁止spawn；父终止撤销lease、传播取消、按真实进程状态清理；重启保留unknown不自动重放。四工作流拆为小PR并按依赖串行集成。

第二轮 APPROVE，无新的必须修正项。审查明确：接口与方案本身不能证明实际取消、ACL或sandbox实现正确，后续需要具体回归测试和实现审查。

## 本地验证与未完成范围

- pnpm typecheck：exit0。
- 13个定向测试文件：89 passed，exit0。
- 独立边界3文件：37 passed，与89项部分重叠。
- pnpm lint首次因sandbox禁止tsx IPC pipe失败；等价执行 `NODE_NO_WARNINGS=1 node --import tsx scripts/lint.ts`，lint ok。最终提交前再次检查新增tracked文件。
- git diff --check：通过。
- 未执行完整离线套件、coverage、live模型、真实浏览器driver或生产副作用。
- 尚未修改运行时源码；无实现PR、无集成验证，所有已复现bug仍存在于基线。

下一步为owner审阅01-design.md，随后按技能流程编写实施计划、先锁定失败回归，再逐项实现和独立审查。
