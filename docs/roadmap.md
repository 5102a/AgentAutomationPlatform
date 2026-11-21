# 历史路线与当前差距

[知识库入口](README.md) · [原始方案全文](history/original-plan.md) · [现行架构](architecture.md) · [目标中态规划（M1–M3）](midstate-plan.md) · [M2 详细设计](m2-plan.md) · [M3 详细设计](m3-plan.md) · [发布验收证据](history/releases.md)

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
| 动态 Agent 组织 | 跨任务依赖、委派、幂等和 Worker 租约已验证；v6–v9 落地策略、代理、盲测与反作弊闭环；**M1（v10）** 已打通只追加迁移 [010_shared_context_and_approvals.sql](../migrations/010_shared_context_and_approvals.sql)、外置共享上下文两级权限隔离（[context.ts](../src/postgres/context.ts)）、一等公民人工审批门禁（[approvals.ts](../src/postgres/approvals.ts)）、主 Agent 树状编排工作流 `agent.lead-orchestrate.v1`（[lead.ts](../src/orchestration/lead.ts)，支持 DAG 无环校验、深度上限、审批暂停释放租约与重入续跑）及任务树/上下文/审批/收件箱 API 与 SDK；**M2（v11）** 已交付动态组队路由器（[router.ts](../src/orchestration/router.ts)，三档 profile + `decisionDigest`）、上游精确重跑与共享资源写序仲裁锁（[011_rerun_and_resource_locks.sql](../migrations/011_rerun_and_resource_locks.sql)、[rerun.ts](../src/postgres/rerun.ts)）及对应 API/SDK（`rerun-plan` / `rerun` / `routing`） | **M2/M3 待推进**：动态组队路由的失败替换与深度预算在生产长期压测、共享资源写序锁的多单耦合并发验证、多单耦合并发与审批休眠恢复长期压测 |
| RSI 策略 | v6–v9 已落地双轨 RSI（平台规则 + 双作用域 Mutable Harness Layer 进化）、仓库外四层盲测（`epoch-001` / `epoch-002` 各 52 题）与 OOD 隔离、聚类统计/Ladder/离散两档 Compute-Matching、反作弊与无偏基线更新；**M1（v10）** 补齐业务侧 LLM 脱敏 Trace 回流 Dev Archive 通道并全量登记 v10 回归测试；**M2（v11）** 已登记 `epoch-002` 题库（`manifestSha256: 8f711003`）并落库跨代锚定对照 | **M2/M3 待推进**：UIG RSI 独立轨道真实自迭代常态化（浏览器评测决策耗时持续回归）、业务 Task-Agent Harness 双子轨并行进化，以及终态（M4+）受控优化器自身演进 |
| 外部副作用 | 账本支持预算预占、撤权、幂等和对账，ACP 试点保留本地只读素材及导出边界；**M1（v10）** 已落地统一外部副作用受理适配器（[external-action.ts](../src/execution/external-action.ts)），强制前置人工审批门禁 + `PgLedger` 四步状态机（超时/未知严禁重发，仅走只读 `reconcile`）与默认 `dry-run` 沙箱化 ACP 权威动作适配器；**M2（v11）** 已就位真实权威适配器（[authority-adapters.ts](../src/execution/authority-adapters.ts)：本机 Git 裸仓写 ref 打 tag + HMAC-SHA256 签名 Webhook），并完成真实端到端实测 | **M2/M3 待推进**：撤权、异常超时与终态对账在更多真实端点上的长期实测 |
| UIG、发布与恢复 | v6–v9 实发 `aap-release` v2（可变 Harness 层打包）并验证 v1 回滚兼容；**M1（v10）** 在 [发行脚本](../scripts/aap-release.mjs)（[发行类型](../scripts/aap-release.d.mts)）v2 清单追加独立 `uig` 摘要校验（`uig.entry`、`uig.fileCount`、`uig.bundleSha256`，向下兼容历史 v1 与早期 v2 回滚），并贯通 UIG「待我决定」聚合收件箱与任务树视图的 SDK/工作台入口；**M2（v11）** 已交付 UIG 独立不可变发版/回滚通道（`uig-pack` / `uig-verify` / `uig-activate` / `uig-rollback` / `uig-status`，指针 `.local/releases/uig-active.json` 与主发行 `active.json` 独立，缺失时回退内置 `dist/uig`） | **M2/M3 待推进**：全链路统一 Trace 钻取视图（目标 → Agent 树 → 成本 → 外部回执 → 产物 SHA）、多单并发停机/回滚在途收敛压测；多机分布式 Worker、高可用 PostgreSQL 与零停机跨版本迁移留待终态（M4 / v13+） |

## M1–M3 目标中态进度摘要

详细分期定义见[目标中态规划（M1–M3）](midstate-plan.md)，M2 的落地设计、文件互斥波次与验收门禁见[M2（v11）详细设计](m2-plan.md)：

