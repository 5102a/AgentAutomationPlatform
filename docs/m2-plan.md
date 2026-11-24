# AAP M2（v11）详细设计与并行波次

[目标中态规划（M1–M3）](midstate-plan.md) · [当前路线](roadmap.md) · [现行架构](architecture.md) · [工程 Harness](harness.md) · [操作手册](operations.md)

<!-- docs:archived-design -->

> **状态：已归档设计记录（仅作历史对照，不代表当前代码）。** 本页记录的是当时的设计与验收事实（本页是 M2（v11）的落地设计与波次记录。）；其中前端工作台 UIG、多版本并行开发与隔离预览、集成合流与 TAP 判据、分级自动放行、领域插件注册中心、并发档位与 Best-of-N 锦标赛已随 `975bc96` 移除，仓库内不再有对应代码。当前能力见[现行架构](architecture.md)与[Harness 的归档口径](harness.md#十七已移除子系统与归档口径)。本页正文中的仓库路径保留当时的形态，`check-docs` 按本声明跳过正文路径校验；链接与锚点仍然全部校验。


本文是 [M2（v11）](midstate-plan.md) 的落地设计与工单表。M1（v10）已交付的骨架以源码为准：[树状编排](../src/orchestration/lead.ts)、[共享上下文](../src/postgres/context.ts)、[人工审批](../src/postgres/approvals.ts)、[外部副作用受理](../src/execution/external-action.ts)、[受控 LLM 试点](../src/local/llm-workflow.ts)。

## 一、M2 主题与验收边界

M1 证明了「一次拆解 → 一次审批 → 一次委派 → 一次验收」能跑通。M2 要把一次性演示变成**动态、可重入、双轨自迭代**的运行态，五块各自独立验收：

| 板块 | 必须达成的可验证结果 |
| --- | --- |
| ① 动态组队路由 | 主 Agent 不再写死子任务工作流；按任务画像在**成本 / 能力 / 深度预算**之间选出模型档与执行形态，选中结果可解释、可复现、可失败替换 |
| ② 重跑与写序锁 | 上游从 `v3 → v4` 后，只有**受影响的下游**被精准重建；同一共享资源的并发写入按确定顺序仲裁，不出现交叉污染 |
| ③ 真实外部权威写入 | 至少一条真实外部写链路（非 dry-run）完成「审批 → 账本四步 → 权威回执 → 撤权实测 → 超时 unknown 只读对账」 |
| ④ UIG 独立发版与首轮自迭代 | UIG 有独立不可变发版与回滚通道；UIG RSI 轨道完成一轮真实浏览器评测驱动的候选晋级 |
| ⑤ 纪元轮换锚定 | `Epoch-001 → Epoch-002` 完成一次换代，`Incumbent vs Baseline_0` 跨代锚定对照落库 |

不做的事（留 M3 / 终态）：多机 Worker 集群、高可用 PG、零停机跨版本迁移、开放式第三方插件生态、优化器自演进。

### 本轮已确认的边界决定

1. **外部权威系统** = 本机 Git 裸仓真实写动作 + 通用 HTTPS Webhook 权威适配器。零第三方凭据、零外网依赖，撤权与对账可完整实测；换真实端点只改配置。
2. **UIG 自迭代** = 新增 `uig` 可变层（`apps/uig/src/`），纳入 RSI 作用域与反作弊/盲审同一套门禁，靠独立发版/回滚兜底。
3. 本轮执行到：落设计 + 启动 Wave 1 三路。

## 二、关键设计

### 2.1 动态组队路由器（板块 ①）

新增 `src/orchestration/router.ts`，只做**纯函数选型**，不碰数据库、不发起执行：

- 输入：子任务画像（`key`、`needs`、`input` 规模、声明的 `intent`）、可用能力目录、预算包络（`maxCostMinor`、`maxDepth`、`maxSteps`）、以及已发生的失败记录。
- 输出：`RoutingDecision` —— 选中的 `profile`（如 `economy` / `balanced` / `deep`）、命中的规则名、以及被否决的候选与原因。**每次选型必须给出可复现的 `decisionDigest`**，由规范化输入算出，便于回归与事后解释。
- 失败替换：同一子任务在同一计划版本内最多替换一次；替换必须写入共享上下文 `routing_decision` 记录，且被否决原因不得只写「失败」，要写具体信号（超时、预算超限、能力缺失）。

红线：路由只能从**已注册**的 profile 里选，禁止隐式回退到「最贵的那档」；缺遥测/缺目录一律 fail-closed 报错而不是猜。

### 2.2 上游重交精准重跑 + 写序仲裁锁（板块 ②）

两件事，必须分开实现与验收：

1. **影响域重跑**：新增 `src/postgres/rerun.ts`（或并入 `tasks.ts` 的受控方法），提供 `recomputeDownstream(taskId, fromVersion, toVersion)`。语义：
   - 只沿 `task_dependencies` 反向遍历**真正绑定到旧版本**的下游；
   - 未绑定旧版本、或已交付且未声明依赖的下游**不动**；
   - 重跑通过既有 `replan` 产生新版本，不复用旧版本行；
   - 结果以确定性列表返回（排序稳定），可被 `GET` 端点回读。
2. **共享资源写序仲裁锁**：在只追加迁移中新增资源锁表（`shared_resource_locks`），以 `(resourceKey)` 为粒度、`(ownerTaskId, version)` 为持有者，获取/释放均幂等；持锁跨越 Worker 步骤边界时必须带租约，失租自动失效。锁与现有咨询锁域分离（现占 `92614001..92614010`，M2 从 `92614011` 起）。

### 2.3 真实外部权威写入（板块 ③）

在现有 `ExternalActionAdapter` 契约下新增两个适配器，**不改四步状态机**：

- `createGitAuthorityAdapter`：真实 `git` 写动作（`push` 到本机裸仓、打 tag）。仅接受绝对路径与本机裸仓；调用方必须传 `artifactSha256`，适配器在派发前独立校验；`reconcile` 用 `git ls-remote` / 裸仓引用回读，绝不重发。
- `createWebhookAuthorityAdapter`：HTTPS 或 `127.0.0.1` 端点，HMAC-SHA256 签名 + `Idempotency-Key`；2xx 视为成功并要求回执体含权威 `receiptId`；超时/5xx/网络错误一律 `unknown`，只走只读 `reconcile`。

验收必须包含：真实撤权后 `reserve` 被拒、超时进入 `unknown` 后二次调用只做对账、终态回执 `settle` 与账本余额一致。

### 2.4 UIG 独立发版 + 首轮自迭代（板块 ④）

- **独立发版通道**：`aap-release` 增加 UIG 独立打包/校验/激活/回滚子命令（`uig-pack` / `uig-verify` / `uig-activate` / `uig-rollback` / `uig-status`），产物落在 `.local/releases/uig/<bundleSha256>/`，指针落在 `.local/releases/uig-active.json`，与主发行 `active.json` 互不牵连；无独立 UIG 指针时自动回退到主发行内置 `dist/uig`。激活前强制 `uig-verify`，同摘要目录永不覆盖，事件追加 `.local/releases/uig-history.jsonl`；运维步骤见[操作手册 v11 章节](operations.md#v11-编排重跑uig-独立发版与纪元轮换运维)。
- **`uig` 可变层与迁移**：新增只追加迁移 [012_rsi_scope_layers.sql](../migrations/012_rsi_scope_layers.sql) 扩展 `rsi_candidates.scope_layer` 支持 `uig` 与 `business`（兼顾 M3）；`src/rsi/policy.ts` 同步补齐 v8–v11 的 `TCB_IMMUTABLE_PATHS` 并将 `uig → ['apps/uig/src/']`、`business → ['harness/business/']` 纳入作用域判定，`apps/uig` 只依赖 `@aap/sdk` 的红线继续由 `harness-check` 守卫。
- **首轮自迭代**：扩展 browser.e2e.ts 建立「待我决定」审批 + 任务树验收的浏览器端到端决策步数/耗时基线；UIG RSI 候选须经 Tier 0（`vite build` + `check-harness`）+ 浏览器基线实测 + 跨家族盲审通过后晋级，并走 UIG 独立通道发版验证。

### 2.5 纪元轮换（板块 ⑤）

`runEpochRolloverAnchor` 已实现却无生产调用方。M2 要补的是**运维入口与真实数据**：`epoch-002` 题库登记、`Incumbent` 与 `Baseline_0` 在新代题库上的配对观测、锚定结果落 `rsi_epoch_budgets.anchor_comparison`、以及 `usedEvals` 与封存状态一致。题库本身不进入仓库（沿用 `.local/rsi-bench/` 的外部约定）。

## 三、并行波次与工单

沿用 M1 的**文件互斥**原则。白名单之外一律不改；跨白名单需要时，先在该波次内提出，由收口波次统一处理。

### Wave 1（三路完全文件互斥并行）

| 工单 | 板块 | 允许改动/新建白名单 | 核心契约与独立验收 |
| --- | --- | --- | --- |
| `v11a-router` | ① | `src/orchestration/router.ts`、`tests/router.test.ts` | 纯函数选型：三档 profile、预算/深度包络、失败替换至多一次、`decisionDigest` 确定性、非法输入 fail-closed；零数据库依赖；回归覆盖「同输入同摘要」「超预算不静默降档」「能力缺失报错」 |
| `v11b-rerun-locks` | ② | `migrations/011_rerun_and_resource_locks.sql`、`src/postgres/migrate.ts`、`src/postgres/rerun.ts`、`tests/rerun-locks.test.ts` | 只追加迁移；`recomputeDownstream` 只重建绑定旧版本的下游且顺序稳定；资源锁幂等获取、租约失效自动释放、并发互斥；隔离 PG 回归全绿 |
| `v11c-authority-adapters` | ③ | `src/execution/authority-adapters.ts`、`tests/authority-adapters.test.ts` | Git 裸仓与 Webhook 两适配器，复用既有四步状态机；真实撤权拒绝、超时 `unknown` 二次调用只对账、HMAC 与幂等键校验；真实 `git` 与本机回环 HTTP 实测 |

**Wave 1 + Wave 1.5 修复收口（2026-11-21）**，实际契约与验收结果：

- [router.ts](../src/orchestration/router.ts)：`ROUTING_PROFILES` 三档（`economy` / `balanced` / `deep`，附 `modelTier` 与单任务成本上限）、`parseRoutingInput` / `acceptsRoutingInput`、`routePlan` / `routeSubtask`、`selectReplacement`。Wave 1.5 修正了四项关键语义：① 计划级 `totalCostMinor` / `totalSteps` 与单任务均强制 fail-closed（超预算抛 `RoutingBudgetError`，不静默放行）；② 深度按子任务自身 `requiredDepth`（默认 1）判定，`budget.maxDepth` 严格作为上限而非最小要求；③ `selectReplacement` 严禁对 `budget_exceeded` 升档且升档校验预算包络；④ 否决原因一律给出具体信号。[测试](../tests/router.test.ts)全覆盖。
- [rerun.ts](../src/postgres/rerun.ts) 与 [011_rerun_and_resource_locks.sql](../migrations/011_rerun_and_resource_locks.sql)：`planDownstream` 探测至 `MAX_RERUN_DEPTH + 1`（超 10 层显式抛 `TaskConflict`，不静默截断）；`recomputeDownstream` 前置校验所有候选工作流避免半截重跑，中段节点被跳过（`delivered`/`rejected`/`in-flight`）时其更深下游显式标 `upstream-skipped` 不产生幽灵版本，并用行锁复查收敛 `in-flight` 竞态；资源锁支持续租、过期抢占、幂等释放（锁域 `92614011`）。[测试](../tests/rerun-locks.test.ts)全覆盖。
- [authority-adapters.ts](../src/execution/authority-adapters.ts)：`createGitAuthorityAdapter`（默认 `dry-run`，live 仅写本机裸仓 ref；Wave 1.5 修复 `inspect()` 必须核对回读 commit 与请求目标一致否则返 `unknown` 禁止误结算，并优先解析绝对 `gitPath`）与 `createWebhookAuthorityAdapter`（默认 `dry-run`，live 仅 `https:` 或回环，HMAC-SHA256 + `Idempotency-Key`）。[测试](../tests/authority-adapters.test.ts)全覆盖。
- [012_rsi_scope_layers.sql](../migrations/012_rsi_scope_layers.sql) 与 [policy.ts](../src/rsi/policy.ts)：补齐 v8–v11 `TCB_IMMUTABLE_PATHS` 纵深清单，并将 `rsi_candidates.scope_layer` 扩展至 `general` / `repo-aap` / `uig` / `business`。

### Wave 2（两路，依赖 Wave 1 接口）

Wave 1 交付后，Wave 2 只需按以下接口对接，不再改 Wave 1 的模块内部：

- `router.ts`：`routePlan(input)` 返回 `RoutingDecision`（含 `profile`、`rule`、`rejected`、`decisionDigest`），`selectReplacement(previous, failure)` 至多替换一次。编排层在 `decompose` 阶段调用一次并把决策写入共享上下文 `routing_decision`。
- `rerun.ts`：`PgRerun.planDownstream(taskId, fromVersion)` 与 `recomputeDownstream(...)` 返回 `{ planned, rerun, skipped }`；`acquireResource` / `releaseResource` / `withResource` 以 `(resourceKey, owner)` 为粒度。
- `authority-adapters.ts`：`createGitAuthorityAdapter(options)` 与 `createWebhookAuthorityAdapter(options)` 都实现既有 `ExternalActionAdapter`，可直接传给 `createGuardedExternalExecutor`。

| 工单 | 板块 | 核心落点 | 核心契约与独立验收 |
| --- | --- | --- | --- |
| `v11d-orchestration-api` | ①+② | `src/orchestration/lead.ts`、`src/server/http.ts`、`src/server/main.ts`、`packages/sdk/src/`、`tests/orchestration-v11.test.ts` | 编排工作流接入路由选型与重跑/锁，统一写入 `rootTaskId` 与 `decisionDigest` 关联键；新增 `GET /api/v1/tasks/:id/rerun-plan`、`POST /api/v1/tasks/:id/rerun`、`GET /api/v1/tasks/:id/routing`；SDK 同步；端到端覆盖「上游重交 → 只重跑受影响下游」 |
| `v11e-uig-release-track` | ④ | `scripts/aap-release.mjs`、`scripts/aap-release.d.mts`、`scripts/windows.pyw`、`tests/release-uig-track.test.ts`、`tests/browser.e2e.ts` | UIG 独立打包/校验/激活/回滚（`.local/releases/uig/` + `uig-active.json`）；主发行与 UIG 发行双通道独立回滚；扩展 `browser.e2e.ts` 建立「待我决定」+ 任务树决策效率基线 |

**Wave 2 交付（`5ecd2af`）**，实际落点与契约：

- [lead.ts](../src/orchestration/lead.ts)：`decompose` 阶段调用 `routePlan` 并把 `routing_decision`（含 `rootTaskId`、`planKey`、`decisionDigest`）写入共享上下文，验收前复核该记录与当前路由摘要一致，不一致直接判失败。端到端覆盖「上游重交 → 只重跑受影响下游」。
- [http.ts](../src/server/http.ts) 与 [SDK](../packages/sdk/src/index.ts)：新增 `GET /api/v1/tasks/:id/rerun-plan?fromVersion=`、`POST /api/v1/tasks/:id/rerun`（body `{ fromVersion }`）、`GET /api/v1/tasks/:id/routing?projectId=`，SDK 对应 `getRerunPlan` / `triggerRerun` / `getRoutingDecision`；未记录路由决策时 `routing` 返回 `ContextMissing`，不编造空视图。
- [aap-release.mjs](../scripts/aap-release.mjs) 与 [windows.pyw](../scripts/windows.pyw)：`uig-pack` / `uig-verify` / `uig-activate` / `uig-rollback` / `uig-status` 五个子命令；发行目录 `.local/releases/uig/<bundleSha256>/`（`uig-release.json` + 逐文件 SHA-256），指针 `.local/releases/uig-active.json`，事件追加 `.local/releases/uig-history.jsonl`；同摘要目录永不覆盖，激活前强制 `uig-verify`；启动器解析活动 UIG 指针并为 API 注入 UI 目录，指针缺失或校验失败回退主发行内置 `dist/uig`，主发行回滚不影响已激活的独立 UIG。
- browser.e2e.ts：新增 `uigBaseline` 产出（`approvalClicks`、`approvalDecisionMs`、`reviewClicks`、`reviewDecisionMs`、`totalDecisionClicks`、`totalDecisionMs`）并断言 `pageErrors` 为空，作为 UIG RSI 的浏览器决策效率基线。

### Wave 3（收口、真实证据与上线）

1. 登记全部 v11 测试到 `package.json`（现共 30 份回归测试）；
2. 跑成 `epoch-002` 轮换锚定（板块 ⑤）并留下回执；
3. UIG RSI 首轮候选经跨家族盲审晋级，走 UIG 独立发版；
4. 真实外部权威写入一次端到端实测（含撤权与 unknown 对账）；
5. 同步 `architecture.md`、`harness.md`、`operations.md`、`roadmap.md`、`history/releases.md`，跑 `build`/`test`/`browser-test`/`docs-check`/`harness-check`，经 `aap-release` 不可变打包上线 **v11**。

**Wave 3 已完成的实测证据（截至 2026-11-22，收口终版）**：

- **板块 ①+② 编排闭环**：动态组队路由（[router.ts](../src/orchestration/router.ts)，三档 profile + 可复现 `decisionDigest`）、精准下游重跑（[rerun.ts](../src/postgres/rerun.ts)，含「根未前进 → 409」护栏）与共享资源写序仲裁锁，API/SDK（`GET /api/v1/tasks/:id/routing`、`GET .../rerun-plan`、`POST .../rerun`、`GET /api/v1/workflows`）已贯通；`POST /api/v1/approvals/:id/decision` 在真实服务端完成**生产自动续跑真闭环**——UIG 只点一次「批准」，运行中 Worker 自行续跑委派并把主任务推进到 `v2` 后进入 `review`，全程无任何测试侧后门。
- **板块 ③ 真实外部权威写入（本机 live 实跑）**：本机 Git 裸仓真实写 `refs/aap/ops/live-git-1`，回执 `ea46ee23ce9d9621ab9756904598e815ffc717b1`，`git ls-remote` 只读核对与该回执逐字一致；同请求重放命中账本（`reused: true`）且 `for-each-ref` 输出前后完全不变（**零重写**）；撤权后再派发返回 `blocked_ledger`（「授权已撤销，不能预留新的副作用。」）且目标 ref 从未创建。HMAC Webhook live 首次投递超时落 `unknown`（`reservedMinor: 50` 占用保留），经一次**只读**对账收敛到 `succeeded`，全过程 `postCount: 1`、`getCount: 1`（绝不重发）。两端账本余额精确对账：Git `reservedMinor: 0 / spentMinor: 120`，Webhook `reservedMinor: 0 / spentMinor: 50`（cap 均为 500）。
- **板块 ④ UIG 独立发版通道 + UIG RSI Iter 1**：`uig-pack` / `uig-verify` / `uig-activate` / `uig-status` 独立于主发行，打包前强制 `HEAD === sha` 且工作树干净；Iter 1 加固版（900ms 轮询 + `document.hidden` 跳过 + in-flight 去重 + 动态路由摘要）已通过跨家族 Mode B 物理盲审（Gemini 4 Neon 审纯 Diff，`blocked: false, findings: []`，Critic 只见 `diffText` 与 `changedFiles`），并在移除测试后门的真实浏览器闭环实测中产出最终 `uigBaseline`：`approvalClicks: 1`、`approvalDecisionMs: 874`、`reviewClicks: 2`、`reviewDecisionMs: 1199`、`totalDecisionClicks: 3`、`totalDecisionMs: 2073`、`pageErrors: []`。
- **板块 ⑤ `epoch-002` 纪元轮换**：仓库外 `.local/rsi-bench/epoch-002/` 52 题参数变体题库（Dev 6 / Anchor 10 / Holdout 20 / OOD 16，规范化 `manifestSha256: 8f711003307d49ea3907d4d5ffdb1c93f53f321fcd640ca8cd32d7c2562f89a8`）健康探针全绿，已登记落库线上 PostgreSQL：`epoch-001` 保持 `usedEvals: 2/20` 且未封存，`epoch-002` 为 `usedEvals: 0/20`；跨代锚定对照写入 `rsi_epoch_budgets.anchor_comparison`（`pairedTaskCount: 52`、`pairingComplete: true`、`telemetryAllValid: true`、`netGainMean: 1`、`verifiedNetGeneralization: true`），幂等复核一致。**观测来源如实标注为确定性参考解对照**（`deterministic-reference-solution-control`）：Baseline_0 侧为未修复快照、Incumbent 侧为应用该题登记参考解后的快照，均为真实 sandbox + 宿主机独占回执，每题跑 3 次，全程未调用外部模型。该对照只验证题库判别力与配对落库链路，**不代表两个提交上 Task-Agent 的实际运行表现**。
- **全量回归（30 份测试文件）**：`218/218` 通过、`0` 失败、`0` 跳过；`pnpm build`、`pnpm check`、`docs-check`（14 份 Markdown / 531 个库内链接）、`harness-check`（迁移 12 份）全绿；隔离浏览器 `tests/browser.e2e.ts` 输出 `{"result":"browser passed","recoveredAttempts":2,"media":{"duration":27.791667,"width":1080,"height":1920},"versions":[1,2],...}`。
- **最终 v11 上线 SHA**：`3878e0a4bf0b9fdcb4c3c1611b4a0dc0149f91e5`（主发行 189 文件，UIG 独立发行 `bundleSha256: ed7e727887ad47a6203f748839a435ad950f2a1cbf29cba79f998c985955224f`、`sourceAnchored: true`），线上 `GET /api/v1/health` 与 `GET /api/v1/version` 均返回该值，`GET /` 首页与 UIG 发行包逐字节一致（`sha256: 53883268…7fe28c`）。

## 四、M2 验收门禁（Definition of Done）

1. 路由决策可复现：同输入同 `decisionDigest`，超预算与能力缺失均显式失败。
2. 上游 `v3 → v4` 后，受影响下游全部新版本重建，未受影响下游版本号不变。
3. 共享资源并发写入无交叉污染，锁在租约失效后自动可再获取。
4. 至少一条真实外部写入完成「审批 → 派发 → 回执 → 撤权 → unknown 对账」全链。
5. UIG 独立发行可打包、校验、激活、回滚，且主发行与 UIG 发行互不牵连。
6. `epoch-002` 锚定对照落库，`usedEvals`/封存状态自洽。
7. `docs-check`、`harness-check`、全量回归与隔离 `browser-test` 全绿。
8. 线上 `GET /api/v1/health` 与 `GET /api/v1/version` 精确返回已校验的 v11 SHA。

## 五、M3（v12）细化大纲

M3 是目标中态总验收（Mid-State GA），在 M2 的双轨与动态协作之上收口：

1. **业务 Task-Agent Harness 子轨上线**：与 Coding Harness 共享盲测/统计/反作弊门禁，但题库、指标与预算独立；复用迁移 `012` 已预留的 `business` 作用域（`harness/business/`），与 Coding / UIG 轨道互不污染。
2. **低风险可逆任务分级自动放行**：同类纯本地/可逆任务连续达标后按规则自动交付，规则入 TCB 或独立策略表，可审计、可一键收紧；**硬红线：任何涉及不可逆外部副作用（支付、对外发布、外部权威写）的任务永久豁免自动放行，仍强制人工审批**。
3. **全链路统一 Trace 钻取**：基于 M2 编排层预埋的 `rootTaskId` / `decisionDigest` / `operationKey` 关联键，打通「目标 → Agent 树 → 模型/Token/缓存成本 → 外部回执 → 产物 SHA」回读链，UIG 提供只读钻取视图。
4. **多单耦合并发 + 审批休眠恢复 + 停机/回滚在途收敛长期压测**，产出中态总验收回执。

详细拆解在 M2 收口后补充到本文档的 M3 章节，避免与 M2 实现细节互相锁定。
