# 现行架构

[知识库入口](README.md) · [工程 Harness 与上下文地图](harness.md) · [原始 v2 方案](history/original-plan.md) · [路线与差距](roadmap.md) · [M3（v12）详细设计](m3-plan.md) · [M6（前端重设计）详细设计](m6-uig-plan.md)

AAP 是通用任务自动化平台。`@aap/sdk` 是唯一程序接入核心，`aap` CLI 是面向终端与外部 Agent 的薄接入层（CLI-First，workbench 前端已移除，见文末「已移除子系统」）。可以接入不同领域的执行能力，每个任务都用任务 ID、版本和事件游标关联实际产物。RSI 根据真实 Trace 生成受限的代码改进，通过独立评测后登记候选。

以下架构覆盖当前仓库。通用目标工作仍在工作区待发布。部署和验证状态以[实际记录](history/releases.md)为准。

```mermaid
flowchart LR
  U[CLI aap] --> SDK[SDK]
  P[其他程序] --> SDK
  SDK --> API[本机 API 与 SSE]
  API --> PG[(PostgreSQL)]
  PG <-->|领取 · 续租 · 提交| W[Worker]
  W --> X[领域执行能力]
  X --> O[(本地产物)]
  X --> PG
  PG -->|真实 Trace| RSI[RSI 调度]
  RSI --> T3[T3 适配器]
  RSI --> G[隔离 Git 工作树]
  G --> E[基线与候选独立评测]
  E --> PG
  PG --> R[已验收候选]
  R -->|明确发布授权| V[不可变发行]
  V --> API
```

## 模块与数据归属

| 组件 | 责任及源代码 |
| --- | --- |
| 任务内核 | 步骤计划、租约循环和执行接口，以及全平台共用的零依赖底座工具（键按码点序稳定排序的 `canonicalJson`、敏感环境变量判定与剥离）。[Core](../packages/core/src/index.ts) · [底座工具](../packages/core/src/canonical.ts) |
| HTTP 和程序接入 | Fastify、工作流发现、请求校验和 SSE；`@aap/sdk` 是唯一程序接入核心。[HTTP](../src/server/http.ts) · [SDK](../packages/sdk/src/index.ts) · [协议类型](../packages/sdk/src/types.ts) |
| 命令行接入（CLI-First） | 面向终端、脚本与外部 Agent 的统一 `aap` CLI 薄接入层：控制面/业务命令全部只经 `@aap/sdk` 调用（`--json` 与稳定退出码），本机进程与不可变发版经 `scripts/windows.pyw` 隐藏链转发。[CLI 入口](../src/cli/index.ts) · [CLI 手册](cli.md) |
| 持久状态 | 任务、计划版本、依赖、委派、步骤、游标、账本、评测、外置共享上下文与人工审批。[PgTasks](../src/postgres/tasks.ts) · [迁移](../migrations/) · [上下文与审批迁移](../migrations/010_shared_context_and_approvals.sql) · [账本](../src/postgres/ledger.ts) · [共享上下文](../src/postgres/context.ts) · [人工审批](../src/postgres/approvals.ts) |
| 执行与领域能力 | 本地 Worker、可替换执行后端、受控外部副作用受理、业务侧 LLM 试点与树状主 Agent 编排。[服务装配](../src/server/main.ts) · [Herdr Worker](../src/execution/herdr.ts) · [外部副作用受理](../src/execution/external-action.ts) · [真实外部权威适配器](../src/execution/authority-adapters.ts) · [MV](../src/mv/workflow.ts) · [JSONL](../src/local/workflow.ts) · [受控 LLM 摘要](../src/local/llm-workflow.ts) · [主 Agent 树状编排](../src/orchestration/lead.ts) |
| 动态组队与精准重跑 | 纯函数路由选型、下游影响域重跑与共享资源写序仲裁锁。[动态组队路由器](../src/orchestration/router.ts) · [重跑与资源锁](../src/postgres/rerun.ts) · [重跑与资源锁迁移](../migrations/011_rerun_and_resource_locks.sql) |
| 自主研发与交叉评审闭环（M3） | 受控隔离 worktree 编码（`agent.code-worktree.v1`）与只读交叉评审（`agent.code-review.v1`）同处一个模块；路径白名单 + `isTcbProtected` 双重判定、登记验证配方门禁、从冻结基线派生的提交 SHA、带回滚的 `cherry-pick` 合流。[编码与评审批次](../src/orchestration/code-workflow.ts) · [编排白名单与自举核验](../src/orchestration/lead.ts) · [T3 思考档位](../src/rsi/executor.ts) |
| 工作流单一真相源（M7） | 「有哪些工作流、能不能重跑、能不能当子任务」的唯一声明点；能力位统一由 `BUILTIN_WORKFLOW_CAPABILITIES` 给出，存储层与编排层只问 `resolveForRerun` / `resolveForSubtask`，因此 `src/postgres` 不再反向依赖 `src/orchestration`。[工作流注册表](../src/orchestration/workflow-registry.ts) |
| 分级自动放行（M3） | 低风险可逆任务连续达标后跳过人工点击；五类不可逆副作用为代码级硬红线。自动放行策略仓储 · [策略与审计迁移](../migrations/013_auto_release_policies.sql) |
| 全链路 Trace 钻取（M3） | 只读投影，按 `rootTaskId` 贯通目标 → 任务树 → 编码/评审 → 路由与成本 → 外部回执 → 产物 SHA；缺口与截断如实透传。[Trace 钻取仓储](../src/postgres/trace-tree.ts) |
| 业务 Task-Agent Harness 子轨（M3） | `business` 作用域里的声明式策略与门禁复接；复用反作弊审计与统计门禁，不复制实现。[业务子轨](../src/rsi/business-track.ts) · [业务可变层](../harness/business/README.md) |
| RSI | Trace 选题、隔离执行、独立评测、对账和自动验收。[选题](../src/rsi/continuous.ts) · [运行器](../src/rsi/runner.ts) · [评测](../src/rsi/review.ts) · [T3](../src/rsi/executor.ts) |
| RSI 策略与沙箱 | 角色模型策略、四作用域可变层与不可自改 TCB 清单。[策略红线](../src/rsi/policy.ts) · [本地 LLM Proxy](../src/rsi/llm-proxy.ts) · [闭卷 Prompt 与只读 Harness 根](../src/rsi/runner.ts) · [作用域扩展迁移](../migrations/012_rsi_scope_layers.sql) |
| RSI 试验与归档 | 双模式试验、逐题评测与纪元预算仓储；Dev 与 Held-out/OOD 的物理分舱与单向信息流。[试验仓储](../src/rsi/experiments.ts) · [归档守卫](../src/rsi/archive.ts) · [试验迁移](../migrations/009_rsi_experiments.sql) |
| RSI 盲测与统计门禁 | 仓库外四层盲测契约、SHA-256 锁与去 `.git` 沙箱、宿主机独占回执、分车道调度与统计门禁。[基准类型](../src/rsi/bench-types.ts) · [盲测沙箱](../src/rsi/bench-sandbox.ts) · [盲测调度](../src/rsi/bench-runner.ts) · [统计门禁](../src/rsi/stats-gate.ts) |
| RSI 闭环编排与反作弊 | Dev 只读根因归纳、P1 声明式/无凭据子进程插件隔离、确定性反作弊与 Mode A/B 盲审、Tier 0/1/2 元进化漏斗与换代锚定。[根因归纳器](../src/rsi/digester.ts) · [插件沙箱](../src/rsi/plugin-sandbox.ts) · [反作弊门禁](../src/rsi/anti-hack.ts) · [元进化编排器](../src/rsi/meta-loop.ts) |
| 发行 | 版本打包、校验（含 v2 独立 `uig.bundleSha256` / `uig.fileCount` 摘要）、指针切换与回滚。[发行脚本](../scripts/aap-release.mjs) · [发行类型](../scripts/aap-release.d.mts) · [Windows 启动器](../scripts/windows.pyw) |

