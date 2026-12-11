# 控制分区与变更风险路由（Control Partition）

[知识库入口](README.md) · [工程 Harness 与上下文地图](harness.md) · [现行架构](architecture.md)

本文档定义 AAP 仓库的**控制分区边界**、**变更风险路由**与 **Red / Green / Dispute 薄契约**，确保状态内核、安全护栏与门禁治理不被日常业务迭代悄悄削弱。

---

## 一、三层控制分区

| 分区 | 权威路径 | 控制策略 |
| --- | --- | --- |
| **Zone A：状态与安全内核（冻结红线）** | [mcp/shared/state-kernel.mjs](../mcp/shared/state-kernel.mjs)、[mcp/shared/cross-process-lease.mjs](../mcp/shared/cross-process-lease.mjs)、[mcp/shared/atomic-fs.mjs](../mcp/shared/atomic-fs.mjs)、[mcp/hub.mjs](../mcp/hub.mjs)、[mcp/supervisor.mjs](../mcp/supervisor.mjs)、[mcp/browser_task/browser-task-guard.mjs](../mcp/browser_task/browser-task-guard.mjs)、[mcp/browser_task/web-dry-run.mjs](../mcp/browser_task/web-dry-run.mjs)、[mcp/computer_use/safety-guard.mjs](../mcp/computer_use/safety-guard.mjs) | 单文件 SQLite WAL `<= 5` 表；禁止非内核模块直连 `node:sqlite` 或直写 `aap.db`；禁止破坏性 DDL（`DROP TABLE` / `DROP COLUMN` / `TRUNCATE`）；必须附历史快照无损升级与恢复验证。 |
| **Zone B：门禁与 CI 治理（防改闸保护）** | [scripts/check-harness.mjs](../scripts/check-harness.mjs)、[scripts/check-meta-gate.mjs](../scripts/check-meta-gate.mjs)、[scripts/check-docs.mjs](../scripts/check-docs.mjs)、[scripts/aap-bundle.mjs](../scripts/aap-bundle.mjs)、[.github/workflows/ci.yml](../.github/workflows/ci.yml)、[.github/workflows/release.yml](../.github/workflows/release.yml)、[.github/CODEOWNERS](../.github/CODEOWNERS)、[docs/control-partition.md](control-partition.md) | 严禁随业务 PR 夹带修改；必须使用独立治理提交（`chore(harness):` / `ci:` / `build(gate):`），并经 [scripts/check-meta-gate.mjs](../scripts/check-meta-gate.mjs) 与 CODEOWNERS 审查。 |
| **Zone C：可替换黑盒实现与薄 CLI** | [src/cli/](../src/cli/)、`mcp/browser_task/`、`mcp/computer_use/`、`skills/`、[docs/](README.md) | 可高频迭代或整体替换，但受 `src/cli <= 3800` 行棘轮、0 根运行时依赖、反评测过拟合及开源防泄漏红线硬约束。 |

---

## 二、变更风险路由

| 风险等级 | 触及路径 | 必跑验收与审批要求 |
| --- | --- | --- |
| **Critical（状态/安全内核）** | Zone A 任意文件 | `pnpm run verify` + 历史 SQLite 快照兼容与双恢复测试（[mcp/shared/exoskeleton.test.mjs](../mcp/shared/exoskeleton.test.mjs)）+ CODEOWNERS 审阅。 |
| **High（门禁/CI/发版链路）** | Zone B 任意文件、`package.json` | 独立治理提交 + `node scripts/check-meta-gate.mjs --base <base> --allow-governance` + `pnpm run verify` + 探针回归。 |
| **Standard（黑盒执行/CLI/文档）** | Zone C 任意文件 | `pnpm run verify` + `node scripts/check-meta-gate.mjs --base <base>`（零新增 `@ts-ignore` / `test.skip` / 净断言减少）。 |

---

## 三、Red / Green / Dispute 薄契约

1. **Red（先立失败证据）**：修改行为或修 Bug 前，先定位或补充最小复现断言；禁止通过删减断言、添加 `@ts-ignore` / `@ts-nocheck` / `eslint-disable` / `test.skip` 伪造绿灯。
2. **Green（最小可行实现）**：在对应分区内做最小改动，运行零参数 `pnpm run verify` 确认全部静态门禁与单测通过。
3. **Dispute（门禁争议走独立治理）**：当业务改动与静态门禁冲突时，禁止在业务分支直接改宽规则；必须先保持红灯记录根因，再单开治理 PR 讨论与调整门禁阈值。
