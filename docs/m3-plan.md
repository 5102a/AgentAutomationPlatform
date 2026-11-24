# AAP M3（v12）自举前置与目标中态总验收详细设计

[目标中态规划（M1–M3）](midstate-plan.md) · [M2（v11）详细设计](m2-plan.md) · [当前路线](roadmap.md) · [现行架构](architecture.md) · [工程 Harness](harness.md) · [操作手册](operations.md)

<!-- docs:archived-design -->

> **状态：已归档设计记录（仅作历史对照，不代表当前代码）。** 本页记录的是当时的设计与验收事实（本页是 M3（v12）的落地设计、实际落地对照与验收门禁记录。）；其中前端工作台 UIG、多版本并行开发与隔离预览、集成合流与 TAP 判据、分级自动放行、领域插件注册中心、并发档位与 Best-of-N 锦标赛已随 `975bc96` 移除，仓库内不再有对应代码。当前能力见[现行架构](architecture.md)与[Harness 的归档口径](harness.md#十七已移除子系统与归档口径)。本页正文中的仓库路径保留当时的形态，`check-docs` 按本声明跳过正文路径校验；链接与锚点仍然全部校验。


本文是 [M3（v12）](midstate-plan.md) 的落地设计与文件互斥工单表。M2（v11）已交付的动态组队路由、精准重跑、写序仲裁锁、真实外部权威写入、UIG 独立发版通道与纪元轮换以源码为准：[router.ts](../src/orchestration/router.ts)、[rerun.ts](../src/postgres/rerun.ts)、[authority-adapters.ts](../src/execution/authority-adapters.ts)、[aap-release.mjs](../scripts/aap-release.mjs)。

> **阅读顺序**：第一、二节保留 M3 立项时的原始设计（含当时的字段与路由命名），第三至五节保留工单与验收门禁。**凡与源码冲突，一律以[第六节「实际落地对照」](#六实际落地对照v12-wave-1--2-收口后核对)为准**——那里逐条列出设计稿与实际代码的差异、证据文件与当前未落地项。本节所述状态截至提交 `292fc51`（分支 `t3/m3-v12-docs-sync` 的基线）；v12 合流与收口（8 个文件互斥提交 cherry-pick 加上 Dogfood 接线修复）后的最终状态以第六节与 `main` HEAD 为准。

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

**`agent.code-worktree.v1`**（新工作流，原设计新增 `src/orchestration/code-worktree.ts`；实际落地把编码与评审合并进同一模块 [code-workflow.ts](../src/orchestration/code-workflow.ts)，不存在 `code-worktree.ts` / `code-review.ts`，见[第六节](#六实际落地对照v12-wave-1--2-收口后核对)）

- 输入用 TypeBox 严格 schema（`additionalProperties: false`）：`projectId`、`title`、`goal`、`baseSha`（`^[a-f0-9]{40}$`）、`allowlist`（仓库相对路径或目录前缀，1–32 条）、`verify`（登记在册的验证配方 ID）、`budget`。`allowlist` 与 `verify` 均为必填，缺省直接 schema 拒绝。
  - **实际落地（以此为准）**：真实字段为 `projectId`、`worktreeLabel`、`baseRef?`（默认 `HEAD`）、`prompt`、`allowedPaths`（1–50 条）、`verifyChecks?`（`VERIFY_CHECKS` 子集）、`harness?`、`model?`、`effort?`、`cleanupOnVerify?`；没有 `title`、`goal`、`baseSha` 输入项与 `budget`，基线提交由 `baseRef` 在 prepare 阶段解析为 40 位 SHA。
- 执行：在仓库外的 `.local/worktrees/<taskId>/` 建 detached worktree，复用 [runner.ts](../src/rsi/runner.ts) 已验证的 `git worktree add --detach` 与 `-c core.hooksPath=… -c commit.gpgsign=false` 形态；随后复用 `createT3Executor`（[executor.ts](../src/rsi/executor.ts)）以 `claude-code` harness 承载。
  - **实际落地**：工作树落在 `artifactDir` 同级的 `.code-worktrees/`（可用 `worktreeRoot` 覆盖），目录名 `<worktreeLabel>-<taskId 前 8 位>`、分支 `aap/code/<worktreeLabel>-<baseSha 前 12 位>`。执行入口是**可注入**的：模块自带默认的 `createHarnessCodeExecutor` / `createHarnessReviewExecutor`（[code-workflow.ts](../src/orchestration/code-workflow.ts)，经 `runHiddenCommand` + `buildSanitizedHarnessEnv` 调本地 harness），而[服务装配](../src/server/main.ts) 的 `createCodeExecutors` 会**覆盖**两者——编码侧仍用 `createT3Executor`（`AAP_RSI_T3_EXE` / `_CLI` / `_PROVIDER`）启动 `code-worktree:<branch>` 会话并轮询 `inspect` 到终态，评审侧把 diff 落到仓库外临时目录后以 `--permission-mode plan` 只读调 `claude`，再用 `assertCodeReviewOutcome` 严格校验结论。
- **前置放宽（必须显式记账）**：T3 适配器原先硬断言 `effort === 'high'` 且 argv 固定 `--option effort=high`，直接传 `medium` 会抛错。v12a/Wave 1.5 已把断言改为登记档位集合 `low` / `medium` / `high` / `xhigh` / `max` 并让 argv 取实际档位；集合外（含大小写变体与空串）在任何副作用之前直接拒绝。适配器未传时仍默认 `high` 以兼容历史回执；编码工作流 `agent.code-worktree.v1` 自身默认 `medium`，`high` 只给显式声明深度意图的子任务。`src/rsi/executor.ts` 在 TCB 清单内，此项只能由人工计划工单落地，RSI 自身不得自改。
  - **实际落地**：[executor.ts](../src/rsi/executor.ts) 的 `T3_EFFORT_TIERS` 为 `['low', 'medium', 'high', 'xhigh', 'max']`，`DEFAULT_T3_EFFORT` 仍是 `'high'`；[code-workflow.ts](../src/orchestration/code-workflow.ts) 的 `DEFAULT_CODE_EFFORT = 'medium'`，两者是各自独立的默认值。
- 白名单文件校验：改动集由 `git status --porcelain --untracked-files=all` 与 `git diff --name-only <baseSha>` 合并去重；每个路径必须命中工单 `allowlist`，且必须同时通过 `isTcbProtected`（复用 [policy.ts](../src/rsi/policy.ts)，不新建第二套路径判定）。任一不符即 fail-closed：不提交、不产出 SHA、不进入评审。
  - **实际落地**：字段名为 `allowedPaths`；越界或命中 `TCB_IMMUTABLE_PATHS` 即在 verify 前失败。验收失败一律清理隔离工作树现场（`cleanupOnVerifyFailure`），成功时才由 `cleanupOnVerify` 决定保留或清理。
- 受控验证门禁：`verify` 只接受登记配方（`check` / `build` / `test` / `docs-check` / `harness-check` 及其组合），不接受任意 shell 字符串。配方全绿才允许提交；任一非零退出即失败并保留工作树现场供对账。
  - **实际落地**：登记配方为 `VERIFY_CHECKS = ['check', 'docs-check', 'harness-check', 'build']`，**不含 `test`**；`verifyCheckCommand` 对未知配方直接抛错，argv 由固定程序路径拼装，绝不透传任意 shell 字符串。
  - **注意**：`verifyChecks` 在 schema 里是**可选**项，缺省解析为空数组，即「不跑任何验证配方」也能通过派单校验——配方门禁只在显式给出时才生效。要保证「配方全绿才允许提交」，必须显式传 `verifyChecks`；`effort` 也只校验非空，档位合法性在 [executor.ts](../src/rsi/executor.ts) 的 `resolveT3Effort` 于执行期判定。
- 产出：`{ worktreePath, commitSha, changedFiles, verifyReceipts, artifactSha256 }`。`commitSha` 必须等于 `git rev-parse HEAD`，父提交必须等于 `baseSha`（单提交，不夹带历史）；否则判失败。
  - **实际落地**：交付回执字段为 `schema` / `projectId` / `baseSha` / `commitSha` / `branch` / `worktreePath` / `changedFiles` / `checksPassed` / `verifiedAt`，另附产物 `artifactId` / `sha256` / `bytes` / `worktreeRemoved`；没有 `verifyReceipts` 与 `artifactSha256`。`commitSha` 取自 `git rev-parse HEAD`，**基线约束实际是「后继关系」而不是「父提交必须等于 baseSha」**：要求 `HEAD !== baseSha`、`merge-base --is-ancestor baseSha HEAD` 成立、隔离工作区干净，并且改动数在 1..`MAX_CHANGED_FILES`(2000) 之间；因此一次执行提交多个提交是允许的，只要它们都从冻结基线派生。

**`agent.code-review.v1`**（新工作流，原设计新增 `src/orchestration/code-review.ts`；实际与编码同处 [code-workflow.ts](../src/orchestration/code-workflow.ts)）

- **只读**：输入 `diffText`、`changedFiles`、`baseSha`、`commitSha` 与评审重点；不写工作树、不提交、不改数据库任务状态。
  - **实际落地**：输入为 `projectId`、`targetCommitSha`、`baseSha`、`allowedPaths`、`checklist?`；diff 由模块按 `baseSha..targetCommitSha` 自行计算，不接收外部 `diffText`。工作流步骤为 `prepare → review → verify`，其中 `review` 用 `--permission-mode plan` 只读 argv 调评审器。
- 确定性审计复用 `auditCandidateDiff`（[anti-hack.ts](../src/rsi/anti-hack.ts)）：TCB 一票否决、新增行禁止伪造回执、禁止硬编码题号/评测路径/敏感环境变量读取、Diff 体量上限。工单 `allowlist` 越界由评审模块自身判定并记为 P0——两套判定都通过才算通过。
  - **实际落地（重要差异）**：`code-workflow.ts` **不调用** `auditCandidateDiff`；它复用 [policy.ts](../src/rsi/policy.ts) 的 `TCB_IMMUTABLE_PATHS` 与 `isTcbProtected` 对改动路径做 TCB/越界判定，并以 `allowedPaths` 为准。`auditCandidateDiff` 的四项硬规则只作用于 RSI 候选补丁（业务子轨见 2.4）。两处判定不合并，各自在自己的通道内 fail-closed。
- 输出结构化 JSON：`{ verdict: 'pass' | 'needs-fix', findings: [{ id, severity: 'P0' | 'P1', file, line?, summary, failureScenario }] }`。P0 阻断合流，P1 只记录；禁止用自由文本表达阻塞结论。
  - **实际落地**：结论 schema 为 `code-review-v1`：`{ schema, targetCommitSha, baseSha, readyToMerge, p0Findings: [{file, reason}], p1Findings: [{file, reason}], summary }`；没有 `verdict`、`findings`、`severity`、`line`、`failureScenario`。阻塞判据是 `readyToMerge === false` 或 `p0Findings.length > 0`，`assertCodeReviewOutcome` 把区间绑定（`targetCommitSha` / `baseSha` 必须与请求一致）与「有 P0 必须 `readyToMerge: false`」查死。落库到共享上下文 `code_review_delivery` 的记录形如 `{ schema, projectId, baseSha, targetCommitSha, readyToMerge, p0Count, p1Count, findings: { p0, p1 }, changedFiles, summary, reviewOutcomeSha256, verifiedAt }`。
- 模型异构：评审角色与开发角色必须不同模型或不同执行入口，沿用 [policy.ts](../src/rsi/policy.ts) 的 `RoleModelPolicy` Mode B 同构要求；critic 角色无写权限。
  - **实际落地（差异）**：编码与评审共用同一 `deepseek-v4.1-flash` 与 `claude-code` harness（`assertHarness` 只允许该模型），隔离靠**执行入口**：编码可写隔离工作树，评审以 `--permission-mode plan` 只读。这是「不同执行入口」，不是不同模型；文档不再声称评审角色是异构模型。
- 评审失败只产出 findings，不自动改代码——修改一律回到 `agent.code-worktree.v1` 的新一轮工单。

**放开 `agent.lead-orchestrate.v1` 子工作流白名单**（[lead.ts](../src/orchestration/lead.ts)）

- `subtasks[].workflow` 从 `Type.Literal('local.jsonl-summary.v1')` 改为登记白名单联合：`local.jsonl-summary.v1`、`local.llm-brief.v1`、`agent.code-worktree.v1`、`agent.code-review.v1`。白名单外的 ID 由 schema 直接拒绝。
  - **实际落地**：[lead.ts](../src/orchestration/lead.ts) 的 `LEAD_SUBTASK_WORKFLOWS` 正是这四项，schema 用 `Type.Union(LEAD_SUBTASK_WORKFLOWS.map(Type.Literal))`；每个 ID 有独立严格校验器（`acceptsLeadSubtaskInput`）与计划工厂（`leadSubtaskWorkflowPlan`）。
- `local.llm-brief.v1` 依赖 `AAP_LLM_BRIEF_ENABLED`；未启用时派单必须 fail-closed 报错，不静默回退到 `local.jsonl-summary.v1`。
  - **实际落地（边界已对齐）**：`AAP_LLM_BRIEF_ENABLED` 一处解析（[main.ts](../src/server/main.ts) 的 `llmBriefEnabled`），同时控制 **Worker 侧能力注册**与 **API 的工作流发现/派单注册**：`createApi` 只在 `enableLlmBrief: true` 时注册 `local.llm-brief.v1`，开关关闭时派单在边界直接 400，不会再出现「派单成功、任务永远 queued」。这与 `AAP_CODE_WORKFLOW_ENABLED` / `enableCodeWorkflows` 同一理由，两者应视为一组配置一起开启或一起关闭（见[操作手册](operations.md#m3-受控编码与-trace-钻取运维)）。
- 编排阶段固定为：`decompose → develop（并行）→ review（并行）→ rework（≤2 轮，只指派给失败项所属工单）→ merge（限次）→ verify`。
  - **实际落地（重要差异）**：编排工作流固定三步 `decompose → delegate → verify`（capability `agent.lead-orchestrate.decompose` / `.delegate` / `.verify`）。「并行开发 → 并行评审」由 `delegate` 按子任务 DAG 并行委派实现，开发与评审是**两个独立子任务工作流**（`agent.code-worktree.v1` 与 `agent.code-review.v1`），不是编排层内的新阶段；返工靠「复用既有委派」重派失败项，上限 `MAX_SELF_HOSTING_FIX_ROUNDS = 2`，且 `selfHosting.maxFixRounds` 仅作回执声明，**返工仍由调用方按失败项重新派单**；合流不发生在编排工作流内。
- 合流：只在编排任务自己的合流工作树里按工单顺序逐提交合入；遇冲突立即停并落 `merge_conflict`，不自动解冲突、不 force push。合流后必须对合流后的 HEAD 重跑验证配方，回归不绿即整体失败。
  - **实际落地（重要差异）**：合流是独立导出的 `mergeVerifiedCommits`（[code-workflow.ts](../src/orchestration/code-workflow.ts)），按给定顺序 `cherry-pick`，前置要求工作区干净且 `HEAD === expectedBaseSha`；任一步冲突即 `cherry-pick --abort` + `reset --hard expectedBaseSha` + `clean -fd`，再抛 `CodeMergeConflictError`（**不是** `merge_conflict` 字符串状态），绝不留下半截脏树。编排 `verify` 只汇总「按拓扑序可合流的 `commitShas`」并写 `lead_self_hosting_summary`，`selfHosting.mergeTargetRepo` 仅做声明与一致性核对；合流与合流后重跑验证由调用方在核验通过后执行。
- 预算与并发沿用既有上限：`MAX_ORCHESTRATED_SUBTASKS = 5`、`MAX_DELEGATION_DEPTH = 3`；返工轮次计入步骤预算，超预算显式失败而不是降档。
  - **实际落地**：常量逐字如此（`DEFAULT_MAX_DELEGATION_DEPTH = 2`、`MAX_SELF_HOSTING_FIX_ROUNDS = 2`）；路由预算 `budget.maxCostMinor` / `maxSteps` / `maxDepth` 在 `decompose` 阶段一次定死，超限抛 `RoutingBudgetError`。

### 2.2 低风险可逆任务分级自动放行（板块 ②）

**只追加迁移 `013_auto_release_policies.sql`**（紧接 012，必须在 [migrate.ts](../src/postgres/migrate.ts) 的 `files` 数组登记，否则 `harness-check` 报错）

- `auto_release_policies`：`policy_id`、`workflow`、`scope_class`（`CHECK` 只允许 `local-reversible`）、`min_consecutive_pass`（≥3）、`window_size`、`enabled`、`budget_cap_minor`、`notes`、`created_at`、`updated_at`。
- `auto_release_decisions`：`task_id`、`version`、`policy_id`、`decision`（`auto` / `manual`）、`reason_code`、`evidence jsonb`、`created_at`；只追加，用触发器拒绝 `UPDATE` / `DELETE`。
- `auto_release_control`：单行 `freeze` 布尔，一键熔断。

**实际落地（以迁移 [013_auto_release_policies.sql](../migrations/013_auto_release_policies.sql) 与服务源码为准，上表为原设计口径）**：

- 真实只有三张表：`auto_release_policies`、`auto_release_control`、`auto_release_audit`。**没有** `auto_release_decisions`，也**没有** `scope_class` / `policy_id` / `window_size` / `budget_cap_minor` / `notes` 列。
- `auto_release_policies` 列：`workflow`（主键，1–200 字符）、`enabled`（默认 `false`）、`min_consecutive_passes`（1–100）、`max_cost_minor`（0–2147483647）、`require_clean_verification`（默认 `true`）、`emergency_freeze`（默认 `false`）、`updated_by`、`created_at`、`updated_at`。
- `auto_release_control` 列：`id smallint PRIMARY KEY DEFAULT 1 CHECK (id = 1)`（恒为 1 的单行）、`global_freeze`、`freeze_reason`、`updated_by`、`updated_at`；迁移插入初值 `(1, false, 'migration:013')`。
- `auto_release_audit` 列：`id`、`task_id`、`task_version`（≥1）、`workflow`、`decision`（`CHECK` 只允许 `'auto_approved'` / `'manual_required'` / `'blocked_irreversible'` / `'blocked_frozen'`）、`reason`（自由文本，1–2000 字符）、`consecutive_passes`、`estimated_cost_minor`、`created_at`；索引 `idx_auto_release_audit_task`；触发器 `auto_release_audit_append_only`（`BEFORE UPDATE OR DELETE`）与 `auto_release_audit_append_only_truncate`（`BEFORE TRUNCATE`）都以 `RAISE EXCEPTION` 拒绝。
- **没有 `reason_code` 字段**：判定理由是 `reason` 自由文本；「硬红线」由代码常量 `isIrreversibleSideEffect` 判定，落库表现为 `decision = 'blocked_irreversible'`。

**`src/postgres/auto-policy.ts`**：`classifyTask` 纯函数 + `evaluateAutoRelease`。锁域沿用既有分配（`92614009` 共享上下文、`92614010` 审批、`92614011` 共享资源锁），新模块独占 `92614012`。

- **实际落地**：没有 `classifyTask`；导出 `PgAutoPolicy` 类的 `upsertPolicy` / `getPolicy` / `listPolicies` / `readControl` / `freezeAll` / `unfreezeAll` / `listAudit` / `evaluateAutoRelease` / `autoReleaseAtomically`，以及纯函数 `isIrreversibleSideEffect`。判定绑定 `taskId` + `taskVersion` + `workflow`，不由「任务分类」推导。
- **锁键**：`AUTO_POLICY_LOCK = 92614012`、`AUTO_POLICY_LOCK_KEY = 1`，**只用一个双参键 `(92614012, 1)`**。单参 `bigint` 锁与双参 `(int, int)` 锁属于不同键空间，混用不会报错、只会让熔断与策略写入互不阻塞；HTTP 层保留同名常量并在模块加载时与仓储逐值比较，写岔立即抛错。
- **同连接同事务**：`autoReleaseAtomically` 在一条 `PoolClient` 上完成「`pg_advisory_xact_lock(92614012, 1)` → 评估 → 审计 → accept → `COMMIT`」。`PgTasks.decide` 支持传入外部连接（`outer`），不再 BEGIN / COMMIT，事务归属交给持有者；这也消除了「先占一条连接持会话锁、再借第二条连接请求同一把事务锁」在小连接池下的自死锁。
- **判定顺序（fail-closed）**：硬红线（调用方自报 + 数据库委派子树核查）→ 未启用 → 熔断 → 验收未通过 → 超预算 → 连续达标不足 → 放行；每次判定（含拒绝）都写一条只追加审计。

**不可绕过的硬红线**（代码常量，数据库行无法覆盖，命中即 `manual` 且 `reason_code: 'hard-redline'`）：

1. 任何经 `ExternalActionAdapter`（[external-action.ts](../src/execution/external-action.ts)）的步骤；
2. 任何涉及支付/预算结算的 `ledger_*` 动作；
3. 任何 `aap-release` 激活或回滚（[aap-release.mjs](../scripts/aap-release.mjs)）；
4. 任何命中 `TCB_IMMUTABLE_PATHS` 的改动；
5. 任何对外发布、Webhook 投递或远端写。

**实际落地**：前缀词表为 `IRREVERSIBLE_PREFIXES = ['git.push', 'webhook.', 'acp.publish', 'acp.pay', 'acp.confirm', 'release.activate', 'external.']` 再并入 `IRREVERSIBLE_PREFIX_ADDITIONS = ['acp.settle', 'git.tag']` 与 ACP / Git 权威适配器的默认动作族；审批类型 `IRREVERSIBLE_APPROVAL_KINDS = ['external_action', 'release_activate']` 命中即豁免。`acp.settle.payment` 与 `git.tag` 正是 v12 Wave 1.5 补进词表的两条真实生产动作（旧词表只有 `acp.pay` / `git.push`，漏判即等于放行付款与打标签）。

其余判定口径：同 workflow、同 `scope_class` 的最近 `window_size` 次终验全部通过，且期间无回滚、无撤权、无未收敛的 `unknown`，才计为达标；未知 workflow、缺遥测、缺历史一律 `manual`（fail-closed）。自动放行只作用于「review → deliver」这一格迁移，不改动 [approvals.ts](../src/postgres/approvals.ts) 的审批契约；每次决策写入 `auto_release_decisions`，可被 ③ 的 Trace 钻取回读。

- **实际落地**：达标口径由 `consecutiveDelivered` 计算——取同一 `workflow` 下**排除本任务**、按 `updated_at` 倒序的最近至多 `HISTORY_SCAN_LIMIT = 200` 条终态任务（`delivered` / `rejected` / `failed` / `cancelled`），从头连续数 `delivered`，遇到任一非 `delivered` 立即中断；排队、执行中、待验收等非终态任务既不计数也不中断。阈值来自策略行的 `min_consecutive_passes`（1–100），**没有**独立的 `window_size`。成本预估取 `routing_decision` 载荷里的成本（[http.ts](../src/server/http.ts) 的 `estimateCostMinor`），缺遥测即 0 并按预算门判定。自动放行的入口是 `POST /api/v1/tasks/:id/auto-release`，只对 `status === 'review'` 生效，且沿用人工验收入口同一套产物 SHA 完整性门禁——放行跳过的只有点击，不是证据。对外可见的 `consecutivePasses` 是**历史连续达标数，不含本次判定**（查询显式排除本任务）；阈值比较是 `consecutivePasses < minConsecutivePasses` 即保持人工，因此策略设 `minConsecutivePasses: 3` 意味着此前已有 3 次连续交付才放行本次。决策回读走 `GET /api/v1/auto-policies/audit`，不依赖 ③ 的 Trace 钻取（Trace 钻取另行读取任务、账本与审批）。

### 2.3 全链路统一 Trace 钻取（板块 ③）

新增 `src/postgres/trace-tree.ts`，只读投影，不新增表、不写任何状态：

- 以 `rootTaskId` 为根，沿既有 `task_dependencies` 与委派边展开（与 `GET /api/v1/tasks/:id/tree` 同源语义，但输出的是交付证据链而不是任务树本身）。
- 关联键回读：`rootTaskId` 与 `decisionDigest` 取自共享上下文中的 `routing_decision` 记录；`operationKey` 取自 `ledger_operations.idempotency_key`；产物 SHA 用 [artifacts.ts](../src/artifacts.ts) 的 `fileSha256` 对产物文件实算。
- 响应 `{ root, nodes, links, gaps }`。任一环缺失写进 `gaps`（`missing-routing-decision` / `missing-operation` / `artifact-missing`），**不编造空对象**，与现有 `GET /api/v1/tasks/:id/routing` 的 `ContextMissing` 语义保持一致。
- 节点数与深度设显式上限，超限报错而不是截断。

**实际落地（以 [trace-tree.ts](../src/postgres/trace-tree.ts) 与 [http.ts](../src/server/http.ts) 为准）**：

- 入口是 [`PgTraceTree.readTraceTree(rootTaskId, { maxDepth?, maxNodes? })`](../src/postgres/trace-tree.ts)，整次读取运行在 `BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY` 事务里，只发 `SELECT`。
- 响应顶层字段为 `{ rootTaskId, nodes, externalReceipts, costSummary, truncated, gaps }`——**没有** `root` 与 `links`；边关系体现在每个节点的 `parentTaskId` / `depth` 上。
- 节点字段：`taskId`、`parentTaskId`、`depth`、`title`、`workflow`、`status`、`version`、`goal`、`delivery{artifactId, sha256, summary}`、`stepCount`、`eventCount`、`createdAt`、`updatedAt`、`routing`（`profile` / `rule` / `decisionDigest` / `totalCostMinor` / `totalSteps`）、`codeArtifacts{commitSha, branch, reviewReadyToMerge, p0Count}`、`approvals[]`、`operationKeys[]`；外部回执汇总在顶层 `externalReceipts[]`（`status` 取 `reserved` / `dispatching` / `unknown` / `succeeded` / `released`）。
- **gap 类型全集（8 个，全部下划线命名）**：`depth_truncated`、`nodes_truncated`、`contexts_truncated`、`events_truncated`、`operation_keys_truncated`、`unattributed_context`、`invalid_routing_payload`、`missing_ledger_operation`。前五项是截断类，任一出现即把 `truncated` 置为 `true`；其余三项只进 `gaps`。设计稿里的 `missing-routing-decision` / `missing-operation` / `artifact-missing` 三个连字符名称**未采用**。
- **上限语义是「两段式」**：调用方传入的 `maxDepth` / `maxNodes` 超硬顶时**抛错拒绝**（深度硬顶 `MAX_TRACE_DEPTH = 16` 与节点硬顶 `MAX_TRACE_NODES = 200`，默认 `8` / `200`）；树本身撞到这两个上限时**截断并记 `*_truncated` 缺口**，绝不静默截断。HTTP 边界直接复用这两个导出常量（`TRACE_MAX_DEPTH_LIMIT = MAX_TRACE_DEPTH`、`TRACE_MAX_NODE_LIMIT = MAX_TRACE_NODES`），超限在边界返回 **400**，不再落到仓储映射成 500；实际可用区间就是 1..16 / 1..200。另有 `MAX_EVENTS_PER_NODE = 200`、`MAX_CONTEXT_ROWS = 2000`、`MAX_OPERATION_KEYS_PER_NODE = 50`、`KEY_DEPTH_LIMIT = 8` 四个内部上限。评审结论按 `targetCommitSha` 从同项目内真实 `agent.code-review.v1` 任务写入的 `code_review_delivery` 跨上下文回填到编码节点的 `reviewReadyToMerge` / `p0Count`，并做身份核验。
- 任务不存在或非 UUID 由仓储抛 `TaskMissing` → HTTP 404；未注入仓储时 `GET /api/v1/tasks/:id/trace-tree` 返回 503，不返回空树。

### 2.4 业务 Task-Agent Harness 子轨（板块 ④）

- 新增 `src/rsi/business-track.ts` 与 `harness/business/`（README + 题库与指标声明位置）。
- **无需新迁移**：`business` 已由 [012_rsi_scope_layers.sql](../migrations/012_rsi_scope_layers.sql) 写入 `rsi_candidates.scope_layer` 约束，[policy.ts](../src/rsi/policy.ts) 已把 `business → ['harness/business/']` 纳入可变层判定。
- 复用同一套门禁：`auditCandidateDiff`（传 `scopeLayer: 'business'`）与 `evaluateStatisticalGate`（[stats-gate.ts](../src/rsi/stats-gate.ts)）原样调用，不复制实现、不调参放宽。
- 独立题库与预算：`.local/rsi-bench/business-epoch-001/`（仓库外，沿用既有约定），独立 `rsi_epoch_budgets` 行（`epoch_id` 前缀 `business-`）与独立 `max_evals`。
- 物理隔离：business 轨道不得改动 `harness/repo-aap/`、`apps/uig/src/`、`.agents/skills/`（作用域判定已拒绝）；`harness-check` 增补一条结构守卫：`harness/business/` 内不得出现 `src/`、`packages/`、`apps/uig/` 的专属路径引用，与通用层去实体化同型。

**实际落地（以 [business-track.ts](../src/rsi/business-track.ts) 与 [harness/business/](../harness/business/README.md) 为准）**：

- 模块导出：常量 `BUSINESS_SCOPE_LAYER = 'business'`、`BUSINESS_BRIEF_POLICY_SCHEMA = 'business-brief-policy-v1'`、`DEFAULT_BUSINESS_BRIEF_POLICY_PATH = 'harness/business/policies/default-brief-policy.json'`、`MAX_BUSINESS_POLICY_BYTES = 64 * 1024`（另有 `MIN_/MAX_MAX_BULLET_COUNT`、`MIN_/MAX_MAX_SUMMARY_CHARS` 值域常量）；函数 `parseBusinessBriefPolicy`、`loadBusinessBriefPolicy`、`auditBusinessCandidate`、`evaluateBusinessCandidateGate`、`isApprovedGateVerdict`；类型 `BusinessBriefPolicy`、`BusinessGateInput`、`BusinessGateDecision`。
- **门禁复用是「同函数 + 收紧」**：`auditBusinessCandidate` 直接把 `scopeLayer: BUSINESS_SCOPE_LAYER` 传给 `auditCandidateDiff`；`evaluateBusinessCandidateGate` 先调 `evaluateStatisticalGate`，再要求 `result.passed === true` **且** `verdict` 属于 `APPROVED_GATE_VERDICTS = ['pareto_quality_gain', 'pareto_cost_reduction', 'beat_1_5x_matched_compute']`——比 Coding 轨道更严，不调参放宽。
- 声明式策略零执行面：`harness/business/policies/default-brief-policy.json` 的 schema 只接受 `maxBulletCount`（1–20）、`maxSummaryChars`（1–8000）、`requireActionItems`、`redactSensitivePatterns` 五个字段；缺字段、多字段、重复 `schema`、非 JSON、超 64 KiB 一律 fail-closed。`loadBusinessBriefPolicy` 先做作用域校验再 `realpath` 复核，防符号链接逃逸。
- 静态守卫：`checkBusinessHarnessScope` 扫描 `harness/business/`，禁止前缀 `BUSINESS_FORBIDDEN = ['src/', 'packages/', 'apps/uig/', '.agents/skills/']`（四条，比设计稿多一条 `.agents/skills/`），跳过 `.gitkeep` 与二进制/不可读文件，摘要单独汇报业务层文件数。
- **当前接入状态（如实记录）**：`src/rsi/business-track.ts` 与 `harness/business/` 已落地并经回归覆盖（[rsi-business-track.test.ts](../tests/rsi-business-track.test.ts)），但**尚未接入 `src/server/main.ts` / `http.ts` 的装配**（无 `AAP_BUSINESS*` 环境变量，也无 HTTP 端点）。全景优化 Wave 1C 已把它收进 `TCB_IMMUTABLE_PATHS`：它决定业务子轨的准入与门禁复接，可被候选自改即等于放宽业务侧判据。题库 `.local/rsi-bench/business-epoch-001/` 与独立 `rsi_epoch_budgets` 行须在跑真实晋级前另行布置，尚未登记。

### 2.5 自举试跑、并发恢复压测与双通道上线（板块 ⑤）

- **自举试跑（Dogfooding）**：取一个真实的小改动，走完整链路——`agent.lead-orchestrate.v1` 拆 2–3 个工作单 → `agent.code-worktree.v1` 并行开发 → `agent.code-review.v1` 并行评审 → 定向返工 ≤2 轮 → 无冲突合流 → 回归验收。产物：commit SHA、评审 JSON、返工轮次、耗时与成本，全部落回 ③ 的钻取视图可查。
- **并发与恢复压测**：≥3 个根任务同时推进（含审批暂停/恢复）、Worker 停机重启后在途工单收敛、`aap-release` 回滚期间在途任务不被误杀。指标：租约零丢失、零重复派发、`unknown` 全部收敛、锁无死锁。
- **v12 双通道不可变上线**：主发行 + UIG 独立发行各自打包、校验、激活、回滚，与 v11 同型（打包前强制 `HEAD === sha` 且工作树干净），线上 `GET /api/v1/health` 与 `GET /api/v1/version` 精确返回 v12 SHA。

## 三、并行波次与工单

沿用 M1 / M2 的**文件互斥**原则：白名单之外一律不改，跨白名单需求在该波次内提出、由收口波次统一处理。四路 Wave 1 超过单会话 3 个并行子代理的上限，实际按「3 路并行 + 1 路与最早完成者轮转」执行，不压缩工单边界。

### Wave 1（四路完全文件互斥）

下表「工单」列的路径是**原设计白名单**，与最终落地的差异见每行末尾的「实际」。合流后的真实文件清单与逐项对照集中在[第六节](#六实际落地对照v12-wave-1--2-收口后核对)。

| 工单 | 板块 | 允许改动/新建白名单 | 核心契约与独立验收 |
| --- | --- | --- | --- |
| `v12a-code-worktree` | ① | `src/orchestration/code-worktree.ts`、`src/rsi/executor.ts`、`tests/code-worktree.test.ts` | 隔离 worktree + 严格输入 schema + `allowlist` 与 `isTcbProtected` 双重判定 + 登记配方门禁 + 单提交 SHA；T3 适配器 `effort` 放宽为登记档位集合 `low` / `medium` / `high` / `xhigh` / `max`（默认 `high`，集合外拒绝）；越白名单改动 fail-closed 且不留提交；回归覆盖「越界文件拒绝」「验证失败不提交」「父提交不等于 baseSha 拒绝」。**实际**：`src/orchestration/code-workflow.ts` 与 `tests/code-workflow.test.ts`（`code-worktree.ts` 未创建），评审任务一并并入该模块 |
| `v12b-code-review` | ① | `src/orchestration/code-review.ts`、`tests/code-review.test.ts` | 只读评审，复用 `auditCandidateDiff` 四项硬规则 + allowlist 判定；输出严格 P0/P1 JSON；`needs-fix` 不自动改代码；回归覆盖「P0 阻断」「P1 不阻断」「自由文本不出结论」「只读：工作树与任务状态零变化」。**实际**：并入 `code-workflow.ts` 与 `tests/code-workflow.test.ts`，**不调用** `auditCandidateDiff`，改为复用 `isTcbProtected` + `allowedPaths`；结论字段为 `readyToMerge` / `p0Findings` / `p1Findings` |
| `v12c-auto-release-policy` | ② | `migrations/013_auto_release_policies.sql`、`src/postgres/migrate.ts`、`src/postgres/auto-policy.ts`、`tests/auto-policy.test.ts` | 只追加迁移并登记；策略表 + 决策审计表 + 单行熔断；五条硬红线为代码常量；隔离 PG 回归覆盖「全策略开启且未冻结时，外部副作用任务仍强制人工」「冻结后全量 manual」「缺历史 fail-closed」「决策表拒绝 UPDATE/DELETE」。**实际**：路径一致，但审计表名为 `auto_release_audit`（**不是** `auto_release_decisions`），决策枚举为 `auto_approved` / `manual_required` / `blocked_irreversible` / `blocked_frozen` |
| `v12d-trace-tree` | ③ | `src/postgres/trace-tree.ts`、`tests/trace-tree.test.ts` | 只读投影；`rootTaskId` / `decisionDigest` / `operationKey` / 产物 SHA 回读；缺失进 `gaps` 不编造；节点与深度上限显式报错；回归覆盖「链路完整」「三类 gap 如实标注」「只读无写入」。**实际**：路径一致；上限是「入参超硬顶报错 + 树撞上限截断记 `*_truncated`」，gap 为 8 个下划线枚举 |

### Wave 2（三路，依赖 Wave 1 接口）

Wave 1 交付后，Wave 2 只按接口对接，不改 Wave 1 模块内部。下列四条是**原设计接口**，真实签名以[第六节](#六实际落地对照v12-wave-1--2-收口后核对)为准：

- `code-worktree.ts` → `{ commitSha, changedFiles, verifyReceipts }` 由其产物 JSON 提供，编排层只读不解释内部格式。
- `code-review.ts` → `{ verdict, findings }`，`verdict` 是编排层唯一的阻塞判据。
- `auto-policy.ts` → `evaluateAutoRelease(task, history, policy, control)` 返回 `{ decision: 'auto' | 'manual', reasonCode }`。
- `trace-tree.ts` → `traceTree(rootTaskId)` 返回 `{ root, nodes, links, gaps }`。

| 工单 | 板块 | 核心落点 | 核心契约与独立验收 |
| --- | --- | --- | --- |
| `v12e-orchestration-api` | ①+④ | `src/orchestration/lead.ts`、`src/server/http.ts`、`src/server/main.ts`、`packages/sdk/src/`、`src/rsi/business-track.ts`、`harness/business/`、`tests/orchestration-m3.test.ts` | 两段串行：先放开子工作流白名单并接入「并行开发 → 并行评审 → 限次返工 → 合流 → 回归」阶段机，再接业务子轨登记与 `harness-check` 结构守卫；新增 `GET /api/v1/tasks/:id/trace-tree`、`GET /api/v1/auto-release/policies`、`POST /api/v1/auto-release/freeze` 与 SDK 对应方法；端到端覆盖「一次真实开发闭环」与「合流冲突落 `merge_conflict`」。**实际**：拆成两次提交（`1fd2a7e` 编排 + `813cc6b` API/SDK）；自动放行端点真实路径为 `/api/v1/auto-policies`、`/api/v1/auto-policies/:workflow`、`/api/v1/auto-policies/freeze`、`/api/v1/auto-policies/unfreeze`、`/api/v1/auto-policies/audit`、`POST /api/v1/tasks/:id/auto-release`；回归文件为 `tests/self-hosting.test.ts` 与 `tests/m3-api-sdk.test.ts`（未创建 `orchestration-m3.test.ts`） |
| `v12f-uig-trace-view` | ③ | `apps/uig/src/`、`tests/browser.e2e.ts` | 仅经 `@aap/sdk` 实现只读 Trace 钻取面板（目标 → 任务树/worktree SHA/评审结论 → 路由与成本 → 外部回执 → 产物 SHA，`gaps` 显式可见）；浏览器实测断言 `pageErrors` 为空并产出钻取耗时基线。**实际**：**已落地**——`apps/uig/src/trace-drilldown.tsx`（只读 Trace 钻取）与 `apps/uig/src/auto-policy-panel.tsx`（自动放行控制面板：熔断/解冻 + 审计回读）、共享文案 `labels.ts`；`tests/browser.e2e.ts` 增量覆盖钻取与放行面板，产出 `traceDrilldown` / `autoPolicy` 指标。经跨家族 Mode B 盲审与真实浏览器实测 |
| `v12g-concurrency-stress` | ⑤ | `tests/concurrency-m3.test.ts`、`tests/support/` | ≥3 根任务耦合并发（含审批暂停/恢复）、Worker 停机重启在途收敛、回滚期间在途不被误杀；断言租约零丢失、零重复派发、`unknown` 全收敛。**实际**：文件为 `tests/midstate-stress.test.ts`（`concurrency-m3.test.ts` 未创建），四个压测用例覆盖并发 + 写序锁、审批休眠 → 重启 → 批量恢复、级联重跑与在途保护、停机收敛 + 全局熔断 |

### Wave 3（收口、真实自举试跑与上线）

1. 在 `package.json` 的 `test` 登记全部 v12 新测试文件；
2. 跑成一次真实自举试跑（板块 ⑤），留下 commit SHA、评审 JSON、返工轮次与成本回执；
3. 跑成多单并发与停机/回滚在途恢复压测，产出结构化回执；
4. 业务子轨完成一轮真实候选晋级（独立题库 + 四层门禁 + 跨家族盲审）；
5. 同步 `architecture.md`、`harness.md`、`operations.md`、`roadmap.md`、`history/releases.md`，跑 `build` / `test` / `browser-test` / `docs-check` / `harness-check`，经 `aap-release` 双通道不可变打包上线 **v12**。

**截至 `292fc51` 的实际进度**（第 5 项与第 2、3 项的回执已在 `ab18f132` 上线后补齐，见本节末「上线后回执」）：

- 第 1 项已完成：`package.json` 的 `test` 从 30 份扩到 **37 份**，新增 `code-workflow`、`auto-policy`、`trace-tree`、`rsi-business-track`、`self-hosting`、`m3-api-sdk`、`midstate-stress` 七个文件。
- 第 4 项已完成候选晋级：`business-epoch-001` 业务子轨候选（候选档策略 + checklist）已通过四层门禁与跨家族 Mode B 盲审，落入 `harness/business/`，`manifestSha256` 固定为可复现值；模块本身仍未接入服务装配。
- 第 2、3 项的**机制与回归**已就位（`tests/self-hosting.test.ts` 四条自举用例、`tests/midstate-stress.test.ts` 四个压测用例、`tests/rsi-business-track.test.ts` 门禁用例）；设置 `AAP_TEST_DATABASE_URL` 后这些用例全部实跑通过，真实自举试跑双轮 `dogfoodPassed: true`（回执见下方「上线后回执」）。
- 第 5 项已完成：本页与 `architecture.md` / `harness.md` / `operations.md` / `roadmap.md` / `README.md` 已按合流后状态同步（含 `v12f` UIG 面板、`lead.ts` 返工/合流/身份核验/图锁、`auto-policy.ts` 锁序与整域红线、`http.ts` Trace 上限 400、`main.ts` 执行器 env 注入）；`history/releases.md` 与 `docs/evidence/` 的 v12 行已填入真实线上 SHA `ab18f132`。

**上线后回执（2026-11-22）**：第 2、3 项的真实回执已补齐——全量回归 37 份 `311/311`（0 失败 0 跳过），其中 `self-hosting.test.ts` 的四条自举用例与 `midstate-stress.test.ts` 的压测用例在设置 `AAP_TEST_DATABASE_URL` 后全部实跑通过；真实自举试跑双轮 `dogfoodPassed: true`。v12 已双通道不可变上线：主发行 206 文件（`previousSha` 为 v11 `3878e0a4`）、UIG 独立通道 6 文件（`bundleSha256: 4e60f912…cb85f`, `sourceAnchored: true`），线上 `GET /api/v1/health` 与 `GET /api/v1/version` 精确返回 `ab18f1326709125af0d8a2c24be5c4b387c370de`。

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
- **异常升级**：合流冲突、返工超限、评审 P0 无法收敛、压测指标越界，一律停在冲突/未放行终态并升级给人，不自动重试掩盖。合流冲突在代码中的表现是抛 [`CodeMergeConflictError`](../src/orchestration/code-workflow.ts) 并把工作树回滚到 `expectedBaseSha`，不是一条 `merge_conflict` 状态字符串；评审未放行表现为 `readyToMerge: false` 或 `p0Findings` 非空。
- **留待终态的仍是**：多机分布式 Worker、高可用 PostgreSQL、零停机跨版本迁移、开放插件生态、受控优化器自身演进。

## 六、实际落地对照（v12 Wave 1 / 2 收口后核对）

本节是 `292fc51` 时点的逐项核对结果，供后续波次与 M4 对照。凡与上文设计稿冲突，一律以本节与源码为准。

| 设计稿 | 实际落地 | 证据 |
| --- | --- | --- |
| `src/orchestration/code-worktree.ts` + `code-review.ts` 两个模块 | 合并为单个 [code-workflow.ts](../src/orchestration/code-workflow.ts)（1919 行），同时导出 `agent.code-worktree.v1` 与 `agent.code-review.v1` | `CODE_WORKTREE_WORKFLOW_ID` / `CODE_REVIEW_WORKFLOW_ID` |
| 编码产出「单提交，父提交必须等于 `baseSha`」 | 只强制「后继 + 干净工作区」：`HEAD !== baseSha`、`merge-base --is-ancestor baseSha HEAD`、`git status --porcelain` 为空，多提交可接受 | `code-workflow.ts` 的 execute 阶段 |
| worktree 落在 `.local/worktrees/<taskId>/` | 落在 `artifactDir` 同级 `.code-worktrees/<worktreeLabel>-<taskId 前 8 位>`，分支 `aap/code/<worktreeLabel>-<baseSha 前 12 位>` | `codeWorktreeCapabilities` 的 `worktreeRoot` 解析 |
| 验证配方含 `test` | `VERIFY_CHECKS = ['check', 'docs-check', 'harness-check', 'build']`，**无 `test`** | `verifyCheckCommand` |
| 编码用 `createT3Executor` | **仍然用**：服务装配的 `createCodeExecutors` 构造 `createT3Executor` 并轮询会话到终态；模块自带 `createHarnessCodeExecutor` / `createHarnessReviewExecutor` 作为可覆盖的默认实现 | [main.ts](../src/server/main.ts) 的 `createCodeExecutors` |
| 评审复用 `auditCandidateDiff` 四项硬规则 | 评审**不调用** `auditCandidateDiff`；TCB/越界判定由 `isTcbProtected` + `allowedPaths` 完成 | [code-workflow.ts](../src/orchestration/code-workflow.ts) import 仅 `TCB_IMMUTABLE_PATHS` / `isTcbProtected` |
| 评审输出 `{ verdict, findings[{severity}] }` | 输出 `code-review-v1`：`{ readyToMerge, p0Findings[{file, reason}], p1Findings[{file, reason}], summary }` | `codeReviewOutcomeSchema` / `assertCodeReviewOutcome` |
| 评审与开发异构模型 | 同一 `deepseek-v4.1-flash` + `claude-code` harness，隔离靠执行入口（编码可写、评审 `--permission-mode plan` 只读） | [executor.ts](../src/rsi/executor.ts) 的 `assertHarness` |
| 编排阶段 `decompose → develop → review → rework → merge → verify` | 固定三步 `decompose → delegate → verify`；开发/评审是两个子工作流，返工复用既有委派，合流在工作流之外 | `leadOrchestrateWorkflow()` |
| 子工作流白名单 | `LEAD_SUBTASK_WORKFLOWS = ['local.jsonl-summary.v1', 'local.llm-brief.v1', 'agent.code-worktree.v1', 'agent.code-review.v1']` | [lead.ts](../src/orchestration/lead.ts) |
| 合流冲突落 `merge_conflict` | 抛 `CodeMergeConflictError`，并把工作树回滚到 `expectedBaseSha` | `mergeVerifiedCommits` |
| 迁移 013 建 `auto_release_policies` / `auto_release_decisions` / `auto_release_control` | 实际三表为 `auto_release_policies` / `auto_release_control` / `auto_release_audit`；无 `scope_class`、`policy_id`、`window_size`、`budget_cap_minor`、`notes`、`reason_code` | [013_auto_release_policies.sql](../migrations/013_auto_release_policies.sql) |
| `evaluateAutoRelease(task, history, policy, control)` 返回 `{decision, reasonCode}` | `PgAutoPolicy.evaluateAutoRelease(EvaluateAutoReleaseInput)` 返回 `AutoReleaseVerdict{allowed, decision, reason, consecutivePasses, estimatedCostMinor, auditId, policy}`；`decision` 为四值枚举 | auto-policy.ts |
| 自动放行锁 `92614012`（未指明键形态） | 只用双参键 `(92614012, 1)`；HTTP 保留同名常量并在加载时与仓储逐值比对 | `AUTO_POLICY_LOCK` / `AUTO_POLICY_LOCK_KEY` |
| HTTP `GET /api/v1/auto-release/policies`、`POST /api/v1/auto-release/freeze` | 实际为 `GET /api/v1/auto-policies`、`PUT /api/v1/auto-policies/:workflow`、`POST /api/v1/auto-policies/freeze`、`POST /api/v1/auto-policies/unfreeze`、`GET /api/v1/auto-policies/audit`、`POST /api/v1/tasks/:id/auto-release` | [http.ts](../src/server/http.ts) |
| Trace 钻取返回 `{ root, nodes, links, gaps }` | 返回 `{ rootTaskId, nodes, externalReceipts, costSummary, truncated, gaps }`；gap 为 8 个下划线枚举 | `TraceTreeSnapshot` |
| Trace 上限「超限报错而不是截断」 | 两段式：入参超硬顶报错（`maxDepth ≤ 16`、`maxNodes ≤ 200`），树撞上限截断并记 `*_truncated` | `optionInteger` / `TRUNCATION_KINDS` |
| 业务子轨并入 `v12e` 一起上线 | `business-track.ts` 与 `harness/business/` 已落地并有回归，但**未接入服务装配**，无 HTTP 端点与环境变量开关 | [main.ts](../src/server/main.ts) 无 business 引用 |
| `v12f-uig-trace-view` 交付 UIG 钻取面板 | **已落地**：`trace-drilldown.tsx` + `auto-policy-panel.tsx` + `labels.ts`，仅经 `@aap/sdk`，经 Mode B 盲审与真实浏览器实测 | `apps/uig/src/` 新增三文件，`tests/browser.e2e.ts` 覆盖 |
| `v12g` 测试文件 `tests/concurrency-m3.test.ts` | 实际为 [midstate-stress.test.ts](../tests/midstate-stress.test.ts) | `package.json` test 清单 |
| `v12e` 测试文件 `tests/orchestration-m3.test.ts` | 实际为 [self-hosting.test.ts](../tests/self-hosting.test.ts) 与 [m3-api-sdk.test.ts](../tests/m3-api-sdk.test.ts) | 同上 |
| 自动化开关命名 | **不存在** `AAP_CODE_WORKFLOW_HARNESS` 这个变量，也没有 `/api/v1/auto-release/*` 路由；真实变量与路由见下两行与[操作手册](operations.md#m3-受控编码与-trace-钻取运维) | [main.ts](../src/server/main.ts) / [http.ts](../src/server/http.ts) |
| 新增的编码类环境变量 | 真实变量：`AAP_CODE_WORKFLOW_ENABLED`（总开关）、`AAP_CODE_REPO_ROOT`、`AAP_CODE_EXECUTE_TIMEOUT_MS`、`AAP_CODE_REVIEW_TIMEOUT_MS`、`AAP_CODE_HARNESS_BIN`、`AAP_CODE_CLAUDE_BIN`、`AAP_RSI_T3_EXE` / `_CLI` / `_PROVIDER`、`AAP_RSI_PYTHONW`；无 `AAP_TRACE_TREE*` / `AAP_AUTO_RELEASE*` / `AAP_BUSINESS*` | [main.ts](../src/server/main.ts) / [code-workflow.ts](../src/orchestration/code-workflow.ts) |
| TCB 清单新增项 | 新增 `src/postgres/auto-policy.ts`、`src/orchestration/code-workflow.ts`；`src/rsi/business-track.ts` 后于全景优化 Wave 1C 一并纳入 | [policy.ts](../src/rsi/policy.ts) 的 `TCB_IMMUTABLE_PATHS` |

`docs/history/releases.md` 与 `docs/evidence/` 的 v12 行留待最终发版后填入真实线上 SHA，本页不预填。
