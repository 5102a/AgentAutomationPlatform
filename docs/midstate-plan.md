# AAP 目标中态分期规划（M1–M3 / v10–v12）

[知识库入口](README.md) · [现行架构](architecture.md) · [历史路线与当前差距](roadmap.md) · [工程 Harness 与上下文地图](harness.md) · [原始终态方案](history/original-plan.md)

<!-- docs:archived-design -->

> **状态：已归档设计记录（仅作历史对照，不代表当前代码）。** 本页记录的是当时的设计与验收事实（本页是 M1–M3 的目标中态分期规划。）；其中前端工作台 UIG、多版本并行开发与隔离预览、集成合流与 TAP 判据、分级自动放行、领域插件注册中心、并发档位与 Best-of-N 锦标赛已随 `975bc96` 移除，仓库内不再有对应代码。当前能力见[现行架构](architecture.md)与[Harness 的归档口径](harness.md#十七已移除子系统与归档口径)。本页正文中的仓库路径保留当时的形态，`check-docs` 按本声明跳过正文路径校验；链接与锚点仍然全部校验。


本文固化 AAP 从当前生产基线 **v9（`7e3b36ba`）** 演进至 **目标中态（Target Mid-State）** 的分期规划与下一里程碑（**M1 / v10**）详细拆解。

---

## 一、目标中态（Target Mid-State）定义

从当前单机底座 + 抗过拟合 Coding Harness RSI（v9）走向多机多域开放式金字塔终态，需要一个可独立验收、全板块均衡达标的**目标中态**：

> **目标中态**：在单机或轻量多进程生产环境下，全链路跑通「**极简人类决策入口 → 树状多 Agent 动态组织与跨任务协调 → 外置共享上下文与权限隔离 → 受控外部副作用权威受理 → 执行平台/Harness + UIG 双轨独立自迭代**」完整业务闭环。

中态与终态的清晰边界：
- **中态必达**：树状主从委派与局部返工、跨任务依赖自动重跑、外置共享上下文权限隔离、阻塞式人工审批（暂停释放租约）、真实外部副作用四步状态机受理、UIG「待我决定」与独立前端发布/自迭代、业务侧 LLM Task-Agent 试点与多 Epoch 轮换锚定。
- **留待终态（M4 / v13+）**：多机分布式 Worker 集群、高可用 PostgreSQL 与零停机跨版本迁移、开放多领域外部插件生态、受控优化器自身演进。

---

## 二、到达目标中态的三期路线（M1–M3）

| 期次 | 对应版本 | 里程碑定位 | 五大板块协同推进目标 |
| --- | --- | --- | --- |
| **M1** | **v10** | **全板块中态骨架打通** | ① 树状主 Agent 编排工作流与任务树/依赖视图贯通 API/SDK；<br>② 只追加迁移 `010_shared_context_and_approvals.sql`（外置共享上下文两级权限隔离 + 阻塞式审批）；<br>③ 统一外部副作用 `ExternalActionAdapter` 四步状态机 + ACP 权威动作沙箱干跑闭环；<br>④ UIG 升级「待我决定」聚合收件箱 + 任务树视图 + `aap-release` UIG 独立摘要；<br>⑤ 首个受控 LLM 业务试点工作流（走 TCB LLM Proxy + Dev Trace 回流）+ UIG 浏览器评测基线 + Track B 第二轮进化。 |
| **M2** | **v11** | **动态协作与双轨自迭代成型** | ① 动态组队路由器（按成本/能力/深度预算选模型与子 Agent，失败替换）；<br>② 上游重交版本（`v3 → v4`）精准触发受影响下游重跑 + 共享资源写序仲裁锁；<br>③ 对接至少 1 个真实外部权威写接口（ACP 权威确认/发布或真实 Webhook/Git 动作）并实测撤权与对账；<br>④ UIG 独立不可变发版/回滚通道 + **UIG RSI 轨道首轮真实自迭代**（浏览器端到端评测决策耗时）；<br>⑤ **Epoch-001 → Epoch-002** 首次纪元轮换与 `Incumbent vs Baseline_0` 跨代锚定对照。 |
| **M3** | **v12** | **目标中态总验收（Mid-State GA）** | ① 业务 Task-Agent Harness 子轨上线，与 Coding Harness 双子轨并行进化；<br>② 低风险可逆任务分级自动放行（同类反复达标后按规则自动交付）；<br>③ 全链路统一 Trace 钻取视图（目标 → Agent 树 → 模型/Token/缓存成本 → 外部回执 → 产物 SHA）；<br>④ 多单耦合并发 + 审批休眠恢复 + 停机/回滚在途收敛长期压测与中态总验收回执。 |

---

## 三、M1（v10）详细设计与并行波次

M1 严格遵守[工程 Harness 红线](harness.md)：`packages/core` 零第三方依赖、`apps/uig` 仅消费 `@aap/sdk`、数据库只追加迁移、Windows 全链无控制台、不可触碰 TCB 清单。全部开发通过 AAP 多 Agent 隔离 worktree 按三个文件互斥波次执行。

### Wave 1（三路完全文件互斥并行）

| 工单 | 所属板块 | 允许改动/新建白名单 | 核心契约与独立验收 |
| --- | --- | --- | --- |
| `v10a-context-approvals` | 板块 2 · 状态层 | `migrations/010_shared_context_and_approvals.sql`、`src/postgres/migrate.ts`、`src/postgres/context.ts`、`src/postgres/approvals.ts`、`tests/context-approvals.test.ts` | 只追加 `shared_contexts`（`task`/`project` 两级权限、拒绝越权跨单读、拒收私有草稿）与 `approval_requests`（创建、待决列表、幂等批准/驳回、审批状态校验）；隔离 PG 回归全绿 |
| `v10b-external-action` | 板块 3 · 外部受理层 | `src/execution/external-action.ts`、`tests/external-action.test.ts` | `ExternalActionAdapter` 与四步状态机（`PgLedger` 预占 → 审批门禁校验 → 幂等派发 → 权威回执对账）；超时进入 `unknown` 严禁重发；内置 ACP 权威动作安全干跑/沙箱适配（不触碰 `src/mv/`） |
| `v10c-llm-workflow` | 板块 5 · 业务 LLM 试点 | `src/local/llm-workflow.ts`、`tests/llm-workflow.test.ts` | 新增 `local.llm-brief.v1`（`prepare → execute → verify`），强制经 `createLocalLlmProxy` 转发并按权威 `usage` 计量，缺失遥测 fail-closed，交付 JSON 产物 SHA-256，支持脱敏 Trace 回流 Dev Archive |

### Wave 2（两路并行集成）

| 工单 | 所属板块 | 核心落点 | 核心契约与独立验收 |
| --- | --- | --- | --- |
| `v10d-lead-orchestration-api` | 板块 1 · 组织与 API/SDK | `src/orchestration/lead.ts`、`src/server/http.ts`、`src/server/main.ts`、`packages/sdk/src/`、`tests/orchestration.test.ts` | 注册 `agent.lead-orchestrate.v1`（主 Agent 拆解 `goal`、受深度/并发/预算约束委派子任务、独立验收与有限局部返工）；HTTP/SDK 装配新工作流及任务树、共享上下文、审批读写端点 |
| `v10e-uig-inbox-tree` | 板块 4 · UIG 与独立发布预备 | `apps/uig/src/`、`scripts/aap-release.mjs`、`scripts/aap-release.d.mts`、`tests/release.test.ts` | 仅经 `@aap/sdk` 实现「待我决定」聚合收件箱（审批 + 终验）与任务树/依赖/上下文视图；`aap-release` 清单追加独立 `uig` 摘要元数据（向下兼容 v1/v2 回滚） |

### Wave 3（收口、基线建立、自主进化试跑与上线）

1. 在 `package.json` 登记全部 v10 新测试，扩展 `tests/browser.e2e.ts` 建立 UIG 决策效率浏览器评测基线；
2. 跑通 1 次真实复合树状任务试点（拆子任务 → 触发人工审批暂停释放租约 → UIG 批准续跑 → 独立验收交付）；
3. 基于已有 `epoch-001` 预算执行 Track B 第 2 轮自主进化（P1 插件或 P2 Skills 路由）并核验 Ladder 收紧与算力包络；
4. 同步更新[现行架构](architecture.md)、[工程 Harness](harness.md)、[操作手册](operations.md)与[发布验收历史](history/releases.md)，运行 `build`、`test`、`browser-test`、`docs-check`、`harness-check`，经 `aap-release` 不可变打包并停机切换上线 **AAP v10**。

---

## 四、M1（v10）验收门禁（Definition of Done）

1. **树状协作与审批续跑**：复合目标拆出 ≥2 个含依赖子任务，人工审批暂停时释放 Worker 租约，批准后按幂等键续跑并完成独立验收。
2. **共享上下文硬隔离**：未授权任务跨单读共享上下文被拒绝，私有草稿不进入共享库。
3. **外部副作用零重发**：超时未知回执与撤权场景下 `PgLedger` 严格单次派发且对账收敛。
4. **工程护栏与兼容回滚**：`010_*.sql` 平滑升级并支持安全回滚 v9；`docs-check`、`harness-check`、全量回归与隔离 `browser-test` 全绿。
5. **不可变上线核对**：线上 `GET /api/v1/health` 与 `GET /api/v1/version` 精确返回已校验的 **v10 SHA**。
