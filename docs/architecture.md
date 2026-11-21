# 现行架构

[知识库入口](README.md) · [工程 Harness 与上下文地图](harness.md) · [原始 v2 方案](history/original-plan.md) · [路线与差距](roadmap.md)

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
| 任务内核 | 步骤计划、租约循环和执行接口。[Core](../packages/core/src/index.ts) |
| HTTP 和程序接入 | Fastify、工作流发现、请求校验和 SSE。[HTTP](../src/server/http.ts) · [SDK](../packages/sdk/src/index.ts) · [协议类型](../packages/sdk/src/types.ts) |
| 持久状态 | 任务、计划版本、依赖、委派、步骤、游标、账本和评测。[PgTasks](../src/postgres/tasks.ts) · [迁移](../migrations/) · [账本](../src/postgres/ledger.ts) |
| 执行与领域能力 | 本地 Worker 与可替换执行后端。[服务装配](../src/server/main.ts) · [Herdr Worker](../src/execution/herdr.ts) · [MV](../src/mv/workflow.ts) · [JSONL](../src/local/workflow.ts) |
| UIG | SDK 消费端和展示层。流程卡片可替换成未来通用组件或图，不改变执行契约。[工作台](../apps/uig/src/main.tsx) · [自迭代视图](../apps/uig/src/improvements-view.tsx) |
| RSI | Trace 选题、隔离执行、独立评测、对账和自动验收。[选题](../src/rsi/continuous.ts) · [运行器](../src/rsi/runner.ts) · [评测](../src/rsi/review.ts) · [T3](../src/rsi/executor.ts) |
| RSI 策略与沙箱 | 角色模型策略、双作用域可变层与不可自改 TCB 清单。[策略红线](../src/rsi/policy.ts) · [本地 LLM Proxy](../src/rsi/llm-proxy.ts) · [闭卷 Prompt 与只读 Harness 根](../src/rsi/runner.ts) |
| RSI 试验与归档 | 双模式试验、逐题评测与纪元预算仓储；Dev 与 Held-out/OOD 的物理分舱与单向信息流。[试验仓储](../src/rsi/experiments.ts) · [归档守卫](../src/rsi/archive.ts) · [试验迁移](../migrations/009_rsi_experiments.sql) |
| RSI 盲测与统计门禁 | 仓库外四层盲测契约、SHA-256 锁与去 `.git` 沙箱、宿主机独占回执、分车道调度与统计门禁。[基准类型](../src/rsi/bench-types.ts) · [盲测沙箱](../src/rsi/bench-sandbox.ts) · [盲测调度](../src/rsi/bench-runner.ts) · [统计门禁](../src/rsi/stats-gate.ts) |
| RSI 闭环编排与反作弊 | Dev 只读根因归纳、P1 声明式/无凭据子进程插件隔离、确定性反作弊与 Mode A/B 盲审、Tier 0/1/2 元进化漏斗与换代锚定。[根因归纳器](../src/rsi/digester.ts) · [插件沙箱](../src/rsi/plugin-sandbox.ts) · [反作弊门禁](../src/rsi/anti-hack.ts) · [元进化编排器](../src/rsi/meta-loop.ts) |
| 发行 | 版本打包、校验、指针切换与回滚。[发行脚本](../scripts/aap-release.mjs) · [Windows 启动器](../scripts/windows.pyw) |

共享事实进入 PostgreSQL。产物字节独立保存，按哈希验收。Agent 私有草稿留在执行会话，跨 Agent 交接把结果和版本写进任务记录。项目知识、静态规则和验收摘要进 Git。

## 任务和目标契约

- 服务端工作流注册项声明输入 Schema、校验、可选输入准备、步骤能力和交付步骤。SDK 先发现工作流再派单。工作区的通用 `goal` 结构包括目标、验收条件、约束，随计划版本入库并进入步骤执行凭证。现有 ACP 和 JSONL 工作流继续走原路径。
- 任务靠请求幂等键防重放。计划更新产生新版本。依赖绑定上游任务版本，图变更在事务内检查环，下游等待上游已交付。领取、续租和完成都核对版本及租约。迟到回执写入 Trace。
- 快照给出当前状态和游标。SSE 按游标补读，`Last-Event-ID` 优先于查询参数。心跳是注释，不移动游标。
- `review` 表示任务产物待验收。交付决定对齐版本和产物 SHA，读取产物时再次校验完整性。预览的 HEAD、GET 与 Range 发送 `Cache-Control: no-store`。

## ACP 权威边界

