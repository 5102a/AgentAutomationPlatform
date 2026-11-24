# AAP M5（v14）高并发本地底座、多版本并行开发与集成合流门禁详细设计

[知识库入口](README.md) · [目标中态规划（M1–M3）](midstate-plan.md) · [M4（v13）详细设计](m4-plan.md) · [M3（v12）详细设计](m3-plan.md) · [现行架构](architecture.md) · [工程 Harness](harness.md) · [操作手册](operations.md) · [路线与差距](roadmap.md) · [发布验收证据](history/releases.md)

<!-- docs:archived-design -->

> **状态：已归档设计记录（仅作历史对照，不代表当前代码）。** 本页记录的是当时的设计与验收事实（本页是 M5（v14）的高并发、多版本并行开发与集成合流设计记录。）；其中前端工作台 UIG、多版本并行开发与隔离预览、集成合流与 TAP 判据、分级自动放行、领域插件注册中心、并发档位与 Best-of-N 锦标赛已随 `975bc96` 移除，仓库内不再有对应代码。当前能力见[现行架构](architecture.md)与[Harness 的归档口径](harness.md#十七已移除子系统与归档口径)。本页正文中的仓库路径保留当时的形态，`check-docs` 按本声明跳过正文路径校验；链接与锚点仍然全部校验。


本文是 M5（v14）的落地设计与**文件互斥工单表**。承接基线是 v13 双通道不可变上线 `868f8cbbf1817631ddb1c6ba6ac8b53faf647126`（主发行 219 文件、UIG 独立通道 `e443cf6e…13ebb4`、迁移 `014` 已对生产库只追加落地），回执见[发布验收证据](history/releases.md)的 M4 行与[结构化回执](evidence/2026-11-21.json)的 `m4FinalVerification`。

> **本文的性质**：第一至五节是**设计与工单表**。文中以代码字体书写的路径（例如 `src/postgres/dev-tracks.ts`、`migrations/015_feature_tracks_and_integration.sql`）在对应波次交付前**并不存在**，因此一律不写成 Markdown 链接，避免制造死链；已存在的文件使用仓库相对链接，并由 `node scripts/check-docs.mjs` 与 `node scripts/check-harness.mjs` 核验。

## 一、M5 定位、闭环愿景与串并行边界

### 1.1 承接的 v13 基线（如实引用）

M4（v13）已经让 AAP 具备「单机多 Worker 协同、零停机迁移护栏、开放领域插件、多轨受控优化器」，并把 [agent.code-worktree.v1](../src/orchestration/code-workflow.ts) 与 `agent.lead-orchestrate.v1`（[lead.ts](../src/orchestration/lead.ts)）的自举闭环跑上线。但这条闭环目前仍是**一次只推进一个需求**的形态：一条工单一个工作树、一次合流、一次发版。M5 要解决的不是「能不能自己改自己」，而是「**能不能同时改很多处、各自独立试跑、再安全地合到一起**」。

| 维度 | v13（`868f8cbb`）实测状态 | 权威来源 |
| --- | --- | --- |
| 迁移 | 14 份（`001`–`014`），单事务 + `pg_advisory_xact_lock(92614001)`，逐版本存 sha256 | [migrate.ts](../src/postgres/migrate.ts) · [014_worker_registry_and_fairness.sql](../migrations/014_worker_registry_and_fairness.sql) |
| 便携 PG 启动参数 | **硬编码** `shared_buffers=32MB`、`max_connections=24` | [windows.pyw](../scripts/windows.pyw) |
| 服务连接池 | **硬编码** `new pg.Pool({ max: 8 })` | [main.ts](../src/server/main.ts) |
| Worker 进程数 | 单个 `worker` 角色；单进程并发默认 `1`，上限 `64` | [main.ts](../src/server/main.ts) · [workers.ts](../src/postgres/workers.ts) |
| 盲测并发 | `MAX_PG_CONCURRENCY = 1`、`MAX_NON_PG_CONCURRENCY = 3` | [bench-types.ts](../src/rsi/bench-types.ts) |
| 合流 | 单批次按序 `cherry-pick`，冲突即回滚并停机升级给人 | `mergeVerifiedCommits` |
| 回归 | 43 份 `469/469`（0 失败 0 跳过） | [package.json](../package.json) 的 `test` 清单 |
| 发行 | 主发行 + UIG 独立通道，`previousSha` 保留、指针切换即回滚 | [aap-release.mjs](../scripts/aap-release.mjs) |

> 上表是**立项时**的 v13 基线快照。M5 落地后的真实数字与逐项差异，按 M4 的先例在收口波次追加「实际落地对照」一节；**凡与源码冲突，以该节与源码为准**。

### 1.2 M5 的闭环愿景

M5 的主题是**「稳定线上 AAP 控制面 + 多需求并行隔离开发/独立预览试跑 + 集成合流再整合 + 上线前全量回归门禁 + 不可变双通道发版与秒级回滚」**的完整并发自举迭代闭环。它由五段首尾相接、**每一段都可被单独证伪**的能力组成：

1. **稳定线上控制面**：线上始终跑着一个 v13/v14 已验证发行。它不被任何研发动作阻塞——研发在别处并行发生，控制面只负责派单、观测与最终切换。
2. **多需求并行隔离开发**：N 个需求各自在自己的 git worktree 与自己的开发版本（dev track）里推进，互不踩踏；每个需求的编码、验证、只读交叉评审全部在隔离环境完成。
3. **独立预览试跑**：每个开发版本都有自己的动态回环端口 + 独立 PostgreSQL schema + 独立临时产物目录，能真实启动一对 `api + worker` 并做健康探测；多个新功能可以在同一台机器上**同时被试用**，而不是排队等一个共享环境。
4. **集成合流再整合**：多份已验证提交在一个隔离集成工作树里按序 `cherry-pick`；冲突或门禁失败绝不污染 `main`，允许受控再整合（最多 2 轮）并强制再评审。
5. **上线前全量回归门禁 + 不可变发版**：合流提交必须在集成工作树上完整跑通 `build` + `check` + `migration-check` + `docs-check` + `harness-check` + 全量回归（0 fail, 0 skip），任一失败直接阻断合入；全绿后才原子推进 `main`，生成 `ready_for_release` 批次；人工确认后经 `aap-release` 双通道打包/校验/激活上线，`previousSha` 保留秒级回滚。

一句话口径：**v13 证明「AAP 能改自己一次」；M5 证明「AAP 能同时改自己很多次，并且只在确定安全时才让其中一次进入生产」。**

### 1.3 核心原则：「非必须串行一律最大化并行」

M5 的每一个设计取舍都服从这条原则：**只有当某个操作在物理上或语义上不可并发时，才允许它串行；其余一律并行，并且并行度要由底座提供、而不是靠人工排队。**

**仅保留的 4 类必须串行操作**（除此之外，任何「为了保险起见先串一下」的做法在 M5 中都属于设计缺陷）：

| # | 必须串行的操作 | 为什么不可并发 | 强制点 |
| --- | --- | --- | --- |
| 1 | **集成合流写 `main`** | `main` 是一个 ref，只有一个当前值；两个批次同时推进会让「谁的基线是什么」失去意义，且 `cherry-pick` 顺序不可交换 | `PgRerun.withResource('integration:main', …)` 串行仲裁 + `git update-ref` 的 compare-and-swap |
| 2 | **数据库 `migrate`** | 迁移是全局有序的 DDL 序列，同一份 `schema_migrations` 只能有一个推进者 | `pg_advisory_xact_lock(92614001)`（既有） |
| 3 | **发行指针切换 `activate` / `rollback`** | `active.json` / `uig-active.json` 是单值指针；并发切换会让「线上是哪个 SHA」出现两个真相 | 人工红线：`release.activate` / `release.rollback` / `uig.activate` / `uig.rollback` 永久豁免自动放行 |
| 4 | **同一外部副作用 `PgLedger` 状态机** | 幂等键 + 四步状态机要求同一笔外部动作只有一个推进者；并发的第二次 `reserve` 或重发就是真实损失 | `PgLedger` 的 `(92614005..92614008)` 四个键域 + `isIrreversibleSideEffect` 硬红线 |

**明确允许并因此必须被底座支撑的并行**：

- 多个开发版本**同时**编码、验证、评审（各自 worktree、各自基线、各自 `allowedPaths`）；
- 多个开发版本**同时**起预览实例（不同端口、不同 schema、不同产物目录）；
- 预览实例与线上控制面**同时**运行（预览绝不写 `public`，绝不占用线上端口）；
- 多个集成批次的**门禁阶段**可以并行推进到「准备合流」之前；只有最终的写 `main` 那一步进入串行队列；
- 回归、`docs-check`、`harness-check`、`migration-check` 在集成工作树里并行执行（它们彼此无写依赖）。

### 1.4 三条永久人工红线（M5 绝不放开）

| 红线 | 代码级强制点 | M5 的增量约束 |
| --- | --- | --- |
| **生产 `aap-release` 激活与回滚** | `isIrreversibleSideEffect` 的动作族 + 调用方自报 `approvalKind: 'release_activate'`；`PUT /api/v1/auto-policies/:workflow` 对不可逆工作流直接 409 | 集成批次只能产出 `ready_for_release`，**绝不自动激活**；「上线」永远是人工执行的 `aap-release` |
| **不可逆外部副作用** | `createGuardedExternalExecutor` + `PgLedger` 四步状态机；缺审批零账本触碰 | 预览实例必须剥离全部外部动作配置，见 3.3 的「预览禁止项」 |
| **TCB 清单改动** | [policy.ts](../src/rsi/policy.ts) 的 `TCB_IMMUTABLE_PATHS` 与 `isTcbProtected` | 本设计新增的 TCB 条目（4.1、6.5）全部登记为**人工工单**；RSI 与 `agent.code-worktree.v1` 一律不得写入 |

### 1.5 不做的事（留 M6+）

跨主机分布式 Worker 与工作窃取、高可用 PostgreSQL 与选主、跨大版本数据库升级、第三方维护者分发的公开插件市场与签名信任链、多租户与跨机房多活。M5 只做**单机、可实证、可证伪**的那一整层；上表 1.3 的串行点已经按「换到多机时只需换仲裁实现」的形状设计（`integration:main` 是资源键，不是进程内锁）。

## 二、板块 ①：高并发本地底座解锁（`v14a`）

### 2.1 现状与三个具体瓶颈

1. **便携 PostgreSQL 被写死在低配**。[windows.pyw](../scripts/windows.pyw) 的 `serve()` 以固定参数启动数据库：`-c shared_buffers=32MB -c max_connections=24`。24 个连接要同时供养 api、worker、rsi 与预览实例，一旦开并行就是硬上限。
2. **服务连接池被写死在 8**。[main.ts](../src/server/main.ts) 的 `new pg.Pool({ connectionString, max: 8, … })`。这在「一条 Worker 领单事务 + 一条 RSI 只读投影 + HTTP 写入」时够用，但 `maxConcurrency` 提到十几之后，连接池会先于 PG 成为瓶颈，表现为 `connectionTimeoutMillis` 超时而不是慢。
3. **并发常量把上限钉在历史上的单机保守值**。`DEFAULT_WORKER_CONCURRENCY = 1`、`MAX_PG_CONCURRENCY = 1`、`MAX_NON_PG_CONCURRENCY = 3`，而 `WORKER_MAX_CONCURRENCY = 64` 已经在 [workers.ts](../src/postgres/workers.ts) 里。三者互相对不上，运维无法通过环境变量把机器用起来。

### 2.2 `scripts/windows.pyw`：便携 PG 参数化与多 Worker 进程

`scripts/windows.pyw` 在 TCB 内，本节改动只能由**人工工单 `v14h`** 落地（见 6.5）。

**（1）便携 PG 启动参数**

- 新增 `AAP_PG_MAX_CONNECTIONS`：默认 `200`，合法范围 `24..1000`，非法值 fail-closed（启动期报错，不静默回落）。取 `24` 为下限是为了向下兼容——现有任何未设置该变量的机器行为与 v13 **逐字节一致**。
- 新增 `AAP_PG_SHARED_BUFFERS`：默认 `256MB`。只接受 `^[1-9][0-9]{0,4}(MB|GB)$` 形态，且必须小于 `max_connections` 之外的可用内存判断的粗门限（超过 `4096MB` 直接拒绝，避免小机器被 OOM）。
- 两者都从 `env_settings()` 读取（与现有 `.env` 读取口径一致），并支持环境变量覆盖文件。
- 生成的启动参数固定为 `postgres.exe -D <PGDATA> -h 127.0.0.1 -p <port> -c shared_buffers=<v> -c max_connections=<v>`，**参数以独立 argv 元素传递**，绝不拼接 shell 字符串（沿用文件现有的安全契约）。
- 连接数预算写进启动日志：`postgres.parameters` 事件记录 `{ maxConnections, sharedBuffers, plannedPools }`，其中 `plannedPools` 由 `AAP_WORKER_COUNT × workerConcurrency + 预览实例上限 + 32` 估算，超过 `maxConnections` 时**在启动期打印显式告警**（不阻断，因为预览是临时负载）。

**（2）`AAP_WORKER_COUNT`：多 Worker 进程**

- 默认 `1`，合法范围 `1..16`。默认值保证现有单测、启动器语义与 v13 完全一致。
- `serve()` 的 `roles` 构造从 `("api", "worker", "rsi")` 扩展为 `("api", *[f"worker" for _ in range(N)], "rsi")`：
  - 每个 worker 子进程独立日志文件 `.local/worker-<n>.log`（`n` 从 1 开始；`N = 1` 时仍写 `.local/worker.log`，**保持向后兼容**，不让既有运维脚本失效）；
  - 每个 worker 子进程注入 `AAP_WORKER_ID=<hostname>-<pid>-<n>`，避免多个进程争用同一个 `worker_id`（`registerOrHeartbeat` 的 UPSERT 会让它们互相覆盖心跳）；
  - 全部 worker 仍走 `managed=True`，停机时统一关 `stdin` → 各自 `requestDrain()` → 在途步骤跑完 → `markStopped`，沿用 v13 的优雅停机语义；
  - `AAP_WORKER_COUNT > 1` 且 `AAP_RSI_ENABLED=1` 时，`rsi` 角色**只启动一个**（RSI 进程锁 `92614002` 本来就是单实例，多开会互相拒绝）。
- 启动失败的处理与 v13 一致：任一 worker 子进程提前退出即整组停机，绝不带着半个 Worker 池继续跑。

**（3）生产 `.env` 的高并发布局**

`.env` 不入库，生产配置以 `.env.example` 的注释模板 + 本节表格为准：

| 变量 | 生产建议值 | 依据 |
| --- | --- | --- |
| `AAP_PG_MAX_CONNECTIONS` | `200` | 2 个 worker × 16 并发 + api 池 32 + 预览 ≤8 × 4 + 余量 |
| `AAP_PG_SHARED_BUFFERS` | `256MB` | 本机 32GB 级工作站的经验值，不追大 |
| `AAP_WORKER_COUNT` | `2` | 两个进程各自 16 并发，故障域隔离到进程 |
| `AAP_WORKER_CONCURRENCY` | `16` | 见 2.3 的算术 |
| `AAP_CODE_WORKFLOW_ENABLED` | `1` | M5 的并行开发必须能真实派编码/评审单 |
| `AAP_LLM_BRIEF_ENABLED` | `1` | 与编码链路同源的可观测业务流 |

> **并发算术必须写清楚，不留「看起来很大」的模糊感**：单机上 AAP 的模型侧并发来自 `WORKER_COUNT × WORKER_CONCURRENCY = 2 × 16 = 32`，低于 DeepSeek V4.1 Flash 的 40 并发上限，留 8 个名额给交互式工作台派单与 RSI 的 `non-pg` 车道。**不要**把 `AAP_WORKER_CONCURRENCY` 调到 40：那会让 RSI 的 `nonPgConcurrency` 与交互派单在高峰时被饿死。

### 2.3 `src/server/main.ts`：连接池上限与并发默认值

`src/server/main.ts` 是 TCB 外的普通源码，可由 `agent.code-worktree.v1` 产出。

**（1）`pg.Pool` 上限：`AAP_PG_POOL_MAX`**

替换现有的 `max: 8` 硬编码，改为一个**按模式计算、可被环境变量覆盖**的函数（导出为纯函数以便单测）：

```text
poolMax(mode, env) =
  env AAP_PG_POOL_MAX 合法（整数 1..128）→ 用它
  mode === 'api'      → 32
  mode === 'worker'   → max(32, min(100, workerConcurrency + 12))
  mode === 'rsi'      → 8      （既有行为，RSI 是短事务只读投影）
  mode === 'migrate'  → 2
  其他                 → 8      （兜底，保持 v13 行为）
```

- 上限 `128` 写死（`POOL_MAX_CEILING = 128`）。**实际落地取显式报错而非截断**：截断会让运维以为自己配的 200 生效了，而实际池上限是 128——连接超时会表现成「莫名其妙的慢」，比启动就失败难查得多（见第九节 9.2）。
- 显式 `AAP_PG_POOL_MAX` 的合法下界**实际为 `1`**（`POOL_MAX_FLOOR = 1`）：`track-preview.ts` 的 `buildPreviewEnv` 给预览实例硬编码 `AAP_PG_POOL_MAX=2`，把下界提到 8 会让每次预览启动在 `resolvePoolMax` 抛错。设计稿的 `1..128` 与实际一致，此处显式钉住下界来源。
- `worker` 模式的 `+12` 是留给「领单事务 + 心跳 + 回收 + 排水收尾」的非执行连接；它必须小于 `AAP_WORKER_CONCURRENCY` 的实际并发，否则执行步骤会等连接而不是等模型。
- `pool.max` 与 `connectionTimeoutMillis: 5000` 一起进启动日志：`{ event: 'pool.configured', mode, max, ceiling }`。
- **池上限与 PG 上限的一致性检查**：`AAP_PG_MAX_CONNECTIONS` 存在时，若 `AAP_WORKER_COUNT × poolMax('worker') + poolMax('api') + 16 > AAP_PG_MAX_CONNECTIONS`，启动期打印 `pool.budget_warning`，列出建议值；仍是告警而非阻断（预览实例会临时占用连接，硬阻断会让预览无法启动）。

**（2）`DEFAULT_WORKER_CONCURRENCY` 与 `WORKER_MAX_CONCURRENCY = 64`**

- `DEFAULT_WORKER_CONCURRENCY` 从 `1` 提到 **`8`**：单进程 8 路是「4 核级工作站上一对 api+worker 不会互相饿死」的安全默认；显式设置 `AAP_WORKER_CONCURRENCY` 的生产环境按 16 跑。
- 新增 `WORKER_RECOMMENDED_CONCURRENCY = 40`（导出常量，不参与校验），语义是「**整机**建议上限」：`AAP_WORKER_COUNT × AAP_WORKER_CONCURRENCY` 超过它时启动日志给出 `worker.concurrency_above_vendor_limit` 告警，指向 DeepSeek V4.1 Flash 的 40 并发上限。
- `WORKER_MAX_CONCURRENCY = 64` 保持不变（[workers.ts](../src/postgres/workers.ts) 与 `014` 迁移的 `max_concurrency <= 64` 已经对齐，改它要动 TCB 与迁移，收益为零）。**单进程 64 是硬天花板，整机 40 是建议值**——两者不是同一件事，文档必须分开写。
- 回归要求：`positiveIntegerEnv` 的既有边界单测继续通过；新增「默认 8 / 显式 1 / 显式 64 / 显式 65 回落默认」四条。

**（3）领单空转抖动（防惊群）**

现状是 `claimFairStep` 返回 `null` 后固定 `await sleep(400, …)`（[main.ts](../src/server/main.ts) 的 `loop()`）。`AAP_WORKER_COUNT > 1` 且每进程多协程之后，所有等待者在同一时刻醒来并同时打同一个队列，形成周期性尖峰。改为：

```text
claimIdleDelayMs() = 400 + floor(random() * 200)     // 400..599ms
```

- 只在**空转**（`claim === null`）时抖动；错误重试路径保持 `400` 固定，便于运维按错误日志判断真实故障。
- 不引入 `Math.random` 之外的随机源，也不改写 `claimFairStep` 的 SQL（`SKIP LOCKED` 已经保证正确性，抖动只为削峰）。
- 单测断言：抖动值落在 `[400, 600)` 且**不存在**「所有实例返回同一值」的确定性（用 200 次采样断言至少两个不同值）。

### 2.4 `src/rsi/bench-types.ts` 与 `src/rsi/bench-runner.ts`：盲测并发上限

| 常量 | v13 | M5 | 依据 |
| --- | --- | --- | --- |
| `MAX_PG_CONCURRENCY` | `1` | **`16`** | 便携 PG 的连接上限已从 24 提到 200；16 路 PG 题仍远低于池上限，且每题独立 schema / 独立库 |
| `MAX_NON_PG_CONCURRENCY` | `3` | **`40`** | 上游模型并发上限 40；`non-pg` 题只受 RPM 约束，不受 PG 约束 |

同步改动：

- **注释与文档必须一起改**。[bench-types.ts](../src/rsi/bench-types.ts) 第 14 行的「便携 PG max_connections = 24，PG 题只允许 1 路」与 [bench-runner.ts](../src/rsi/bench-runner.ts) 的报错文案「必须是 1 到 1 的整数，保护便携 PG 的 max_connections」必须改为按新常量拼装；否则运维看到的是自相矛盾的提示。
- **`BenchConcurrencyConfig` 的字段注释**（`// 必须 >= 1 且 <= 1` / `// 必须 >= 1 且 <= 3`）同步改为引用常量，不写死数字。
- **默认值不动**：`runBenchSuite` 的调用方若不传 `concurrency`，行为不变（`pgConcurrency=1` / `nonPgConcurrency=1` 的保守起步）。上限放开不等于默认放开。
- [docs/architecture.md](architecture.md) 与 [docs/harness.md](harness.md) 中「`pgConcurrency=1`、`nonPgConcurrency=2~3`」的段落必须改成「上限 16 / 40，默认仍保守」，避免文档与代码各说一套。这两处文档改动**排在收口波次**统一落地（见 6.4），不在板块 ① 的工单白名单内。

### 2.5 板块 ① 独立验收

| 断言 | 方式 |
| --- | --- |
| PG 参数可变、默认不变 | `AAP_PG_MAX_CONNECTIONS` 未设置时启动参数与 v13 逐字一致（`24` / `32MB`）；设为 `200` 后 `SHOW max_connections` 返回 200 |
| 非法参数 fail-closed | `AAP_PG_MAX_CONNECTIONS=8` / `=abc` / `AAP_PG_SHARED_BUFFERS=18446744073709551616MB` 启动即报错且不拉起数据库 |
| 多 Worker 进程 | `AAP_WORKER_COUNT=2` 时 `GET /api/v1/workers` 出现 2 条 `active` 心跳，`workerId` 互不相同，日志文件名符合 `worker-<n>.log` |
| 优雅停机 | 对 2 个 worker 同时发停机信号，两者都从 `active` → `draining` → `stopped`，`abandoned: 0`，`worker_step_leases` 无残留 |
| 池上限计算 | 纯函数单测覆盖 `api=32` / `worker=44`（`16+12` 与 32 取大）/ `rsi=8` / `migrate=2` / 显式覆盖 / 超 128 截断 |
| 领单抖动 | 200 次采样全部落在 `[400, 600)` 且非恒定 |
| 盲测并发 | `createConcurrencyGate({ pgConcurrency: 16, nonPgConcurrency: 40 })` 通过；`17` 与 `41` 被拒且报错文案含新上限 |

## 三、板块 ②：多版本并行开发仓储与隔离试跑引擎（`v14b`）

### 3.1 `migrations/015_feature_tracks_and_integration.sql`

**只追加零停机迁移**：只新建 `dev_tracks` 与 `integration_batches` 两张表及其自身的普通索引，**零修改旧表**（不加列、不改约束、不动 `tasks` / `steps` / `worker_heartbeats`）。因此 v13 发行在迁移提交后可照常读写全部既有表，回滚兼容代价为零行。迁移文件与 `migrate.ts` 的登记都在 TCB 内，只能由**人工工单 `v14h`** 落地。

设计要点（写死，不留给实现者取舍）：

- **只对新表建索引**。两张表是本次新建的空表，普通 `CREATE INDEX` 瞬时完成、无锁竞争，不需要也不会使用 `CONCURRENTLY`（[migrate.ts](../src/postgres/migrate.ts) 把全部迁移包在单事务里，`CONCURRENTLY` 在事务块内直接报错——M4 已确认这条约束）。
- **不设 append-only 触发器**。`dev_tracks.status` 与 `integration_batches.status` 天然是状态机，必须允许 `UPDATE`。这与 `013` / 只追加审计表的口径不同，文档里要写明原因，否则后来者会误以为漏了触发器。若要审计，走既有 `task_events` 的事件追加，不新建第二套审计表。
- **咨询锁独立键域 `92614014`**（双参 `(92614014, 1)`）。M4 设计稿曾占位 92614014 给「优化器轨道策略」，实际**未落地也未使用**（`optimizer-policy.ts` 是纯函数、不持锁），因此在 M5 正式登记为 dev track 域。该键与 1.3 的资源锁 `integration:main` **不是同一个东西**：前者保护状态机转换，后者仲裁写 `main`。

```sql
-- 只追加（M5 / v14b）。旧版进程不认识这两张表时照常读写 tasks/steps/worker_heartbeats。
--
-- 咨询锁键空间：92614001–92614013 已占用（迁移、RSI、派单、图编辑、账本四域、
-- 共享上下文、审批、共享资源、自动放行、Worker 池）；本模块独占 92614014。
-- 注意 92614014 在 M4 设计稿里只是「预留」，optimizer-policy.ts 是纯函数、从未取过该锁，
-- 因此不构成两个真相。

CREATE TABLE dev_tracks (
  id                 uuid PRIMARY KEY,
  -- 人可读且稳定的轨道标识；它同时是 worktree 名、预览 schema 名的派生来源。
  track_key          text NOT NULL UNIQUE
                     CHECK (track_key ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$'),
  title              text NOT NULL CHECK (length(title) BETWEEN 1 AND 200),
  -- 需求来源：派单任务 ID 或外部编号。不设外键，避免任务被清理后轨道失去可追溯性。
  requirement_ref    text NOT NULL CHECK (length(requirement_ref) BETWEEN 1 AND 200),
  -- 开发基线：写死 40 位 SHA，绝不允许 'HEAD' 这类可漂移值。
  base_sha           text NOT NULL CHECK (base_sha ~ '^[a-f0-9]{40}$'),
  branch             text NOT NULL CHECK (length(branch) BETWEEN 1 AND 200),
  worktree_path      text NOT NULL CHECK (length(worktree_path) BETWEEN 1 AND 1000),
  status             text NOT NULL DEFAULT 'developing'
                     CHECK (status IN ('developing', 'verifying', 'verified',
                                       'rework_required', 'abandoned', 'integrated')),
  -- 开发版本自身的最新提交；verified 之前允许为空。
  head_sha           text CHECK (head_sha IS NULL OR head_sha ~ '^[a-f0-9]{40}$'),
  -- 改动集快照（仓库相对路径数组），用于与工单 allowedPaths 交叉核对。
  changed_paths      jsonb NOT NULL DEFAULT '[]'::jsonb
                     CHECK (jsonb_typeof(changed_paths) = 'array'),
  -- 只读交叉评审的结论摘要。三个字段必须同时成立才允许进入集成（见 3.2 的准入守卫）。
  review_ready_to_merge boolean NOT NULL DEFAULT false,
  review_p0_count    int NOT NULL DEFAULT 0 CHECK (review_p0_count >= 0),
  review_p1_count    int NOT NULL DEFAULT 0 CHECK (review_p1_count >= 0),
  review_digest      text CHECK (review_digest IS NULL OR review_digest ~ '^[a-f0-9]{64}$'),
  -- 验证配方结果（check / build / docs-check / harness-check 的逐项结论与耗时）。
  verification       jsonb NOT NULL DEFAULT '{}'::jsonb
                     CHECK (jsonb_typeof(verification) = 'object'),
  -- 预览元数据：{ status, port, schema, artifactDir, pid, startedAt, stoppedAt, lastHealth }。
  -- 只描述「上一次已知状态」，权威事实是实际进程与 schema 是否存在（见 3.3）。
  preview            jsonb
                     CHECK (preview IS NULL OR jsonb_typeof(preview) = 'object'),
  task_id            uuid,
  idempotency_key    text CHECK (idempotency_key IS NULL
                                 OR length(idempotency_key) BETWEEN 1 AND 200),
  created_at         timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at         timestamptz NOT NULL DEFAULT clock_timestamp(),
  verified_at        timestamptz,
  integrated_at      timestamptz,
  -- 状态与时间戳必须自洽：不允许「verified 却没有 verified_at」这种半截状态。
  CONSTRAINT dev_tracks_verified_consistency CHECK (
    (status IN ('verified', 'integrated') AND verified_at IS NOT NULL AND head_sha IS NOT NULL)
    OR status NOT IN ('verified', 'integrated')
  ),
  -- 进入集成前的唯一判据，用数据库约束再钉一次（应用层守卫是第一道，这里是第二道）。
  CONSTRAINT dev_tracks_integrity_requires_clean_review CHECK (
    status <> 'integrated'
    OR (review_ready_to_merge AND review_p0_count = 0)
  )
);

-- 幂等键：同一需求重复创建只返回已有轨道，不产生第二条。
CREATE UNIQUE INDEX idx_dev_tracks_idempotency
  ON dev_tracks(idempotency_key) WHERE idempotency_key IS NOT NULL;
-- 运维列表：按状态分组、最近更新优先。
CREATE INDEX idx_dev_tracks_status_updated
  ON dev_tracks(status, updated_at DESC);
-- 按基线归档：回答「同一基线上有哪些开发版本」。
CREATE INDEX idx_dev_tracks_base
  ON dev_tracks(base_sha, created_at DESC);

CREATE TABLE integration_batches (
  id                 uuid PRIMARY KEY,
  batch_key          text NOT NULL UNIQUE
                     CHECK (batch_key ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$'),
  -- M5 只允许 main；写成 CHECK 而不是注释，避免「以后顺手支持 develop」。
  target_branch      text NOT NULL DEFAULT 'main' CHECK (target_branch = 'main'),
  -- 集成开始时的 main（或上一批次的候选提交）。写死 SHA。
  base_sha           text NOT NULL CHECK (base_sha ~ '^[a-f0-9]{40}$'),
  -- 合流成功后的候选提交；ready_for_release 之前允许为空。
  candidate_sha      text CHECK (candidate_sha IS NULL OR candidate_sha ~ '^[a-f0-9]{40}$'),
  status             text NOT NULL DEFAULT 'pending'
                     CHECK (status IN ('pending', 'gating', 'merging', 'regressing',
                                       'ready_for_release', 'released', 'failed', 'aborted')),
  -- 参与本批次的 dev track（track_key 数组，顺序即期望合流顺序）。
  track_keys         jsonb NOT NULL
                     CHECK (jsonb_typeof(track_keys) = 'array'
                            AND jsonb_array_length(track_keys) >= 1),
  -- 实际合流顺序（写入时已解析为 commit SHA，便于逐位复现）。
  merge_order        jsonb NOT NULL DEFAULT '[]'::jsonb
                     CHECK (jsonb_typeof(merge_order) = 'array'),
  -- 第几次尝试：1 为首次，最多 1 + MAX_REINTEGRATION_ROUNDS = 3。
  attempt            int NOT NULL DEFAULT 1 CHECK (attempt BETWEEN 1 AND 3),
  -- 再整合历史：每轮一条 { round, failedSha, executor, reviewDigest, outcome }。
  reintegration      jsonb NOT NULL DEFAULT '[]'::jsonb
                     CHECK (jsonb_typeof(reintegration) = 'array'),
  -- 全量回归逐项结果：[{ name, command, exitCode, durationMs, failures, skipped }]。
  regressions        jsonb NOT NULL DEFAULT '[]'::jsonb
                     CHECK (jsonb_typeof(regressions) = 'array'),
  last_error         text CHECK (last_error IS NULL OR length(last_error) <= 8000),
  -- 发行元数据：只在 released 之后写，记 { releaseSha, previousSha, channels }。
  release            jsonb CHECK (release IS NULL OR jsonb_typeof(release) = 'object'),
  idempotency_key    text CHECK (idempotency_key IS NULL
                                 OR length(idempotency_key) BETWEEN 1 AND 200),
  created_at         timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at         timestamptz NOT NULL DEFAULT clock_timestamp(),
  ready_at           timestamptz,
  released_at        timestamptz,
  -- ready_for_release / released 必须带候选提交与就绪时间。
  CONSTRAINT integration_batches_ready_consistency CHECK (
    status NOT IN ('ready_for_release', 'released')
    OR (candidate_sha IS NOT NULL AND ready_at IS NOT NULL)
  ),
  CONSTRAINT integration_batches_released_consistency CHECK (
    status <> 'released'
    OR (released_at IS NOT NULL AND release IS NOT NULL)
  )
);

CREATE UNIQUE INDEX idx_integration_batches_idempotency
  ON integration_batches(idempotency_key) WHERE idempotency_key IS NOT NULL;
CREATE INDEX idx_integration_batches_status_updated
  ON integration_batches(status, updated_at DESC);
CREATE INDEX idx_integration_batches_base
  ON integration_batches(base_sha, created_at DESC);
```

**为什么不用外键把 `integration_batches` 与 `dev_tracks` 连起来**：`track_keys` 是 jsonb 数组，PostgreSQL 的数组外键需要额外的关联表；而本设计的准入守卫已经在应用层与 `dev_tracks` 的 `CHECK` 各钉了一次。多一张关联表只会让「批次内轨道顺序」出现两个真相（数组顺序 vs 关联表 `position`）。因此**顺序的唯一权威是 `track_keys` 数组本身**。

**迁移登记**：[migrate.ts](../src/postgres/migrate.ts) 的 `files` 数组追加 `'015_feature_tracks_and_integration.sql'`；`015` **不需要** `NON_TRANSACTIONAL` 登记（本迁移全部是空表的 `CREATE TABLE` / `CREATE INDEX`，单事务安全；M4 已确认 `migrate.ts` 只有单一事务这一条路径）。`check-migration-safety.mjs` 必须对本文件 `exit 0`——若被拦，说明 DDL 与护栏口径不一致，**先改 DDL 而不是补白名单**。

### 3.2 `src/postgres/dev-tracks.ts`：`PgDevTracks`

新模块，不修改任何既有仓储。导出 `PgDevTracks` 类、`DEV_TRACK_STATUSES`、`DEV_TRACK_LOCK = 92614014`、`MAX_TRACK_KEY_CHARS = 64`、错误类型 `DevTrackError`（带稳定 `reason`）。

```text
类 PgDevTracks(pool)
  create(input, options?)         -> DevTrackRow        幂等：同 idempotencyKey 返回已有行
  get(id)                         -> DevTrackRow | null
  getByKey(trackKey)              -> DevTrackRow | null
  list(filter?)                   -> DevTrackRow[]      按 status / baseSha / limit 过滤
  advance(id, { status, headSha?, verification?, review? })
                                  -> DevTrackRow        状态机守卫（下表）
  recordPreview(id, preview)      -> DevTrackRow        只写 preview 元数据，不改 status
  assertIntegrable(trackKeys)     -> { tracks, rejects } 准入守卫（纯读，不写）
  beginIntegration(input)         -> IntegrationBatchRow
  advanceIntegration(id, patch)   -> IntegrationBatchRow 状态机守卫
  listIntegrations(filter?)       -> IntegrationBatchRow[]
```

**状态机（`advance` 的唯一合法转移表，其余一律 `DevTrackError('invalid_transition')`）**：

| 从 | 到 | 附加前置 |
| --- | --- | --- |
| `developing` | `verifying` | 必须提供 `headSha` |
| `verifying` | `verified` | `verification` 全部检查项 `passed === true`，且 `headSha` 非空 |
| `verifying` | `rework_required` | 任一验证项失败；写 `verification` 失败明细 |
| `verified` | `rework_required` | 只允许在**已进入某个批次并再整合失败**时发生（由 `integration.ts` 调用） |
| `rework_required` | `verifying` | 新一轮编码产出新 `headSha`；**旧评审结论必须被清空**（`review_ready_to_merge=false`、`review_p0_count=0`、`review_digest=null`） |
| `verified` | `integrated` | 只能由 `integration.ts` 在 `main` 原子推进成功后调用 |
| 任意非 `integrated` | `abandoned` | 显式放弃；已 `integrated` 的轨道**不可**放弃 |

**评审结论的写入必须与 `headSha` 绑定**：`advance` 接受 `review: { readyToMerge, p0Count, p1Count, digest, targetSha }`，并**强制** `targetSha === 当前 headSha`。评审针对旧提交却被当成新提交的通行证，是这条设计里最容易发生的错误，因此在仓储层直接拒绝（`DevTrackError('review_stale')`）。

**准入守卫 `assertIntegrable(trackKeys)`（fail-closed，逐条给原因）**：

| 拒绝原因码 | 判据 |
| --- | --- |
| `track_missing` | `trackKey` 在 `dev_tracks` 中不存在 |
| `track_not_verified` | `status !== 'verified'` |
| `review_not_ready` | `review_ready_to_merge !== true` |
| `review_has_p0` | `review_p0_count > 0` |
| `review_digest_missing` | `review_digest` 为空（没有可复现的评审结论） |
| `head_sha_missing` | `head_sha` 为空 |
| `base_sha_diverged` | 轨道 `base_sha` 不是本批次 `base_sha` 的祖先或等于它（跨基线合流必须先 rebase，不允许盲合） |
| `track_duplicate` | `trackKeys` 内有重复 |
| `track_order_invalid` | 数组为空或超过 `MAX_BATCH_TRACKS = 16` |

`assertIntegrable` **只读**：它返回 `{ ok: boolean, tracks, rejects }`，由调用方决定是否继续。这是刻意的——守卫本身不能成为第二个写入者。

**并发与锁**：所有写方法在自己的 `db.transaction` 里先取 `pg_advisory_xact_lock(92614014, 1)`。注意本仓库的既有约束：**会话级锁必须在 `BEGIN REPEATABLE READ` 之前取**，否则快照过期；本模块只用 `pg_advisory_xact_lock`（事务级），不涉及该问题，但要在模块注释里写清，避免后来者改成会话锁时踩坑。事务隔离级别用 `READ COMMITTED`（默认），因为守卫读的是刚刚被锁保护的行，不需要快照隔离。

### 3.3 `src/orchestration/track-preview.ts`：隔离试跑引擎

预览是 M5「并行」的物理载体：**每个开发版本都能起一对自己的 `api + worker`，互不干扰，也绝不碰线上数据。**

**（1）三重隔离（缺一不可）**

| 维度 | 实现 | 强制断言 |
| --- | --- | --- |
| 端口 | 从 `AAP_PREVIEW_PORT_MIN..MAX`（默认 `18800..18899`）里**绑定 `127.0.0.1:0` 探测空闲端口后释放**，再启动服务；启动后 `GET /api/v1/health` 探活，失败则换下一个端口重试（最多 8 次） | 端口必须 `≥1024`、监听地址必须是 `127.0.0.1`（绝不 `0.0.0.0`）；与线上 `AAP_PORT` 冲突即换端口 |
| 数据库 | 独立 schema `aap_preview_<shortId>`（`shortId` 为 track id 前 8 位十六进制），连接串以 `?options=-c search_path=<schema>` 注入；先 `CREATE SCHEMA`，再在该 schema 内跑 `migrate` | 启动后执行 `SELECT current_schemas(false)` 必须**恰好等于** `{aap_preview_<shortId>}`；出现 `public` 或为空即 fail-closed 并停机。**绝不触碰 `public`** |
| 产物 | 独立临时目录 `.local/previews/<shortId>/{data,artifacts,logs}`，随轨道创建、随 `stop` 清理（失败时保留并打印路径） | 目录必须落在 `.local/previews/` 之下（`resolve` + `realpath` 双校验，沿用 `assertConfinedWorktree` 的形态） |

**（2）进程模型（Windows 严格无窗口）**

- 用 `spawn(process.execPath, [mainJs, 'api'|'worker'], { windowsHide: true, stdio: ['pipe','pipe','pipe'], env })` 启动两个子进程，`mainJs` 指向**该开发版本自己的** `dist/server/main.js`（预览要试新代码，不是线上代码）。
- **为什么不用 `scripts/windows.pyw` 的 `exec-argv`**：它是「同步等待 + 超时强杀」的一次性命令执行器，而预览是长驻服务，用它会把整个 Node 进程挂在一次调用上。真正复用的是**同一套契约**（绝对程序路径 + 独立 argv 数组 + 不解析 shell 字符串 + `windowsHide`/`CREATE_NO_WINDOW` + 进程树强杀），而不是同一个入口。这一点必须在文档里写明，不能声称「预览走 windows.pyw」。
- **优雅停机**：两个子进程都以 `AAP_MANAGED=1` 启动，[main.ts](../src/server/main.ts) 现有的 `process.stdin.once('end', …)` 会触发 `requestDrain()`。因此 `stop` 的第一步是**关闭子进程 stdin**，等它自己排水收尾；这与 `serve()` 的停机语义完全一致。
- **强杀**：`AAP_PREVIEW_STOP_DEADLINE_MS`（默认 120000，上限 600000）到点仍未退出，用**绝对路径** `%SystemRoot%\System32\taskkill.exe /PID <pid> /T /F` 树杀（`SIGKILL` 在 Windows 上不可用）。失败不吞掉，写 `preview.kill_failed` 并保留 PID。
- **POSIX**：直接 `child.kill('SIGTERM')` → 超时 `SIGKILL`。
- 每对子进程的 `stdout`/`stderr` 落 `.local/previews/<shortId>/logs/{api,worker}.log`，**不继承父进程终端**（`windowsHide` 只管窗口，重定向才保证不污染控制台）。

**（3）预览禁止项（fail-closed）**

预览实例的环境变量必须**剥离**以下配置，宁可功能缺失也不能让预览产生真实外部副作用：

- `AAP_CODE_WORKFLOW_ENABLED` / `AAP_LLM_BRIEF_ENABLED` 强制置 `0`（预览里不跑编码与模型调用）；
- `AAP_RSI_ENABLED` 强制置 `0`（RSI 进程锁是单实例，预览绝不能抢）；
- `AAP_PLUGINS_DIR` 若指向仓库外则**拒绝启动**，指向仓库内则只加载 `readonly-local` 插件；
- 任何 `*_TOKEN` / `*_SECRET` / `*_API_KEY` / `DATABASE_URL` 之外的凭据变量**不继承**；`AAP_DATABASE_URL` 必须被**改写**为预览 schema 的连接串（不是「也传一个」——必须覆盖，否则预览会写线上库）。

**（4）多版本并行**

`startTrackPreview` 支持同时运行多个轨道：无全局单例、无共享端口、无共享 schema。新增 `MAX_PREVIEW_INSTANCES`（默认 `4`，可配 `1..8`），超过即 `DevTrackError('preview_capacity_exceeded')` 并**如实**告诉调用方当前占用的是哪些轨道——不排队、不静默拒绝。

启动成功返回 `{ trackId, port, baseUrl, schema, artifactDir, apiPid, workerPid, health: { ok, release, checkedAt } }`；`health.release` 来自 `GET /api/v1/version`，用于确认「预览起的确实是这个开发版本」。

### 3.4 板块 ② 独立验收

| 断言 | 方式 |
| --- | --- |
| 迁移纯 Expand | 在 v13 库上落 `015` 后，旧版 `SELECT`/`INSERT` 全部既有表仍成功；`schema_migrations` 增至 15 行（`001`–`015` 各一行），两张新表与全部索引齐备 |
| 迁移护栏 | `node scripts/check-migration-safety.mjs` 对 `001`–`015` `exit 0`；额外一条反例：往 `015` 里加 `ALTER TABLE tasks ADD COLUMN x int NOT NULL` 必须被拦 |
| 状态机 | 每条合法转移通过；每条非法转移（含 `integrated` → `abandoned`、无 `headSha` 的 `verified`）以稳定原因码拒绝 |
| 评审绑定 | 针对 `sha-A` 的评审结论在 `headSha=sha-B` 时写入必须 `review_stale` |
| 准入守卫 | 九类拒绝原因码各有负样本；九类全通过时 `ok: true` |
| 预览隔离 | 预览启动后 `current_schemas(false)` 只含预览 schema；对 `public.tasks` 的 `SELECT count(*)` 与预览库实际写入互不可见 |
| 预览并行 | 同时起 2 个不同轨道，端口不同、schema 不同、`GET /api/v1/version` 各自返回自己的开发版本 SHA（用两个不同 commit 构造） |
| 进程树干净 | 强杀后 5 秒内两个子进程与其孙进程全部消失（`tasklist` 断言）；schema 被 `DROP SCHEMA … CASCADE` 清理，除非显式 `keepSchema: true` |

## 四、板块 ③：集成合流工作树、冲突再整合、上线前全量回归与回滚门禁（`v14c`）

### 4.1 `src/orchestration/integration.ts`（纳入 `TCB_IMMUTABLE_PATHS`）

这是 M5 的**唯一写 `main` 的入口**。它是信任边界本身：一个能改它的候选就能绕过全部门禁直接把代码推进生产分支，因此在 Wave 3A 追加进 [policy.ts](../src/rsi/policy.ts) 的 `TCB_IMMUTABLE_PATHS`（人工工单）。

导出：`runIntegrationBatch(options)`、`INTEGRATION_RESOURCE_KEY = 'integration:main'`、`MAX_REINTEGRATION_ROUNDS = 2`、`MAX_BATCH_TRACKS = 16`、`REGRESSION_CHECKS`、`IntegrationError`（稳定 `reason`）。

**（1）串行仲裁：`PgRerun.withResource('integration:main', …)`**

- 批次的 `id` 直接作为 `owner.taskId`，`attempt` 作为 `owner.version`（[rerun.ts](../src/postgres/rerun.ts) 的 `ResourceOwner` 就是这样定义的，`shared_resource_locks.owner_task_id` 是无外键的 uuid）。
- 拿不到锁时**不排队**：`withResource` 会抛 `TaskConflict`，`runIntegrationBatch` 把它翻译成 `IntegrationError('integration_busy')`，并把当前持有者（批次 id、租约到期时间）原样返回。这不违反 1.3 的「最大化并行」——门禁阶段（`gating` / `merging` / `regressing`）本来就可以并行推进，只有最后写 `main` 需要排队。
- 租约 `INTEGRATION_LOCK_LEASE_MS = 30 分钟`（默认），并在长回归期间由调用方按 `MAX_RESOURCE_LEASE_MS` 上限续租；续租失败立即放弃并 `failed`，绝不带着过期租约推进 `main`。

**（2）前置硬门禁（写 `main` 之前，全部 fail-closed）**

1. 调 `PgDevTracks.assertIntegrable(trackKeys)`，任一 `rejects` 非空 → `IntegrationError('track_not_integrable')` 并**逐条**回传原因码；
2. 批次 `base_sha` 必须等于**当前 `main` 的实际 SHA**（`git rev-parse main`），不等 → `IntegrationError('base_drift')`，要求人工重开批次而不是自动 rebase；
3. 工作区必须干净、`main` 未被其他进程 checkout（`git worktree list` 里 `main` 只出现在主仓）；
4. 开发版本的提交必须**逐个**在 `base_sha` 之上可解析（`git merge-base --is-ancestor` 反向断言之外，先做 `git rev-list --count base..sha` 的合理性检查）。

**（3）隔离集成工作树与按序 `cherry-pick`**

- 新建 `git worktree add --detach .local/integration/<batchId> <base_sha>`；**`main` 的 ref 在整个门禁期间从未被 checkout，也从未被写入**——这是「集成失败绝不污染 `main`」的物理保证，不是靠流程纪律。
- 合流直接复用既有导出函数 `mergeVerifiedCommits`（[code-workflow.ts](../src/orchestration/code-workflow.ts)）：它已经实现「工作区干净 + `HEAD === expectedBaseSha` 前置 → 按序 `cherry-pick` → 任一失败 `cherry-pick --abort` + `reset --hard` + `clean -fd` 回滚 → 回滚后再确认确实回到基线」。**不复制、不重写**这套逻辑；M5 只在它之上加「集成工作树路径」与「再整合轮次」。
- 合流顺序的权威是 `track_keys` 数组顺序，写入时解析成 commit SHA 存进 `merge_order`，回执可逐位复现。

**（4）冲突与受控再整合（`MAX_REINTEGRATION_ROUNDS = 2`）**

冲突或门禁失败时：

1. 记 `reintegration` 一条 `{ round, failedSha, outcome: 'conflict' | 'gate_failed', detail }`，批次 `attempt += 1`；
2. 若 `attempt <= MAX_REINTEGRATION_ROUNDS + 1`，调用注入的 `reintegrationExecutor`（形状与 `CodeWorkflowExecutor` 同型：绝对程序路径 + argv 数组 + `windowsHide`，**不允许 shell 字符串**）在**集成工作树的当前内容**上做定向修复，产出一个新提交；
3. **强制再评审**：新提交必须重新过 `agent.code-review.v1`，且 `reviewP0Count === 0`、`reviewReadyToMerge === true`、评审 `targetSha` 等于新提交。**再整合轮次绝不继承上一轮的评审结论**——这正是 3.2 里 `review_stale` 守卫要挡的那类错误；
4. 再整合后**重新从 `base_sha` 开始**整个合流（`git reset --hard <base>` + 清空工作树），而不是在原失败现场继续叠加——否则「回滚到基线」的语义会在第二轮失效；
5. 两轮用尽仍失败 → 批次 `failed`，`last_error` 写清「哪一份提交、第几轮、失败在什么检查项」，**工作树保留**供人工查看，不自动删除。

`reintegrationExecutor` 未注入时，任何冲突都直接 `failed` 并升级给人——**绝不内置一个「自动解冲突」的默认实现**，因为默认实现一旦写错，就会在没有评审的情况下把猜出来的代码推进 `main`。

### 4.2 上线前全量回归硬门禁

在集成工作树的**合流提交**上（不是 `main`，不是任何人的工作站），必须完整跑通以下六类，全部通过才允许进入 4.3：

| # | 门禁 | 命令形态（`REGRESSION_CHECKS` 常量，绝对程序路径 + argv 数组） | 失败判据 |
| --- | --- | --- | --- |
| 1 | `build` | `node <installRoot>/node_modules/typescript/bin/tsc --build tsconfig.build.json`，随后 `node <installRoot>/node_modules/vite/bin/vite.js build --config apps/uig/vite.config.ts` | 任一步 `exitCode ≠ 0` |
| 2 | `check` | `node <installRoot>/node_modules/typescript/bin/tsc -p tsconfig.json` | `exitCode ≠ 0` |
| 3 | `migration-check` | `node <worktree>/scripts/check-migration-safety.mjs` | `exitCode ≠ 0`（任何一条破坏性 DDL 即整体失败） |
| 4 | `docs-check` | 先 `assertVerifierScriptsTrusted`（[code-workflow.ts](../src/orchestration/code-workflow.ts) 已有），再 `node <worktree>/scripts/check-docs.mjs` | 摘要不符或 `exitCode ≠ 0` |
| 5 | `harness-check` | `node <installRoot>/scripts/check-harness.mjs --root <worktree>`（执行体取冻结安装，**不取候选**） | `exitCode ≠ 0` |
| 6 | `regression` | 从 `package.json` 的 `scripts.test` **解析**出测试文件清单，再 `node --test --test-isolation=none <files…>`，连到 `AAP_M5_REGRESSION_DATABASE_URL` 指定的隔离库 | 出现 **任何** `fail` **或** `skip`（`0 fail, 0 skip` 是硬要求，skip 视为未验证） |

设计要点（都是踩过的坑，写死避免重复讨论）：

- **`build` 与 `check` 的执行体取自冻结安装**（`installRoot`），与 [code-workflow.ts](../src/orchestration/code-workflow.ts) 的 `verifyCheckCommand` 同口径：候选工作树不携带 `node_modules`，而验收判据绝不能由候选自带的副本决定。注意该函数已导出，`integration.ts` **直接复用**它组装 `build` / `check` / `docs-check` / `harness-check` 四类命令，不写第二份 argv 组装；`migration-check` 与 `regression` 两类在它之外自行组装（前者是受控脚本、后者要解析 `package.json`）。
- **测试清单不在代码里硬编码**。当前是 43 份，M5 会变多；从 `package.json` 解析既避免「加了测试却没进门禁」，也避免「门禁清单与 `pnpm test` 漂移」。
- **全量回归必须连真实 PostgreSQL**。代码库的既有惯例是 `AAP_TEST_DATABASE_URL` 必须显式设置（缺失时测试会「假全绿」），因此集成门禁**强制** `AAP_M5_REGRESSION_DATABASE_URL` 存在，缺失即 `IntegrationError('regression_database_missing')`，绝不回落到 `AAP_DATABASE_URL`（那会把回归写进生产库）。
- **`skip` 记为失败**。M4 的 DoD 用的是「0 失败 0 跳过」；门禁必须与 DoD 同口径，否则「跳过」会变成合法的绿灯。
- **每一项都留逐条回执**：`{ name, command, exitCode, durationMs, failures, skipped }` 写进批次的 `regressions`，回执可复现。
- 全量回归**超时不缩减范围**：`REGRESSION_TIMEOUT_MS` 默认 45 分钟（M4 实测 `197666ms`，留足余量），超时即 `failed`。绝不「超时了就先放行」。

### 4.3 原子推进 `main` 与 `ready_for_release`

全部绿之后：

1. **再校验一次 `main` 未漂移**：`git rev-parse main` 必须仍等于 `base_sha`。注意这里要**重新读**，不能复用 4.1 第 2 步的结论——中间可能过了 45 分钟。
2. **compare-and-swap 推进**：`git update-ref refs/heads/main <candidateSha> <baseSha>`。第二个参数是「期望的旧值」，Git 在旧值不匹配时直接拒绝——这是**原子性**的来源，不需要另外加锁（锁保护的是「同一时刻只有一个批次在推进」，CAS 保护的是「推进的对象没有变」）。
3. 失败（在同一秒内被外部改动）→ `IntegrationError('main_moved')`，批次 `failed`，**候选提交与集成工作树保留**，人工确认后重开批次。
4. 成功 → 批次 `status = 'ready_for_release'`、`ready_at`、`candidate_sha`；同时把所有参与轨道 `status = 'integrated'`、`integrated_at`。
5. **到此为止**。`integration.ts` **绝不调用** `aap-release` 的 `pack` / `activate`。上线是人工确认后显式执行的动作（1.4 的红线）；`previousSha` 由 `aap-release` 的 `active.json` 在激活时决定，不由集成写。

### 4.4 板块 ③ 独立验收

| 断言 | 方式 |
| --- | --- |
| 前置门禁 | 每条拒绝原因码各一条负样本；`review_p0_count > 0` 的轨道必须 `track_not_integrable` |
| 不污染 `main` | 构造一个必冲突的批次：`main` 的 SHA 在前后**逐字节相同**，集成工作树被保留，批次 `failed` |
| 串行仲裁 | 两个批次同时调用 `runIntegrationBatch`：第二个拿到 `integration_busy` 并带持有者信息；第一个完成后第二个重试成功 |
| 再整合 | 注入一个 deterministic 的假 `reintegrationExecutor`：第 1 轮修好 → 合流成功；两轮都失败 → `failed` 且 `attempt = 3`、`reintegration` 有两条记录 |
| 再整合强制再评审 | 假 executor 产出新提交但评审仍指向旧 SHA → 必须 `review_stale` 并失败，不允许「继承旧评审」 |
| 全量回归硬门禁 | 六类各一条失败注入（临时篡改集成工作树里的一个文件让 `check` 失败）→ 批次 `failed` 且 `main` 未动；恢复后同一批次重跑通过 |
| `skip` 即失败 | 注入一条 `test.skip` 的用例 → 门禁判失败，回执里 `skipped: 1` |
| 原子推进 | 在回归窗口内从外部把 `main` 推进一格 → `main_moved`，`main` 保持外部推进后的值（**绝不覆盖**） |

## 五、板块 ④：HTTP API / SDK 接线与 UIG 并行开发/集成面板（`v14d` / `v14f`）

### 5.1 六条新路由

全部挂在既有 `/api/v1` 前缀下，沿用 [http.ts](../src/server/http.ts) 的既有边界：写入口必须来自本机工作台或 `x-aap-client: sdk`；未装配对应仓储时整组返回 **503**（不是空列表）；输入用 TypeBox 严格校验。

| 方法与路径 | 语义 | 关键约束 |
| --- | --- | --- |
| `GET /api/v1/dev-tracks` | 列出开发版本 | 可选 `?status=`（枚举校验）、`?baseSha=`（40 位 SHA）、`?limit=`（1..200，默认 50）；`cache-control: no-store` |
| `POST /api/v1/dev-tracks` | 创建开发版本 | 必填 `trackKey` / `title` / `requirementRef` / `baseSha`（40 位，禁止 `HEAD`）；可选 `idempotencyKey`；同键返回已有轨道（200）而非新建（201） |
| `POST /api/v1/dev-tracks/:id/preview/start` | 启动隔离预览 | 可选 `{ keepSchema?: boolean }`；已运行时返回当前预览（幂等）而不是报错；容量满返回 409 且带占用列表 |
| `POST /api/v1/dev-tracks/:id/preview/stop` | 停止隔离预览 | 可选 `{ dropSchema?: boolean }`（默认 `true`）；未运行时返回 200 与 `alreadyStopped: true`（幂等） |
| `GET /api/v1/integrations` | 列出集成批次 | 可选 `?status=` / `?limit=`；每条附 `regressions` 摘要（通过数/失败数/跳过数） |
| `POST /api/v1/integrations` | 创建并启动集成批次 | 必填 `batchKey` / `trackKeys[]`（1..16、不重复）；`baseSha` 可选（缺省取当前 `main`）；可选 `idempotencyKey` |

`POST /api/v1/integrations` 是**长事务**（含全量回归）：HTTP 层**同步**执行并返回最终结果，不引入后台队列（M5 不做任务化，见第八节风险表）。响应体包含批次终态、逐项回归回执与失败原因；超时由 Fastify 的路由级 `timeout` 控制，值取 `REGRESSION_TIMEOUT_MS + 120s`，**不是默认的 60s**——否则每次门禁都会被网关先掐断，看起来像「集成总是超时」。

### 5.2 SDK 方法与强类型

[packages/sdk/src/index.ts](../packages/sdk/src/index.ts) 追加六个方法，类型进 [packages/sdk/src/types.ts](../packages/sdk/src/types.ts)：

```text
listDevTracks(filter?, signal?)            -> DevTrackListView
createDevTrack(input, idempotencyKey?)     -> DevTrackView
startDevTrackPreview(id, options?)         -> DevTrackPreviewView
stopDevTrackPreview(id, options?)          -> DevTrackPreviewView
listIntegrations(filter?, signal?)         -> IntegrationListView
createIntegration(input, idempotencyKey?)  -> IntegrationBatchView
```

类型（强类型、无 `any`、字段与 HTTP 投影一一对应）：

- `DevTrackStatus` = `'developing' | 'verifying' | 'verified' | 'rework_required' | 'abandoned' | 'integrated'`
- `DevTrackView`：`{ id, trackKey, title, requirementRef, baseSha, branch, worktreePath, status, headSha, changedPaths, review: { readyToMerge, p0Count, p1Count, digest }, verification, preview: DevTrackPreviewView | null, createdAt, updatedAt, verifiedAt, integratedAt }`
- `DevTrackPreviewView`：`{ status: 'stopped' | 'starting' | 'running' | 'failed', port, baseUrl, schema, artifactDir, apiPid, workerPid, health: { ok, release, checkedAt } | null, startedAt, stoppedAt, error }`
- `IntegrationBatchView`：`{ id, batchKey, baseSha, candidateSha, status, trackKeys, mergeOrder, attempt, reintegration, regressions: IntegrationRegressionView[], lastError, readyAt, releasedAt, createdAt, updatedAt }`
- `IntegrationRegressionView`：`{ name, exitCode, durationMs, failures, skipped, passed }`

**写方法必须支持幂等键**：`createDevTrack` 与 `createIntegration` 的第二个参数就是幂等键，SDK 把它放进 `idempotency-key` 头（与既有 `post()` 的形状一致）。`startDevTrackPreview` / `stopDevTrackPreview` 靠**资源状态**天然幂等，不引入幂等键。

### 5.3 `apps/uig/src/dev-tracks-panel.tsx`

严格只依赖 `@aap/sdk`（`apps/uig` 不导入 `src/`，[check-harness.mjs](../scripts/check-harness.mjs) 的 UIG 红线继续生效）。与既有 platform-runtime-panel.tsx 同型：

- **默认折叠，折叠态零请求**。展开后才并发读取三块数据。
- **三块独立三态**（`data | loading | failed`），任一块失败即显示「状态未知（读取失败）」，**绝不把失败渲染成空列表**——运维会以为「没有开发版本」，而真相是「读不到」。
- 内容：
  1. **线上稳定版**：经 `getRelease()`（既有 SDK 方法，`GET /api/v1/version`）显示当前线上 SHA 与「是否等于当前 `main`」；读不到时显示未知，不猜。
  2. **并行开发版本**：表格展示 `trackKey` / 状态 / `headSha`（短）/ 评审结论（`readyToMerge` + P0 数）/ 预览状态与启停按钮。**未知态禁用启停按钮**（fail-closed，与 M4 的 Worker 块同口径）。
  3. **集成批次与全量回归报告**：批次状态、`attempt`、合流顺序、六类门禁逐项结果（`passed` / `failed` / `skipped` 三态，`skipped` 显式标红而不是灰色），以及 `lastError`。
- `POST` 类操作按钮在请求进行中禁用并显示「进行中」，失败回显稳定原因码（不渲染堆栈）。
- 验收：跨家族 Mode B 物理盲审（`blocked: false, findings: []`）+ tests/browser.e2e.ts 真实浏览器实测，断言 `pageErrors` 为空、折叠态网络请求数为 0、展开后三块各自渲染、读取失败时出现「状态未知」而不是空表格，并产出新的 UIG 指标（`devTracksPanelMs`）。

### 5.4 板块 ④ 独立验收

| 断言 | 方式 |
| --- | --- |
| 六条路由 | 每条一条正例（成功）与一条边界（非法 `limit`、非 40 位 `baseSha`、空 `trackKeys`、重复 `trackKeys`） |
| 503 语义 | 未装配 `PgDevTracks` 时六个端点整组返回 503，且响应体说明「未装配」而不是「无数据」 |
| 幂等 | 同 `idempotencyKey` 连续两次 `POST /dev-tracks` 返回同一 `id`、共一条记录 |
| SDK 投影 | `listDevTracks` / `createIntegration` 等六个方法在真实服务上端到端跑通，返回类型与 HTTP 投影逐字段一致 |
| UIG 折叠零请求 | `page.route` 统计折叠态请求数为 0；展开后最多 3 个请求 |
| UIG fail-closed | 注入一次 500，面板显示「状态未知（读取失败）」且启停按钮被禁用 |
| 浏览器无错 | `pageErrors: []`、`devTracksPanelMs` 有值 |

## 六、波次与文件互斥工单表

沿用 M1–M4 的**文件互斥**原则：白名单之外一律不改；跨白名单需求在该波次内提出、由收口波次统一处理。四路 Wave 1 超过单会话 3 个并行子代理的上限，按「3 路并行 + 1 路与最早完成者轮转」执行，不压缩工单边界。

### 6.1 Wave 1（四路完全文件互斥）

| 工单 | 板块 | 允许改动/新建白名单 | 核心契约与独立验收 |
| --- | --- | --- | --- |
| `v14a-concurrency-base` | ① | `src/server/main.ts`、`tests/worker-concurrency.test.ts`（新建） | `poolMax` 纯函数 + `AAP_PG_POOL_MAX` + 池上限 128；`DEFAULT_WORKER_CONCURRENCY = 8`、`WORKER_RECOMMENDED_CONCURRENCY = 40`；领单抖动 `[400,600)`；启动日志三事件。`scripts/windows.pyw` 与 `.env` 不在本工单内（TCB → `v14h`） |
| `v14b-dev-tracks` | ② | `src/postgres/dev-tracks.ts`（新建）、`tests/dev-tracks.test.ts`（新建） | `PgDevTracks` 全方法；状态机转移表逐条；评审绑定 `headSha`（`review_stale`）；`assertIntegrable` 九类原因码。迁移 `015` 与 `migrate.ts` 登记 → **人工工单 `v14h`** |
| `v14c-integration-gate` | ③ | `src/orchestration/integration.ts`（新建）、`tests/integration-gate.test.ts`（新建） | `integration:main` 串行仲裁、集成工作树复用 `mergeVerifiedCommits`、再整合 ≤2 轮 + 强制再评审、六类全量回归硬门禁（`skip` 即失败）、`git update-ref` CAS 推进；**绝不调用 `aap-release`** |
| `v14g-bench-concurrency` | ① | `src/rsi/bench-types.ts`、`src/rsi/bench-runner.ts`、`tests/rsi-bench.test.ts` | `MAX_PG_CONCURRENCY = 16`、`MAX_NON_PG_CONCURRENCY = 40`；注释与报错文案同步；默认值不变；边界单测改为引用常量（`17` / `41` 被拒） |

> **为什么 `v14g` 单独一路**：它与 `v14a` 同属板块 ①，但落点文件完全不重叠（`src/rsi/*` vs `src/server/main.ts`），合并成一个工单只会让「并发上限」与「连接池」两件事在同一个提交里互相掩盖。文件互斥优先于主题聚合。

### 6.2 Wave 1.5（接口冻结，不写业务代码）

Wave 1 收口后，把接口冻结成可被 Wave 2 直接调用的形状，**不改 Wave 1 模块内部**：

- `PgDevTracks`：签名与返回形状如上 3.2；错误类型与全部稳定 `reason` 字符串**逐字冻结**（HTTP 层与 UIG 直接消费，改名即破坏契约）。
- `startTrackPreview` / `stopTrackPreview`：返回形状如上 3.3 第（4）段；`health.release` 字段名冻结。
- `runIntegrationBatch`：返回 `IntegrationBatchView`（与 SDK 类型同名同形），`regressions[]` 字段名冻结。
- `check-migration-safety.mjs` 的 `015` 摘要：Wave 1.5 统一核对 `015` 零违规，并把迁移份数断言从 14 提到 15（[check-harness.mjs](../scripts/check-harness.mjs) 在 TCB → 并入 `v14h`）。
- [operations.md](operations.md) 的环境变量表补三行（`AAP_PG_MAX_CONNECTIONS` / `AAP_PG_SHARED_BUFFERS` / `AAP_WORKER_COUNT`）与两行（`AAP_PG_POOL_MAX` / `AAP_M5_REGRESSION_DATABASE_URL`）；`.env.example` 的注释模板同步。这两处**只在 Wave 1.5 改一次**，避免 Wave 1 四路同时改同一文件。

### 6.3 Wave 2（三路，依赖 Wave 1 接口）

| 工单 | 板块 | 核心落点 | 核心契约与独立验收 |
| --- | --- | --- | --- |
| `v14d-http-sdk` | ②③④ | `src/server/http.ts`、`src/server/main.ts`、`packages/sdk/src/index.ts`、`packages/sdk/src/types.ts`、`tests/m5-api-sdk.test.ts`（新建） | 六条路由 + 六个 SDK 方法 + 强类型；503 语义；幂等；`PgDevTracks` / `runIntegrationBatch` / 预览引擎在装配侧接线（api 与 worker 两侧同一份仓储） |
| `v14f-uig-dev-tracks` | ②③ | `apps/uig/src/dev-tracks-panel.tsx`（新建）、`apps/uig/src/main.tsx`、`apps/uig/src/style.css`、`tests/browser.e2e.ts` | 仅经 `@aap/sdk`；默认折叠零请求；三块独立三态 fail-closed；未知态禁用启停；`pageErrors` 为空并产出 `devTracksPanelMs` |
| `v14e-parallel-stress` | ①②③ | `tests/m5-concurrent-stress.test.ts`（新建） | ≥4 个开发版本同时编码+验证；≥2 个预览并行且互不可见；3 个批次中 2 个必冲突、1 个成功；断言 `main` 只推进一次、`integration_busy` 出现在预期位置、无 schema/端口/工作树残留 |

`src/server/main.ts` 在 `v14a`（Wave 1）与 `v14d`（Wave 2）各改一次，**顺序由波次保证**，不是同一波次内的竞争。

### 6.4 Wave 3（收口、文档同步与上线）

**3A（TCB 对齐，人工）**：

- [policy.ts](../src/rsi/policy.ts) 的 `TCB_IMMUTABLE_PATHS` 追加 `'src/orchestration/integration.ts'`、`'src/orchestration/track-preview.ts'`、`'src/postgres/dev-tracks.ts'`；**不追加** `apps/uig/`（UIG 已是可变层）与 `packages/sdk/`（它是程序接入面，不在信任边界上）。
- 断言 `isTcbProtected` 对三者返回 `true`，且 [tests/rsi-proxy-policy.test.ts](../tests/rsi-proxy-policy.test.ts) 的 TCB 用例继续通过。

**3B（文档与登记，可自动）**：

1. `package.json` 的 `test` 清单登记 v14 新测试：现有 43 份 + `worker-concurrency` + `dev-tracks` + `integration-gate` + `m5-api-sdk` + `m5-concurrent-stress` = **48 份**；
2. 同步 [architecture.md](architecture.md)、[harness.md](harness.md)、[operations.md](operations.md)、[roadmap.md](roadmap.md)、[README.md](README.md)：补 v14 章节、环境变量表、并行开发与集成的运维步骤；把「`pgConcurrency=1` / `nonPgConcurrency=2~3`」改为「上限 16 / 40，默认仍保守」；
3. 跑 `build` / `check` / `migration-check` / `docs-check` / `harness-check` / 全量回归 / 隔离 `browser-test`，数字写进 `docs/evidence/` 新回执。

**Release（人工）**：

1. 人工确认 `ready_for_release` 批次，执行 `aap-release` 主发行 `pack` → `verify` → `activate`，UIG 独立通道 `uig-pack` → `uig-verify` → `uig-activate`；
2. 迁移 `015` 先于激活对生产库只追加落地（`migrate`，登记 sha256）；
3. 线上只读探测：`GET /api/v1/health`、`GET /api/v1/version` 精确返回 v14 SHA；`GET /api/v1/dev-tracks`、`GET /api/v1/integrations` 返回 200（空列表也是合法且**明确**的「暂无」）；
4. 验证 v13 发行仍可 `verify` 并 `rollback`（`previousSha` 秒级回滚）。

**合并波次统一挂链**：本文档合流本身**只**新建 `docs/m5-plan.md` 一个文件，并同时更新 `docs/README.md` 与 `docs/roadmap.md` 的导航链接（这两处必须在本提交内完成，否则知识库入口看不到 M5）。

### 6.5 人工工单 `v14h`（TCB 改动与迁移的唯一落地单）

| 文件 | 改动 | 为什么 RSI / 编码工作流不能做 |
| --- | --- | --- |
| `migrations/015_feature_tracks_and_integration.sql` | 新建（两张表 + 仅新表索引） | `migrations/` 是 TCB 目录前缀 |
| [migrate.ts](../src/postgres/migrate.ts) | `files` 数组登记 `015`（无 `NON_TRANSACTIONAL`） | 在 TCB 清单内 |
| [windows.pyw](../scripts/windows.pyw) | `AAP_PG_MAX_CONNECTIONS` / `AAP_PG_SHARED_BUFFERS` / `AAP_WORKER_COUNT` + `worker-<n>.log` + `postgres.parameters` 日志 | 启动器是本机进程树的唯一受控入口 |
| [check-harness.mjs](../scripts/check-harness.mjs) | 迁移份数断言 14 → 15（跟随 `015`） | 验收判据本身（`VERIFIER_SCRIPTS` + TCB） |
| [policy.ts](../src/rsi/policy.ts) | TCB 追加 6.4-3A 三条 | 红线清单本身 |

`v14h` 的验收（人工执行、逐步留证）：

1. `isTcbProtected` 对 `migrations/015_…sql` 与上表每个文件返回 `true`；
2. `migrate()` 在真实 PostgreSQL 上按序落 `015`，两张新表与全部索引齐备，`001`–`015` 零违规；
3. 迁移落地后 **v13 发行仍可 `start`** 并正常读写既有表（零停机承诺的可证伪断言）；
4. `AAP_PG_MAX_CONNECTIONS` 未设置时启动参数与 v13 逐字一致；设为 `200` 后 `SHOW max_connections` 为 200；
5. `AAP_WORKER_COUNT=2` 起两个 Worker，`GET /api/v1/workers` 两条 `active`，停机后两条 `stopped`。

`v14h` 必须在 `v14b` / `v14c` 的**验证阶段之前**合流，否则这两路会在 `harness-check`（迁移份数）与迁移探针上失败。

## 七、M5 验收门禁（Definition of Done）

1. **高并发底座可配置且默认不退化**：`AAP_PG_MAX_CONNECTIONS` / `AAP_PG_SHARED_BUFFERS` / `AAP_WORKER_COUNT` / `AAP_PG_POOL_MAX` / `AAP_WORKER_CONCURRENCY` 五个变量全部生效且非法值 fail-closed；未设置任何变量时，PG 启动参数、池上限、并发默认值与 v13 行为一致（唯一差异是 `DEFAULT_WORKER_CONCURRENCY` 由 1 提到 8，这一项在回执里显式声明）。
2. **多 Worker 进程零误杀**：`AAP_WORKER_COUNT=2`、各 16 并发下，同时压 ≥32 个步骤；全程零「能力未注册」误判 `failed`，每个步骤的 `done` 采纳次数恰为 1，排水后无租约残留。
3. **领单无惊群**：200 次采样抖动落在 `[400,600)` 且非恒定；多 Worker 空闲时的 `claim` 峰值不超过单 Worker 的 `1.5×`（用 `pg_stat_statements` 或 `task_events` 计数对比）。
4. **迁移纯 Expand**：`015` 只新建两张表及其索引；v13 发行在迁移后继续工作；`check-migration-safety.mjs` 对 `001`–`015` `exit 0`，且篡改出破坏性 DDL 的反例必须被拦。
5. **开发版本状态机不可绕过**：全部合法转移通过、全部非法转移以稳定原因码拒绝；针对旧 `headSha` 的评审结论写入必 `review_stale`；`assertIntegrable` 九类拒绝各有负样本。
6. **预览三重隔离**：预览实例的 `current_schemas(false)` 只含 `aap_preview_*`；对 `public` 零可见、零写入；端口与线上 `AAP_PORT` 不冲突；进程树在强杀后 5 秒内清空；schema 按需清理。
7. **多版本真并行**：≥4 个开发版本同时开发/验证，≥2 个预览同时健康；两个预览的 `GET /api/v1/version` 分别返回**各自开发版本**的 SHA。
8. **集成绝不污染 `main`**：冲突批次前后 `main` SHA 逐字节相同；两轮再整合用尽后 `failed` 且保留工作树；再整合后的新提交必须重新评审（`review_stale` 守卫生效）。
9. **上线前全量回归是硬门禁**：`build` / `check` / `migration-check` / `docs-check` / `harness-check` / 全量回归六类全部通过才推进；任一类失败或出现**任何 `skip`** 即阻断；`AAP_M5_REGRESSION_DATABASE_URL` 缺失即拒绝执行（绝不回落生产库）。
10. **不可变上线与秒级回滚**：`ready_for_release` 经人工确认后双通道打包/校验/激活上线 v14；线上 `GET /api/v1/health` 与 `GET /api/v1/version` 精确返回 v14 SHA；v13 发行 `verify` 通过并可 `rollback`；全程 `docs-check` 与 `harness-check`（迁移 15 份）零错误。

## 八、风险与未决项（如实记录）

| 项 | 现状 / 风险 | 处理 |
| --- | --- | --- |
| 集成批次在 HTTP 请求内同步跑全量回归 | 45 分钟量级的同步请求；客户端断开不会杀死服务端工作，但调用方会看不到结果 | M5 接受这个取舍：引入后台队列会让「谁在跑、跑到哪」多一个状态源，与「单一真相」冲突。风险写在此处，任务化留 M6 |
| CAS 推进依赖 `git update-ref` 的旧值参数 | 旧版 Git（<2.20）无该形态；Windows 上 ref 被 IDE 持有锁时会失败 | 启动期断言 `git --version` 下限；失败一律 `main_moved` / `ref_locked` 并保留候选，**绝不强推** |
| 预览与线上共享同一个 PostgreSQL 实例 | 预览只用独立 schema，但连接数、IO、`shared_buffers` 与线上竞争 | `MAX_PREVIEW_INSTANCES` 默认 4、连接预算告警、`AAP_PG_MAX_CONNECTIONS` 同步提高；**不**声称预览对线上零影响 |
| 全量回归的数据库隔离靠 `AAP_M5_REGRESSION_DATABASE_URL` | 忘配就拒绝执行（设计如此），但也意味着「必须有人准备这个库」 | 操作手册写明一次性准备命令；CI/脚本里显式设置；缺失即 fail-closed，绝不静默回落 |
| `skip` 记为失败可能挡住合法的平台条件跳过 | 某些测试在缺少 `AAP_CHROME` 等前置时天然 skip | 门禁环境必须准备全部前置（与 M4 的 `browser-test` 同口径）；若确需条件跳过，必须在回执里登记豁免清单，**不允许**在门禁里静默放过 |
| `DEFAULT_WORKER_CONCURRENCY` 由 1 提到 8 是行为变化 | 现有部署升级后单进程并发变大，可能撞上旧的 `AAP_PG_MAX_CONNECTIONS=24` | 启动期 `pool.budget_warning` 显式提示；操作手册的升级步骤把「先调 PG 上限、再调并发」写成固定顺序 |
| `92614014` 曾写在 M4 设计稿里 | 与「优化器轨道策略」存在名义冲突 | 已在 3.1 的迁移头注释写明「M4 未落地、`optimizer-policy.ts` 是纯函数从未取该锁」，并把注释写进迁移文件本身 |
| 再整合执行器的质量 | 它复用编码执行器，可能「修冲突」时顺手改坏别的代码 | 两轮上限、每轮强制全量回归与强制再评审、失败保留工作树；**不允许**它直接写 `main` |
| UIG 面板的 `skipped` 三态 | 容易被渲染成灰色「无所谓」 | 5.3 明确要求 `skipped` 标红；浏览器实测断言存在失败样式 |
| 预览复用 `windows.pyw` 的契约而非入口 | 文档若含糊会让读者以为预览走 `scripts/windows.pyw` | 3.3 第（2）段与本节都写明：复用契约（绝对路径 + argv 数组 + `windowsHide` + 树杀），长驻服务用 `spawn` |

## 九、实际落地对照（v14 Wave 1 → Wave 3B 收口后核对）

本节按 M4 的先例，把设计稿与实际落地逐项对照。**凡与源码冲突，以本节与源码为准**；设计稿第一至五节保留为立项时的原始意图存档。

### 9.1 与设计稿一致的项

| 板块 | 落地点 | 实测口径 |
| --- | --- | --- |
| ① 便携 PG 参数化 | [windows.pyw](../scripts/windows.pyw) 的 `parse_pg_max_connections` / `parse_pg_shared_buffers` / `parse_worker_count` | `AAP_PG_MAX_CONNECTIONS` 默认 `200`（范围 `24..1000`）、`AAP_PG_SHARED_BUFFERS` 默认 `256MB`（上限 `4096MB`）、`AAP_WORKER_COUNT` 默认 `1`（范围 `1..16`），非法值启动期 fail-closed；启动日志 `postgres.parameters` |
| ① 池上限 | [main.ts](../src/server/main.ts) 的 `resolvePoolMax` | `api=32` / `worker=max(32,min(100,并发+12))` / `rsi=8` / `migrate=2`，显式 `AAP_PG_POOL_MAX` 优先，`POOL_MAX_CEILING=128` |
| ① 并发默认值 | `DEFAULT_WORKER_CONCURRENCY = 8`、`WORKER_RECOMMENDED_CONCURRENCY = 40`、`WORKER_MAX_CONCURRENCY = 64` 不变 | 单进程 64 是硬天花板，整机 40 是建议值 |
| ① 盲测并发上限 | [bench-types.ts](../src/rsi/bench-types.ts) 的 `MAX_PG_CONCURRENCY = 16` / `MAX_NON_PG_CONCURRENCY = 40` | 默认值仍从 1 起步，上限放开不等于默认放开 |
| ② 迁移 `015` | [015_feature_tracks_and_integration.sql](../migrations/015_feature_tracks_and_integration.sql) | 纯 Expand：只新建 `dev_tracks` / `integration_batches` 两表及其索引，零修改旧表；`check-migration-safety.mjs` 对 `001`–`015` 零违规 |
| ② 开发版本仓储 | `dev-tracks.ts` 的 `PgDevTracks` | 状态机 `DEV_TRACK_TRANSITIONS` / `INTEGRATION_TRANSITIONS`；评审绑定 `headSha`（`review_stale`）；`assertIntegrable` fail-closed；咨询锁 `(92614014, 1)` |
| ② 隔离预览引擎 | `track-preview.ts` 的 `TrackPreviewManager` | 三重隔离（端口 / schema / 产物目录）；`MAX_PREVIEW_INSTANCES` 默认 4 / 上限 8；`windowsHide` + `stdin` 排水 + `taskkill /T /F` 树杀 |
| ③ 集成合流 | `integration.ts` | `integration:main` 资源锁、`MAX_REINTEGRATION_ROUNDS = 2`、`MAX_BATCH_TRACKS = 16`、六项 `REQUIRED_PRE_RELEASE_GATES`、`git update-ref` CAS、`releaseActivated: false`；TCB 内 |
| ④ HTTP/SDK | [http.ts](../src/server/http.ts) / [SDK](../packages/sdk/src/index.ts) | 六条路由 + 六个 SDK 方法；未装配对应仓储 503；集成 handler 超时 `REGRESSION_TIMEOUT_MS + 120s` |
| ④ UIG | `dev-tracks-panel.tsx` | 仅经 `@aap/sdk`、默认折叠零请求、三块独立三态 fail-closed |

### 9.2 与设计稿的差异（实现口径，需按此核对）

- **`AAP_PG_POOL_MAX` 下界是 `1`，不是设计稿暗示的更大值**。`track-preview.ts` 的 `buildPreviewEnv` 硬编码给预览实例 `AAP_PG_POOL_MAX=2`（api + worker 各 2 条连接，避免打爆便携 PG）；把下界提到 8 会让每次预览启动在 `resolvePoolMax` 抛错。设计稿 2.3 的 `1..128` 与实现一致，此处显式记下下界来源。
- **池上限越界是报错而非截断告警**：设计稿曾写「超 128 截断并告警」，实现改为**显式抛错**——截断会让运维误以为配置生效，连接超时会表现成「莫名其妙的慢」，比启动就失败更难查。
- **预览 schema 带 8 位哈希后缀**：`previewSchemaName` 派生 `aap_preview_<可读前缀≤23>_<8位sha256>`，并为「同 schema 双实例」增加拒绝路径（Wave 2C P1-1）。这比设计稿 3.3 的「`shortId` 为 track id 前 8 位」更强：同一 track 的不同并行实例不会撞名。
- **集成多了一个执行器直连层**：Wave 2A 曾因 P0-1 在 HTTP 层临时写 `createIntegrationStoreBridge` 补跳状态机；Wave 3B 在 `src` 侧根治 P0-1 后**已摘除该桥接**，集成执行器直接注入真实 `PgDevTracks`（两侧逐字段同形，零适配层）。
- **准入拒绝码是十类而非九类**：设计稿 3.2 列九类，实现把 `verification` 拆成 `verification_missing` / `verification_failed` 两类（见 `src/postgres/dev-tracks.ts` 的 `DevTrackRejectCode`）。
- **集成批次转为 `failed` 的路径显式化了 CAS 之后写库失败**：CAS 前任一关键状态写失败立即 `batch_invalid` 阻断（`main` 未动）；CAS 后 `ready_for_release` 写失败重试一次，仍失败也报 `batch_invalid`（`main` 已动，需人工对齐）。这是 Wave 2C P0-1/P1-9 的落地形态。

### 9.3 Wave 2C 审计：4 P0 + 8 P1 + `todo>0` 拦截加固（全部已根治）

| 编号 | 问题 | 根治点 | 守护测试 |
| --- | --- | --- | --- |
| P0-1 | 引擎发的批次转移与仓储状态表不兼容（`main` 被推进、批次落 `failed`） | `INTEGRATION_TRANSITIONS` 补 `regressing → ready_for_release`；引擎严格按 `pending → gating → merging → regressing → ready_for_release` 推进 | `integration-workflow` / `m5-concurrent-selfhosting-e2e` 的「真实联调」正向用例 |
| P0-2 | 主仓检出 `main` 时 CAS 推进后索引不一致 | CAS 之后 `reset --hard` 同步索引与工作区，保证 `git status --porcelain` 为空；`main` 在其它工作树被检出仍 `repo_dirty` | 同上（「主仓检出 `main`」用例断言工作区干净） |
| P0-3 | 全量回归 TAP 汇总解析可能读到伪造绿灯 | `parseRegressionTap` 只解析**最后一个**完整汇总块（计划行之后、六项齐全、`pass+fail+skipped+cancelled+todo === tests`），并**拒收 `todo`** | `integration-workflow` 的伪造绿灯负样本 |
| P0-4 | `beginIntegration` 未做库内准入；轨道翻转缺批次证据 | `beginIntegration` 默认强制库内准入（`skipAdmissionCheck` 仅测试用）；新增 `markTracksIntegrated`（同事务、库内证据、逐条走状态机） | `dev-tracks-preview` 的类型断言 + `m5-concurrent-selfhosting-e2e` 的轨道翻转断言 |
| P1-1 | 预览 schema 可能撞名 | schema 加 8 位哈希后缀并拒绝同 schema 双实例 | `dev-tracks-preview` |
| P1-2 | Worker 注册可能被非结构化输出误判 | 按角色分桶，只认结构化 stdout 事件 | `windows-concurrency` |
| P1-5 | `migration-check` 可能执行候选仓库里的脚本 | 只执行冻结安装根脚本并核对候选副本 | `integration-workflow` |
| P1-6 | 跨基线同 sha 之外的分叉未被拦 | 轨道/候选与批次基线的祖先关系校验 `base_sha_diverged` | `dev-tracks-preview` |
| P1-7 | 凭据剥离漏 `PG*` / 连接串 / `AWS_*` | 凭据剥离覆盖 `PG*` / 连接串 / `AWS_*` 与任意位置关键字 | `integration-workflow` |
| P1-9 | 关键状态推进 `.catch(() => undefined)` 吞错 | CAS 前任一写失败立即 `batch_invalid`；CAS 后 `ready_for_release` 固定次数重试并明确上报 | `integration-workflow` |
| P1-11 | `track-preview.ts` / `dev-tracks.ts` 未入 TCB | `TCB_IMMUTABLE_PATHS` 追加两条（见 [policy.ts](../src/rsi/policy.ts)） | `rsi-proxy-policy` |
| P1-12 | 门禁子进程缺工具路径 | 白名单透传 `AAP_RSI_PYTHONW` / `AAP_RSI_GIT` / `AAP_CODE_GIT` / `AAP_CHROME` | `integration-workflow` / `m5-concurrent-selfhosting-e2e` |
| `todo>0` 拦截 | 全量回归出现 `todo` 可能被当作「无失败」放过 | 判据从 `skip` 扩到 `skip` 与 `todo` 双拦截 | `integration-workflow` |

Wave 3B 收口的可验证断言：`tests/m5-concurrent-selfhosting-e2e.test.ts` 的场景 2B/2C **直接运行在裸的真实 `new PgDevTracks(pool)` 上**（零适配器、零补跳），最后一个用例从「缺陷钉」升级为正向联调——完整状态机逐跳落库、`dev_tracks.status === 'integrated'`、主仓检出 `main` 时推进后 `git status --porcelain === ''`。
