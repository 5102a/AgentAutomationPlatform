# 历史路线与当前差距

[知识库入口](README.md) · [原始方案全文](history/original-plan.md) · [现行架构](architecture.md) · [目标中态规划（M1–M3）](midstate-plan.md) · [M2 详细设计](m2-plan.md) · [发布验收证据](history/releases.md)

## 最初的方向

一个入口表达任务目标，每单由一个主 Agent 对交付负责，组织按树分层，跨任务按依赖图调度。任务共享状态外置，领域保留受理权。生产按批准的 SOP 运行。RSI 从 Trace 提炼案例并分别对执行平台和 UIG 进行迭代。原方案选择 ACP 作为试点，同时考虑其他数据管线与平台自身优化。

## 已完成的八阶段

| 阶段 | 主要目标 | 实际阶段验收 |
| --- | --- | --- |
| 1 | 持久化任务清单、依赖、基线、回执和重启续跑 | `9e1f3f0` |
| 2 | 跨任务依赖、动态委派和租约恢复 | `0bcf46b5` |
| 3 | T3、Herdr、本地执行适配与 DeepSeek 路由 | `28398f5` |
| 4 | 预算、授权、撤权、幂等和对账 | `24bd1b5` |
| 5 | 真实 Trace、隔离开发、可信评测和绑定回执 | `848c79d` |
| 6 | ACP 与非 ACP 的 SDK 交付 | `b13ea23` |
| 7 | 工作台、SDK、观测和隔离数据库恢复 | `ae1b5f3` |
| 8 | 不可变发行、在途回滚和总验收 | `8256136` |

所有阶段状态及实际检查见[结构化回执](evidence/2026-11-21.json)。这些是已登记阶段的通过证据。原始 v2 的完整能力仍以对应实现和验证为准。

## 后续演进

| 能力 | 当前可用 | 目标与缺口（M2/M3 及终态） |
| --- | --- | --- |
| 通用目标与新领域 | 通用内核已跑通 ACP 短片、JSONL 汇总与任务目标快照；**M1（v10）** 已新增业务侧受控 LLM 工作流试点 `local.llm-brief.v1`（[llm-workflow.ts](../src/local/llm-workflow.ts)，强制走 [本地 LLM Proxy](../src/rsi/llm-proxy.ts)、权威 `usage` 计量 fail-closed 与 Dev Archive 脱敏回流） | **M2/M3 待推进**：业务 Task-Agent Harness 独立自迭代子轨、低风险可逆任务分级自动放行，以及更多业务领域能力登记与真实生产长期验证 |
| 动态 Agent 组织 | 跨任务依赖、委派、幂等和 Worker 租约已验证；v6–v9 落地策略、代理、盲测与反作弊闭环；**M1（v10）** 已打通只追加迁移 [010_shared_context_and_approvals.sql](../migrations/010_shared_context_and_approvals.sql)、外置共享上下文两级权限隔离（[context.ts](../src/postgres/context.ts)）、一等公民人工审批门禁（[approvals.ts](../src/postgres/approvals.ts)）、主 Agent 树状编排工作流 `agent.lead-orchestrate.v1`（[lead.ts](../src/orchestration/lead.ts)，支持 DAG 无环校验、深度上限、审批暂停释放租约与重入续跑）及任务树/上下文/审批/收件箱 API 与 SDK | **M2/M3 待推进**：动态组队路由器（按成本/能力/深度预算选模型与失败替换）、上游重交版本（`v3 → v4`）精准触发受影响下游重跑、共享资源写序仲裁锁，以及多单耦合并发与审批休眠恢复长期压测 |
| RSI 策略 | v6–v9 已落地双轨 RSI（平台规则 + 双作用域 Mutable Harness Layer 进化）、仓库外四层盲测（`epoch-001` 52 题）与 OOD 隔离、聚类统计/Ladder/离散两档 Compute-Matching、反作弊与无偏基线更新；**M1（v10）** 补齐业务侧 LLM 脱敏 Trace 回流 Dev Archive 通道并全量登记 v10 回归测试 | **M2/M3 待推进**：`Epoch-001 → Epoch-002` 首次纪元轮换与 `Incumbent vs Baseline_0` 跨代锚定、UIG RSI 独立轨道首轮真实自迭代（浏览器评测决策耗时）、业务 Task-Agent Harness 双子轨并行进化，以及终态（M4+）受控优化器自身演进 |
| 外部副作用 | 账本支持预算预占、撤权、幂等和对账，ACP 试点保留本地只读素材及导出边界；**M1（v10）** 已落地统一外部副作用受理适配器（[external-action.ts](../src/execution/external-action.ts)），强制前置人工审批门禁 + `PgLedger` 四步状态机（超时/未知严禁重发，仅走只读 `reconcile`）与默认 `dry-run` 沙箱化 ACP 权威动作适配器 | **M2/M3 待推进**：对接至少 1 个真实外部权威写接口（ACP 权威成片确认/发布/付费或真实 Webhook/Git 动作），完成真实撤权、异常超时与终态对账的线上实测 |
| UIG、发布与恢复 | v6–v9 实发 `aap-release` v2（可变 Harness 层打包）并验证 v1 回滚兼容；**M1（v10）** 在 [发行脚本](../scripts/aap-release.mjs)（[发行类型](../scripts/aap-release.d.mts)）v2 清单追加独立 `uig` 摘要校验（`uig.entry`、`uig.fileCount`、`uig.bundleSha256`，向下兼容历史 v1 与早期 v2 回滚），并贯通 UIG「待我决定」聚合收件箱与任务树视图的 SDK/工作台入口 | **M2/M3 待推进**：UIG 独立不可变发版/回滚通道、全链路统一 Trace 钻取视图（目标 → Agent 树 → 成本 → 外部回执 → 产物 SHA）、多单并发停机/回滚在途收敛压测；多机分布式 Worker、高可用 PostgreSQL 与零停机跨版本迁移留待终态（M4 / v13+） |

