# AAP M3（v12）自举前置与目标中态总验收详细设计

[目标中态规划（M1–M3）](midstate-plan.md) · [M2（v11）详细设计](m2-plan.md) · [当前路线](roadmap.md) · [现行架构](architecture.md) · [工程 Harness](harness.md) · [操作手册](operations.md)

本文是 [M3（v12）](midstate-plan.md) 的落地设计与文件互斥工单表。M2（v11）已交付的动态组队路由、精准重跑、写序仲裁锁、真实外部权威写入、UIG 独立发版通道与纪元轮换以源码为准：[router.ts](../src/orchestration/router.ts)、[rerun.ts](../src/postgres/rerun.ts)、[authority-adapters.ts](../src/execution/authority-adapters.ts)、[aap-release.mjs](../scripts/aap-release.mjs)。

## 一、M3 主题与验收边界

M3 一次收口两件事：**目标中态总验收（Mid-State GA）**，以及 **M4 自举所需的自主研发交付闭环**。M3 完成后，M4（v13+）的研发任务直接派给 AAP 自身跑端到端交付——开发、交叉评审、定向返工、无冲突合流与回归验收全部由 AAP 完成，外部总控只负责高层拆解、全局统筹与异常 Backup。

| 板块 | 必须达成的可验证结果 |
| --- | --- |
| ① 自主研发与交叉评审闭环 | 新增 `agent.code-worktree.v1`（隔离 worktree + 白名单文件校验 + 受控验证门禁 + 产出 commit SHA）与 `agent.code-review.v1`（只读交叉评审，输出结构化 P0/P1）；放开 `agent.lead-orchestrate.v1` 子工作流白名单，跑通「并行开发 → 并行评审 → 限次定向返工 → 无冲突合流 → 回归验收」 |
| ② 低风险可逆任务分级自动放行 | 可审计策略表 + 一键熔断收紧；同类纯本地可逆任务连续达标后自动交付。**硬红线永不放行**：任何不可逆外部副作用强制人工审批 |
| ③ 全链路统一 Trace 钻取 | 按 `rootTaskId` / `decisionDigest` / `operationKey` 贯通「目标 → 任务树/worktree SHA/评审结论 → 路由与成本 → 外部回执 → 产物 SHA」，只读 API + SDK + UIG 钻取面板 |
| ④ 业务 Task-Agent Harness 子轨 | 启用 `012` 预留的 `business` 作用域与 `harness/business/`，复接 `auditCandidateDiff` 与 `evaluateStatisticalGate`，与 Coding / UIG 轨道物理隔离 |
| ⑤ 自举试跑与上线 | 真实自举试跑（Dogfooding）+ 多单并发与停机/回滚在途恢复压测 + v12 双通道不可变上线 |

不做的事（留 M4 / v13+）：多机分布式 Worker 集群、高可用 PostgreSQL、零停机跨版本迁移、开放式第三方插件生态、受控优化器自演进。

### 本轮已确认的边界决定

1. **M3 只做「可自动化的研发闭环」**：开发、评审、返工、合流、回归全自动；生产 `aap-release` 激活仍保留人工确认，M3 不放开这一格。
2. **①③④ 全部落在既有可变层内**：编码闭环写仓库源码，Trace 只读，业务子轨只在 `harness/business/`。TCB 清单（[policy.ts](../src/rsi/policy.ts) 的 `TCB_IMMUTABLE_PATHS`）继续禁止 RSI 自改，M3 的 TCB 内改动只能由人工计划工单落地。
3. **②不是放宽审批，而是给审批做减法**：只对「纯本地、可逆、无外部副作用」类任务跳过人工点击，其余一律不跳过。

## 二、关键设计

### 2.1 自主研发与交叉评审闭环（板块 ①）

**`agent.code-worktree.v1`**（新工作流，新增 `src/orchestration/code-worktree.ts`）