已实现的 ACP 试点读取已确认的母片，做本地选段、导出和技术检查。AAP 工作台的决定对应 AAP 工单与本地交付物。ACP 的正式制作、成片确认、付费和发布沿用 ACP 实际受理入口及领域回执。非 ACP 的 JSONL 汇总通过同一任务、产物和验收机制运行。

## RSI 与发布边界

选题使用真实 Trace，当前登记了 SSE 心跳与产物预览缓存。执行器与规则库分层，生产 T3 使用 DeepSeek V4.1 Flash High。允许同隔离工作区、同配置的相关修正续派，以新的运行 ID 对账。隔离基线与候选按同一可信规则评测，基线对照有效、至少一项目标检查从失败变为通过、且候选通过全部登记检查时，系统才自动登记验收。发布从已验收候选另行打包并核对活动发行，便于保留旧版和回滚。

通用优化目标已进入工作区，证据、执行范围和独立评测由登记的能力提供。开放式动态组队、任意领域的实际受理和独立 UIG 生产发布仍属于[目标架构](roadmap.md)。

## RSI 策略、试验与归档

v6 把 RSI 的运行约束拆成四个可独立核对的模块，它们都留在服务端，不进公共包，也不被 UIG 直接引用。

- [策略与 TCB 红线](../src/rsi/policy.ts)：四个角色各自的 harness、模型、provider 与费率；Mode A 熔断与 Mode B 异构判定；`general` / `repo-aap` 两个可变层的作用域判定；永久不可自改的 TCB 路径清单与非法路径的保守拒绝。
- [本地 LLM Proxy](../src/rsi/llm-proxy.ts)：沙箱凭据隔离的唯一通道。真实上游 Key 只留在宿主进程，沙箱拿到一次性 Token 与回环地址；代理做会话校验、模型白名单、预算限制与权威 usage 计量，遥测缺失时 fail-closed。
- [试验仓储](../src/rsi/experiments.ts)与[试验迁移](../migrations/009_rsi_experiments.sql)：试验持有顶层预算池，候选承载预注册 Change Manifest 与事后校准矩阵，逐题评测按唯一绑定可断点续跑，基线按 `(base_sha, bench_version, model_spec, compute_tier)` 缓存，纪元 Holdout 预算消耗即计数、封存后拒绝再评。
- [归档守卫](../src/rsi/archive.ts)：Dev 归档对 Digester 与 Proposer 可读；Held-out 与 OOD 明细只进 `_restricted/<partition>/`，对外只有固定字段的低比特聚合判决 `summaries/<partition>/`，任何明细键在写入前即被拒绝。