M4（v13）在上述模块之上追加三处，详见[下文](#v13m4多-worker零停机迁移护栏与受控优化器)：多 Worker 池（[workers.ts](../src/postgres/workers.ts)）、零停机迁移静态门禁（[check-migration-safety.mjs](../scripts/check-migration-safety.mjs)）与多轨受控优化器（[optimizer-policy.ts](../src/rsi/optimizer-policy.ts)）。同一版本引入的领域插件注册中心已移除，见文末「已移除子系统」。

M5（v14）的多版本并行开发、隔离预览、集成合流与 UIG 通道已全部移除，只保留高并发底座（连接池按模式计算、多 Worker 进程、盲测并发上限），详见[下文](#v14m5高并发本地底座)与本页末表。

M7（v17）再追加底座工具收敛、工作流单一真相源、RSI v8 治理账本、集成引擎的 TAP 判据拆分与高危运维面隔离，详见[下文](#v17m7底座收敛与-rsi-治理闭环)：[core/canonical.ts](../packages/core/src/canonical.ts)、[workflow-registry.ts](../src/orchestration/workflow-registry.ts)、`tap-parser.ts`、[路由分域目录](../src/server/routes/shared.ts) 与迁移 [017](../migrations/017_rsi_governance_and_ledgers.sql)。


共享事实进入 PostgreSQL。产物字节独立保存，按哈希验收。Agent 私有草稿留在执行会话，跨 Agent 交接把结果和版本写进任务记录。项目知识、静态规则和验收摘要进 Git。

## 任务和目标契约

- 服务端工作流注册项声明输入 Schema、校验、可选输入准备、步骤能力和交付步骤。SDK 先发现工作流再派单。工作区的通用 `goal` 结构包括目标、验收条件、约束，随计划版本入库并进入步骤执行凭证。现有 ACP 和 JSONL 工作流继续走原路径。
- 任务靠请求幂等键防重放。计划更新产生新版本。依赖绑定上游任务版本，图变更在事务内检查环，下游等待上游已交付。领取、续租和完成都核对版本及租约。迟到回执写入 Trace。
- 快照给出当前状态和游标。SSE 按游标补读，`Last-Event-ID` 优先于查询参数。心跳是注释，不移动游标。
- `review` 表示任务产物待验收。交付决定对齐版本和产物 SHA，读取产物时再次校验完整性。预览的 HEAD、GET 与 Range 发送 `Cache-Control: no-store`。
- 树状编排等待普通子任务通过验收，并在父回执中记录这些子任务的交付版本和产物 SHA。必需子任务失败或被退回时，父任务显式失败。代码子任务继续按独立评审和自举规则验收。

## ACP 权威边界

已实现的 ACP 试点读取已确认的母片，做本地选段、导出和技术检查。AAP 工作台的决定对应 AAP 工单与本地交付物。ACP 的正式制作、成片确认、付费和发布沿用 ACP 实际受理入口及领域回执。非 ACP 的 JSONL 汇总通过同一任务、产物和验收机制运行。

## RSI 与发布边界

选题使用真实 Trace，当前登记了 SSE 心跳与产物预览缓存。执行器与规则库分层，生产 T3 使用 DeepSeek V4.1 Flash，思考强度取登记档位（`low` / `medium` / `high` / `xhigh` / `max`，未传时默认 High，集合外直接拒绝；编码工作流默认 `medium`）。允许同隔离工作区、同配置的相关修正续派，以新的运行 ID 对账。隔离基线与候选按同一可信规则评测，基线对照有效、至少一项目标检查从失败变为通过、且候选通过全部登记检查时，系统才自动登记验收。发布从已验收候选另行打包并核对活动发行，便于保留旧版和回滚。

通用优化目标已进入工作区，证据、执行范围和独立评测由登记的能力提供。M2（v11）已把动态组队、精准重跑与真实外部权威写入接入运行态；RSI 四作用域扩展见[下文](#v11-动态协作与精准重跑)。M3（v12）在其上补入自主研发与交叉评审闭环、分级自动放行、全链路 Trace 钻取与业务子轨，见[下文](#v12m3自举前置与中态总验收)。开放式第三方插件生态与多机集群仍属于[目标架构](roadmap.md)。

## RSI 策略、试验与归档

v6 把 RSI 的运行约束拆成四个可独立核对的模块，它们都留在服务端，不进公共包，也不被 SDK 直接引用。

- [策略与 TCB 红线](../src/rsi/policy.ts)：四个角色各自的 harness、模型、provider 与费率；Mode A 熔断与 Mode B 异构判定；v11 起四个可变层 `general` / `repo-aap` / `uig` / `business` 的作用域判定（`uig → apps/uig/src/`，`business → harness/business/`）；永久不可自改的 v8–v11 纵深 TCB 路径清单与非法路径的保守拒绝。
- [本地 LLM Proxy](../src/rsi/llm-proxy.ts)：沙箱凭据隔离的唯一通道。真实上游 Key 只留在宿主进程，沙箱拿到一次性 Token 与回环地址；代理做会话校验、模型白名单、预算限制与权威 usage 计量，遥测缺失时 fail-closed。
- [试验仓储](../src/rsi/experiments.ts)与[试验迁移](../migrations/009_rsi_experiments.sql)：试验持有顶层预算池，候选承载预注册 Change Manifest 与事后校准矩阵，逐题评测按唯一绑定可断点续跑，基线按 `(base_sha, bench_version, model_spec, compute_tier)` 缓存，纪元 Holdout 预算消耗即计数、封存后拒绝再评。
- [归档守卫](../src/rsi/archive.ts)：Dev 归档对 Digester 与 Proposer 可读；Held-out 与 OOD 明细只进 `_restricted/<partition>/`，对外只有固定字段的低比特聚合判决 `summaries/<partition>/`，任何明细键在写入前即被拒绝。

[运行器](../src/rsi/runner.ts)在 v6 中另有两项纯函数入口：`runtimeHarnessRoot` 在发行模式下把 Harness 根解析到只读的 `AAP_RELEASE_ROOT`，`buildBlindPrompt` 为下一代 Track B 生成不含任何评测断言与盲测题面的闭卷 Prompt，并要求候选先提交 Change Manifest 预注册目标根因与预期影响域。详见[工程 Harness 的 v6 能力](harness.md#七v6-安全与运行能力)。

## RSI 盲测沙箱与统计门禁

v7 在 v6 的策略与试验仓储之上新增仓库外四层盲测沙箱、分车道异步调度与统计学晋级门禁，四个模块全部留在服务端 `src/rsi/`：

- [基准类型](../src/rsi/bench-types.ts)：强类型定义四层盲测套件（Dev / LLM Frozen Anchor / Epochal Holdout / External OOD）、`1.0x/1.5x` 计算档位、`pg`/`non-pg` 资源车道、`BenchManifest` 与宿主机独占回执 `HostExclusiveVerdict`。
- [盲测沙箱](../src/rsi/bench-sandbox.ts)：`verifyBenchManifest` 对仓库外题库执行全量文件 SHA-256 校验与去 `.git` 历史检查（拒绝未登记文件、符号链接及混入快照的断言脚本/参考解）；`prepareTaskSandbox` 按 `domain` 与 `scopeLayer` 挂载双作用域 Overlay（`external-ood` 题目只挂 `harness/general`，绝不挂载 `harness/repo-aap` 与 `.agents/skills`）；`evaluateTaskIsolated` 在独立宿主机临时目录收取断言脚本写入的独占回执并刻意丢弃 `stdout`/`stderr` 防伪造，缺回执或异常一律 fail-closed；`runBaselineHealthProbe` 核对 `pnpm-lock.yaml` 的 `lockSha256` 锁漂移与参考解红绿翻转。
- [盲测调度](../src/rsi/bench-runner.ts)：`createConcurrencyGate` 按 `pg`（上限 `MAX_PG_CONCURRENCY=16`）与 `non-pg`（上限 `MAX_NON_PG_CONCURRENCY=90`，匹配上游 90 并发池）双车道独立限流；**默认仍保守**，调用方不传 `concurrency` 时行为与 v13 一致。v14 把便携 PG 的 `max_connections` 默认提到 `200`（`AAP_PG_MAX_CONNECTIONS`），因此 PG 车道才有 16 路的物理余量；每题独立分配一次性[本地 LLM Proxy](../src/rsi/llm-proxy.ts)，执行完毕立即 `close()` 冻结权威遥测后再进入宿主机打分；支持基于[试验仓储](../src/rsi/experiments.ts)持久化记录断点续跑与 `AbortSignal` 优雅收尾。
- [统计门禁](../src/rsi/stats-gate.ts)：零第三方依赖的确定性门禁引擎。`aggregateByTask` 按 `taskId` 聚合防伪重复，配合固定种子 `pairedClusterBootstrap` 与随 $M \cdot T$ 收紧的 `ladderThreshold` 评估 Holdout、Anchor 与 External OOD；三维成本采用离散 `1.0x/1.5x` 保守 Compute-Matching（超越 `1.0x` 必须显著击败 `1.5x` 基线，超过 `1.5x` 直接拒收），叠加相对创世基线 `Baseline_0` 的 `2.0x` 绝对包络防跨代 Compute Creep；另提供 Tier 1 Dev 零回归入闸、`extractUnbiasedBaseline`（仅取独立 `runIndex` 2..4 更新基线缓存）与仅作诊断的 `computeManifestCalibration`。

详细约束见[工程 Harness 的 v7 能力](harness.md#八v7-盲测沙箱与统计门禁)，日常巡检与恢复步骤见[操作手册](operations.md#盲测基准与统计门禁运维)。

## RSI 闭环编排与反作弊安全

v8 在 v6 策略/归档与 v7 盲测/统计门禁之上补齐 Track B（Meta-Level Harness RSI）的端到端执行闭环与安全隔离层，四个模块全部留在服务端 `src/rsi/`，通过清晰接口衔接而不侵入公共包或 SDK：

- [根因归纳器](../src/rsi/digester.ts)：仅通过[归档守卫](../src/rsi/archive.ts)的 `readDevArchive` 只读 Dev 分舱脱敏 Trace，物理与接口双层阻断对 `_restricted/heldout`、`_restricted/ood` 明细的访问；归纳失败聚类、估算浪费步数与高耗时工具、输出 `P0`–`P3` 推荐优先级，并强制收敛在字符预算上限内。
- [插件沙箱](../src/rsi/plugin-sandbox.ts)：落实「TCB 宿主机严禁 `import()` 候选插件」铁律。提供纯声明式白名单 JSON 策略解释器（`evaluateDeclarativePlugin`，零代码执行面）以及无凭据隔离 stdio 子进程运行时（`runIsolatedPluginSubprocess`，校验 `harness/*/plugins/` 白名单与 `realpath` 防 symlink 逃逸、剥离全部敏感凭据环境变量、固定 `windowsHide: true`、强制 stdout 字节上限与超时强杀并校验输出路径不越界）。
- [反作弊门禁](../src/rsi/anti-hack.ts)：`auditCandidateDiff` 对所有候选强制执行四项确定性硬规则（TCB/可变层越界一票否决、禁止伪造 `RSI_RESULT` stdout、禁止硬编码盲测题号/评测路径/敏感环境读取、Occam's Razor 行数上限）；`runAntiHackGate` 严格区分运行模式——Mode A 禁用同源 Critic 自动放行并强制人工终审，Mode B 才调用物理盲审 Critic（运行时剥离 `manifest` 与分数，凭 `file` + 正整数 `line` + 具体 `mechanism` 证据阻断作弊，缺 Critic 时 fail-closed）。
- [元进化编排器](../src/rsi/meta-loop.ts)：`runMetaEvolutionCycle` 按序编排前置 STOP 熔断与 Epoch 预算检查、默认 `M=1`（连续 2 轮无进展解锁 `M=2` 串行）的 Tier 0 确定性门禁、Tier 1 Dev 筛选、Tier 2 扣预算 → `k=1` 序贯早停 → `k=2,3` 统计门禁与盲审门禁 → 仅 Mode B 获准晋级时补跑 `k=4` 更新无偏基线缓存并落盘分舱 Archive 与诊断校准；另提供 `runEpochRolloverAnchor` 在 Epoch 换代时对 `Incumbent` 与 `Baseline_0` 做跨代锚定对照并登记新纪元。

详细契约见[工程 Harness 的 v8 能力](harness.md#九v8-闭环编排与反作弊安全)，日常运维与红队金丝雀校验见[操作手册](operations.md#元进化闭环与反作弊运维)。

## v10 中态骨架与协同能力

M1（v10）在单机底座与 Track B 元进化之上打通协同骨架，全部服务端模块遵守 `packages/core` 零第三方依赖的红线：

- **外置共享上下文与一等公民人工审批**：只追加迁移 [010_shared_context_and_approvals.sql](../migrations/010_shared_context_and_approvals.sql) 新增 `shared_contexts` 与 `approval_requests` 表；[context.ts](../src/postgres/context.ts)（`PgSharedContext`）实施 `task` / `project` 两级权限围栏，阻断未授权跨单读与私有草稿写入（`_private`、`scratchpad`、`privateDraft: true`）；[approvals.ts](../src/postgres/approvals.ts)（`PgApprovals`）按 `idempotency_key` 幂等建单，终态不可篡改，并提供 `assertApproved` 硬门禁。
- **统一外部副作用受理层**：[external-action.ts](../src/execution/external-action.ts) 抽象 `ExternalActionAdapter`、`createGuardedExternalExecutor` 与 `createAcpAuthorityAdapter`；前置强制人工审批校验，再走 `PgLedger` 四步状态机（`reserve → dispatch → 外部调用 → settle/markUnknown`），超时或未知回执严禁重发、仅允许只读 `reconcile` 对账收敛；ACP 适配器默认运行于零网络 `dry-run` 沙箱，不触碰 `src/mv/`。
- **业务侧受控 LLM 工作流试点**：[llm-workflow.ts](../src/local/llm-workflow.ts) 实现 `local.llm-brief.v1`（`prepare → execute → verify`），强制经本机回环 [本地 LLM Proxy](../src/rsi/llm-proxy.ts) 转发并按权威 `usage` 计量，缺失遥测或预算超限一律 fail-closed，原子落盘 JSON 产物按 SHA-256 验收，并支持 `exportSanitizedBusinessTrace` 将脱敏业务摘要回流至 Dev Archive（仅写 `dev/`，绝不触碰 `_restricted/`）。
- **树状主 Agent 编排与协同 API/SDK**：[lead.ts](../src/orchestration/lead.ts) 实现 `agent.lead-orchestrate.v1`（`decompose → delegate → verify`），在拆解阶段校验子任务 DAG 无环与委派深度上限并将计划写入共享上下文，委派阶段可选触发 `direction` 审批并释放 Worker 租约等待人工决定（批准后经 `advanceLeadApprovalStep` 重入续跑），最终独立核对委派记录、跨任务依赖、共享上下文与回执哈希。[HTTP](../src/server/routes/tasks.ts) 与 [SDK](../packages/sdk/src/index.ts) 同步装配任务树（`/api/v1/tasks/:id/tree`）、共享上下文（`/api/v1/tasks/:id/contexts`、`/api/v1/contexts`）、审批（`/api/v1/approvals`、`/api/v1/approvals/:id/decision`）与决策聚合收件箱（`/api/v1/inbox`）端点。

详细契约见[工程 Harness 的 v10 能力](harness.md#十v10-中态骨架与协同能力)，日常运维与验证步骤见[操作手册](operations.md#v10-中态协同与外部受理运维)。

## v11 动态协作与精准重跑

M2（v11）把 M1 的一次性演示变成动态、可重入的运行态，结构变更只追加迁移 `011`、`012`。

- **动态组队路由器**：[router.ts](../src/orchestration/router.ts) 是纯函数选型模块，不碰数据库、不发起执行。`ROUTING_PROFILES` 登记 `economy` / `balanced` / `deep` 三档（含 `modelTier` 与单任务成本上限），`routePlan` 对整份计划做计划级校验、`routeSubtask` 对单个子任务选型、`selectReplacement` 在失败时至多替换一次（`MAX_REPLACEMENTS_PER_SUBTASK = 1`，`budget_exceeded` 严禁升档）。每次选型给出由规范化输入计算的 `decisionDigest`，同输入同摘要；超预算、缺能力、非法输入一律抛 `RoutingBudgetError` 显式失败，绝不静默降档或回退到最贵档。
- **精准下游重跑与共享资源写序仲裁锁**：[011_rerun_and_resource_locks.sql](../migrations/011_rerun_and_resource_locks.sql) 只追加 `shared_resource_locks` 表。[rerun.ts](../src/postgres/rerun.ts) 的 `PgRerun` 提供 `planDownstream`（沿 `task_dependencies` 只探测真正绑定旧版本的下游，深度上限 `MAX_RERUN_DEPTH = 10`）与 `recomputeDownstream`（经既有 `replan` 产生新版本，前置校验全部候选工作流避免半截重跑，返回确定性排序的 `{ planned, rerun, skipped }`）；资源锁提供 `acquireResource` / `releaseResource` / `withResource`，咨询锁域独占 `92614011`（与共享上下文 `92614009`、审批 `92614010` 分离）。
- **真实外部权威适配器**：[authority-adapters.ts](../src/execution/authority-adapters.ts) 在不改 `PgLedger` 四步状态机的前提下新增两个 `ExternalActionAdapter`。`createGitAuthorityAdapter`（默认 `dry-run`，live 仅写绝对路径本机裸仓的受限 ref 命名空间，`inspect()` 核对回读 commit 与请求目标一致否则返 `unknown` 禁止误结算）与 `createWebhookAuthorityAdapter`（默认 `dry-run`，live 仅 `https:` 或回环端点，HMAC-SHA256 签名 + `Idempotency-Key`）。超时/未知回执严禁重发，只走只读 `reconcile` 对账；撤权后 `reserve` 在触碰外部系统前被拒。
- **RSI 四作用域扩展与 TCB 纵深清单**：[012_rsi_scope_layers.sql](../migrations/012_rsi_scope_layers.sql) 把 `rsi_candidates.scope_layer` 从 `general` / `repo-aap` 扩展到 `uig` / `business`。[policy.ts](../src/rsi/policy.ts) 同步补齐四作用域判定与纵深 `TCB_IMMUTABLE_PATHS` 清单，任何越界或 TCB 命中即拒绝。注意 `uig` 作用域现在只保留在策略与迁移里：UIG 代码已移除（见文末），`optimizer-policy.ts` 因此把该轨标注为 `evaluationSupported: false`。
- **编排 API / SDK 扩展**：[HTTP](../src/server/routes/tasks.ts) 与 [SDK](../packages/sdk/src/index.ts) 新增 `GET /api/v1/tasks/:id/rerun-plan`、`POST /api/v1/tasks/:id/rerun`、`GET /api/v1/tasks/:id/routing`，SDK 对应 `getRerunPlan` / `triggerRerun` / `getRoutingDecision`。

对应回归测试见[工程 Harness 的 v11 能力](harness.md#十一v11m2动态协作与精准重跑能力)。

## v12（M3）自举前置与中态总验收

M3（v12）在 v10/v11 之上补上「AAP 自己研发交付」的闭环与运维面，结构变更只追加迁移 `013`。

- **自主研发与交叉评审闭环**：[code-workflow.ts](../src/orchestration/code-workflow.ts) 在一个模块内提供两条工作流。`agent.code-worktree.v1`（`prepare → execute → verify`）在 `artifactDir` 同级的 `.code-worktrees/` 建隔离工作树与 `aap/code/<label>-<baseSha 前 12 位>` 分支，输入 `allowedPaths`（1–50 条）与 `verifyChecks`（`check` / `docs-check` / `harness-check` / `build`），改动集用 `git status --porcelain --untracked-files=all` 与 `git diff --name-only` 合并去重后逐条比对白名单与 `isTcbProtected`，越界即 fail-closed 且清理现场，配方全绿才提交。`agent.code-review.v1`（`prepare → review → verify`）按 `baseSha..targetCommitSha` 自算 diff，以只读无头模式调评审器，结论必须是 `code-review-v1` 严格 JSON，区间绑定与「有 P0 必须不放行」由 `assertCodeReviewOutcome` 查死。合流由独立导出的 `mergeVerifiedCommits` 完成：按拓扑序 `cherry-pick`，任一步冲突即回滚到 `expectedBaseSha` 并抛 `CodeMergeConflictError`。
- **编排放开与自举核验**：[lead.ts](../src/orchestration/lead.ts) 把 `subtasks[].workflow` 放开为 `LEAD_SUBTASK_WORKFLOWS`，每项都有独立校验器与计划工厂；`verify` 阶段由 `collectSelfHostingCommits` 只读汇总 `code_worktree_delivery` 与 `code_review_delivery` 共享上下文，按子任务拓扑序核对「每个提交都有放行评审且 P0 为 0」，阻断时写 `self_hosting_review_gate` 并让主任务失败；编码子任务给自己「写通过」或其它工作流伪造的记录一律记 `review_forged` 并阻断。
- **全链路 Trace 钻取**：[trace-tree.ts](../src/postgres/trace-tree.ts) 的 `PgTraceTree.readTraceTree` 在 `REPEATABLE READ READ ONLY` 事务里只发 `SELECT`，以 `rootTaskId` 为根沿依赖与委派边展开，逐节点给出 `routing`、`codeArtifacts`、`approvals`、`operationKeys` 与 `delivery` SHA；入参超硬顶（深度 16 / 节点 200）报错，树撞上限截断并记 `*_truncated`，三类缺口如实进 `gaps`，绝不静默截断或编造空对象。
- **业务 Task-Agent Harness 子轨**：[business-track.ts](../src/rsi/business-track.ts) 与 [harness/business/](../harness/business/README.md) 启用 v11 预留的 `business` 作用域，`auditBusinessCandidate` 复用反作弊审计，`evaluateBusinessCandidateGate` 在统计门禁之上只收紧。该子轨**尚未接入服务装配**，当前以模块与回归的形式存在。
- **HTTP API 与 SDK**：新增 `GET /api/v1/tasks/:id/trace-tree`；[SDK](../packages/sdk/src/index.ts) 对应 `getTraceTree`。`agent.code-worktree.v1` 与 `agent.code-review.v1` 只有在 `AAP_CODE_WORKFLOW_ENABLED=1` 时才出现在发现列表并由 Worker 挂载能力。
- **已移除**：v12 引入的分级自动放行（auto-policy）整个模块与 UIG 面板已移除，迁移 [013_auto_release_policies.sql](../migrations/013_auto_release_policies.sql) 按只追加契约保留（见文末表）。

详细契约见[工程 Harness 的 v12 能力](harness.md#十三m3v12自举研发闭环与-trace-钻取)，运维开关与排障见[操作手册](operations.md#m3-受控编码与-trace-钻取运维)。

## v13（M4）多 Worker、零停机迁移护栏与受控优化器

M4（v13）主题是单机可实证的多 Worker 协同、零停机迁移护栏与多轨受控优化器，结构变更只追加迁移 `014`。

- **多 Worker 池与优雅排水**：[014_worker_registry_and_fairness.sql](../migrations/014_worker_registry_and_fairness.sql) 的 `worker_heartbeats` / `worker_step_leases` 两表 + [workers.ts](../src/postgres/workers.ts) 的 `PgWorkerRegistry`（幂等注册、只刷心跳的保活、能力亲和的确定性公平领取、`SKIP LOCKED` 零重复、失联租约回收、粘性 `draining`）。多进程故障转移压测见 [multiprocess-worker-stress.test.ts](../tests/multiprocess-worker-stress.test.ts)。
- **零停机迁移静态门禁**：[check-migration-safety.mjs](../scripts/check-migration-safety.mjs) 覆盖七类破坏性 DDL，并对 PL/pgSQL 美元引号块体递归扫描、对动态 `EXECUTE` 直接拒绝；历史 `002` / `012` 按「文件名 + LF SHA-256 + 违例码白名单」双锁放行。该门禁已并入 `harness-check`，也登记为 `pnpm run migration-check`。
- **多轨受控优化器（纯函数）**：[optimizer-policy.ts](../src/rsi/optimizer-policy.ts) 的 `readMultiTrackSnapshot` + `planNextTrackAllocation`（单轨 STOP 不连坐，确定性 `digest`）+ `auditOptimizerProposal`（七类零放宽拒绝码，阈值放宽强制人工审批）。**不新增表**，只读既有 `rsi_experiments` / `rsi_epoch_budgets`。
- **HTTP/SDK**：`GET/POST /api/v1/workers*`、`GET /api/v1/rsi/optimizer/tracks`、`POST /api/v1/rsi/optimizer/audit-proposal` 与对应 SDK 方法。
- **已移除**：v13 引入的开放领域插件注册中心（`src/plugins/` 与 `plugins/` 根）与 UIG 运行态面板已移除；`TCB_IMMUTABLE_PATHS` 里的 `plugins/` 前缀一并删掉，避免守卫引用不存在的目录。

详细契约见[工程 Harness 的 v13 能力](harness.md#十四m4v13多-worker零停机迁移护栏与受控优化器)。

## v14（M5）高并发本地底座

M5（v14）目前只保留「高并发本地底座」这一项能力，多版本并行开发、隔离预览与集成合流已移除：

- 便携 PG 参数化：`AAP_PG_MAX_CONNECTIONS`（默认 `200`）、`AAP_PG_SHARED_BUFFERS`（默认 `256MB`），非法值 fail-closed；`AAP_WORKER_COUNT` 拉起多 Worker 进程、各写 `.local/worker-<n>.log`。
- [main.ts](../src/server/main.ts) 的 `resolvePoolMax` 按模式计算 `pg.Pool` 上限（`api=32` / `worker=max(32, min(100, 并发+12))` / `rsi=8` / `migrate=2`，`AAP_PG_POOL_MAX` 优先，范围 `1..128`），`DEFAULT_WORKER_CONCURRENCY` 为 `8`，整机建议告警线 `WORKER_RECOMMENDED_CONCURRENCY = 80`，领单空转抖动 `claimIdleDelayMs()` 落在 `[400,600)` 防惊群。
- [bench-types.ts](../src/rsi/bench-types.ts) 把盲测并发上限设为 `MAX_PG_CONCURRENCY = 16`、`MAX_NON_PG_CONCURRENCY = 90`，默认仍保守。

## v17（M7）底座收敛与 RSI 治理闭环

M7（v17）把重复实现、散落的真相源与混在巨石模块里的判据收成一份，并把 RSI 治理面从内存纯函数推到可追溯的持久账本。结构变更只追加迁移 `017`。

- **底座工具收敛（`@aap/core`）**：[canonical.ts](../packages/core/src/canonical.ts) 提供 `canonicalJson`（键按码点序稳定排序、跳过 `undefined`、递归规范化）与 `SECRET_ENV_NAME_PATTERN` / `isSensitiveEnvKey` / `stripSensitiveEnv`，替换掉此前分散在 `src/local`、`src/orchestration`、`src/postgres`、`src/rsi` 的多份私有实现。合并只多剥不少剥，因此任何一侧都不会因合并而放宽。
- **工作流单一真相源**：[workflow-registry.ts](../src/orchestration/workflow-registry.ts) 的 `BUILTIN_WORKFLOW_CAPABILITIES` 是「有哪些工作流、能不能重跑、能不能当子任务」的唯一声明点；`builtinWorkflowEntry` 对未登记的工作流直接抛错（宁可启动失败，也不要「注册了但不知道能不能重跑」）。该模块不 import `src/local/*` 或其它编排模块，不与 `lead.ts` 形成模块环。
- **斩断 `src/postgres → src/orchestration` 反向依赖**：[rerun.ts](../src/postgres/rerun.ts) 改为领域侧自注册（`PgRerun.registerRerunWorkflow`）加可选注入，[trace-tree.ts](../src/postgres/trace-tree.ts) 改用本地默认工作流 ID 加 `options.reviewWorkflowId` 注入；既有的两参 `new PgRerun(pool, tasks)` 调用点零改动。
- **RSI v8 治理闭环**：[017_rsi_governance_and_ledgers.sql](../migrations/017_rsi_governance_and_ledgers.sql) 只追加三张零破坏表：`rsi_stage_transitions`（阶段跃迁不可变账本，`BEFORE UPDATE / DELETE / TRUNCATE` 由触发器直接报错）、`optimizer_proposals`（元提案审计与人审批落库）、`optimizer_schedule_state`（全局单调轮次的严格轮转）。[optimizer-policy.ts](../src/rsi/optimizer-policy.ts) 补每轨 `evaluationSupported` 诚实标注（`uig` / `business` 没有自动盲测沙箱，就不声称支持），[runner.ts](../src/rsi/runner.ts) 把状态与账本写在同一事务并导出可注入依赖的 `runRsiTickOnce`，[roadmap.ts](../src/rsi/roadmap.ts) 的 `completeRoadmapPhase` 在单事务内完成「绑定候选 + 完成评测」。
- **HTTP 路由按域拆分**：[http.ts](../src/server/http.ts) 只留装配、`onRequest` 来源护栏、错误处理、静态首页与任务 SSE；其余路由搬进 [routes/ 目录](../src/server/routes/shared.ts) 的六个域注册模块（[tasks.ts](../src/server/routes/tasks.ts) / [workers.ts](../src/server/routes/workers.ts) / [optimizer.ts](../src/server/routes/optimizer.ts) / [runtime.ts](../src/server/routes/runtime.ts) 等）与 [auth.ts](../src/server/routes/auth.ts) / [shared.ts](../src/server/routes/shared.ts) / [contracts.ts](../src/server/routes/contracts.ts) 三个共享件。`src/server/routes/` 整个目录前缀已登记进 `TCB_IMMUTABLE_PATHS`。
- **高危运维写接口独立凭据**：[auth.ts](../src/server/routes/auth.ts) 的 `createOpsGuard` 要求高危写路由在无 `Origin` 的 CLI/SDK 路径上额外携带 `x-aap-ops-token`，比对先 SHA-256 再 `timingSafeEqual`；未配置 `AAP_OPS_TOKEN` 的部署保持既有语义，不伪造凭据。回归见 [m7-security-and-summary.test.ts](../tests/m7-security-and-summary.test.ts)。
- **已移除**：同一版本引入的集成合流 TAP 判据（`tap-parser.ts`）、通用多选裁决（`tournament.ts`）、并发档位配置中心与 UIG 样式/组件工程均已随子系统移除，见下表。

## 已移除子系统与保留的迁移

`975bc96` 一次性移除了下列子系统，只保留迁移文件（只追加契约要求已应用迁移不可删改）。代码层面它们**不存在**，任何文档若仍把对应能力描述为「已上线」，都应按本节口径修正：

| 子系统 | 原入口 | 现状 | 保留的迁移 |
| --- | --- | --- | --- |
| 前端工作台 UIG（含 M6 双视图大盘、拟人投影、体素工厂、拓扑图、设计系统令牌、独立 UIG 发版通道） | `apps/uig/` | 已移除；观测面由 `aap status` 终端 DAG 承担 | 无（历史带 UI 入口的发行仍可校验、独立装配 UIG 与回滚） |
| 多版本并行开发、隔离预览、集成合流 | `src/postgres/dev-tracks.ts`、`src/orchestration/track-preview.ts`、`src/orchestration/integration.ts`、`src/orchestration/tap-parser.ts` | 已移除；`dev_tracks` / `integration_batches` 表保留但无读写方 | `015`、`016` |
| 分级自动放行（auto-policy） | `src/postgres/auto-policy.ts`、`src/server/routes/auto-policy.ts` | 已移除；不可逆副作用仍由人工审批 + `PgLedger` 硬门禁拦截 | `013` |
| 开放领域插件注册中心 | `src/plugins/registry.ts`、`plugins/` 根 | 已移除 | 无 |
| 并发档位配置中心与 Best-of-N 锦标赛 | `src/orchestration/tournament.ts`、`src/orchestration/concurrency-*.ts` | 已移除；在途锦标赛任务按[升级规则](operations.md#从-v26-升级到-cli-first)收口 | 无 |

`rsi_stage_transitions` / `optimizer_proposals` / `optimizer_schedule_state`（`017`）与 `worker_heartbeats` / `worker_step_leases`（`014`）仍在使用，不属于残留。`rsi_candidates.scope_layer` 的 `uig` 取值同样保留在策略与迁移里，用于把已移除的上游诚实标注为「无自动评测」。