- 输入用 TypeBox 严格 schema（`additionalProperties: false`）：`projectId`、`title`、`goal`、`baseSha`（`^[a-f0-9]{40}$`）、`allowlist`（仓库相对路径或目录前缀，1–32 条）、`verify`（登记在册的验证配方 ID）、`budget`。`allowlist` 与 `verify` 均为必填，缺省直接 schema 拒绝。
- 执行：在仓库外的 `.local/worktrees/<taskId>/` 建 detached worktree，复用 [runner.ts](../src/rsi/runner.ts) 已验证的 `git worktree add --detach` 与 `-c core.hooksPath=… -c commit.gpgsign=false` 形态；随后复用 `createT3Executor`（[executor.ts](../src/rsi/executor.ts)）以 `claude-code` harness 承载。
- **前置放宽（必须显式记账）**：T3 适配器原先硬断言 `effort === 'high'` 且 argv 固定 `--option effort=high`，直接传 `medium` 会抛错。v12a/Wave 1.5 已把断言改为登记档位集合 `low` / `medium` / `high` / `xhigh` / `max` 并让 argv 取实际档位；集合外（含大小写变体与空串）在任何副作用之前直接拒绝。适配器未传时仍默认 `high` 以兼容历史回执；编码工作流 `agent.code-worktree.v1` 自身默认 `medium`，`high` 只给显式声明深度意图的子任务。`src/rsi/executor.ts` 在 TCB 清单内，此项只能由人工计划工单落地，RSI 自身不得自改。
- 白名单文件校验：改动集由 `git status --porcelain --untracked-files=all` 与 `git diff --name-only <baseSha>` 合并去重；每个路径必须命中工单 `allowlist`，且必须同时通过 `isTcbProtected`（复用 [policy.ts](../src/rsi/policy.ts)，不新建第二套路径判定）。任一不符即 fail-closed：不提交、不产出 SHA、不进入评审。
- 受控验证门禁：`verify` 只接受登记配方（`check` / `build` / `test` / `docs-check` / `harness-check` 及其组合），不接受任意 shell 字符串。配方全绿才允许提交；任一非零退出即失败并保留工作树现场供对账。
- 产出：`{ worktreePath, commitSha, changedFiles, verifyReceipts, artifactSha256 }`。`commitSha` 必须等于 `git rev-parse HEAD`，父提交必须等于 `baseSha`（单提交，不夹带历史）；否则判失败。

**`agent.code-review.v1`**（新工作流，新增 `src/orchestration/code-review.ts`）

- **只读**：输入 `diffText`、`changedFiles`、`baseSha`、`commitSha` 与评审重点；不写工作树、不提交、不改数据库任务状态。
- 确定性审计复用 `auditCandidateDiff`（[anti-hack.ts](../src/rsi/anti-hack.ts)）：TCB 一票否决、新增行禁止伪造回执、禁止硬编码题号/评测路径/敏感环境变量读取、Diff 体量上限。工单 `allowlist` 越界由评审模块自身判定并记为 P0——两套判定都通过才算通过。
- 输出结构化 JSON：`{ verdict: 'pass' | 'needs-fix', findings: [{ id, severity: 'P0' | 'P1', file, line?, summary, failureScenario }] }`。P0 阻断合流，P1 只记录；禁止用自由文本表达阻塞结论。
- 模型异构：评审角色与开发角色必须不同模型或不同执行入口，沿用 [policy.ts](../src/rsi/policy.ts) 的 `RoleModelPolicy` Mode B 同构要求；critic 角色无写权限。
- 评审失败只产出 findings，不自动改代码——修改一律回到 `agent.code-worktree.v1` 的新一轮工单。

**放开 `agent.lead-orchestrate.v1` 子工作流白名单**（[lead.ts](../src/orchestration/lead.ts)）

- `subtasks[].workflow` 从 `Type.Literal('local.jsonl-summary.v1')` 改为登记白名单联合：`local.jsonl-summary.v1`、`local.llm-brief.v1`、`agent.code-worktree.v1`、`agent.code-review.v1`。白名单外的 ID 由 schema 直接拒绝。
- `local.llm-brief.v1` 依赖 `AAP_LLM_BRIEF_ENABLED`；未启用时派单必须 fail-closed 报错，不静默回退到 `local.jsonl-summary.v1`。
- 编排阶段固定为：`decompose → develop（并行）→ review（并行）→ rework（≤2 轮，只指派给失败项所属工单）→ merge（限次）→ verify`。
- 合流：只在编排任务自己的合流工作树里按工单顺序逐提交合入；遇冲突立即停并落 `merge_conflict`，不自动解冲突、不 force push。合流后必须对合流后的 HEAD 重跑验证配方，回归不绿即整体失败。
- 预算与并发沿用既有上限：`MAX_ORCHESTRATED_SUBTASKS = 5`、`MAX_DELEGATION_DEPTH = 3`；返工轮次计入步骤预算，超预算显式失败而不是降档。

### 2.2 低风险可逆任务分级自动放行（板块 ②）

**只追加迁移 `013_auto_release_policies.sql`**（紧接 012，必须在 [migrate.ts](../src/postgres/migrate.ts) 的 `files` 数组登记，否则 `harness-check` 报错）