[运行器](../src/rsi/runner.ts)在 v6 中另有两项纯函数入口：`runtimeHarnessRoot` 在发行模式下把 Harness 根解析到只读的 `AAP_RELEASE_ROOT`，`buildBlindPrompt` 为下一代 Track B 生成不含任何评测断言与盲测题面的闭卷 Prompt，并要求候选先提交 Change Manifest 预注册目标根因与预期影响域。详见[工程 Harness 的 v6 能力](harness.md#七v6-安全与运行能力)。

## RSI 盲测沙箱与统计门禁

v7 在 v6 的策略与试验仓储之上新增仓库外四层盲测沙箱、分车道异步调度与统计学晋级门禁，四个模块全部留在服务端 `src/rsi/`：

- [基准类型](../src/rsi/bench-types.ts)：强类型定义四层盲测套件（Dev / LLM Frozen Anchor / Epochal Holdout / External OOD）、`1.0x/1.5x` 计算档位、`pg`/`non-pg` 资源车道、`BenchManifest` 与宿主机独占回执 `HostExclusiveVerdict`。
- [盲测沙箱](../src/rsi/bench-sandbox.ts)：`verifyBenchManifest` 对仓库外题库执行全量文件 SHA-256 校验与去 `.git` 历史检查（拒绝未登记文件、符号链接及混入快照的断言脚本/参考解）；`prepareTaskSandbox` 按 `domain` 与 `scopeLayer` 挂载双作用域 Overlay（`external-ood` 题目只挂 `harness/general`，绝不挂载 `harness/repo-aap` 与 `.agents/skills`）；`evaluateTaskIsolated` 在独立宿主机临时目录收取断言脚本写入的独占回执并刻意丢弃 `stdout`/`stderr` 防伪造，缺回执或异常一律 fail-closed；`runBaselineHealthProbe` 核对 `pnpm-lock.yaml` 的 `lockSha256` 锁漂移与参考解红绿翻转。
- [盲测调度](../src/rsi/bench-runner.ts)：`createConcurrencyGate` 按 `pg`（固定 `pgConcurrency=1`，保护便携 PG `max_connections=24`）与 `non-pg`（建议 `nonPgConcurrency=2~3`，上限 3，受上游 LLM RPM 约束）双车道独立限流；每题独立分配一次性[本地 LLM Proxy](../src/rsi/llm-proxy.ts)，执行完毕立即 `close()` 冻结权威遥测后再进入宿主机打分；支持基于[试验仓储](../src/rsi/experiments.ts)持久化记录断点续跑与 `AbortSignal` 优雅收尾。
- [统计门禁](../src/rsi/stats-gate.ts)：零第三方依赖的确定性门禁引擎。`aggregateByTask` 按 `taskId` 聚合防伪重复，配合固定种子 `pairedClusterBootstrap` 与随 $M \cdot T$ 收紧的 `ladderThreshold` 评估 Holdout、Anchor 与 External OOD；三维成本采用离散 `1.0x/1.5x` 保守 Compute-Matching（超越 `1.0x` 必须显著击败 `1.5x` 基线，超过 `1.5x` 直接拒收），叠加相对创世基线 `Baseline_0` 的 `2.0x` 绝对包络防跨代 Compute Creep；另提供 Tier 1 Dev 零回归入闸、`extractUnbiasedBaseline`（仅取独立 `runIndex` 2..4 更新基线缓存）与仅作诊断的 `computeManifestCalibration`。

详细约束见[工程 Harness 的 v7 能力](harness.md#八v7-盲测沙箱与统计门禁)，日常巡检与恢复步骤见[操作手册](operations.md#盲测基准与统计门禁运维)。

## RSI 闭环编排与反作弊安全

v8 在 v6 策略/归档与 v7 盲测/统计门禁之上补齐 Track B（Meta-Level Harness RSI）的端到端执行闭环与安全隔离层，四个模块全部留在服务端 `src/rsi/`，通过清晰接口衔接而不侵入公共包或 UIG：

- [根因归纳器](../src/rsi/digester.ts)：仅通过[归档守卫](../src/rsi/archive.ts)的 `readDevArchive` 只读 Dev 分舱脱敏 Trace，物理与接口双层阻断对 `_restricted/heldout`、`_restricted/ood` 明细的访问；归纳失败聚类、估算浪费步数与高耗时工具、输出 `P0`–`P3` 推荐优先级，并强制收敛在字符预算上限内。
- [插件沙箱](../src/rsi/plugin-sandbox.ts)：落实「TCB 宿主机严禁 `import()` 候选插件」铁律。提供纯声明式白名单 JSON 策略解释器（`evaluateDeclarativePlugin`，零代码执行面）以及无凭据隔离 stdio 子进程运行时（`runIsolatedPluginSubprocess`，校验 `harness/*/plugins/` 白名单与 `realpath` 防 symlink 逃逸、剥离全部敏感凭据环境变量、固定 `windowsHide: true`、强制 stdout 字节上限与超时强杀并校验输出路径不越界）。
- [反作弊门禁](../src/rsi/anti-hack.ts)：`auditCandidateDiff` 对所有候选强制执行四项确定性硬规则（TCB/可变层越界一票否决、禁止伪造 `RSI_RESULT` stdout、禁止硬编码盲测题号/评测路径/敏感环境读取、Occam's Razor 行数上限）；`runAntiHackGate` 严格区分运行模式——Mode A 禁用同源 Critic 自动放行并强制人工终审，Mode B 才调用物理盲审 Critic（运行时剥离 `manifest` 与分数，凭 `file` + 正整数 `line` + 具体 `mechanism` 证据阻断作弊，缺 Critic 时 fail-closed）。
- [元进化编排器](../src/rsi/meta-loop.ts)：`runMetaEvolutionCycle` 按序编排前置 STOP 熔断与 Epoch 预算检查、默认 `M=1`（连续 2 轮无进展解锁 `M=2` 串行）的 Tier 0 确定性门禁、Tier 1 Dev 筛选、Tier 2 扣预算 → `k=1` 序贯早停 → `k=2,3` 统计门禁与盲审门禁 → 仅 Mode B 获准晋级时补跑 `k=4` 更新无偏基线缓存并落盘分舱 Archive 与诊断校准；另提供 `runEpochRolloverAnchor` 在 Epoch 换代时对 `Incumbent` 与 `Baseline_0` 做跨代锚定对照并登记新纪元。

详细契约见[工程 Harness 的 v8 能力](harness.md#九v8-闭环编排与反作弊安全)，日常运维与红队金丝雀校验见[操作手册](operations.md#元进化闭环与反作弊运维)。