## M1–M3 目标中态进度摘要

详细分期定义见[目标中态规划（M1–M3）](midstate-plan.md)，M2 的落地设计、文件互斥波次与验收门禁见[M2（v11）详细设计](m2-plan.md)：

- **M1（v10 · 已验收上线 `c81f0ba5`）**：外置共享上下文与人工审批（[010_shared_context_and_approvals.sql](../migrations/010_shared_context_and_approvals.sql)、[context.ts](../src/postgres/context.ts)、[approvals.ts](../src/postgres/approvals.ts)）、外部副作用四步状态机受理（[external-action.ts](../src/execution/external-action.ts)）、受控 LLM 业务试点（[llm-workflow.ts](../src/local/llm-workflow.ts)）、主 Agent 树状编排与协同 API/SDK（[lead.ts](../src/orchestration/lead.ts)）、`aap-release` v2 独立 `uig` 摘要校验、UIG「待我决定」收件箱与任务树视图，以及 Track B `epoch-001` 第 2 轮 P1 插件晋级已全部交付并完成 `aap-release` 不可变发行验证（174/174 回归）；遗留的浏览器决策耗时基线在 M2 Wave 2 同步补齐。
- **M2（v11 · 推进中）**：已确认外部权威系统取本机 Git 裸仓 + 通用 Webhook、UIG 自迭代以新增 `uig` 可变层承载。Wave 1 + Wave 1.5 修复收口已完成：动态组队路由器（[router.ts](../src/orchestration/router.ts)）、上游精确重跑与共享资源写序仲裁锁（[011_rerun_and_resource_locks.sql](../migrations/011_rerun_and_resource_locks.sql)、[rerun.ts](../src/postgres/rerun.ts)）、真实外部权威适配器（[authority-adapters.ts](../src/execution/authority-adapters.ts)）、以及 `scope_layer` 扩展迁移（[012_rsi_scope_layers.sql](../migrations/012_rsi_scope_layers.sql)）与 TCB 纵深清单加固。正在推进 Wave 2（编排 API/SDK 接入、UIG 独立发版通道与浏览器基线）与 Wave 3（`Epoch-002` 纪元轮换锚定、UIG RSI 首轮真实迭代与 v11 上线）。
- **M3（v12 · 规划待推进）**：业务 Task-Agent Harness 双子轨并行进化、低风险可逆任务分级自动放行、全链路统一 Trace 钻取视图与目标中态总验收（Mid-State GA）。大纲见[M2 详细设计第五节](m2-plan.md#五m3v12细化大纲)。

按可验证的目标推进。可复用同一任务内核、持久化契约及追踪，再为新能力补齐独立验收样本。