- `auto_release_policies`：`policy_id`、`workflow`、`scope_class`（`CHECK` 只允许 `local-reversible`）、`min_consecutive_pass`（≥3）、`window_size`、`enabled`、`budget_cap_minor`、`notes`、`created_at`、`updated_at`。
- `auto_release_decisions`：`task_id`、`version`、`policy_id`、`decision`（`auto` / `manual`）、`reason_code`、`evidence jsonb`、`created_at`；只追加，用触发器拒绝 `UPDATE` / `DELETE`。
- `auto_release_control`：单行 `freeze` 布尔，一键熔断。

**`src/postgres/auto-policy.ts`**：`classifyTask` 纯函数 + `evaluateAutoRelease`。锁域沿用既有分配（`92614009` 共享上下文、`92614010` 审批、`92614011` 共享资源锁），新模块独占 `92614012`。

**不可绕过的硬红线**（代码常量，数据库行无法覆盖，命中即 `manual` 且 `reason_code: 'hard-redline'`）：

1. 任何经 `ExternalActionAdapter`（[external-action.ts](../src/execution/external-action.ts)）的步骤；
2. 任何涉及支付/预算结算的 `ledger_*` 动作；
3. 任何 `aap-release` 激活或回滚（[aap-release.mjs](../scripts/aap-release.mjs)）；
4. 任何命中 `TCB_IMMUTABLE_PATHS` 的改动；
5. 任何对外发布、Webhook 投递或远端写。

其余判定口径：同 workflow、同 `scope_class` 的最近 `window_size` 次终验全部通过，且期间无回滚、无撤权、无未收敛的 `unknown`，才计为达标；未知 workflow、缺遥测、缺历史一律 `manual`（fail-closed）。自动放行只作用于「review → deliver」这一格迁移，不改动 [approvals.ts](../src/postgres/approvals.ts) 的审批契约；每次决策写入 `auto_release_decisions`，可被 ③ 的 Trace 钻取回读。

### 2.3 全链路统一 Trace 钻取（板块 ③）

新增 `src/postgres/trace-tree.ts`，只读投影，不新增表、不写任何状态：

- 以 `rootTaskId` 为根，沿既有 `task_dependencies` 与委派边展开（与 `GET /api/v1/tasks/:id/tree` 同源语义，但输出的是交付证据链而不是任务树本身）。
- 关联键回读：`rootTaskId` 与 `decisionDigest` 取自共享上下文中的 `routing_decision` 记录；`operationKey` 取自 `ledger_operations.idempotency_key`；产物 SHA 用 [artifacts.ts](../src/artifacts.ts) 的 `fileSha256` 对产物文件实算。
- 响应 `{ root, nodes, links, gaps }`。任一环缺失写进 `gaps`（`missing-routing-decision` / `missing-operation` / `artifact-missing`），**不编造空对象**，与现有 `GET /api/v1/tasks/:id/routing` 的 `ContextMissing` 语义保持一致。
- 节点数与深度设显式上限，超限报错而不是截断。

### 2.4 业务 Task-Agent Harness 子轨（板块 ④）

- 新增 `src/rsi/business-track.ts` 与 `harness/business/`（README + 题库与指标声明位置）。
- **无需新迁移**：`business` 已由 [012_rsi_scope_layers.sql](../migrations/012_rsi_scope_layers.sql) 写入 `rsi_candidates.scope_layer` 约束，[policy.ts](../src/rsi/policy.ts) 已把 `business → ['harness/business/']` 纳入可变层判定。
- 复用同一套门禁：`auditCandidateDiff`（传 `scopeLayer: 'business'`）与 `evaluateStatisticalGate`（[stats-gate.ts](../src/rsi/stats-gate.ts)）原样调用，不复制实现、不调参放宽。
- 独立题库与预算：`.local/rsi-bench/business-epoch-001/`（仓库外，沿用既有约定），独立 `rsi_epoch_budgets` 行（`epoch_id` 前缀 `business-`）与独立 `max_evals`。
- 物理隔离：business 轨道不得改动 `harness/repo-aap/`、`apps/uig/src/`、`.agents/skills/`（作用域判定已拒绝）；`harness-check` 增补一条结构守卫：`harness/business/` 内不得出现 `src/`、`packages/`、`apps/uig/` 的专属路径引用，与通用层去实体化同型。

### 2.5 自举试跑、并发恢复压测与双通道上线（板块 ⑤）

