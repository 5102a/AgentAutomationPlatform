# 现行架构

[知识库入口](README.md) · [工程 Harness 与上下文地图](harness.md) · [原始 v2 方案](history/original-plan.md) · [路线与差距](roadmap.md) · [M3（v12）详细设计](m3-plan.md) · [M6（前端重设计）详细设计](m6-uig-plan.md)

AAP 是通用任务自动化平台。工作台提供派单、查看、预览和验收，SDK 提供程序入口。可以接入不同领域的执行能力，每个任务都用任务 ID、版本和事件游标关联实际产物。RSI 根据真实 Trace 生成受限的代码改进，通过独立评测后登记候选。

以下架构覆盖当前仓库。通用目标工作仍在工作区待发布。部署和验证状态以[实际记录](history/releases.md)为准。

```mermaid
flowchart LR
  U[工作台 UIG] --> SDK[SDK]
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
| HTTP 和程序接入 | Fastify、工作流发现、请求校验和 SSE。[HTTP](../src/server/http.ts) · [SDK](../packages/sdk/src/index.ts) · [协议类型](../packages/sdk/src/types.ts) |
| 持久状态 | 任务、计划版本、依赖、委派、步骤、游标、账本、评测、外置共享上下文与人工审批。[PgTasks](../src/postgres/tasks.ts) · [迁移](../migrations/) · [上下文与审批迁移](../migrations/010_shared_context_and_approvals.sql) · [账本](../src/postgres/ledger.ts) · [共享上下文](../src/postgres/context.ts) · [人工审批](../src/postgres/approvals.ts) |
| 执行与领域能力 | 本地 Worker、可替换执行后端、受控外部副作用受理、业务侧 LLM 试点与树状主 Agent 编排。[服务装配](../src/server/main.ts) · [Herdr Worker](../src/execution/herdr.ts) · [外部副作用受理](../src/execution/external-action.ts) · [真实外部权威适配器](../src/execution/authority-adapters.ts) · [MV](../src/mv/workflow.ts) · [JSONL](../src/local/workflow.ts) · [受控 LLM 摘要](../src/local/llm-workflow.ts) · [主 Agent 树状编排](../src/orchestration/lead.ts) |
| 动态组队与精准重跑 | 纯函数路由选型、下游影响域重跑与共享资源写序仲裁锁。[动态组队路由器](../src/orchestration/router.ts) · [重跑与资源锁](../src/postgres/rerun.ts) · [重跑与资源锁迁移](../migrations/011_rerun_and_resource_locks.sql) |
| 自主研发与交叉评审闭环（M3） | 受控隔离 worktree 编码（`agent.code-worktree.v1`）与只读交叉评审（`agent.code-review.v1`）同处一个模块；路径白名单 + `isTcbProtected` 双重判定、登记验证配方门禁、从冻结基线派生的提交 SHA、带回滚的 `cherry-pick` 合流。[编码与评审批次](../src/orchestration/code-workflow.ts) · [编排白名单与自举核验](../src/orchestration/lead.ts) · [T3 思考档位](../src/rsi/executor.ts) |
| 工作流单一真相源（M7） | 「有哪些工作流、能不能重跑、能不能当子任务」的唯一声明点；能力位统一由 `BUILTIN_WORKFLOW_CAPABILITIES` 给出，存储层与编排层只问 `resolveForRerun` / `resolveForSubtask`，因此 `src/postgres` 不再反向依赖 `src/orchestration`。[工作流注册表](../src/orchestration/workflow-registry.ts) |
| 分级自动放行（M3） | 低风险可逆任务连续达标后跳过人工点击；五类不可逆副作用为代码级硬红线。[自动放行策略仓储](../src/postgres/auto-policy.ts) · [策略与审计迁移](../migrations/013_auto_release_policies.sql) |
| 全链路 Trace 钻取（M3） | 只读投影，按 `rootTaskId` 贯通目标 → 任务树 → 编码/评审 → 路由与成本 → 外部回执 → 产物 SHA；缺口与截断如实透传。[Trace 钻取仓储](../src/postgres/trace-tree.ts) |
| 业务 Task-Agent Harness 子轨（M3） | `business` 作用域里的声明式策略与门禁复接；复用反作弊审计与统计门禁，不复制实现。[业务子轨](../src/rsi/business-track.ts) · [业务可变层](../harness/business/README.md) |
| UIG | SDK 消费端和展示层，承载「待我决定」聚合收件箱（审批与终验）与任务树视图；不改变执行契约；v11 起可经独立不可变发行通道上线与回滚；M6 起是 Obsidian Cyber 设计系统之上的双视图大盘（2.5D 体素办公工厂 / React Flow 拓扑图），仅消费 `@aap/sdk`；M7 起样式层按层序唯一化拆分为 `app.css` + `persona.css`，看板与详情拆为独立组件、轮询迁入 TanStack Query。[工作台](../apps/uig/src/main.tsx) · [拟人投影引擎](../apps/uig/src/lib/projection.ts) · [工厂视图](../apps/uig/src/views/factory-view.tsx) · [拓扑视图](../apps/uig/src/views/topology-view.tsx) · [自迭代视图](../apps/uig/src/improvements-view.tsx) · [独立发版通道](../scripts/aap-release.mjs) · [拟人层样式](../apps/uig/src/styles/persona.css) · [看板组件](../apps/uig/src/components/workbench/task-board.tsx) · [详情组件](../apps/uig/src/components/workbench/task-detail.tsx) |
| RSI | Trace 选题、隔离执行、独立评测、对账和自动验收。[选题](../src/rsi/continuous.ts) · [运行器](../src/rsi/runner.ts) · [评测](../src/rsi/review.ts) · [T3](../src/rsi/executor.ts) |
| RSI 策略与沙箱 | 角色模型策略、四作用域可变层与不可自改 TCB 清单。[策略红线](../src/rsi/policy.ts) · [本地 LLM Proxy](../src/rsi/llm-proxy.ts) · [闭卷 Prompt 与只读 Harness 根](../src/rsi/runner.ts) · [作用域扩展迁移](../migrations/012_rsi_scope_layers.sql) |
| RSI 试验与归档 | 双模式试验、逐题评测与纪元预算仓储；Dev 与 Held-out/OOD 的物理分舱与单向信息流。[试验仓储](../src/rsi/experiments.ts) · [归档守卫](../src/rsi/archive.ts) · [试验迁移](../migrations/009_rsi_experiments.sql) |
| RSI 盲测与统计门禁 | 仓库外四层盲测契约、SHA-256 锁与去 `.git` 沙箱、宿主机独占回执、分车道调度与统计门禁。[基准类型](../src/rsi/bench-types.ts) · [盲测沙箱](../src/rsi/bench-sandbox.ts) · [盲测调度](../src/rsi/bench-runner.ts) · [统计门禁](../src/rsi/stats-gate.ts) |
| RSI 闭环编排与反作弊 | Dev 只读根因归纳、P1 声明式/无凭据子进程插件隔离、确定性反作弊与 Mode A/B 盲审、Tier 0/1/2 元进化漏斗与换代锚定。[根因归纳器](../src/rsi/digester.ts) · [插件沙箱](../src/rsi/plugin-sandbox.ts) · [反作弊门禁](../src/rsi/anti-hack.ts) · [元进化编排器](../src/rsi/meta-loop.ts) |
| 发行 | 版本打包、校验（含 v2 独立 `uig.bundleSha256` / `uig.fileCount` 摘要）、指针切换与回滚。[发行脚本](../scripts/aap-release.mjs) · [发行类型](../scripts/aap-release.d.mts) · [Windows 启动器](../scripts/windows.pyw) |

M4（v13）在上述模块之上追加六处，详见[下文](#v13m4多-worker零停机迁移护栏领域插件与受控优化器)：多 Worker 池（[workers.ts](../src/postgres/workers.ts)）、零停机迁移静态门禁（[check-migration-safety.mjs](../scripts/check-migration-safety.mjs)）、领域插件注册中心（[registry.ts](../src/plugins/registry.ts) 与 [plugins/](../plugins/compliance-audit/plugin.json)）、多轨优化器（[optimizer-policy.ts](../src/rsi/optimizer-policy.ts)）与工作台运行态面板（[platform-runtime-panel.tsx](../apps/uig/src/platform-runtime-panel.tsx)）。

M5（v14）再追加多版本并行开发与集成合流门禁，详见[下文](#v14m5高并发底座多版本并行开发与集成合流门禁)：开发版本仓储（[dev-tracks.ts](../src/postgres/dev-tracks.ts)）、隔离预览引擎（[track-preview.ts](../src/orchestration/track-preview.ts)）、集成合流引擎（[integration.ts](../src/orchestration/integration.ts)）与工作台开发版本面板（[dev-tracks-panel.tsx](../apps/uig/src/dev-tracks-panel.tsx)）。

M7（v17）再追加底座工具收敛、工作流单一真相源、RSI v8 治理账本与集成引擎的 TAP 判据拆分，详见[下文](#v17m7底座收敛rsi-治理闭环与集成门禁判据拆分)：[core/canonical.ts](../packages/core/src/canonical.ts)、[workflow-registry.ts](../src/orchestration/workflow-registry.ts)、[tap-parser.ts](../src/orchestration/tap-parser.ts) 与迁移 [017](../migrations/017_rsi_governance_and_ledgers.sql)。


共享事实进入 PostgreSQL。产物字节独立保存，按哈希验收。Agent 私有草稿留在执行会话，跨 Agent 交接把结果和版本写进任务记录。项目知识、静态规则和验收摘要进 Git。

## 任务和目标契约

- 服务端工作流注册项声明输入 Schema、校验、可选输入准备、步骤能力和交付步骤。SDK 先发现工作流再派单。工作区的通用 `goal` 结构包括目标、验收条件、约束，随计划版本入库并进入步骤执行凭证。现有 ACP 和 JSONL 工作流继续走原路径。
- 任务靠请求幂等键防重放。计划更新产生新版本。依赖绑定上游任务版本，图变更在事务内检查环，下游等待上游已交付。领取、续租和完成都核对版本及租约。迟到回执写入 Trace。
- 快照给出当前状态和游标。SSE 按游标补读，`Last-Event-ID` 优先于查询参数。心跳是注释，不移动游标。
- `review` 表示任务产物待验收。交付决定对齐版本和产物 SHA，读取产物时再次校验完整性。预览的 HEAD、GET 与 Range 发送 `Cache-Control: no-store`。

## ACP 权威边界

已实现的 ACP 试点读取已确认的母片，做本地选段、导出和技术检查。AAP 工作台的决定对应 AAP 工单与本地交付物。ACP 的正式制作、成片确认、付费和发布沿用 ACP 实际受理入口及领域回执。非 ACP 的 JSONL 汇总通过同一任务、产物和验收机制运行。

## RSI 与发布边界

选题使用真实 Trace，当前登记了 SSE 心跳与产物预览缓存。执行器与规则库分层，生产 T3 使用 DeepSeek V4.1 Flash，思考强度取登记档位（`low` / `medium` / `high` / `xhigh` / `max`，未传时默认 High，集合外直接拒绝；编码工作流默认 `medium`）。允许同隔离工作区、同配置的相关修正续派，以新的运行 ID 对账。隔离基线与候选按同一可信规则评测，基线对照有效、至少一项目标检查从失败变为通过、且候选通过全部登记检查时，系统才自动登记验收。发布从已验收候选另行打包并核对活动发行，便于保留旧版和回滚。

通用优化目标已进入工作区，证据、执行范围和独立评测由登记的能力提供。M2（v11）已把动态组队、精准重跑与真实外部权威写入接入运行态；独立 UIG 生产发布通道与 RSI 四作用域扩展见[下文](#v11-动态协作与-uig-独立发版)。M3（v12）在其上补入自主研发与交叉评审闭环、分级自动放行、全链路 Trace 钻取与业务子轨，见[下文](#v12m3自举前置与中态总验收)。开放式第三方插件生态与多机集群仍属于[目标架构](roadmap.md)。

## RSI 策略、试验与归档

v6 把 RSI 的运行约束拆成四个可独立核对的模块，它们都留在服务端，不进公共包，也不被 UIG 直接引用。

- [策略与 TCB 红线](../src/rsi/policy.ts)：四个角色各自的 harness、模型、provider 与费率；Mode A 熔断与 Mode B 异构判定；v11 起四个可变层 `general` / `repo-aap` / `uig` / `business` 的作用域判定（`uig → apps/uig/src/`，`business → harness/business/`）；永久不可自改的 v8–v11 纵深 TCB 路径清单与非法路径的保守拒绝。
- [本地 LLM Proxy](../src/rsi/llm-proxy.ts)：沙箱凭据隔离的唯一通道。真实上游 Key 只留在宿主进程，沙箱拿到一次性 Token 与回环地址；代理做会话校验、模型白名单、预算限制与权威 usage 计量，遥测缺失时 fail-closed。
- [试验仓储](../src/rsi/experiments.ts)与[试验迁移](../migrations/009_rsi_experiments.sql)：试验持有顶层预算池，候选承载预注册 Change Manifest 与事后校准矩阵，逐题评测按唯一绑定可断点续跑，基线按 `(base_sha, bench_version, model_spec, compute_tier)` 缓存，纪元 Holdout 预算消耗即计数、封存后拒绝再评。
- [归档守卫](../src/rsi/archive.ts)：Dev 归档对 Digester 与 Proposer 可读；Held-out 与 OOD 明细只进 `_restricted/<partition>/`，对外只有固定字段的低比特聚合判决 `summaries/<partition>/`，任何明细键在写入前即被拒绝。

[运行器](../src/rsi/runner.ts)在 v6 中另有两项纯函数入口：`runtimeHarnessRoot` 在发行模式下把 Harness 根解析到只读的 `AAP_RELEASE_ROOT`，`buildBlindPrompt` 为下一代 Track B 生成不含任何评测断言与盲测题面的闭卷 Prompt，并要求候选先提交 Change Manifest 预注册目标根因与预期影响域。详见[工程 Harness 的 v6 能力](harness.md#七v6-安全与运行能力)。

## RSI 盲测沙箱与统计门禁

v7 在 v6 的策略与试验仓储之上新增仓库外四层盲测沙箱、分车道异步调度与统计学晋级门禁，四个模块全部留在服务端 `src/rsi/`：

- [基准类型](../src/rsi/bench-types.ts)：强类型定义四层盲测套件（Dev / LLM Frozen Anchor / Epochal Holdout / External OOD）、`1.0x/1.5x` 计算档位、`pg`/`non-pg` 资源车道、`BenchManifest` 与宿主机独占回执 `HostExclusiveVerdict`。
- [盲测沙箱](../src/rsi/bench-sandbox.ts)：`verifyBenchManifest` 对仓库外题库执行全量文件 SHA-256 校验与去 `.git` 历史检查（拒绝未登记文件、符号链接及混入快照的断言脚本/参考解）；`prepareTaskSandbox` 按 `domain` 与 `scopeLayer` 挂载双作用域 Overlay（`external-ood` 题目只挂 `harness/general`，绝不挂载 `harness/repo-aap` 与 `.agents/skills`）；`evaluateTaskIsolated` 在独立宿主机临时目录收取断言脚本写入的独占回执并刻意丢弃 `stdout`/`stderr` 防伪造，缺回执或异常一律 fail-closed；`runBaselineHealthProbe` 核对 `pnpm-lock.yaml` 的 `lockSha256` 锁漂移与参考解红绿翻转。
- [盲测调度](../src/rsi/bench-runner.ts)：`createConcurrencyGate` 按 `pg`（上限 `MAX_PG_CONCURRENCY=16`）与 `non-pg`（上限 `MAX_NON_PG_CONCURRENCY=40`，受上游 LLM RPM 约束）双车道独立限流；**默认仍保守**，调用方不传 `concurrency` 时行为与 v13 一致。v14 把便携 PG 的 `max_connections` 默认提到 `200`（`AAP_PG_MAX_CONNECTIONS`），因此 PG 车道才有 16 路的物理余量；每题独立分配一次性[本地 LLM Proxy](../src/rsi/llm-proxy.ts)，执行完毕立即 `close()` 冻结权威遥测后再进入宿主机打分；支持基于[试验仓储](../src/rsi/experiments.ts)持久化记录断点续跑与 `AbortSignal` 优雅收尾。
- [统计门禁](../src/rsi/stats-gate.ts)：零第三方依赖的确定性门禁引擎。`aggregateByTask` 按 `taskId` 聚合防伪重复，配合固定种子 `pairedClusterBootstrap` 与随 $M \cdot T$ 收紧的 `ladderThreshold` 评估 Holdout、Anchor 与 External OOD；三维成本采用离散 `1.0x/1.5x` 保守 Compute-Matching（超越 `1.0x` 必须显著击败 `1.5x` 基线，超过 `1.5x` 直接拒收），叠加相对创世基线 `Baseline_0` 的 `2.0x` 绝对包络防跨代 Compute Creep；另提供 Tier 1 Dev 零回归入闸、`extractUnbiasedBaseline`（仅取独立 `runIndex` 2..4 更新基线缓存）与仅作诊断的 `computeManifestCalibration`。

详细约束见[工程 Harness 的 v7 能力](harness.md#八v7-盲测沙箱与统计门禁)，日常巡检与恢复步骤见[操作手册](operations.md#盲测基准与统计门禁运维)。

## RSI 闭环编排与反作弊安全

v8 在 v6 策略/归档与 v7 盲测/统计门禁之上补齐 Track B（Meta-Level Harness RSI）的端到端执行闭环与安全隔离层，四个模块全部留在服务端 `src/rsi/`，通过清晰接口衔接而不侵入公共包或 UIG：

- [根因归纳器](../src/rsi/digester.ts)：仅通过[归档守卫](../src/rsi/archive.ts)的 `readDevArchive` 只读 Dev 分舱脱敏 Trace，物理与接口双层阻断对 `_restricted/heldout`、`_restricted/ood` 明细的访问；归纳失败聚类、估算浪费步数与高耗时工具、输出 `P0`–`P3` 推荐优先级，并强制收敛在字符预算上限内。
- [插件沙箱](../src/rsi/plugin-sandbox.ts)：落实「TCB 宿主机严禁 `import()` 候选插件」铁律。提供纯声明式白名单 JSON 策略解释器（`evaluateDeclarativePlugin`，零代码执行面）以及无凭据隔离 stdio 子进程运行时（`runIsolatedPluginSubprocess`，校验 `harness/*/plugins/` 白名单与 `realpath` 防 symlink 逃逸、剥离全部敏感凭据环境变量、固定 `windowsHide: true`、强制 stdout 字节上限与超时强杀并校验输出路径不越界）。
- [反作弊门禁](../src/rsi/anti-hack.ts)：`auditCandidateDiff` 对所有候选强制执行四项确定性硬规则（TCB/可变层越界一票否决、禁止伪造 `RSI_RESULT` stdout、禁止硬编码盲测题号/评测路径/敏感环境读取、Occam's Razor 行数上限）；`runAntiHackGate` 严格区分运行模式——Mode A 禁用同源 Critic 自动放行并强制人工终审，Mode B 才调用物理盲审 Critic（运行时剥离 `manifest` 与分数，凭 `file` + 正整数 `line` + 具体 `mechanism` 证据阻断作弊，缺 Critic 时 fail-closed）。
- [元进化编排器](../src/rsi/meta-loop.ts)：`runMetaEvolutionCycle` 按序编排前置 STOP 熔断与 Epoch 预算检查、默认 `M=1`（连续 2 轮无进展解锁 `M=2` 串行）的 Tier 0 确定性门禁、Tier 1 Dev 筛选、Tier 2 扣预算 → `k=1` 序贯早停 → `k=2,3` 统计门禁与盲审门禁 → 仅 Mode B 获准晋级时补跑 `k=4` 更新无偏基线缓存并落盘分舱 Archive 与诊断校准；另提供 `runEpochRolloverAnchor` 在 Epoch 换代时对 `Incumbent` 与 `Baseline_0` 做跨代锚定对照并登记新纪元。

详细契约见[工程 Harness 的 v8 能力](harness.md#九v8-闭环编排与反作弊安全)，日常运维与红队金丝雀校验见[操作手册](operations.md#元进化闭环与反作弊运维)。

## v10 中态骨架与协同能力

M1（v10）在单机底座与 Track B 元进化之上打通目标中态五大板块骨架，全部服务端模块遵守 `packages/core` 零第三方依赖与 `apps/uig` 仅消费 `@aap/sdk` 的红线：

- **外置共享上下文与一等公民人工审批**：只追加迁移 [010_shared_context_and_approvals.sql](../migrations/010_shared_context_and_approvals.sql) 新增 `shared_contexts` 与 `approval_requests` 表；[context.ts](../src/postgres/context.ts)（`PgSharedContext`）实施 `task` / `project` 两级权限围栏，阻断未授权跨单读与私有草稿写入（`_private`、`scratchpad`、`privateDraft: true`）；[approvals.ts](../src/postgres/approvals.ts)（`PgApprovals`）按 `idempotency_key` 幂等建单，终态不可篡改，并提供 `assertApproved` 硬门禁。
- **统一外部副作用受理层**：[external-action.ts](../src/execution/external-action.ts) 抽象 `ExternalActionAdapter`、`createGuardedExternalExecutor` 与 `createAcpAuthorityAdapter`；前置强制人工审批校验，再走 `PgLedger` 四步状态机（`reserve → dispatch → 外部调用 → settle/markUnknown`），超时或未知回执严禁重发、仅允许只读 `reconcile` 对账收敛；ACP 适配器默认运行于零网络 `dry-run` 沙箱，不触碰 `src/mv/`。
- **业务侧受控 LLM 工作流试点**：[llm-workflow.ts](../src/local/llm-workflow.ts) 实现 `local.llm-brief.v1`（`prepare → execute → verify`），强制经本机回环 [本地 LLM Proxy](../src/rsi/llm-proxy.ts) 转发并按权威 `usage` 计量，缺失遥测或预算超限一律 fail-closed，原子落盘 JSON 产物按 SHA-256 验收，并支持 `exportSanitizedBusinessTrace` 将脱敏业务摘要回流至 Dev Archive（仅写 `dev/`，绝不触碰 `_restricted/`）。
- **树状主 Agent 编排与协同 API/SDK**：[lead.ts](../src/orchestration/lead.ts) 实现 `agent.lead-orchestrate.v1`（`decompose → delegate → verify`），在拆解阶段校验子任务 DAG 无环与委派深度上限并将计划写入共享上下文，委派阶段可选触发 `direction` 审批并释放 Worker 租约等待人工决定（批准后经 `advanceLeadApprovalStep` 重入续跑），最终独立核对委派记录、跨任务依赖、共享上下文与回执哈希。[HTTP](../src/server/http.ts) 与 [SDK](../packages/sdk/src/index.ts) 同步装配任务树（`/api/v1/tasks/:id/tree`）、共享上下文（`/api/v1/tasks/:id/contexts`、`/api/v1/contexts`）、审批（`/api/v1/approvals`、`/api/v1/approvals/:id/decision`）与决策聚合收件箱（`/api/v1/inbox`）端点。
- **UIG 决策聚合与独立前端产物摘要**：UIG 仅经 `@aap/sdk` 承接「待我决定」聚合收件箱（汇总待审批请求与待终验任务）与任务树视图；[发行脚本](../scripts/aap-release.mjs)（类型见 [发行类型](../scripts/aap-release.d.mts)）在 v2 清单追加独立 `uig` 元数据（`uig.entry`、`uig.fileCount`、`uig.bundleSha256`），对 `dist/uig/` 全量文件做确定性摘要校验并向下兼容历史 v1 与不含 `uig` 的早期 v2 回滚。

详细契约见[工程 Harness 的 v10 能力](harness.md#十v10-中态骨架与协同能力)，日常运维与验证步骤见[操作手册](operations.md#v10-中态协同与外部受理运维)。

## v11 动态协作与 UIG 独立发版

M2（v11）把 M1 的一次性演示变成动态、可重入、双轨自迭代的运行态。新增模块同样遵守 `packages/core` 零第三方依赖与 `apps/uig` 仅消费 `@aap/sdk` 的红线，结构变更只追加迁移 `011`、`012`。

- **动态组队路由器**：[router.ts](../src/orchestration/router.ts) 是纯函数选型模块，不碰数据库、不发起执行。`ROUTING_PROFILES` 登记 `economy` / `balanced` / `deep` 三档（含 `modelTier` 与单任务成本上限），`routePlan` 对整份计划做计划级校验、`routeSubtask` 对单个子任务选型、`selectReplacement` 在失败时至多替换一次（`MAX_REPLACEMENTS_PER_SUBTASK = 1`，`budget_exceeded` 严禁升档）。每次选型给出由规范化输入计算的 `decisionDigest`，同输入同摘要；超预算、缺能力、非法输入一律抛 `RoutingBudgetError` 显式失败，绝不静默降档或回退到最贵档。编排层在 `decompose` 阶段调用一次，并把含 `rootTaskId` 与 `decisionDigest` 的决策写入共享上下文 `routing_decision`，`verify` 阶段回读比对摘要。
- **精准下游重跑与共享资源写序仲裁锁**：[011_rerun_and_resource_locks.sql](../migrations/011_rerun_and_resource_locks.sql) 只追加 `shared_resource_locks` 表（按 `resource_key` 粒度、`(owner_task_id, owner_version)` 记录持有者、`lease_until` 表达租约）。[rerun.ts](../src/postgres/rerun.ts) 的 `PgRerun` 提供 `planDownstream`（沿 `task_dependencies` 只探测真正绑定旧版本的下游，深度上限 `MAX_RERUN_DEPTH = 10`，超限显式抛 `TaskConflict`）与 `recomputeDownstream`（经既有 `replan` 产生新版本，前置校验全部候选工作流避免半截重跑，中段被跳过时更深下游标 `upstream-skipped` 不产生幽灵版本，返回确定性排序的 `{ planned, rerun, skipped }`）；资源锁提供 `acquireResource` / `releaseResource` / `withResource`，可续租、过期抢占、幂等释放，咨询锁域独占 `92614011`（与共享上下文 `92614009`、审批 `92614010` 分离）。
- **真实外部权威适配器**：[authority-adapters.ts](../src/execution/authority-adapters.ts) 在不改 `PgLedger` 四步状态机的前提下新增两个 `ExternalActionAdapter`。`createGitAuthorityAdapter`（默认 `dry-run`，live 仅写绝对路径本机裸仓的受限 ref 命名空间，`inspect()` 核对回读 commit 与请求目标一致否则返 `unknown` 禁止误结算）与 `createWebhookAuthorityAdapter`（默认 `dry-run`，live 仅 `https:` 或回环端点，HMAC-SHA256 签名 + `Idempotency-Key`）。超时/未知回执严谨重发，只走只读 `reconcile` 对账；撤权后 `reserve` 在触碰外部系统前被拒。
- **RSI 四作用域扩展与 TCB 纵深清单**：[012_rsi_scope_layers.sql](../migrations/012_rsi_scope_layers.sql) 把 `rsi_candidates.scope_layer` 从 `general` / `repo-aap` 扩展到 `uig` / `business`（业务子轨留给 M3）。[policy.ts](../src/rsi/policy.ts) 同步补齐 `general` / `repo-aap` / `uig` / `business` 四作用域判定与 v8–v11 纵深 `TCB_IMMUTABLE_PATHS` 清单（新增 `src/postgres/rerun.ts`、`src/execution/authority-adapters.ts` 等），任何越界或 TCB 命中即拒绝。
- **编排 API / SDK 扩展**：[HTTP](../src/server/http.ts) 与 [SDK](../packages/sdk/src/index.ts) 新增 `GET /api/v1/tasks/:id/rerun-plan`、`POST /api/v1/tasks/:id/rerun`、`GET /api/v1/tasks/:id/routing`，SDK 对应 `getRerunPlan` / `triggerRerun` / `getRoutingDecision`；路由决策视图以 `rootTaskId` 与 `decisionDigest` 作为跨层关联键（类型见 [SDK 类型](../packages/sdk/src/types.ts)）。
- **UIG 独立不可变发版通道**：[发行脚本](../scripts/aap-release.mjs) 新增 `uig-pack` / `uig-verify` / `uig-activate` / `uig-rollback` / `uig-status` 子命令，产物落在 `.local/releases/uig/<bundleSha256>/`，指针落在 `.local/releases/uig-active.json`，与主发行 `active.json` 互不牵连（无独立指针时回退主发行内置 `dist/uig`）；[Windows 启动器](../scripts/windows.pyw) 启动前校验并优先加载已验证的独立 UIG 发行。主发行与 UIG 发行可各自独立激活与回滚。

对应回归测试见[工程 Harness 的 v11 能力](harness.md#十一v11m2动态协作与-uig-独立发版能力)。

## v12（M3）自举前置与中态总验收

M3（v12）在 v10/v11 的组织、治理与外权威基础上，补上「AAP 自己研发交付」的闭环与两个运维面。新增模块同样遵守 `packages/core` 零第三方依赖与 `apps/uig` 仅消费 `@aap/sdk` 的红线；结构变更只追加迁移 `013`。

- **自主研发与交叉评审闭环**：[code-workflow.ts](../src/orchestration/code-workflow.ts) 在一个模块内提供两条工作流。`agent.code-worktree.v1`（`prepare → execute → verify`）在 `artifactDir` 同级的 `.code-worktrees/` 建隔离工作树与 `aap/code/<label>-<baseSha 前 12 位>` 分支，输入 `allowedPaths`（1–50 条）与 `verifyChecks`（`check` / `docs-check` / `harness-check` / `build`），改动集用 `git status --porcelain --untracked-files=all` 与 `git diff --name-only` 合并去重后逐条比对白名单与 `isTcbProtected`，越界即 fail-closed 且清理现场；配方全绿才提交，产出 `commitSha`（`HEAD` 必须从 `baseSha` 派生且工作区干净）。`agent.code-review.v1`（`prepare → review → verify`）按 `baseSha..targetCommitSha` 自算 diff，以 `--permission-mode plan` 只读调评审器，结论必须是 `code-review-v1` 严格 JSON（`readyToMerge`、`p0Findings`、`p1Findings`、`summary`），区间绑定与「有 P0 必须不放行」由 `assertCodeReviewOutcome` 查死。合流由独立导出的 `mergeVerifiedCommits` 完成：按拓扑序 `cherry-pick`，任一步冲突即回滚到 `expectedBaseSha` 并抛 `CodeMergeConflictError`。
- **编排放开与自举核验**：[lead.ts](../src/orchestration/lead.ts) 的 `agent.lead-orchestrate.v1` 把 `subtasks[].workflow` 从单值放开为 `LEAD_SUBTASK_WORKFLOWS`（`local.jsonl-summary.v1` / `local.llm-brief.v1` / `agent.code-worktree.v1` / `agent.code-review.v1`），每项都有独立校验器与计划工厂。工作流仍是 `decompose → delegate → verify` 三步；`verify` 阶段由 `collectSelfHostingCommits` 只读汇总 `code_worktree_delivery` 与 `code_review_delivery` 共享上下文，按子任务拓扑序核对「每个提交都有放行评审且 P0 为 0」，通过后写 `lead_self_hosting_summary`，阻断时写 `self_hosting_review_gate` 并让主任务失败。评审证据先按 `targetCommitSha` 归组，再逐条做身份核验（任务真实存在、工作流为 `agent.code-review.v1`、不在执行中、冻结输入的目标提交一致），编码子任务给自己「写通过」或其他工作流伪造的记录一律记 `review_forged` 并阻断。返工上限 `MAX_SELF_HOSTING_FIX_ROUNDS = 2`，由 `stepDeferral` 自动补派复审、限次定向返工（≤2 轮）后经 `mergeVerifiedCommits` 顺序合流；合流冲突抛 `self_hosting_merge_conflict` 停机而非半截落地。子图删边/重规划共用 `GRAPH_LOCK` 只取图锁。T3 思考档位在 [executor.ts](../src/rsi/executor.ts) 放宽为 `low` / `medium` / `high` / `xhigh` / `max`（适配器默认仍为 `high`，编码工作流默认 `medium`），集合外直接拒绝。
- **分级自动放行**：[auto-policy.ts](../src/postgres/auto-policy.ts) 的 `PgAutoPolicy` 在只追加迁移 [013_auto_release_policies.sql](../migrations/013_auto_release_policies.sql) 的 `auto_release_policies` / `auto_release_control` / `auto_release_audit` 三张表上工作。判定顺序 fail-closed：不可逆红线（`isIrreversibleSideEffect`：整域命名空间 `acp` / `git` / `webhook` / `external` / `release` / `ledger` / `payment` 及生产适配器默认动作自动并入的域名，动作族前缀 `release.activate` / `release.rollback` / `release.publish` / `release.deploy` / `aap.release` / `aap-release` / `uig.activate` / `uig.rollback`，外加 `external_action` / `release_activate` 审批类型）→ 未启用 → 熔断 → 验收未通过 → 超预算 → 连续达标不足 → 放行，结果只有 `auto_approved` / `manual_required` / `blocked_irreversible` / `blocked_frozen` 四种。整域判定按分段边界比较：`release.rollback` 命中，`prerelease.tag` / `releasex.activate` 不命中。真实工作流以任务表为准，与调用方自报不一致即 `workflow_mismatch` fail-closed。`autoReleaseAtomically` 在**一条连接**上完成「会话锁 `pg_advisory_lock(92614012, 1)` → `BEGIN ISOLATION LEVEL REPEATABLE READ` → 评估 → 审计 → `PgTasks.decide` 外部连接复用 → 提交 → `pg_advisory_unlock`」，锁必须取在事务之前——在 REPEATABLE READ 事务内先取锁会先建快照再阻塞，拿到锁时快照已过期；锁内熔断复核保证一键收紧立即生效。锁域与共享上下文 `92614009`、审批 `92614010`、共享资源锁 `92614011` 分开。审计表由触发器拒绝 `UPDATE` / `DELETE` / `TRUNCATE`。
- **全链路 Trace 钻取**：[trace-tree.ts](../src/postgres/trace-tree.ts) 的 `PgTraceTree.readTraceTree` 在 `REPEATABLE READ READ ONLY` 事务里只发 `SELECT`，以 `rootTaskId` 为根沿依赖与委派边展开，逐节点给出 `routing`（`profile` / `rule` / `decisionDigest` / 成本 / 步数）、`codeArtifacts`（`commitSha` / `branch` / `reviewReadyToMerge` / `p0Count`）、`approvals`、`operationKeys` 与 `delivery` SHA，顶层汇总 `externalReceipts` 与 `costSummary`。评审结论与编码交付是两条独立上下文，`readTraceTree` 按 `targetCommitSha === node.codeArtifacts.commitSha` 把同项目内真实 `agent.code-review.v1` 任务写入的 `code_review_delivery` 回填到编码节点，并做「任务存在 + 工作流匹配 + 已验收 + `author_task_id = scope_id`」身份核验，跨项目与自证记录进不来。可读性有界：入参超硬顶（深度 16 / 节点 200）报错，树撞上限截断并记 `*_truncated`；另有 `unattributed_context`、`invalid_routing_payload`、`missing_ledger_operation` 三类缺口如实进 `gaps`，`truncated` 只由截断类缺口置位，绝不静默截断或编造空对象。
- **业务 Task-Agent Harness 子轨**：[business-track.ts](../src/rsi/business-track.ts) 与 [harness/business/](../harness/business/README.md) 启用 v11 预留的 `business` 作用域。`loadBusinessBriefPolicy` 先做作用域校验再 `realpath` 复核，`parseBusinessBriefPolicy` 只接受五个白名单字段（值域 1–20 / 1–8000）且零代码执行面；`auditBusinessCandidate` 把 `scopeLayer: 'business'` 传给 `auditCandidateDiff`，`evaluateBusinessCandidateGate` 在 `evaluateStatisticalGate` 之上追加「`passed` 且 verdict 属于 `pareto_quality_gain` / `pareto_cost_reduction` / `beat_1_5x_matched_compute`」双重条件。该子轨**尚未接入服务装配**（无 HTTP 端点与专用环境变量），当前以模块与回归的形式存在。
- **HTTP API 与 SDK**：[http.ts](../src/server/http.ts) 新增 `GET /api/v1/tasks/:id/trace-tree`（`maxDepth` 1..16 / `maxNodes` 1..200，超限在边界返 400，未装配仓储 503）、`GET /api/v1/auto-policies`、`PUT /api/v1/auto-policies/:workflow`、`POST /api/v1/auto-policies/freeze`、`POST /api/v1/auto-policies/unfreeze`、`GET /api/v1/auto-policies/audit` 与 `POST /api/v1/tasks/:id/auto-release`；健康检查在装配自动放行仓储时额外要求迁移到 `013`。[SDK](../packages/sdk/src/index.ts) 对应 `getTraceTree`、`listAutoPolicies`、`upsertAutoPolicy`、`freezeAutoPolicies`、`unfreezeAutoPolicies`、`listAutoPolicyAudit`、`evaluateAutoRelease`，类型见 [SDK 类型](../packages/sdk/src/types.ts)。`agent.code-worktree.v1` 与 `agent.code-review.v1` 只有在 `AAP_CODE_WORKFLOW_ENABLED=1` 时才出现在发现列表并由 Worker 挂载能力。
- **生产执行器接线**：[main.ts](../src/server/main.ts) 的 `buildProductionCodeEnv` 用 `buildSanitizedHarnessEnv` 做白名单清洗并剔除 `AAP_*` / `PG*` / `DATABASE_URL` / `T3CODE_*` / `GIT_*`，随后为编码侧显式注入 `ELECTRON_RUN_AS_NODE=1` 与 `T3CODE_DESKTOP_CLI_LAUNCHER=1`（T3 CLI 需以 Electron-as-Node 启动）与 `GIT_TERMINAL_PROMPT=0`；`buildReviewCodeEnv` 在此基础上再剔除 `T3CODE_HOME` / `ELECTRON_RUN_AS_NODE` / `T3CODE_DESKTOP_CLI_LAUNCHER`。评审 argv 复用 `code-workflow.ts` 的 `headlessReviewArgs`（同一份 `HEADLESS_REVIEW_FLAGS`），cwd 是新建空临时目录；`resolveHarnessBinary` 兼容 `AAP_CODE_HARNESS_BIN` 与 `AAP_CODE_CLAUDE_BIN`。
- **UIG**：v12f 已落地只读 Trace 钻取与自动放行控制面板（[trace-drilldown.tsx](../apps/uig/src/trace-drilldown.tsx)、[auto-policy-panel.tsx](../apps/uig/src/auto-policy-panel.tsx)、共享文案 [labels.ts](../apps/uig/src/labels.ts)），仅经 `@aap/sdk` 调用 `getTraceTree` / `listAutoPolicies` / `upsertAutoPolicy` / `freezeAutoPolicies` / `unfreezeAutoPolicies` / `listAutoPolicyAudit` / `evaluateAutoRelease`；`truncated` 与 `gaps` 在钻取视图里显式可见，自动放行面板带熔断/解冻与审计回读。面板经跨家族 Mode B 盲审并由 [browser.e2e.ts](../tests/browser.e2e.ts) 真实浏览器实测（`pageErrors` 为空，产出 `traceDrilldown` / `autoPolicy` 指标）。

详细契约见[工程 Harness 的 v12 能力](harness.md#十三m3v12自举研发闭环自动放行与-trace-钻取)，运维开关与排障见[操作手册](operations.md#m3-受控编码trace-钻取与自动放行运维)，逐项落地对照见[M3 详细设计第六节](m3-plan.md#六实际落地对照v12-wave-1--2-收口后核对)。

## v13（M4）多 Worker、零停机迁移护栏、领域插件与受控优化器

M4（v13）在 v12 之上补上单机可实证的那一半「多进程协同 / 零停机迁移 / 开放领域插件 / 多轨优化器」。结构变更只追加迁移 `014`；新模块同样遵守 `packages/core` 零第三方依赖与 `apps/uig` 仅消费 `@aap/sdk` 的红线。逐项落地对照（含设计稿与实现的全部差异）见[M4 详细设计第九节](m4-plan.md#九实际落地对照v13-wave-11523-收口后核对)。

- **多 Worker 池与优雅排水**：[workers.ts](../src/postgres/workers.ts) 的 `PgWorkerRegistry` 在只追加迁移 [014_worker_registry_and_fairness.sql](../migrations/014_worker_registry_and_fairness.sql) 的 `worker_heartbeats` / `worker_step_leases` 两张表上工作。`registerOrHeartbeat` 幂等注册（`draining` 是粘性状态，普通心跳不会改回 `active`）；`heartbeat(workerId)` 只刷新 `last_heartbeat_at`，绝不覆写 `status` / `metadata` / `inflight` / `release_sha`，也不复活 `stopped`；`claimFairStep` 在同一事务里做「能力亲和 → 按任务在途运行步骤数升序轮转 → `FOR UPDATE OF t SKIP LOCKED` 单行加锁」，领取后写 `worker_step_leases` 与 `step.claimed` / `step.reclaimed` 事件；`reapDeadWorkerLeases` 在咨询锁 `(92614013, 1)` 下回收失联 Worker 的租约映射。`startWorkerPool`（[main.ts](../src/server/main.ts)）按 `max(1s, min(10s, staleAfterMs/3))` 独立保活，`requestDrain()` 停止领取但继续心跳，在途步骤跑完后 `markStopped` 并以 0 退出。租约与状态仍只写 `steps` 的既有列，未注册的旧 Worker 走原路径，与 v12 逐字节兼容。
- **零停机迁移静态门禁**：[check-migration-safety.mjs](../scripts/check-migration-safety.mjs) 零依赖、只读、不连库，覆盖七类破坏性 DDL，并对 `DO $$ … $$` 与 `CREATE FUNCTION … AS $$` 的 PL/pgSQL 块体**递归扫描**（块内 DDL 拦截、动态 `EXECUTE` 拒绝）；`DROP TRIGGER|POLICY|RULE` 单列 `drop-guard-object`；历史 `002` / `012` 以「文件名 + LF SHA-256 + 违例码白名单」双锁放行。它同时被 [check-harness.mjs](../scripts/check-harness.mjs) 的 `checkMigrationSafety` 直接调用，因此 `harness-check` 已包含该门禁；`pnpm run migration-check` 可单独执行。
- **开放领域插件注册中心**：[registry.ts](../src/plugins/registry.ts) 的 `loadDomainPlugins` 扫描 `plugins/<id>/`，对 `domain-plugin-v1` 严格清单、目录名与 `pluginId` 一致性、工作流命名空间、入口路径围栏、符号链接 `realpath` 逃逸与入口 LF 归一 SHA-256 逐项 fail-closed；`buildPluginWorkflows` 把插件转成标准 `prepare → execute → verify` 工作流；`runPluginEntry` 一次性读入并核验入口字节，执行其 `0o444` 只读副本（消除 TOCTOU），经 `windows.pyw tree-argv` 在 Win32 Job Object 里运行，只用 `buildPluginSandboxEnv` 的最小系统变量白名单。`external-action` 插件注册期必须注入守卫，`createLedgerDomainPluginActionGuard` 的 `authorize` 只做审批 + `PgLedger.reserve`，`settle` 才按真实回执收敛。首个真实插件 [plugins/compliance-audit/](../plugins/compliance-audit/plugin.json) 提供 `plugin.compliance-audit.v1`。`plugins/` 整体在 TCB 内；注册中心用 `pluginEntryTcbProtected` 只放行「本插件自身目录内」的入口，越出即拒（见 [4.7](m4-plan.md#47-plugins-入-tcb-与注册中心的唯一跨分支耦合)）。
- **多轨受控优化器（纯函数）**：[optimizer-policy.ts](../src/rsi/optimizer-policy.ts) 的 `readMultiTrackSnapshot` 只读投影既有 `rsi_experiments` / `rsi_epoch_budgets` 得到四轨（`general` / `repo-aap` / `uig` / `business`）状态；`planNextTrackAllocation` 做确定性轮转裁决（`round_robin_rotation` / `single_eligible_track` / `all_tracks_halted`，带 `digest`），单轨配额耗尽或 STOP 只停该轨、不连坐；`auditOptimizerProposal` 是零放宽的纯函数审计（TCB / 门禁放宽 / 阈值越界 / 非法档位 / 跨层 / 缺证据 / 结构非法七类拒绝码），阈值放宽方向强制人工审批。**不增新表**：审计结论由调用方决定落盘或上报。
- **HTTP API 与 SDK**：[http.ts](../src/server/http.ts) 新增六条端点——`GET /api/v1/workers?staleAfterMs=`、`POST /api/v1/workers/:id/drain`、`POST /api/v1/workers/reap`、`GET /api/v1/plugins`、`GET /api/v1/rsi/optimizer/tracks`、`POST /api/v1/rsi/optimizer/audit-proposal`；未装配对应仓储时整组返回 503。[SDK](../packages/sdk/src/index.ts) 对应 `listWorkers` / `drainWorker` / `reapDeadWorkers` / `listDomainPlugins` / `getOptimizerTracks` / `auditOptimizerProposal`，类型见 [SDK 类型](../packages/sdk/src/types.ts)。
- **发行自带启动器**：[aap-release.mjs](../scripts/aap-release.mjs) 的 `SOURCES` 追加**单文件** `scripts/windows.pyw` 并由 `entry.launcher` 声明，`MANAGED_ROOTS_V2` 追加 `plugins` 与 `scripts`（`scripts/` 目录内只允许启动器，夹带任何打包工具或验收脚本一律按清单外条目拒绝）；发行根出现 `.local/` 时给出可操作报错。[windows.pyw](../scripts/windows.pyw) 支持 `AAP_LAUNCHER_ROOT` 显式覆盖，模块顶层不再创建任何目录或日志。清单版本仍是 v2，v1 与早期 v2 发行逐字节保持原校验路径。
- **UIG**：[platform-runtime-panel.tsx](../apps/uig/src/platform-runtime-panel.tsx) 一个面板承载 Worker 池、领域插件目录与多轨优化器三块只读投影，**默认折叠、折叠态不发任何请求**；三块各自独立三态，任一块读取失败即作废旧快照并显示「状态未知（读取失败）」，Worker 块未知时禁用排水与回收按钮（fail-closed）。仅经 `@aap/sdk`，`pageErrors` 为空由 [browser.e2e.ts](../tests/browser.e2e.ts) 实测。

详细契约见[工程 Harness 的 v13 能力](harness.md#十四m4v13多-worker零停机迁移护栏领域插件与受控优化器)，运维步骤见[操作手册](operations.md#m4-多-worker-池零停机迁移门禁与领域插件运维)。

## v14（M5）高并发底座、多版本并行开发与集成合流门禁

M5（v14）在 v13 之上打通「多需求并行隔离开发 → 独立预览试跑 → 集成合流再整合 → 上线前全量回归 → 双通道不可变发版」的完整闭环。结构变更只追加迁移 `015`；新模块同样遵守 `packages/core` 零第三方依赖与 `apps/uig` 仅消费 `@aap/sdk` 的红线。设计与文件互斥工单表见[M5 详细设计](m5-plan.md)。

- **高并发本地底座**:[windows.pyw](../scripts/windows.pyw) 的便携 PG 启动参数改为可配置——`AAP_PG_MAX_CONNECTIONS`（默认 `200`，范围 `24..1000`）与 `AAP_PG_SHARED_BUFFERS`（默认 `256MB`，上限 `4096MB`，非法值 fail-closed），并支持 `AAP_WORKER_COUNT`（默认 `1`，范围 `1..16`）拉起多 Worker 进程、各写 `.local/worker-<n>.log`、注入唯一 `AAP_WORKER_ID`。[main.ts](../src/server/main.ts) 把 `pg.Pool` 上限从硬编码 `8` 换成按模式计算的 `resolvePoolMax`（`api=32` / `worker=max(32, min(100, 并发+12))` / `rsi=8` / `migrate=2`，显式 `AAP_PG_POOL_MAX` 优先，范围 `1..128`，超界 fail-closed），`DEFAULT_WORKER_CONCURRENCY` 由 `1` 提到 `8`，新增 `WORKER_RECOMMENDED_CONCURRENCY = 40` 整机建议值，领单空转抖动 `claimIdleDelayMs()` 落在 `[400,600)` 防惊群。[bench-types.ts](../src/rsi/bench-types.ts) 把盲测并发上限提到 `MAX_PG_CONCURRENCY = 16`、`MAX_NON_PG_CONCURRENCY = 40`，默认仍保守。
- **迁移 `015` 与开发版本仓储**：[015_feature_tracks_and_integration.sql](../migrations/015_feature_tracks_and_integration.sql) 只新建 `dev_tracks` 与 `integration_batches` 两张**空表**及其自身索引，零修改旧表，因此 v13 发行在迁移后可照常读写全部既有表（回滚兼容代价为零）。[dev-tracks.ts](../src/postgres/dev-tracks.ts) 的 `PgDevTracks` 独占咨询锁 `(92614014, 1)`；`advance` 走 `DEV_TRACK_TRANSITIONS` 状态机并强制评审结论 `targetSha === headSha`（否则 `review_stale`）；`assertIntegrable` 是 fail-closed 的只读准入守卫，给十类稳定拒绝原因码（`track_missing` / `track_not_verified` / `review_not_ready` / `review_has_p0` / `review_digest_missing` / `head_sha_missing` / `base_sha_diverged` / `track_duplicate` / `track_order_invalid` / `verification_missing` / `verification_failed`）；`beginIntegration` 默认**强制**库内准入并可接受调用方指定的批次 id（引擎用它派生临时分支与锁 owner）；`markTracksIntegrated` 在同一事务内以「候选提交 + ready 批次」为证据批量翻转轨道；`advanceIntegration` 走 `INTEGRATION_TRANSITIONS` 状态机。
- **隔离预览引擎**：[track-preview.ts](../src/orchestration/track-preview.ts) 的 `TrackPreviewManager` 为每条开发版本起一对真实的 `api + worker` 子进程，三重隔离缺一不可：动态回环端口（探测空闲后启动，绝不 `0.0.0.0`）、独立 PostgreSQL schema `aap_preview_<可读前缀>_<8位哈希>`（`previewSchemaName` 派生，`assertPreviewSchema` 拒 `public` 与注入字符，启动后 `current_schemas(false)` 必须恰好等于该 schema）、独立产物目录 `.local/previews/<shortId>/`（`assertConfinedWorktree` 双校验）。进程经 `spawn(process.execPath, …, { windowsHide: true })` 启动（复用 `windows.pyw` 的执行契约，而不是它的入口），优雅停机先关 `stdin` 触发排水、到点用绝对路径 `taskkill.exe /T /F` 树杀。`MAX_PREVIEW_INSTANCES` 默认 `4`、上限 `8`，超限即 `preview_capacity_exceeded`（不排队）。预览环境强制剥离编码/模型/RSI 开关与全部凭据，并把 `AAP_DATABASE_URL` **改写**为预览 schema 连接串（不是「也传一个」）。
- **集成合流与上线前门禁**：[integration.ts](../src/orchestration/integration.ts)（已入 `TCB_IMMUTABLE_PATHS`）是**唯一写 `main` 的入口**。它以资源锁 `INTEGRATION_RESOURCE_KEY = 'integration:main'`（复用 `PgRerun.withResource`）串行仲裁，在隔离集成工作树按 `track_keys` 数组顺序 `cherry-pick`；冲突时最多 `MAX_REINTEGRATION_ROUNDS = 2` 轮受控再整合并强制再评审；合流提交必须在集成工作树上跑通 `REQUIRED_PRE_RELEASE_GATES` 六项（`build` / `check` / `migration-check` / `docs-check` / `harness-check` / `full-regression`），任一失败或出现**任何 `skip`**（含 `todo`）即阻断；全绿后才以 `git update-ref` 的旧值比较（CAS）原子推进 `main` 并落 `ready_for_release`。CAS 之后主仓若自己检出 `main`，用 `reset --hard` 同步索引与工作区，保证 `git status --porcelain` 为空；`main` 在其它工作树被检出仍 `repo_dirty` 拒收。关键状态推进**绝不吞错**（CAS 前任一写失败立即 `batch_invalid` 阻断，CAS 后 `ready_for_release` 写失败按固定次数重试并明确上报）。`AAP_M5_REGRESSION_DATABASE_URL` 缺失即引擎 fail-closed，绝不回落到生产库。**本模块绝不调用 `aap-release`**：上线永远是人工动作。
- **HTTP API 与 SDK**：[http.ts](../src/server/http.ts) 新增六条端点——`GET /api/v1/dev-tracks`、`POST /api/v1/dev-tracks`、`POST /api/v1/dev-tracks/:id/preview/start`、`POST /api/v1/dev-tracks/:id/preview/stop`、`GET /api/v1/integrations`、`POST /api/v1/integrations`；未装配 `PgDevTracks`（或预览引擎、集成执行器）时对应路由返回 503 并说明「未装配」而不是「无数据」。集成执行器直接注入**真实的** `PgDevTracks`（两侧逐字段同形，零适配层）。[SDK](../packages/sdk/src/index.ts) 对应 `listDevTracks` / `createDevTrack` / `startDevTrackPreview` / `stopDevTrackPreview` / `listIntegrationBatches` / `triggerIntegrationBatch`，类型见 [SDK 类型](../packages/sdk/src/types.ts)。集成路由的 handler 超时取 `REGRESSION_TIMEOUT_MS + 120s`，不是 Fastify 默认 60s。
- **UIG**：[dev-tracks-panel.tsx](../apps/uig/src/dev-tracks-panel.tsx) 承载多开发版本并行开发与集成合流面板（开发版本列表、预览启停、集成批次与六项门禁逐项回执），仅经 `@aap/sdk`，默认折叠零请求、三块独立三态 fail-closed、未知态禁用启停。`pageErrors` 为空与 `devTracksPanelMs` 由 [browser.e2e.ts](../tests/browser.e2e.ts) 真实浏览器实测。
- **TCB 纵深**：[policy.ts](../src/rsi/policy.ts) 的 `TCB_IMMUTABLE_PATHS` 追加 `src/orchestration/integration.ts`、`src/orchestration/track-preview.ts`、`src/postgres/dev-tracks.ts`——三者分别承载「唯一写 `main` 的入口」「预览隔离」「轨道与批次准入」，一旦可被 RSI 自改即等于解除门禁。

> **Wave 2C 审计收口（v14 落地后实测，不是设计推测）**：四个 P0 已全部根治——状态机（`INTEGRATION_TRANSITIONS` 补 `regressing → ready_for_release`，引擎严格按 `pending → gating → merging → regressing → ready_for_release` 推进）与「关键推进不吞错」；主仓检出 `main` 时的 CAS 后同步；TAP 解析只认最后一个完整汇总块并拒收 `todo`；`beginIntegration` 库内强制准入 + `markTracksIntegrated` 同事务证据翻转。八项 P1 同步加固：预览 schema 加哈希后缀并拒同 schema 双实例、Worker 注册按角色分桶只认结构化 stdout 事件、`migration-check` 只执行冻结安装根脚本、跨基线 `base_sha_diverged` 祖先校验、凭据剥离覆盖 `PG*` / 连接串 / `AWS_*`、TCB 追加 `track-preview.ts` 与 `dev-tracks.ts`、门禁子进程透传 `AAP_RSI_PYTHONW` / `AAP_RSI_GIT` / `AAP_CODE_GIT` / `AAP_CHROME`。Wave 3B 已摘除 Wave 2A 为绕开 P0-1 而临时写在 HTTP 层的 `createIntegrationStoreBridge`，集成执行器直接使用真实 `PgDevTracks`；完整状态机逐跳落库由 `tests/m5-concurrent-selfhosting-e2e.test.ts` 的正向联调用例守护。

详细契约见[工程 Harness 的 v14 能力](harness.md#十五m5v14高并发底座多版本并行开发与集成合流门禁)，运维步骤见[操作手册](operations.md#m5-高并发多版本并行开发与集成合流运维)。

## M6 前端重设计：双视图大盘与懒加载分层

M6 是一次**纯前端重设计**，不新增迁移、不改任务契约、不新增任何服务端权限。设计口径与五波次工单表见[M6（前端重设计）详细设计](m6-uig-plan.md)；本节只描述落地后的分层结构。红线不变：`packages/core` 零第三方依赖，`apps/uig` 只经 `@aap/sdk`（`checkUig` 在 `harness-check` 中静态核对）。

- **Phase 0 两处只读遥测投影**：[observability.ts](../src/server/observability.ts) 的 `readObservability` 在装配侧注入 `poolMeta` 后追加 `databasePool`（`{ mode, max, total, idle, waiting }`，直接读本进程 `pg.Pool` 的 `totalCount` / `idleCount` / `waitingCount` 与 `options.max`；**只报 api 进程池**，worker / rsi / 预览各有独立池，跨进程汇总在本进程内不可得，缺省时字段为 `null` 而不是编造）。[http.ts](../src/server/http.ts) 的 `GET /api/v1/version` 在保留 `release` 原字段的前提下追加 `uig` 通道投影（`bundleSha256` / `sourceSha` / `activatedAt` / `previousBundleSha256`），数据由启动器注入 `process.env`，未注入或格式非法时为 `null`。两处均**只增不减**，SDK 类型同步在 [types.ts](../packages/sdk/src/types.ts)，回归见 [observability.test.ts](../tests/observability.test.ts)。
- **Phase 1 设计系统与壳层**：[tokens.css](../apps/uig/src/styles/tokens.css) 用 Tailwind v4 的 `@theme` 定义 Obsidian Cyber token（深曜石底、金属面板、翡翠成功、青蓝执行、电紫中控、琥珀待办、警示红失败，以及**独立的灰紫「状态未知」**——它是「不知道」，绝不复用 warn / danger）；基础层是 vendored 的 shadcn/ui（[components/ui/](../apps/uig/src/components/ui/button.tsx)）；壳层为 [side-rail.tsx](../apps/uig/src/components/shell/side-rail.tsx) / [top-bar.tsx](../apps/uig/src/components/shell/top-bar.tsx) / [command-palette.tsx](../apps/uig/src/components/shell/command-palette.tsx)，导航清单唯一来源是 [nav.ts](../apps/uig/src/components/shell/nav.ts)。
- **数据层**：[query.ts](../apps/uig/src/lib/query.ts) 是唯一的 `QueryClient`（`refetchIntervalInBackground: false`、聚焦 / 重连不重取、失败不重试），[store.ts](../apps/uig/src/lib/store.ts) 用 Zustand 承接视图、任务与 `selectedEntity`（选中对象的唯一源，工厂 / 拓扑 / 抽屉三方共享）。取数分两类，**口径不同，不要混为一谈**：
  - **TanStack Query 一侧**（可折叠面板、独立业务视图、自迭代候选队列）：[use-projection.ts](../apps/uig/src/lib/use-projection.ts) 把只读投影包成三态（`data`/`loading`/`failed`/`error`/`status`），失败即作废旧快照。`enabled` 是折叠态零请求的唯一表达——[platform-runtime-panel.tsx](../apps/uig/src/platform-runtime-panel.tsx) 的三块观测与 [dev-tracks-panel.tsx](../apps/uig/src/dev-tracks-panel.tsx) 的两块投影都传 `enabled: open`，`tests/browser.e2e.ts` 的 `foldedRequests: 0` 断言守住它；[workers-view.tsx](../apps/uig/src/views/workers-view.tsx) / [plugins-view.tsx](../apps/uig/src/views/plugins-view.tsx) 视图常开；[improvements.tsx](../apps/uig/src/improvements.tsx) 的候选队列是 5000ms `refetchInterval`（后台标签页自动暂停）。
  - **工作台主表单视图（`overview` / `tasks`）**：仍由 [main.tsx](../apps/uig/src/main.tsx) 的 `Workbench` 用 **SSE + 受控 900ms 同步**驱动看板与收件箱（in-flight 去重、后台跳过、回到前台补一次），任务详情的步骤 / 事件走 `EventSource` 按游标补读。这条链路没有迁到 TanStack Query，是为了保持 e2e 的决策时延基线与冻结契约稳定：它每轮读到的看板经 `onBoard` 推给壳层，因此**命令面板与顶栏角标与工作台是同一份快照**，不会出现第二个 `/workbench` 请求源。非工作台视图里壳层才自己读一次（进入视图与打开命令面板时各一次，用户动作触发，不是轮询）。
  - **画布层零请求**：所有取数只发生在 [persona-provider.tsx](../apps/uig/src/components/persona/persona-provider.tsx)（按 `view` 门控的来源 + 工作台推入的任务 / 树 / 详情），工厂与拓扑只消费它的快照。
- **Phase 2 拟人投影与抽屉**：[projection.ts](../apps/uig/src/lib/projection.ts) 是**纯函数**投影层——输入 SDK 快照，输出办公室 / 大组 / 小组 / 工位桌 / 线束 / 街区模型；不碰 DOM、网络与 WebGL，因此抽屉、拓扑与工厂消费同一份模型。三条口径：只投影不推断（服务端没给的步骤、水位、端口、SHA 一律标「不可得」）、`Availability` 四态区分读取中 / 503 未装配 / 读取失败 / 就绪、办公室只由根任务派生（大组 = 第一层委派，小组 = 第二层，展示层以下只计数不丢弃）。抽屉与卡片见 [persona-drawer.tsx](../apps/uig/src/components/persona/persona-drawer.tsx) / [office-card.tsx](../apps/uig/src/components/persona/office-card.tsx) / [platform-telemetry.tsx](../apps/uig/src/components/persona/platform-telemetry.tsx)；业务页重构为单视图一文件的 [workers-view.tsx](../apps/uig/src/views/workers-view.tsx) / [plugins-view.tsx](../apps/uig/src/views/plugins-view.tsx) / [dev-tracks-view.tsx](../apps/uig/src/views/dev-tracks-view.tsx) / [inbox-view.tsx](../apps/uig/src/views/inbox-view.tsx) / [rsi-view.tsx](../apps/uig/src/views/rsi-view.tsx)。
- **Phase 3 拓扑图（`@xyflow/react` v12）**：[topology-view.tsx](../apps/uig/src/views/topology-view.tsx) 只是轻壳，引擎在 [topology-screen.tsx](../apps/uig/src/components/canvas/topology/topology-screen.tsx) 由 `lazy()` 加载，`@xyflow/react` + `dagre` 只在切到拓扑时下载。承载平台设施拓扑与 `Leader → 大组 → 小组` DAG 展开，边分 `idle` / `active` / `blocked` / `truncated`，`prefers-reduced-motion` 下动画降级为静态。
- **Phase 4 2.5D 体素办公工厂（Three.js / R3F）**：三层懒加载——[factory-view.tsx](../apps/uig/src/views/factory-view.tsx)（壳 + `factory.css`）→ [factory-screen.tsx](../apps/uig/src/components/canvas/factory/factory-screen.tsx)（引擎层，`lazy()` 掉场景）→ [factory-scene.tsx](../apps/uig/src/components/canvas/factory/factory-scene.tsx)（3D 场景）。相机是正交等距、极角夹在 29°–41°；光照全程序化（**绝不用 drei 的环境预设**，它会拉 CDN HDR）；体素小人、Leader 金冠、桌阵进度条与状态灯、线束光流、五座外围街区按 [factory-layout.ts](../apps/uig/src/components/canvas/factory/factory-layout.ts) 的世界坐标落位；Selective Bloom 仅 `high` 档。质量探针与降级矩阵在 [factory-probe.ts](../apps/uig/src/components/canvas/factory/factory-probe.ts)：无 WebGL / 手动 `off` / 上下文丢失都降级到内嵌拓扑，信息完整性不变。相机插值由 `animatingRef` 开关控制——用户一按下拖拽或滚轮即交还控制权，不再把镜头焊死在预设上。
- **懒加载边界（Rolldown 实测结论，写在 [vite.config.ts](../apps/uig/vite.config.ts)）**：`manualChunks` 预分组会把**同时被首屏与懒加载 chunk 引用的共享模块**（React 运行时、`react/jsx-runtime`、`react-reconciler`）搬进引擎分组，于是首屏 `index.html` 直接 `modulepreload` 整块引擎（`engine-flow` 实测 242KB raw，`engine-3d` 实测 1.18MB raw / 318KB gz），懒加载边界形同虚设。因此引擎包前缀（`three` / `@react-three/*`，`@xyflow` / `dagre`）在 `manualChunks` 里一律返回 `undefined`，把归属交还 Rolldown 按 `import()` 边界自动切分。分包其余部分仍按改动频率划分：`vendor-react` / `vendor-data` / `vendor-ui` / `vendor`。

**当前实测（本机 `pnpm build`，Node 26.13.1 / vite 8.3.8）**：首屏 `index.html` 的 `modulepreload` 恰为 `rolldown-runtime` / `vendor` / `vendor-react` / `vendor-data` / `vendor-ui` 五块，**零污染 `three` / `factory-*` / `topology-*`**；`factory-screen` 12.38KB、`factory-scene` 989.30KB raw（257.79KB gz）、`topology-screen` 267.47KB raw（85.02KB gz）都是独立懒加载 chunk，只在进入对应视图时下载。

## v17（M7）底座收敛、RSI 治理闭环与集成门禁判据拆分

M7（v17）主题是「把 M4–M6 攒下的重复实现、散落的真相源和混在巨石模块里的判据收成一份」，同时把 RSI v8 治理面从「内存里的纯函数」推到「可追溯的持久账本」。结构变更只追加迁移 `017`；新模块同样遵守 `packages/core` 零第三方依赖与 `apps/uig` 仅消费 `@aap/sdk` 的红线。

**本文档记录的是代码状态，不是上线状态**：以下四项都已合流到 `main`，但 v17 的打包、校验、激活与线上探测尚未执行，上线回执以[发布验收证据](history/releases.md)为准。

- **底座工具收敛（`@aap/core`）**：[canonical.ts](../packages/core/src/canonical.ts) 提供三组零依赖工具。`canonicalJson` 键按码点序稳定排序、跳过 `undefined`、递归规范化——语义与各调用方原有的手写实现逐字节一致，因此历史摘要与既有激活指针不受影响；它替换了 [local/workflow.ts](../src/local/workflow.ts)、[llm-workflow.ts](../src/local/llm-workflow.ts)、[lead.ts](../src/orchestration/lead.ts)、[router.ts](../src/orchestration/router.ts)、[code-workflow.ts](../src/orchestration/code-workflow.ts) 与 [plugins/registry.ts](../src/plugins/registry.ts) 里的私有 canonical/stableJson 副本。`SECRET_ENV_NAME_PATTERN` / `isSensitiveEnvKey` / `stripSensitiveEnv` 把此前分布在编码子进程、RSI 代理、插件沙箱与工具命令里的**四份**敏感环境变量黑名单合并为**并集**口径：合并只会多剥、不会少剥，因此任何一侧都不会因合并而放宽。
- **工作流单一真相源**：[workflow-registry.ts](../src/orchestration/workflow-registry.ts) 终结了「同一份工作流接线写了三遍」的半接线状态——`src/server/http.ts` 的注册数组、`src/postgres/rerun.ts` 的 `workflowFor(key)` 开关与 [lead.ts](../src/orchestration/lead.ts) 的子任务白名单此前各自维护，新增一个工作流要改三处，漏改表现为「能派单但不能重跑」这类哑失败。现在 `RegisteredWorkflow` 带上 `key` / `supportsRerun` / `subtaskEligible`，能力位由 `BUILTIN_WORKFLOW_CAPABILITIES` 单点声明且 `builtinWorkflowEntry` 对未登记的工作流**直接抛错**（宁可启动失败，也不要「注册了但不知道能不能重跑」）；`createWorkflowRegistry` 拒绝重复键与 key/flow.key 不一致。分层上它**不 import** `src/local/*` 或其它编排模块，因此不与 `lead.ts` 形成模块环。
- **斩断 `src/postgres → src/orchestration` 反向依赖**：[rerun.ts](../src/postgres/rerun.ts) 删除对编排层的三处 import，改为领域侧在加载时自注册（`PgRerun.registerRerunWorkflow`）加可选 `resolveWorkflow` 注入，方向改为「领域 → 存储」；[trace-tree.ts](../src/postgres/trace-tree.ts) 改用本地默认评审工作流 ID 加 `options.reviewWorkflowId` 注入。解析结果与持久化键不一致时拒绝重跑——语义不变，只是依赖方向摆正。既有的两参 `new PgRerun(pool, tasks)` 调用点**零改动**。
- **RSI v8 治理闭环（迁移 `017`）**：[017_rsi_governance_and_ledgers.sql](../migrations/017_rsi_governance_and_ledgers.sql) 只追加三张零破坏表，全部可在旧版 Worker 运行时安全创建。[`rsi_stage_transitions`](../migrations/017_rsi_governance_and_ledgers.sql) 是阶段跃迁的**不可变账本**（此前只有 `rsi_stages.state` 一个当前值，事后无法回答「这一行何时、因为什么、由哪条评测回执推进」），`BEFORE UPDATE / DELETE / TRUNCATE` 由触发器直接报错；`optimizer_proposals` 落库元提案的审计结论与人工审批（`proposal_digest` 冲突即拒，审计历史不可覆盖）；`optimizer_schedule_state` 用**全局单调**轮次（不是每轨自增）表达「最久未被调度者优先」的严格轮转。
  - [optimizer-policy.ts](../src/rsi/optimizer-policy.ts) 补每轨 `evaluationSupported` 诚实标注——`uig` / `business` 没有自动盲测沙箱，就不声称支持；`readScheduleRounds` / `recordScheduledTrack` 在治理锁 `92614016` 下推进轮次，四轨同配额连续四轮严格各中一次；`recordOptimizerProposal` / `approveOptimizerProposal` / `listOptimizerProposals` 落库并受人工审批门禁约束。
  - [runner.ts](../src/rsi/runner.ts) 统一 `transitionStageState` / `appendStageTransition`：状态与账本**写在同一事务**、守卫判定在行锁内，不存在「状态改了但账本没写」的半截；导出可注入依赖的 `runRsiTickOnce`，使 `pending → running → review → approved/blocked`、未知阶段阻断与宿主指纹漂移阻断都能被直接驱动验证。
  - [bench-sandbox.ts](../src/rsi/bench-sandbox.ts) 的 `computeHarnessSnapshotDigest` 对**实际挂载**的 harness 子树求 LF 归一确定性 SHA-256，默认以 harness 根为基线来源，判决回传摘要以便追溯「这一轮评测跑的是哪一版环境」。
  - [roadmap.ts](../src/rsi/roadmap.ts) 的 `completeRoadmapPhase` 在单事务内完成「绑定候选 + 完成评测」，幂等重放、过期回执拒绝，打通 `phase N passed → N+1 claimable` 的生产写入链。
- **集成门禁判据拆分（F-07 巨石拆解）**：[tap-parser.ts](../src/orchestration/tap-parser.ts) 把 [integration.ts](../src/orchestration/integration.ts) 里的 TAP 汇总解析与「0 fail 0 skip」强校验抽成**零 `node:*` 依赖、零 I/O** 的纯模块，于是这条「决定候选能否推进 `main`」的判据可以不起 Git / 数据库 / 子进程就逐条回归（[tap-parser.test.ts](../tests/tap-parser.test.ts) 24 条）。`integration.ts` 由 2,531 行降到 2,461 行，并以**单向 re-export** 保住 100% 向后兼容：`tests/integration-workflow.test.ts`、`tests/m5-api-sdk.test.ts`、`tests/m5-concurrent-selfhosting-e2e.test.ts` 等既有导入点一行都不用改；`tapSummaryReject` 引出的模块私有件原本就不对外，公开面因此**一个符号都没多、也没少**。
  **红线一个字节都没放宽**：只认最后一个 `1..N` 计划行之后的完整汇总块、六项汇总缺一即 `null`（绝不按 0 补齐）、恒等式 `pass+fail+skipped+cancelled+todo === tests`、`fail` / `skipped` / `cancelled` / `todo` 任一大于 0 即拒收、`tests <= 0` 与 `tests < expectedMinTests` 即拒收。模块头与单测同时记录了一条**已知上限**：候选可在 `process.on('exit')` 里追加伪造汇总并把 `process.exitCode` 置 0，任何只看子进程 stdout 的解析器都无法分辨——这一层由 `auditCandidateDiff` 的 `STDOUT_RECEIPT_FORGERY` / `HARDCODED_OVERFIT_OR_SECRET_ACCESS` 与人工 diff 评审兜底，**不是**本波次新增的防线，也不因为这次拆分而变强或变弱。
- **前端工程收尾（M7 Wave 1C）**：4,757 行的 `app.css` 里原本有**两个** `@layer components` 块，读代码无法判断某条规则在层序里的位置；M6 Phase 2 的拟人层整段搬到 [persona.css](../apps/uig/src/styles/persona.css)，`app.css` 只留唯一 base + 唯一 components，经 `canon(app.css) + canon(persona.css) === canon(HEAD:app.css)`（74,176 字符相等）证明是纯搬运。`Workbench` 从 1,077 行拆到 672 行协调器加 [task-board.tsx](../apps/uig/src/components/workbench/task-board.tsx) / [task-detail.tsx](../apps/uig/src/components/workbench/task-detail.tsx)，手写 `setInterval(syncNow, 900)` 与两个 in-flight 布尔锁换成 `useQuery`（`refetchInterval: 900`、`refetchIntervalInBackground: false`、写后 `invalidateQueries`）；拓扑节点经 `personaTargetOf()` 联动右侧拟人抽屉，只调 `selectEntity(...)`，不新增 data-testid、不发新请求。**层序陷阱已实测修复**：`topology-view.tsx` / `factory-view.tsx` 静态导入各自的 CSS，若它们比 `app.css` 先求值就会让 `components` 层抢在 Tailwind `base` 之前注册、把 base 的重置反压到组件上（侧栏 padding/border 当场丢失），因此全部样式表导入被提到组件导入之前且 `app.css` 排第一。

**并行分支边界（Wave 2A）**：同一波次还有一支在 `src/server/` 与 `src/postgres/auto-policy.ts` 上工作的工单，承接「高危运维写接口独立凭据通道」「HTTP 路由按域拆分」「连续达标统计的 SQL `GROUP BY` 下推」与「`readControl` fail-closed」。按文件互斥约定它们**不在本分支**，因此本节不给这些源码链接；合流后它们一并进入 v17，届时再补对应链接与运维说明。