- **M1（v10 · 已验收上线 `c81f0ba5`）**：外置共享上下文与人工审批（[010_shared_context_and_approvals.sql](../migrations/010_shared_context_and_approvals.sql)、[context.ts](../src/postgres/context.ts)、[approvals.ts](../src/postgres/approvals.ts)）、外部副作用四步状态机受理（[external-action.ts](../src/execution/external-action.ts)）、受控 LLM 业务试点（[llm-workflow.ts](../src/local/llm-workflow.ts)）、主 Agent 树状编排与协同 API/SDK（[lead.ts](../src/orchestration/lead.ts)）、`aap-release` v2 独立 `uig` 摘要校验、UIG「待我决定」收件箱与任务树视图，以及 Track B `epoch-001` 第 2 轮 P1 插件晋级已全部交付并完成 `aap-release` 不可变发行验证（174/174 回归）；遗留的浏览器决策耗时基线在 M2 Wave 2 同步补齐。
- **M2（v11 · 已验收上线 `3878e0a4`）**：外部权威系统取本机 Git 裸仓 + 通用 Webhook，UIG 自迭代靠新增 `uig` 可变层承载。Wave 1 / 1.5 收口（`7ea2300`）交付动态组队路由器（[router.ts](../src/orchestration/router.ts)）、上游精确重跑与共享资源写序仲裁锁（[011_rerun_and_resource_locks.sql](../migrations/011_rerun_and_resource_locks.sql)、[rerun.ts](../src/postgres/rerun.ts)）、真实外部权威适配器（[authority-adapters.ts](../src/execution/authority-adapters.ts)）与 `scope_layer` 扩展迁移（[012_rsi_scope_layers.sql](../migrations/012_rsi_scope_layers.sql)）加 TCB 纵深清单加固；Wave 2（`5ecd2af`）交付编排路由/重跑 API 与 SDK、UIG 独立发版通道及浏览器决策基线。Wave 3 已落全部五板块实测证据（终版）：
  - **板块 ①+② 编排闭环**：路由 / 精准下游重跑（含根未前进 409 护栏）/ 写序仲裁锁 与编排 API/SDK 全通；`POST /api/v1/approvals/:id/decision` 经真实服务端完成生产自动续跑真闭环（UIG 只点一次「批准」，Worker 自行续跑并推进 `v2` → `review`）。
  - **板块 ③ 真实外部权威写入**：Git 裸仓 live 写 `refs/aap/ops/live-git-1` 回执 `ea46ee23…c717b1` 与 `ls-remote` 逐字一致，重放零重写，撤权返回 `blocked_ledger`；HMAC Webhook live 首次超时 `unknown` 后二次只读对账收敛，`postCount: 1`；两端余额 `reservedMinor: 0`、`spentMinor: 120 / 50` 精确对账。
  - **板块 ④ UIG 独立发版 + Iter 1**：独立不可变通道（打包前强制 `HEAD === sha` + 干净树）已激活；Iter 1 加固版经跨家族 Mode B 物理盲审（`blocked: false, findings: []`）并在真实浏览器闭环实测产出 `uigBaseline`（`approvalDecisionMs: 874`、`reviewDecisionMs: 1199`、`totalDecisionMs: 2073`、`pageErrors: []`）。
  - **板块 ⑤ `epoch-002` 纪元轮换**：52 题参数变体题库（`manifestSha256: 8f711003…89a8`）健康探针全绿并落库；`epoch-001` `2/20` 未封存、`epoch-002` `0/20`，`anchor_comparison` 幂等复核一致。**观测来源如实标注为确定性参考解对照**（`deterministic-reference-solution-control`），只证明题库判别力与配对落库链路，不代表 Task-Agent 实际运行表现。
  - **门禁**：30 份回归 `218/218` 通过、`docs-check` / `harness-check` 全绿、隔离 `browser-test` 通过；双通道不可变发行上线，线上 `GET /api/v1/version` 与 `GET /api/v1/health` 精确返回 v11 SHA。
- **M3（v12 · 规划待推进）**：主题是目标中态总验收（Mid-State GA）+ **M4 自举前置能力**——研发任务可由 AAP 自身跑端到端交付，外部总控只做高层拆解、全局统筹与异常 Backup。五大板块为①自主研发与交叉评审闭环（`agent.code-worktree.v1` / `agent.code-review.v1` / 放开 `agent.lead-orchestrate.v1` 子工作流白名单）、②低风险可逆任务分级自动放行（`013_auto_release_policies.sql`，不可逆外部副作用永久豁免）、③全链路统一 Trace 钻取、④业务 Task-Agent Harness 子轨上线、⑤自举试跑与并发恢复压测加 v12 双通道上线。文件互斥波次、验收门禁与 M4 自举边界见[M3（v12）详细设计](m3-plan.md)。

按可验证的目标推进。可复用同一任务内核、持久化契约及追踪，再为新能力补齐独立验收样本。