- **自举试跑（Dogfooding）**：取一个真实的小改动，走完整链路——`agent.lead-orchestrate.v1` 拆 2–3 个工作单 → `agent.code-worktree.v1` 并行开发 → `agent.code-review.v1` 并行评审 → 定向返工 ≤2 轮 → 无冲突合流 → 回归验收。产物：commit SHA、评审 JSON、返工轮次、耗时与成本，全部落回 ③ 的钻取视图可查。
- **并发与恢复压测**：≥3 个根任务同时推进（含审批暂停/恢复）、Worker 停机重启后在途工单收敛、`aap-release` 回滚期间在途任务不被误杀。指标：租约零丢失、零重复派发、`unknown` 全部收敛、锁无死锁。
- **v12 双通道不可变上线**：主发行 + UIG 独立发行各自打包、校验、激活、回滚，与 v11 同型（打包前强制 `HEAD === sha` 且工作树干净），线上 `GET /api/v1/health` 与 `GET /api/v1/version` 精确返回 v12 SHA。

## 三、并行波次与工单

沿用 M1 / M2 的**文件互斥**原则：白名单之外一律不改，跨白名单需求在该波次内提出、由收口波次统一处理。四路 Wave 1 超过单会话 3 个并行子代理的上限，实际按「3 路并行 + 1 路与最早完成者轮转」执行，不压缩工单边界。

### Wave 1（四路完全文件互斥）

| 工单 | 板块 | 允许改动/新建白名单 | 核心契约与独立验收 |
| --- | --- | --- | --- |
| `v12a-code-worktree` | ① | `src/orchestration/code-worktree.ts`、`src/rsi/executor.ts`、`tests/code-worktree.test.ts` | 隔离 worktree + 严格输入 schema + `allowlist` 与 `isTcbProtected` 双重判定 + 登记配方门禁 + 单提交 SHA；T3 适配器 `effort` 放宽为登记档位集合 `low` / `medium` / `high` / `xhigh` / `max`（默认 `high`，集合外拒绝）；越白名单改动 fail-closed 且不留提交；回归覆盖「越界文件拒绝」「验证失败不提交」「父提交不等于 baseSha 拒绝」 |
| `v12b-code-review` | ① | `src/orchestration/code-review.ts`、`tests/code-review.test.ts` | 只读评审，复用 `auditCandidateDiff` 四项硬规则 + allowlist 判定；输出严格 P0/P1 JSON；`needs-fix` 不自动改代码；回归覆盖「P0 阻断」「P1 不阻断」「自由文本不出结论」「只读：工作树与任务状态零变化」 |
| `v12c-auto-release-policy` | ② | `migrations/013_auto_release_policies.sql`、`src/postgres/migrate.ts`、`src/postgres/auto-policy.ts`、`tests/auto-policy.test.ts` | 只追加迁移并登记；策略表 + 决策审计表 + 单行熔断；五条硬红线为代码常量；隔离 PG 回归覆盖「全策略开启且未冻结时，外部副作用任务仍强制人工」「冻结后全量 manual」「缺历史 fail-closed」「决策表拒绝 UPDATE/DELETE」 |
| `v12d-trace-tree` | ③ | `src/postgres/trace-tree.ts`、`tests/trace-tree.test.ts` | 只读投影；`rootTaskId` / `decisionDigest` / `operationKey` / 产物 SHA 回读；缺失进 `gaps` 不编造；节点与深度上限显式报错；回归覆盖「链路完整」「三类 gap 如实标注」「只读无写入」 |

### Wave 2（三路，依赖 Wave 1 接口）

Wave 1 交付后，Wave 2 只按接口对接，不改 Wave 1 模块内部：

- `code-worktree.ts` → `{ commitSha, changedFiles, verifyReceipts }` 由其产物 JSON 提供，编排层只读不解释内部格式。
- `code-review.ts` → `{ verdict, findings }`，`verdict` 是编排层唯一的阻塞判据。
- `auto-policy.ts` → `evaluateAutoRelease(task, history, policy, control)` 返回 `{ decision: 'auto' | 'manual', reasonCode }`。
- `trace-tree.ts` → `traceTree(rootTaskId)` 返回 `{ root, nodes, links, gaps }`。

| 工单 | 板块 | 核心落点 | 核心契约与独立验收 |
| --- | --- | --- | --- |
| `v12e-orchestration-api` | ①+④ | `src/orchestration/lead.ts`、`src/server/http.ts`、`src/server/main.ts`、`packages/sdk/src/`、`src/rsi/business-track.ts`、`harness/business/`、`tests/orchestration-m3.test.ts` | 两段串行：先放开子工作流白名单并接入「并行开发 → 并行评审 → 限次返工 → 合流 → 回归」阶段机，再接业务子轨登记与 `harness-check` 结构守卫；新增 `GET /api/v1/tasks/:id/trace-tree`、`GET /api/v1/auto-release/policies`、`POST /api/v1/auto-release/freeze` 与 SDK 对应方法；端到端覆盖「一次真实开发闭环」与「合流冲突落 `merge_conflict`」 |
| `v12f-uig-trace-view` | ③ | `apps/uig/src/`、`tests/browser.e2e.ts` | 仅经 `@aap/sdk` 实现只读 Trace 钻取面板（目标 → 任务树/worktree SHA/评审结论 → 路由与成本 → 外部回执 → 产物 SHA，`gaps` 显式可见）；浏览器实测断言 `pageErrors` 为空并产出钻取耗时基线 |
| `v12g-concurrency-stress` | ⑤ | `tests/concurrency-m3.test.ts`、`tests/support/` | ≥3 根任务耦合并发（含审批暂停/恢复）、Worker 停机重启在途收敛、回滚期间在途不被误杀；断言租约零丢失、零重复派发、`unknown` 全收敛 |

### Wave 3（收口、真实自举试跑与上线）

1. 在 `package.json` 的 `test` 登记全部 v12 新测试文件；
2. 跑成一次真实自举试跑（板块 ⑤），留下 commit SHA、评审 JSON、返工轮次与成本回执；
3. 跑成多单并发与停机/回滚在途恢复压测，产出结构化回执；
4. 业务子轨完成一轮真实候选晋级（独立题库 + 四层门禁 + 跨家族盲审）；
5. 同步 `architecture.md`、`harness.md`、`operations.md`、`roadmap.md`、`history/releases.md`，跑 `build` / `test` / `browser-test` / `docs-check` / `harness-check`，经 `aap-release` 双通道不可变打包上线 **v12**。

## 四、M3 验收门禁（Definition of Done）

1. **编码闭环可自动跑通**：`agent.lead-orchestrate.v1` 能编排「并行开发 → 并行评审 → 返工 ≤2 → 合流 → 回归」，且返工只落在失败项所属工单。
2. **白名单真实生效**：越 `allowlist` 或命中 TCB 的改动一律拒绝，不产生提交；验证配方失败不提交。
3. **评审结论结构化且只读**：P0 阻断合流，P1 只记录；评审前后工作树与任务状态零变化。
4. **自动放行只做减法**：外部权威写、支付、对外发布、`aap-release` 激活、TCB 改动五类任务在全部策略开启且未冻结时仍强制人工审批；熔断后全量回到人工。
5. **Trace 钻取不断链且不编造**：`rootTaskId` / `decisionDigest` / `operationKey` / 产物 SHA 可逐环回读，缺失环如实进 `gaps`。
6. **业务子轨物理隔离**：`business` 候选只在 `harness/business/` 内，四层门禁与反作弊与 Coding / UIG 轨道同标准，题库与预算独立。
7. **自举试跑留证**：一次真实改动的 commit SHA、评审 JSON、返工轮次与成本可复核。
8. **并发与恢复无隐患**：多单并发、停机重启与回滚在途场景下租约零丢失、零重复派发、无死锁。
9. **工程门禁全绿**：`docs-check`、`harness-check`（迁移 13 份）、全量回归与隔离 `browser-test` 全通过。
10. **不可变上线核对**：主发行与 UIG 独立发行双通道可打包、校验、激活、回滚；线上 `GET /api/v1/health` 与 `GET /api/v1/version` 精确返回已校验的 v12 SHA。

## 五、M4（v13+）自举运行边界

M3 之后，AAP 成为自己的研发执行方。边界如下：

- **全自动**：任务拆解落地后的开发、交叉评审、定向返工、无冲突合流与回归验收由 AAP 自己完成，产出 commit SHA 与评审回执；外部总控只做高层拆解、全局统筹与异常 Backup。
- **保留人工确认**：生产 `aap-release` 激活、任何不可逆外部副作用（外部权威写、支付、对外发布）、TCB 清单改动。这三类在 ② 的硬红线中被永久豁免，M4 也不放开。
- **异常升级**：合流冲突、返工超限、评审 P0 无法收敛、压测指标越界，一律停在 `merge_conflict` / `needs-fix` 终态并升级给人，不自动重试掩盖。
- **留待终态的仍是**：多机分布式 Worker、高可用 PostgreSQL、零停机跨版本迁移、开放插件生态、受控优化器自身演进。
