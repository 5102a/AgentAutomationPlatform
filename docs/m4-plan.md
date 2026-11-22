# AAP M4（v13）多 Worker 协同、零停机迁移护栏、领域插件与受控优化器详细设计

[知识库入口](README.md) · [目标中态规划（M1–M3）](midstate-plan.md) · [M3（v12）详细设计](m3-plan.md) · [现行架构](architecture.md) · [工程 Harness](harness.md) · [操作手册](operations.md) · [路线与差距](roadmap.md) · [发布验收证据](history/releases.md)

本文是 M4（v13）的落地设计与文件互斥工单表。承接基线是 v12 双通道不可变上线 `ab18f1326709125af0d8a2c24be5c4b387c370de`，真实回执见[发布验收证据](history/releases.md#回执跟踪)与[结构化回执](evidence/2026-11-21.json)的 `m3FinalVerification`。

> **本文的性质**：这是**计划**，不是落地对照。文中代码字体书写的路径（例如 `src/postgres/workers.ts`）都是**计划新建**，在 Wave 1 交付前并不存在，因此一律不写成 Markdown 链接，避免制造死链。凡引用**已存在**的源码、迁移与文档，一律给出真实相对链接。落地后按 M3 的先例补一节「实际落地对照」，以源码为准。

## 一、M4 主题、承接基线与验收边界

### 1.1 承接的 v12 基线（如实引用）

M3（v12）已把「AAP 自己研发交付」的闭环跑通并上线：`agent.code-worktree.v1` 与 `agent.code-review.v1` 由同一个 [code-workflow.ts](../src/orchestration/code-workflow.ts) 提供，[lead.ts](../src/orchestration/lead.ts) 的 `agent.lead-orchestrate.v1` 放开四项子工作流白名单并在 `verify` 阶段做自举核验、评审身份核验、限次返工与顺序合流。M4 的一切新能力都以这套链路为**施工方式**，而不是另起一套。

| 维度 | v12（`ab18f132`）实测状态 | 权威来源 |
| --- | --- | --- |
| 迁移 | 13 份（`001`–`013`），`schema_migrations` 逐版本存 sha256，摘要冲突即拒绝启动 | [migrate.ts](../src/postgres/migrate.ts) · [013_auto_release_policies.sql](../migrations/013_auto_release_policies.sql) |
| 回归 | 37 份 `311/311` 通过（0 失败 0 跳过，`durationMs: 103266`） | [package.json](../package.json) · `m3FinalVerification.gates.regression` |
| 静态门禁 | `docs-check`（15 份 Markdown / 738 链接）、`harness-check`（入口 4 / 链接 780 / Skill 4 / 迁移 13） | [check-docs.mjs](../scripts/check-docs.mjs) · [check-harness.mjs](../scripts/check-harness.mjs) |
| 发行 | 主发行 206 文件（`previousSha` 为 v11 `3878e0a4`）、UIG 独立通道 6 文件（`bundleSha256: 4e60f912…cb85f`、`sourceAnchored: true`） | [aap-release.mjs](../scripts/aap-release.mjs) · [windows.pyw](../scripts/windows.pyw) |
| 线上 | `GET /api/v1/health`（`ok: true`）与 `GET /api/v1/version` 精确返回 v12 SHA | `m3FinalVerification.release.live` |
| 自举 | 固定基线 `292fc51`、隔离 worktree、双轮 `dogfoodPassed: true` | `m3FinalVerification.sections.selfHostingReviewLoop` |
| 硬红线 | 不可逆外部副作用由 `isIrreversibleSideEffect` 代码常量豁免自动放行；锁 `(92614012, 1)` | [auto-policy.ts](../src/postgres/auto-policy.ts) |

### 1.2 M4 四大板块与不做项

M4 一次收口四件事，全部可在本机真实 PostgreSQL 与多进程下实证，不需要第二台机器，也不需要外部付费端点：

| 板块 | 目标态 | 为什么必须现在做 |
| --- | --- | --- |
| ① 多 Worker 进程协作、负载感知公平调度与优雅排水 | ≥3 个独立 Worker 进程共享一个队列，能力亲和领取、项目间公平轮转、失联托管接管、`draining` 排水可观测可控 | 当前 `PgTasks.claim` 只按 `created_at` 取最老一单，**不看能力**；领取到未注册能力会直接让任务 `failed`（[main.ts](../src/server/main.ts) 的 `localBackend` 抛「当前 Worker 未注册该能力」→ [tasks.ts](../src/postgres/tasks.ts) 的 `finish` 落 `failed`）。多进程一开，这就是第一个生产事故 |
| ② 零停机 Expand-Contract 迁移护栏与发行内置启动器 | 静态拦截破坏旧版在途 Worker 的 DDL；发行包自带 `scripts/windows.pyw`，v1/早期 v2 回滚完全兼容 | 迁移在**单事务**里一次跑完，且没有任何机制阻止追加一条 `DROP COLUMN`；发行包按 `SOURCES` 不带 `scripts/`，发行部署必须靠 `AAP_CODE_LAUNCHER` 手工指路（v12 的补丁），是已知痛点 |
| ③ 开放领域插件注册中心与沙箱化领域适配器 | 声明式 `domain-plugin-v1` 清单 + 摘要校验 + 路径/TCB 越界拒绝 + 无凭据隐藏执行；外部动作类插件强制审批与账本；首个真实业务插件落地 | 当前插件能力只服务 RSI（`harness/*/plugins/`），不能承载「新业务领域」；`business` 子轨自 v12 起**只有模块、未接入装配** |
| ④ 多轨受控优化器策略编排与 M4 自举闭环 | 四轨预算统一纳管、单轨 STOP 不连坐、提案零放宽；M4 自己的子工单由 AAP 自举闭环真实产出 | v12 的四轨（`general` / `repo-aap` / `uig` / `business`）各自有预算与停止语义，但没有一个地方统一裁决；一旦并行开跑，先到先得会让某轨饿死或越权 |

**不做的事（留 M5+）**：跨机房多活云集群、高可用 PostgreSQL 与选主、跨主机分布式 Worker 与工作窃取、面向第三方维护者的公开插件市场与签名信任链、零停机跨大版本数据库升级。这些在 M4 只保留**单机可验证的接口形状**（见 1.4）。

### 1.2.1 与「留待终态」清单的逐项对齐（避免口径冲突）

[M3 详细设计](m3-plan.md#五m4v13自举运行边界) 与[目标中态规划](midstate-plan.md) 都把五项写成「留待终态（M4 / v13+）」。M4 **就是**那个终态期的第一期，因此必须逐项说清「M4 取的是其中哪一部分、剩下哪一部分留给 M5+」，否则两份文档会各说一套：

| 中态文档的「留待终态」项 | M4 实际做什么 | 留给 M5+ 的部分 |
| --- | --- | --- |
| 多机分布式 Worker 集群 | **单机多进程**：≥3 个独立 Worker 进程、能力亲和、公平轮转、接管、排水 | 跨主机与工作窃取。M4 的 `worker_id` + `fencing_epoch` 已按「换 `hostname` 取值来源即可」设计（1.4） |
| 高可用 PostgreSQL | **不做**。M4 只保证多 Worker 共享一个普通 PostgreSQL 实例时不丢租约、不重复采纳 | 选主、流复制、故障切换 |
| 零停机跨版本迁移 | **单机可证伪的那一半**：Expand-Contract 静态护栏 + 排水前置 + v3 发行自带启动器，使「旧版在途 Worker 在迁移窗口内继续正确工作」可被 Grep 与压测证明 | 跨大版本（如 PostgreSQL 主版本升级）、外部消费者（非 AAP Worker）的版本偏斜探针 |
| 开放多领域外部插件生态 | **注册中心 + 沙箱化执行 + 首个真实业务插件**，承载方是仓库内的 `plugins/<id>/`，写入方是人工与受控工单 | 第三方维护者分发、签名信任链、公开市场 |
| 受控优化器自身演进 | **多轨策略编排**：四轨预算统一裁决、单轨 STOP 不连坐、提案零放宽。优化器**改自己的策略门禁**仍被 5.4 与 TCB 双重禁止 | 优化器在门禁约束内改写自己的调度策略 |

一句话口径：M4 把五项各自**从「完全不存在」推进到「单机内可实证、边界可证伪」**，M5+ 负责把它们推到「跨主机、跨维护者、跨大版本」。

### 1.3 三条永久人工红线（M4 依然绝不放开）

| 红线 | 代码级强制点 | M4 的增量约束 |
| --- | --- | --- |
| **生产 `aap-release` 激活与回滚** | `isIrreversibleSideEffect` 的 `release.activate` / `release.rollback` / `uig.activate` / `uig.rollback` 动作族，以及调用方自报 `approvalKind: 'release_activate'` 这条「表里插不进、但一经声明即按不可逆处理」的输入侧红线；`PUT /api/v1/auto-policies/:workflow` 在 `enabled === true` 时对不可逆工作流直接 409（[http.ts](../src/server/http.ts)），可落库的审批枚举只有 `external_action` / `budget` / `direction` / `delivery` | 板块 ② 新增的 `check-migration-safety` 与 v3 发行同样只能由人工执行；`v13b` 工单的发行相关改动**只能由人工计划工单落地** |
| **不可逆外部副作用**（外部权威写、支付、对外发布） | [external-action.ts](../src/execution/external-action.ts) 的 `createGuardedExternalExecutor` 强制 `approvalId` + `PgLedger` 四步状态机；缺审批零账本触碰 | 板块 ③ 的外部动作类插件**只允许**经这条通道执行，见 4.4 |
| **TCB 清单改动** | [policy.ts](../src/rsi/policy.ts) 的 `TCB_IMMUTABLE_PATHS` 与 `isTcbProtected`：RSI 候选与 `agent.code-worktree.v1` 两条通道都一票否决 | M4 需要改 TCB 内文件（`migrate.ts`、`check-harness.mjs`、`aap-release.mjs`、`aap-release.d.mts`、`windows.pyw`），全部登记为**人工工单**，见第六节末表 |

三条红线的验收方式不变：任何一条被绕过，等价于 M4 整体失败，不进入 DoD。

### 1.4 为 M5 预留、但 M4 不实现的形状

- Worker 身份用「`worker_id` + `epoch` 围栏」而不是进程内自增计数，换到多主机时只需换 `hostname` 的取值来源。
- 插件清单带 `files[]` 全量摘要，换到第三方分发时只需在清单外再加一层签名，不需要改清单结构。
- 迁移护栏输出机器可读的 JSON（`--json`），换到流水线时可直接作为门禁产物。

## 二、板块 ①：多 Worker 进程协作、负载感知公平调度与优雅排水

### 2.1 现状与四个具体缺口

现有领取路径只有一处：`PgTasks.claim(leaseMs, backendId = 'local')`，SQL 是「取最老的可运行任务 → `FOR UPDATE OF t SKIP LOCKED` → 取该任务里 `position` 最小的可运行步骤」。由此产生四个缺口：

1. **不看能力**。`claim` 只读 `steps.capability` 做返回，不做筛选；Worker 拿到未注册的能力会在 `localBackend` 抛错，而 [tasks.ts](../src/postgres/tasks.ts) 的 `finish` 把错误写成 `failed` 并把任务置 `failed`。多进程下「只挂编码能力的 Worker 领到 ACP 步骤」= 任务被误杀。
2. **没有身份**。`backendId` 只写进 `step.claimed` 事件，不是可查询状态；进程崩了之后没有任何地方能回答「这一步骤现在归谁、它的心跳停了多久」。
3. **没有公平性**。`ORDER BY t.created_at, t.id` 是纯 FIFO；一个项目灌 200 单就能把另一个项目饿到无限期。
4. **没有排水**。`work()` 的循环只有 `stop.aborted` 一个刹车（[worker.ts](../packages/core/src/worker.ts)），它是**硬停**而不是排水：`stop` 同时被并发进 `backend.execute` 的中止信号（在途执行被当场中断），且 `if (!stop.aborted) await queue.finish(...)` 让这次领取**连回执都不写**。于是在途步骤既没交付也没明确失败，只能等租约自然过期被别人接管。运维要「先不接新单、把手上这单做完」时，这条路径做不到。

### 2.2 `migrations/014_worker_registry_and_fairness.sql`

只追加，不改动 `001`–`013` 与既有表结构；独占咨询锁键 `92614013`（键空间见 2.3）。全部是**纯 Expand**：新增两张表（含其自身的普通索引）、给既有 `tasks` 加两个**无默认值**的可空列，没有任何 `DROP` / `RENAME` / `SET NOT NULL` / 既有表索引，因此旧版 Worker 在迁移提交后的整个窗口里继续按原 SQL 工作。既有表上的调度索引另见 2.2.1 的 `016`。

```sql
-- 只追加（M4 / v13a）。旧版 Worker 不认识这些对象时照常读写 tasks/steps。
CREATE TABLE worker_registry (
  worker_id     text PRIMARY KEY CHECK (length(worker_id) BETWEEN 1 AND 120),
  backend       text NOT NULL CHECK (backend IN ('local', 'herdr')),
  hostname      text NOT NULL CHECK (length(hostname) BETWEEN 1 AND 200),
  pid           int  NOT NULL CHECK (pid > 0),
  capabilities  jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(capabilities) = 'array'),
  concurrency   int  NOT NULL DEFAULT 1 CHECK (concurrency BETWEEN 1 AND 32),
  status        text NOT NULL DEFAULT 'starting'
                CHECK (status IN ('starting', 'active', 'draining', 'stopped', 'lost')),
  fencing_epoch bigint NOT NULL DEFAULT 1 CHECK (fencing_epoch >= 1),
  started_at    timestamptz NOT NULL DEFAULT clock_timestamp(),
  heartbeat_at  timestamptz NOT NULL DEFAULT clock_timestamp(),
  drain_requested_at timestamptz,
  stopped_at    timestamptz,
  updated_at    timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX worker_registry_live ON worker_registry(status, heartbeat_at DESC);

-- 一次领取一行；完成、延期或接管即删除。步骤本体仍由 steps 表承担，
-- 这里只回答「现在归谁」，不复制 lease 语义。
CREATE TABLE step_claims (
  step_id     uuid PRIMARY KEY REFERENCES steps(id),
  task_id     uuid NOT NULL,
  version     int  NOT NULL,
  attempt     int  NOT NULL CHECK (attempt >= 1),
  worker_id   text NOT NULL REFERENCES worker_registry(worker_id),
  fencing_epoch bigint NOT NULL,
  capability  text NOT NULL,
  project_key text NOT NULL,
  claimed_at  timestamptz NOT NULL DEFAULT clock_timestamp(),
  lease_until timestamptz NOT NULL
);
CREATE INDEX step_claims_worker ON step_claims(worker_id, lease_until);
CREATE INDEX step_claims_project ON step_claims(project_key, claimed_at);

-- 公平调度的两个可空列：旧版 Worker 的 INSERT 不列它们，全部取 NULL 也合法。
-- 不带 DEFAULT 的可空列是纯元数据变更，不重写表、不阻塞在途 Worker。
ALTER TABLE tasks ADD COLUMN project_id text;
ALTER TABLE tasks ADD COLUMN root_task_id uuid;
-- tasks_sched 索引不在这里建：tasks 是既有表，见 2.2.1 与 016_tasks_sched_index.sql。
```

### 2.2.1 迁移执行机制：事务约束决定索引写法（关键前置）

[migrate.ts](../src/postgres/migrate.ts) 把**全部**迁移包在一个 `BEGIN … COMMIT` 里，且先取 `pg_advisory_xact_lock(92614001)`。这意味着：

- **`CREATE INDEX CONCURRENTLY` 与 `DROP INDEX CONCURRENTLY` 在事务块内直接报错**（`CREATE INDEX CONCURRENTLY cannot run inside a transaction block`），因此 3.2 第 7 类要求的「非并发索引一律拦截」在本仓库当前的迁移执行器下**无解**——正确写法不存在，除非先改执行器。
- 在**已存在且有数据**的表上建普通索引会持 `SHARE` 锁直到整个迁移事务提交，期间该表的全部 `INSERT` / `UPDATE` / `DELETE` 被阻塞。旧版 Worker 的心跳续租（`UPDATE steps SET lease_until=…`）恰好是写操作，**迁移窗口内所有在途 Worker 都会被卡住**，超过一次 `lease` 就会进入接管流程。

三条因此必须写死的决定（Wave 1 交付，不留给实现者自行取舍）：

1. **014 只对新表建索引**。`worker_registry` / `step_claims` 是本迁移新建的空表，普通 `CREATE INDEX` 瞬时完成、无锁竞争，不需要 `CONCURRENTLY`。`ALTER TABLE tasks ADD COLUMN` 在 PostgreSQL 11+ 对**无默认值**的可空列是纯元数据操作（不重写表、只在 `ACCESS EXCLUSIVE` 下改目录，毫秒级），同样安全。
2. **`tasks_sched` 不在 014 里建**。`tasks` 是既有表，索引另起一份迁移 `016_tasks_sched_index.sql`，并且**只有它**需要非事务执行。因此 `migrate()` 增加一个显式登记：`NON_TRANSACTIONAL = new Set([16])`，这类迁移在事务外单独执行，执行前后各写一条 `schema_migrations` 记录（先写 `state: 'pending'` 再写完成），崩溃时停在 `pending` 并在下次启动时报错要求人工核对——**不允许自动重试一个可能已部分生效的 `CONCURRENTLY` 建索引**（`CONCURRENTLY` 失败会留下 `INVALID` 索引，重跑前必须先 `DROP INDEX`）。
3. **未建索引前，公平轮转退化但不失败**。`tasks_sched` 缺失时调度 SQL 走同一逻辑的 `Seq Scan`，在小库上可接受；3.2 第 7 类因此把「`CREATE INDEX` 未 `CONCURRENTLY`」细化为「**对既有表**建索引未 `CONCURRENTLY` 且未登记进 `NON_TRANSACTIONAL`」——两条路径二选一，缺一即拒。

这条链是 3.2 与 3.5 的隐藏前置：`v13a` 的工单白名单因此追加 `016_tasks_sched_index.sql`，`migrate.ts` 的 `NON_TRANSACTIONAL` 登记并入 6.5 的同一份人工工单。

设计取舍（写出来是为了后续波次不重复讨论）：

- **不复用 `steps` 行承载归属列**。`steps` 已有 `lease_until` 与 `attempt`，再加 `worker_id` 会让「领取」与「步骤生命周期」耦合；独立表让完成即 `DELETE`，`worker_registry` 的清理也不需要碰步骤。
- **`project_key` 是快照，不是外键**。任务提交时从 `input.projectId` 取，落在 `tasks.project_id`。**必须说清取值口径**：`projectId` 只在编排类工作流的输入里是必填项（[lead.ts](../src/orchestration/lead.ts) 的 schema），`local.jsonl-summary.v1`、`mv.*` 等既有工作流的输入里**没有**这个字段，所以绝大多数任务取不到值——因此缺省为 `'∅'`（「未声明项目」的单一桶）是主路径而不是边角情况。区块 ① 的公平轮转因此只对**声明了项目**的任务分组有意义，单桶时退化为 FIFO（见第八节风险表）。做成外键还会在项目改名时制造级联风险，且 `shared_contexts.project_id` 是自由文本、并非权威目录。
- **`root_task_id` 由委派边写入**。`PgTasks` 在建委派子任务时把父任务的 `root_task_id`（父为空则父自身 id）写进子任务；不引入递归 CTE 到热路径上。`trace-tree.ts` 的 BFS 仍是读取侧权威，这里只是为调度准备的冗余快照。
- **旧路径不写 `step_claims`（重要，不作掩饰）**。2.3 承诺「`claim` 未传新参数时行为与 v12 逐字节一致」，代价就是**不传 `workerId` 的旧调用完全不碰 `step_claims`**，该表在这种模式下为空。这在混合窗口里是安全的：能力亲和与公平轮转只在传了 `workerId` + `capabilities` 的路径上生效，未注册的旧 Worker 走原来的 FIFO 领取，其归属只存在于 `step.claimed` 事件里。**代价**是「两套 Worker 混跑时，接管扫描看不到旧 Worker 的在途步骤」——但步骤本身的 `lease_until` 过期后照样能被新 Worker 领取（2.5 的接管语义不依赖 `step_claims`），因此接管仍然正确，只是旧 Worker 的在途数不进公平轮转的计数。这一点写进 DoD 第 3 条的前提，不假装混跑期是完整能力。

### 2.3 `src/postgres/workers.ts` 与领取契约

新增模块导出：`PgWorkers`（`register` / `heartbeat` / `drain` / `reap` / `list` / `get` / `releaseClaimsOf`）、纯函数 `selectClaimCandidate`（SQL 片段与参数）与 `assertWorkerId`。`PgTasks.claim` 改为接受可选的 `{ workerId, capabilities, concurrency }`，**未传时行为与 v12 逐字节一致**（`backendId = 'local'`、原 SQL、原事件），保证 37 份既有回归不动。

锁键登记（模块注释与 `policy.ts` 同级维护，值不得重复）：

| 键 | 归属 | 形态 |
| --- | --- | --- |
| `92614001` | 迁移 | 单参 |
| `92614002` | RSI 进程 | 单参 `pg_try_advisory_lock` |
| `92614003` | 委派 | 双参 + `hashtext(key)` |
| `92614004` | 任务图编辑 | 单参 |
| `92614005`–`92614008` | 账本四域 | 双参 + `hashtext(key)` |
| `92614009` | 共享上下文 | 双参 + `hashtext(scope/version)` |
| `92614010` | 审批 | 双参 + `hashtext(key)` |
| `92614011` | 共享资源锁 | 双参 + `hashtext(resourceKey)` |
| `92614012` | 自动放行策略 | 双参 `(92614012, 1)` |
| **`92614013`** | **Worker 注册表与接管** | **双参 `(92614013, 1)`** |
| **`92614014`** | **优化器轨道策略（板块 ④）** | **双参 `(92614014, 1)`** |

> **顺手核对项（如实记录，不在本工单一并修）**：[review.ts](../src/rsi/review.ts) 的 `reviewLock = 92614009` 与共享上下文共用同一键域（都是 `(92614009, hashtext(text))`）。两者绑定的字符串不同，实际碰撞概率极低，但这是键域**别名**而不是独立域。M4 Wave 1 在 `001`–`016` 的键登记注释里标注这一处，修复（迁到独立键）留给后续人工工单，避免在本波次引入新的 TCB 改动。

### 2.4 能力亲和、公平轮转与负载感知

领取过程在一个事务里分三步，全部确定性：

1. **能力亲和**。候选集只保留 `s.capability = ANY($caps)` 的步骤。空能力集的 Worker 只领取 `workflow` 不声明能力的步骤（不可能出现），因此**空集 Worker 一律不领取**并打一行 `worker.idle_no_capability` 日志——宁可空转也不误领。
2. **公平轮转**。候选按桶 `coalesce(t.project_id, E'∅')` 分组，桶的顺序是「该桶当前全局在途数升序 → 桶内最早可运行任务的 `created_at` 升序 → 桶名升序」，桶内再按 `t.created_at, t.id, s.position` 取首条。这给出确定性的加权轮转：一个项目灌满队列也只能占满一个桶名额，其他桶至少获得 `1/(桶数)` 的领取机会。偏差界写进 DoD（第七节第 3 条）。
3. **加锁与重试**。先只读算出候选 `task_id`（不锁行），再 `SELECT ... WHERE id = $1 FOR UPDATE SKIP LOCKED`；抢不到就在同一事务里取**下一条**候选，最多 4 次，仍失败返回 `null` 让上层退避 400ms。**绝不对多行同时加锁**，因此与既有 `lockTask`（`FOR UPDATE` 单行）以及 `GRAPH_LOCK` 之间不存在锁序反转。

负载感知不进 SQL，而是落在 Worker 侧：`work()` 改为最多并行 `concurrency` 个领取（默认 1，保持现状），每次心跳把 `in_flight` / `utilization` 写进 `worker_registry`；调度只看跨进程的**在途计数**，不看 CPU，避免引入采样噪声导致的不确定性。

### 2.5 失联僵尸接管与围栏

**判定**：`reap` 在 `(92614013, 1)` 事务锁下扫描 `status IN ('active','draining') AND heartbeat_at < now() - 3 × lease` 的 Worker，置 `lost`、写 `worker.lost` 事件、删除其全部 `step_claims`。步骤本身**不做任何改写**：`steps.lease_until` 过期后，既有 `runnable` 谓词（[001_tasks.sql](../migrations/001_tasks.sql) 的 `s.lease_until <= clock_timestamp()`）天然让它重新可领取。

**围栏**：不发明第二套围栏。既有 `finish` 的 `attempt = $2` 相等判断已经把「复活的旧 Worker 的迟到回执」挡在外面并写 `step.late_receipt`（[tasks.ts](../src/postgres/tasks.ts)）。`fencing_epoch` 只围栏 `register` / `heartbeat`：同一 `worker_id` 被新进程复用时会递增 epoch，旧进程的后续心跳一律被拒（`heartbeat` 返回 `false` → 进程自行退出）。

**如实声明的一致性问题**：多 Worker 提供的是**至少一次执行、至多一次采纳**。「同一任务不会被两个 Worker 同时推进到 `done`」由 attempt 围栏保证；「同一外部副作用不会被执行两次」由 `PgLedger` 的幂等键与四步状态机保证（v11 已实测）。文档与 DoD 都不声称 exactly-once 执行。

### 2.6 `draining` 优雅排水

- 入口：`POST /api/v1/workers/:id/drain`（Wave 2 接线）。写 `status = 'draining'`、`drain_requested_at`；写之前核对调用方身份，不允许 Worker 给自己排水之外的写操作。
- Worker 侧：`work()` 每轮先读自己的 `status`，`draining` 时**停止领取**，但继续心跳与续租；在途步骤全部结束后把 `status = 'stopped'`、`stopped_at = clock_timestamp()` 并返回，进程以 0 退出。
- 超时：`AAP_WORKER_DRAIN_DEADLINE_MS`（默认 600000，上限 3600000）。到点仍有在途步骤则放弃它们（停止续租，等租约自然过期被接管），并在 `worker.drain_timeout` 事件里写 `abandoned: n`。**绝不强杀在途步骤后声称完成**；放弃数如实可见。
- 排水与发行：v3 激活流程（板块 ②）把「全部 Worker 进入 `draining` → 全部 `stopped` → 停机 → 切指针」作为标准步骤，使迁移的 Contract 阶段有可观测的前置条件（见 3.3）。

### 2.7 板块 ① 独立验收

`tests/worker-registry.test.ts`（真实 PostgreSQL）覆盖：能力亲和、公平轮转偏差界、`SKIP LOCKED` 并发领取零重复、接管后迟到回执落 `late_receipt`、`draining` 拒绝新领取与 `abandoned` 计数、`fencing_epoch` 拒绝旧进程心跳。多进程故障转移压测在 Wave 2 的 `tests/worker-failover.test.ts`，见 6.3。

## 三、板块 ②：零停机 Expand-Contract 迁移护栏与发行内置启动器

### 3.1 现状与两个具体缺口

- **迁移没有任何静态护栏**。`migrate()` 在单事务里按 `files` 数组顺序执行（[migrate.ts](../src/postgres/migrate.ts)），逐版本核 sha256。它能挡住「改已发布迁移」（摘要冲突），但**挡不住追加一条破坏性 DDL**：[002_generic_plans.sql](../migrations/002_generic_plans.sql) 的 `DROP COLUMN` 就是历史证据——同一类语句今天再写一次，会让正在跑的旧版 Worker 立刻 `SELECT` 失败。
- **发行包不含启动器**。[aap-release.mjs](../scripts/aap-release.mjs) 的 `SOURCES` 只有 `dist` / `packages/*/dist` / `migrations` / `package.json` / `pnpm-lock.yaml`，`scripts/` 完全不进包；v12 只能靠 [main.ts](../src/server/main.ts) 的 `resolveWindowsLauncher` + `AAP_CODE_LAUNCHER` 让运维手工指路，发行目录自身无法独立启动。

### 3.2 `scripts/check-migration-safety.mjs` 的七类拦截

零第三方依赖、只读、不连数据库、不执行任何项目代码；默认扫描 `migrations/*.sql`，`--root <目录>` 可指向工作树副本，`--json` 输出机器可读结果。

**存量放行与增量拦截**：脚本内置 `LEGACY_MIGRATIONS` 白名单（`文件名 → sha256`，语义与 `schema_migrations` 同源：改一个字节本来就会被 `migrate.ts` 以摘要冲突拒绝），因此历史文件里的破坏性语句不会让门禁永久红。白名单之外（即新追加文件）的任何语句逐类判定。

> **波次间的协调点（不是细节）**：`v13a` 产出 `014` 与 `016`、`v13d` 产出 `015`，而 `v13b` 的白名单需要在它们落地后才有正确的摘要。因此 `v13b` 起始白名单只登记基线已有的 `001`–`013`，新三份的摘要由 **Wave 1.5 接口冻结**统一补齐（见 6.2）。在此之前，`014` / `015` / `016` 会被当作新文件按七类判定——`014` / `015` 是纯 Expand 不应触发拦截，`016` 的 `CREATE INDEX CONCURRENTLY` 必须命中「已登记 `NON_TRANSACTIONAL`」这一放行条件；若触发了，说明设计稿的 DDL 与护栏口径不一致，必须在 Wave 1.5 之前解决，而不是靠补白名单绕过。

| # | 拦截类别 | 识别要点 | 旧版在途 Worker 的具体故障 | Expand-Contract 正确写法 |
| --- | --- | --- | --- | --- |
| 1 | `DROP TABLE` / `DROP COLUMN` | 关键字直判，含 `CASCADE` | 旧版 `INSERT` / `SELECT` 立刻报「列不存在」，任务批量失败 | 先停写（Expand），排水完成后在 Contract 迁移里删 |
| 2 | 表/列改名：`ALTER TABLE … RENAME TO`、`RENAME COLUMN` | 关键字直判 | 旧版 SQL 里的名字消失，等同于 1 | 新增列 + 双写 + 回填；改名只在 Contract 阶段 |
| 3 | 列类型变更：`ALTER COLUMN … TYPE` | 除白名单放宽（`text → varchar(n≥原长)`、`varchar(n) → text`）外一律拦截 | 旧版参数编解码不匹配，或触发整表重写造成长锁 | 新增新类型列 + 双写 + 回填；旧列在 Contract 阶段删 |
| 4 | `ALTER COLUMN … SET NOT NULL` | 同文件内必须存在「`ADD COLUMN … DEFAULT` + 回填 `UPDATE`」的前置，否则拦截 | 旧版写入 NULL 立刻被拒 | 先加 `DEFAULT` 与回填，下一版再 `SET NOT NULL` |
| 5 | `ADD COLUMN … NOT NULL`（无 `DEFAULT`） | 列定义解析；**仅对已有表**判定，`CREATE TABLE` 语句体内的列定义不在本类范围内（那是新表，没有旧版写入者） | 旧版 `INSERT` 不列该列，直接违反约束 | 加可空列 → 回填 → `SET NOT NULL`（受第 4 类约束） |
| 6 | 约束收紧未标 `NOT VALID`：新增 `CHECK` / `UNIQUE` / `FOREIGN KEY` / `PRIMARY KEY`（表已存在时） | 缺 `NOT VALID` 且非 `CREATE TABLE` 内联约束即拦截 | 旧版合约束合法的写入被新约束拒绝，任务转 `failed` | 用 `NOT VALID` 建约束，回填校验通过后 `VALIDATE CONSTRAINT` |
| 7 | 非并发索引与破坏性 DML | `CREATE INDEX` 未用 `CONCURRENTLY`；`TRUNCATE`；对**历史修订表**（`task_events`、`ledger_events`、`ledger_receipts`、`auto_release_audit`）的 `UPDATE` / `DELETE` | 索引构建持 `SHARE` 锁阻塞全部写入；改写审计表等于摧毁只追加契约 | `CREATE INDEX CONCURRENTLY`；数据修正用新表/新列承载 |

**两处须明确的边界（写死，避免实现时误判）**：

- **第 4 / 5 / 6 类只管「已有表」**。`CREATE TABLE` 语句体内的 `NOT NULL`、内联 `CHECK` / `UNIQUE` / `PRIMARY KEY` / `REFERENCES` 一律放行——新表没有旧版写入者，且 [001_tasks.sql](../migrations/001_tasks.sql) 全是这种形态。把内联约束也算违规，会让任何新建表迁移永久红。
- **第 7 类的「历史修订表」不是「只追加表」**。`shared_contexts` 是版本化表（`(scope, scope_id, key, version)` 唯一，新版本是新行）但不是只追加：仓库里确实没有 `UPDATE` / `DELETE`，因此把它列进本类只是**多拦一层**，不构成假阳性。相反 `plans` **必须排除**：[002_generic_plans.sql](../migrations/002_generic_plans.sql) 的 `UPDATE plans SET delivery_step=…` 是合法的历史数据迁移，且 `plans` 不是审计/事件流，而是与 `task_dependencies`（`ON DELETE CASCADE`）联动的版本化计划表——把它列入「历史修订表」会让这条早已上线的合法迁移形态从此不可再用。（注意 `plans` 到 `tasks` 的外键**没有** `ON DELETE CASCADE`，删除任务的路径本来就要先处理 `plans`；这不是本类要约束的事。）因此本类的表清单是**显式白名单式的黑名单**（只在清单内的表受约束），而不是「所有看起来像记录的表」。

输出格式：每条违规给 `{file, line, class, statement, reason, remedy}`；`exit 0` 仅当零违规。

**接入 `harness-check`**：[check-harness.mjs](../scripts/check-harness.mjs) 的迁移检查段之后追加一次迁移安全校验（作为子进程或直接 `import`，二选一在 Wave 1 定稿，倾向 `import` 以免多一层进程）。`check-harness.mjs` 在 TCB 清单内，这条接线属于**人工工单**（见 6.5）。

### 3.3 Expand-Contract 的唯一合法出口

默认**没有** escape hatch。唯一的例外是 Contract 阶段本身，形式是迁移文件首行的显式标注：

```sql
-- aap:contract <expand_key>
```

放行条件（三条同时满足，否则仍按 1–7 类拦截）：

1. 此前已存在一个带 `-- aap:expand <expand_key>` 标记、且版本号严格更小的迁移；
2. 排水已完成：`worker_registry` 中不存在属于**其他** `fencing_epoch` 的 `active` / `draining` 行。护栏脚本本身不连库，因此这条由 `aap-release.mjs` 在激活流程里核对，并把结果写进发行事件；核对不通过就拒绝激活，而不是警告后继续；
3. 该迁移不改写第 7 类清单内的历史修订表数据。

这条设计的好处是：**在单机多进程的 M4 里 Contract 是可执行且可证伪的**；到 M5+ 出现外部消费者时，只需把第 2 条换成「版本偏斜窗口为零」的探针，不需要改语义。

### 3.4 `scripts/aap-release.mjs` v3：内置启动器与 v1/早期 v2 兼容

目标：发行目录**自带**启动器与校验器，能在没有源码检出的主机上独立 `start`，同时保持 v1 与早期 v2 回滚完全可用。

- **清单版本 3**：`packRelease` 产出 `version: 3`；`verifyRelease` 接受 `1 | 2 | 3`（[aap-release.mjs](../scripts/aap-release.mjs) 当前只接受 `1 | 2`，必须同时放宽，否则新清单无法 `verify`）。
- **新增受控根 `scripts`**：`SOURCES` 追加 `['scripts', 'scripts']`，但只复制**受控子集**——`windows.pyw`、`aap-release.mjs`、`aap-release.d.mts`、`check-docs.mjs`、`check-harness.mjs`、`check-migration-safety.mjs`。绝不整目录复制（避免把运维脚本、临时脚本带进发行）。
- **`entry` 扩展**：新增 `entry.launcher = 'scripts/windows.pyw'` 与 `entry.scripts = 'scripts'`；`verifyRelease` 校验二者都指向清单内文件。
- **根集合按版本门控**：`MANAGED_ROOTS_V2` 追加 `'scripts'`，但 `manifestRoots` 现有的「只纳入实际声明过的根」过滤会保证：**v1 走 `MANAGED_ROOTS_V1`（没有 `scripts`），早期 v2 只纳入其清单里实际出现的 `harness` / `.agents`**，两者都不会因为新增这个候选根而被要求存在 `scripts/` 目录。也就是说，v1 与早期 v2 的回滚兼容代价是**零行代码**，只需不动那条过滤逻辑——把这点写死，是因为一旦有人把它改成「无条件全量比对」，历史上所有不含 `scripts` 的发行会在一夜之间全部 `verify` 失败。
- **`scripts/windows.pyw` 的两处改造**（`scripts/windows.pyw` 在 TCB 内，人工工单）：
  1. `ROOT` 解析支持显式覆盖：`AAP_LAUNCHER_ROOT`（绝对路径）优先于 `Path(__file__).resolve().parents[1]`。发行目录自带启动器时，`ROOT` 即发行目录，`.local` 落在发行目录内——这对「没有源码检出的新主机」是正确的全新安装语义。
  2. `active_release` 的清单版本校验放宽为 `(1, 2, 3)`；校验器解析顺序改为「`ROOT / scripts / aap-release.mjs` → `AAP_RELEASE_VERIFIER` 绝对路径」，两条都必须存在其一，缺则 fail-closed。
- **信任边界如实声明**：发行目录里的校验器校验自己的树**不构成信任边界**。真正的信任锚是主机侧那份 `aap-release.mjs` 与 `.local/releases/history.jsonl` 里已登记的字节；发行内置副本的作用是**可用性**（新主机能启动、能自检），不是**可信性**。文档与 `entry` 命名都按这个口径写，不冒充签名机制。
- **`resolveWindowsLauncher` 扩展**（[main.ts](../src/server/main.ts)，非 TCB）：查找顺序变为「`AAP_CODE_LAUNCHER` 显式覆盖 → `AAP_RELEASE_ROOT/scripts/windows.pyw` → 现有向上搜索 → 失败」。现有四条启动器测试保持通过。

### 3.5 板块 ② 独立验收

`tests/migration-safety.test.ts` 对七类各给一条正例（拒绝）与一条反例（放行），并断言白名单内的 `001`–`016` 实跑 `exit 0`。`tests/release.test.ts` 增补：v3 清单可 `pack` / `verify` / `activate`，`entry.launcher` 在清单内；**v1 与早期 v2 发行仍可 `verify` / `activate` / `rollback`**；发行目录内直接起一次启动器并回读 `GET /api/v1/version` 等于该 SHA。

## 四、板块 ③：开放领域插件注册中心与沙箱化领域适配器

### 4.1 与既有 RSI 插件沙箱的边界

[plugin-sandbox.ts](../src/rsi/plugin-sandbox.ts) 已经解决了「RSI 候选插件不得在 TCB 宿主机 `import()`」：白名单前缀 `harness/general/plugins/` 与 `harness/repo-aap/plugins/`、`realpath` 包含性、`buildCredentialFreePluginEnv`、stdio JSON、字节上限、超时强杀。M4 **不改它**，而是新增一层面向**业务领域**的注册中心：

| 维度 | RSI 插件沙箱（既有） | 领域插件注册中心（M4 新增） |
| --- | --- | --- |
| 承载位置 | `harness/*/plugins/`（RSI 可变层） | `plugins/<id>/`（仓库根，非可变层） |
| 谁写 | RSI 候选（受 `auditCandidateDiff` 约束） | 人工 + 受控工单；RSI 不得写入 |
| 清单 | 无（文件即插件） | `domain-plugin-v1` 声明式清单 + 全量 `files[]` 摘要 |
| 能力 | RSI 中间件 | 注册为工作流能力，进入正常派单 |
| 外部动作 | 不允许 | 允许，但**只能**经 `createGuardedExternalExecutor` + `PgLedger` |

复用而非复制：`buildCredentialFreePluginEnv`（[plugin-sandbox.ts](../src/rsi/plugin-sandbox.ts)）、`isTcbProtected`（[policy.ts](../src/rsi/policy.ts)）、`runHiddenCommand`（[code-workflow.ts](../src/orchestration/code-workflow.ts)，已导出，要求绝对程序路径）、Win32 Job Object 树杀（[windows.pyw](../scripts/windows.pyw) 的 `tree-argv`）全部直接调用，不另写第二份。**注意一个耦合**：直接 import `runHiddenCommand` 会让 `src/plugins/registry.ts` 依赖 `src/orchestration/code-workflow.ts`，而后者在 TCB 清单内。为避免把插件执行面挂在 TCB 文件上，Wave 1 的取舍是**只借用同一启动契约**（绝对路径 + 参数数组 + `windowsHide` + 经 `scripts/windows.pyw tree-argv`），把这份十来行的 argv 组装放进 `registry.ts` 自己的 `pluginRun`，并在测试里断言其 argv 前四段与 `runHiddenCommand` 的形态逐字一致。这样插件层不产生对 TCB 模块的 import 边，也不复制任何业务逻辑。

### 4.2 `domain-plugin-v1` 清单与校验

`src/plugins/registry.ts` 导出 `PluginRegistry`（`load` / `list` / `get` / `capabilities`）、`parsePluginManifest`、`assertPluginDigests`、`PluginRejected`（固定原因码）。清单结构（严格 schema，`additionalProperties: false`）：

```json
{
  "schema": "domain-plugin-v1",
  "id": "plugin.compliance-audit.v1",
  "version": "1.0.0",
  "entry": "run.mjs",
  "runtime": { "kind": "node", "argv": [] },
  "capabilities": ["plugin.compliance-audit.evaluate"],
  "timeoutMs": 30000,
  "maxOutputBytes": 262144,
  "externalActions": [],
  "files": [{ "path": "run.mjs", "sha256": "<64 hex>" }]
}
```

`load()` 的拒绝清单（每条一个稳定原因码，供负样本断言）：

| 原因码 | 判据 |
| --- | --- |
| `plugin_manifest_too_large` | 清单 > 64 KiB |
| `plugin_manifest_schema` | 字段缺失/多余/类型错/`schema` 不等于 `domain-plugin-v1` |
| `plugin_id_invalid` | 不匹配 `^plugin\.[a-z0-9][a-z0-9-]*\.v[0-9]+$` |
| `plugin_id_duplicate` | 同 id 注册两次 |
| `plugin_path_escape` | `entry` / `files[].path` 含 `..`、绝对路径、盘符、反斜杠 |
| `plugin_symlink_escape` | `realpath` 后不在 `plugins/<id>/` 之内（先 `realpath` 再判，不判字面路径） |
| `plugin_tcb_path` | 任一文件命中 `isTcbProtected` |
| `plugin_extension` | 扩展名不在 `.mjs` / `.json` / `.md` |
| `plugin_digest_mismatch` | 任一 `files[]` 的 SHA-256 与磁盘不符 |
| `plugin_file_set_mismatch` | 磁盘文件集合与 `files[]` 不相等（多一个或少一个都拒） |
| `plugin_entry_not_declared` | `entry` 不在 `files[]` 中 |
| `plugin_external_requires_approval` | `externalActions` 非空但未声明合法的 `approvalKind` |
| `plugin_argv_shell_string` | `runtime.argv` 含 shell 元字符；只允许参数数组 |

插件目录内**不得**出现符号链接、二进制载荷或 `src/` 引用；Wave 1 在 `plugins/` 上加一条结构守卫（见 4.6），与 `harness-check` 的业务层守卫同型。

### 4.3 执行契约与隔离能力（如实声明边界）

执行只走一条路径：`PluginRegistry.invoke(id, capability, input, { signal, taskId, projectId })`。

- 输入：JSON 写 stdin，≤ 1 MiB；输出：stdout 单个 JSON 对象，≤ `maxOutputBytes`；stderr 只保留前 4 KiB 进回执。
- 进程：Windows 上经 `windows.pyw tree-argv`（Job Object + `KILL_ON_JOB_CLOSE`）启动，确保**整棵进程树**在超时或取消时被杀；Unix 上绝对路径 + 参数数组 + `windowsHide` 等价设置。
- 环境：`buildCredentialFreePluginEnv(process.env)`，`AAP_*` / `PG*` / `DATABASE_URL` / `GIT_*` / `*_KEY` / `*_TOKEN` / `*_SECRET` / `T3CODE_*` 全部剥离。
- 校验：输出必须通过 TypeBox `outputSchema`（清单内嵌）；不通过即 `plugin_output_schema` 失败。
- 产物：插件**不写盘**。它只回 JSON，由平台侧原子落盘（临时文件 + fsync + hard link）并计算 SHA-256；这与 v12 交付物的原子落盘契约一致。

**边界必须说清（不夸大）**：插件进程**不是** OS 级文件系统沙箱。Windows 上 Job Object 只管进程树生命周期与资源回收，不阻止读文件。真实边界是「零凭据 + 只读协议 + 平台侧校验」：插件拿不到任何数据库口令、模型凭据或平台密钥；它不能写任务状态（只有平台能）；它的输出必须过严格 schema 才能成为产物。任何声称「插件无法读取宿主文件」的表述都是错的，本设计不做这个承诺。

### 4.4 外部动作类插件的强制审批与账本

清单声明 `externalActions: [...]` 的插件，`invoke` **不接受**普通调用路径：

1. 必须携带 `approvalId`，否则零账本触碰、零外部调用返回 `blocked_approval`；
2. 必须经 `createGuardedExternalExecutor`（[external-action.ts](../src/execution/external-action.ts)），由它做「审批门禁 → `PgLedger` reserve → dispatch → settle / markUnknown」；
3. `unknown` 只允许只读 `reconcile`，**严禁重发**（v11 已实测的契约）；
4. `auto-policy.ts` 的 `isIrreversibleSideEffect` 已把 `external.` 与各生产适配器动作族列为硬红线，插件这类工作流即使策略全开也不会被自动放行。

### 4.5 首个真实插件 `plugins/compliance-audit/`

`plugin.compliance-audit.v1`，能力 `plugin.compliance-audit.evaluate`，承载一条**非 ACP、非 JSONL** 的真实业务工作流 `business.compliance-audit.v1`（`prepare → audit → verify`）。

- 输入：一份业务简报 JSON（`bullets[]`、`summary`、`actionItems[]`、`audience`）与一份声明式合规策略（`maxBulletCount`、`maxSummaryChars`、`requireActionItems`、`redactSensitivePatterns`）。
- 行为：**确定性**校验——条目数上限、摘要长度上限、必需行动项、敏感模式命中（邮箱、手机号、身份证号形态）；输出 `{ findings: [{code, severity, field, detail}], pass: boolean }`。零模型调用、零网络、零外部写入。
- 产物：`compliance-audit.json`，原子落盘并给 SHA-256；`verify` 步骤复算摘要并断言 `pass` 语义与 findings 一致。
- **如实标注观测来源**：这条工作流证明的是**插件执行链与治理链**（清单校验、零凭据执行、产物验收、审批红线）可用，**不证明模型质量**。回执里按 M3 的先例写 `observationSource: "deterministic-rule-control"`，不用它替代任何模型能力结论。

### 4.6 板块 ③ 独立验收

`tests/plugin-registry.test.ts`：13 条拒绝原因码各一条负样本；`compliance-audit` 端到端产出产物与 SHA-256；超时/输出超限/非法 JSON 三类都以固定原因码失败且**进程树被杀干净**（Windows 上断言无残留 PID）。`plugins/` 结构守卫：目录内不得出现 `src/`、`packages/`、`apps/uig/` 引用，不得有符号链接与二进制载荷——该守卫写在 `check-harness.mjs`（TCB，人工工单）或 `scripts/check-plugin-safety.mjs`（新增，Wave 1 决定二选一）。

## 五、板块 ④：多轨受控优化器策略编排与 M4 自举闭环

### 5.1 四轨预算与 STOP 不连坐

四轨与 [policy.ts](../src/rsi/policy.ts) 的 `MUTABLE_PREFIXES` 一一对应：`general` / `repo-aap` / `uig` / `business`。现有停止语义已经是**按试验**的：`rsi_experiments.consecutive_failures` 与 `status = 'paused_stop'`（[009_rsi_experiments.sql](../migrations/009_rsi_experiments.sql)），`runMetaEvolutionCycle` 在进入时读该状态直接返回 `stopped_by_breaker`（[meta-loop.ts](../src/rsi/meta-loop.ts)）。缺口不在停止判定，而在**调度裁决**：

- 没有任何地方把「四轨各自还能消耗多少」放在一张表里统一回答，于是并行开跑时先到先得；
- 没有机制阻止「A 轨停了之后，把 A 的剩余预算挪给 B 轨」这种隐性越权；
- 提案侧没有一道与 TCB 正交的第二道门（现在完全依赖 `TCB_IMMUTABLE_PATHS` 单点）。

### 5.2 `migrations/015_optimizer_track_policies.sql`

只追加，独占锁键 `92614014`；同样是纯 Expand。

```sql
-- 只追加（M4 / v13d）。轨道策略是人工所有物，不放在任何可变层。
CREATE TABLE optimizer_track_policies (
  track        text PRIMARY KEY CHECK (track IN ('general', 'repo-aap', 'uig', 'business')),
  enabled      boolean NOT NULL DEFAULT false,
  epoch_id     text NOT NULL CHECK (length(epoch_id) BETWEEN 1 AND 200),
  max_evals    int  NOT NULL CHECK (max_evals > 0),
  max_cost_minor bigint NOT NULL CHECK (max_cost_minor > 0),
  priority     smallint NOT NULL DEFAULT 100 CHECK (priority BETWEEN 1 AND 1000),
  notes        text NOT NULL DEFAULT '',
  updated_by   text NOT NULL CHECK (length(updated_by) BETWEEN 1 AND 200),
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE optimizer_track_audit (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  track        text NOT NULL,
  decision     text NOT NULL CHECK (decision IN
                 ('granted', 'denied_disabled', 'denied_frozen', 'denied_budget', 'denied_priority')),
  experiment_id text,
  reason       text NOT NULL CHECK (length(reason) BETWEEN 1 AND 2000),
  used_evals   int,
  max_evals    int,
  created_at   timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE optimizer_control (
  id smallint PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  global_freeze boolean NOT NULL DEFAULT false,
  freeze_reason text,
  updated_by    text NOT NULL DEFAULT 'migration:015',
  updated_at    timestamptz NOT NULL DEFAULT now()
);
INSERT INTO optimizer_control (id, global_freeze, updated_by) VALUES (1, false, 'migration:015');

CREATE FUNCTION optimizer_track_audit_append_only() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'optimizer_track_audit 只追加不可篡改，禁止 % 操作', TG_OP;
END;
$$;

CREATE TRIGGER optimizer_track_audit_append_only
  BEFORE UPDATE OR DELETE ON optimizer_track_audit
  FOR EACH ROW EXECUTE FUNCTION optimizer_track_audit_append_only();

CREATE TRIGGER optimizer_track_audit_append_only_truncate
  BEFORE TRUNCATE ON optimizer_track_audit
  FOR EACH STATEMENT EXECUTE FUNCTION optimizer_track_audit_append_only();
```

函数体与触发器形态**照抄** [013_auto_release_policies.sql](../migrations/013_auto_release_policies.sql) 的 `auto_release_audit_append_only()`（该文件为每张只追加表各定义一个同名函数，仓库里**没有**共用的通用函数），两个触发器分别覆盖行级 `UPDATE OR DELETE` 与语句级 `TRUNCATE`。

### 5.3 `src/rsi/optimizer-policy.ts`

导出 `OptimizerPolicy`（`readTracks` / `upsertTrack` / `readControl` / `freezeAll` / `unfreezeAll` / `listAudit` / `authorize`）、纯函数 `decideTrackGrant` 与 `assertProposalWithinPolicy`。

`authorize(track, experimentId)` 的判定链严格按序、fail-closed，与 `auto-policy.ts` 的形态同型：

1. 全局熔断（`optimizer_control.global_freeze`）→ `denied_frozen`；
2. 轨道未启用 → `denied_disabled`；
3. 未知轨道或缺策略行 → `denied_disabled`（不猜默认值）；
4. 纪元预算耗尽或封存（`rsi_epoch_budgets`）→ `denied_budget`；
5. 成本上限（`max_cost_minor` 对照账本）→ `denied_budget`；
6. 并发优先级（`priority` 相同时按 `track` 名字典序，确定性）→ `denied_priority`；
7. 放行 → `granted`。

每次判定（含拒绝）写一条只追加审计。**单轨 STOP 不连坐**的两条硬约束：

- `authorize` 只读本轨的实验状态，**从不写**其他轨的任何行；
- 全局熔断只有 `freezeAll` 能写，且该入口只接受 `kind = 'budget'` 的人工审批（`PgApprovals.assertApproved`），Worker 与 RSI 进程都没有调用它的权限。

### 5.4 受控提案的零放宽不变量

`assertProposalWithinPolicy(proposal, policy)` 在**任何**候选进入评测之前执行，任一条命中即 `PluginRejected` 等价物 `ProposalRejected`（固定原因码）：

| 原因码 | 判据 |
| --- | --- |
| `proposal_tcb` | 改动集任一命中 `isTcbProtected` |
| `proposal_gate_relaxation` | 改动集触及门禁实现（`stats-gate.ts`、`anti-hack.ts`、`meta-loop.ts` 的阈值语义）或 `auto-policy.ts` 的 `min_consecutive_passes` |
| `proposal_migration` | 改动集触及 `migrations/`（迁移只能人工追加） |
| `proposal_scripts` | 改动集触及 `scripts/`（验收判据本身） |
| `proposal_budget_increase` | 提案在同一变更里提高自己的 `max_evals` / `max_cost_minor` |
| `proposal_wrong_layer` | 改动集不在本轨的 `MUTABLE_PREFIXES[track]` 之内 |

这是一道**与 TCB 正交**的第二道门：TTB 被绕过时它仍然拦得住；反过来它也绝不因为「TCB 没列」就放宽。两次判定都通过才允许进入 `auditCandidateDiff` 与 `evaluateStatisticalGate`（两处**原样调用，不复制、不调参**）。

### 5.5 M4 Wave 2：集群与插件观测视图

- HTTP（[http.ts](../src/server/http.ts)，非 TCB）：`GET /api/v1/workers`、`GET /api/v1/workers/:id`、`POST /api/v1/workers/:id/drain`、`GET /api/v1/plugins`、`GET /api/v1/plugins/:id`、`GET /api/v1/optimizer/tracks`、`GET /api/v1/optimizer/audit`。全部只读为主，唯一写入口 `drain` 沿用 `x-aap-client` 本机校验。
- 健康检查（[http.ts](../src/server/http.ts) 的 `/health`）在装配 Worker 注册表时额外要求迁移到 `014`，在装配优化器策略时要求 `015`——缺表时如实 503 而不是第一次请求落 500（与 v12 对 `013` 的做法同型）。
- SDK（[packages/sdk/src/index.ts](../packages/sdk/src/index.ts)）：`listWorkers`、`getWorker`、`drainWorker`、`listPlugins`、`getPlugin`、`listOptimizerTracks`、`listOptimizerAudit`，类型进 [types.ts](../packages/sdk/src/types.ts)。
- UIG：`cluster-view.tsx`（Worker 列表、能力、在途数、心跳年龄、`draining` 状态、接管事件）与 `plugin-registry-view.tsx`（插件清单、能力、最近回执、拒绝原因码）。**只经 `@aap/sdk`**，`apps/uig` 不导入 `src/`（[check-harness.mjs](../scripts/check-harness.mjs) 的 UIG 红线继续生效）。

### 5.6 M4 自举闭环实证计划

M4 的 Wave 1 工单**由 AAP 自己产出**，用 v12 已上线并实测过的三条工作流：

1. **固定基线**：每条工单 `baseRef` 指向同一基线提交（M4 开工时的 `main` HEAD `cd7e19f7`），**写死 SHA 不写 `HEAD`**，避免并行工单互相漂移。
2. **编码**：`agent.code-worktree.v1`，`allowedPaths` = 该工单白名单，`projectId` = `aap-m4`，`verifyChecks` = `['check', 'docs-check', 'harness-check']`（涉及构建的工单再加 `build`）。`VERIFY_CHECKS` **不含 `test`**（[code-workflow.ts](../src/orchestration/code-workflow.ts) 的 `VERIFY_CHECKS`），因此数据库回归由监督进程在合流后跑，回执里如实写明这一点，不假装工作流跑过 `test`。
3. **评审**：`agent.code-review.v1`，只读、`code-review-v1` 严格 JSON，P0 阻断、P1 记录。
4. **返工**：≤2 轮，只对失败项所属工单重派。
5. **合流**：`mergeVerifiedCommits` 按拓扑序 `cherry-pick`，冲突即回滚到 `expectedBaseSha` 并停机升级给人。
6. **回归**：监督进程在合流后的 HEAD 上跑全量 `test` 与隔离 `browser-test`，结果写进 Wave 3 的 `docs/evidence/` 回执。
7. **人工工单**：TCB 内文件的改动（第六节末表）**不能**由 `agent.code-worktree.v1` 产出——`isTcbProtected` 会在 verify 前 fail-closed。这些改动由人工计划工单落地，与自举产出的提交一起按顺序合流；这是设计约束而不是流程偷懒。

产物回执至少包含：每个工单的 `commitSha`、`changedFiles`、`checksPassed`、评审 JSON（`readyToMerge` / `p0Findings` / `p1Findings`）、返工轮次、合流顺序、合流后回归数字。

## 六、文件互斥并行波次

沿用 M1–M3 的**文件互斥**原则：白名单之外一律不改；跨白名单需求在该波次内提出、由收口波次统一处理。四路 Wave 1 超过单会话 3 个并行子代理的上限，按「3 路并行 + 1 路与最早完成者轮转」执行，不压缩工单边界。

### 6.1 Wave 1（四路完全文件互斥）

| 工单 | 板块 | 允许改动/新建白名单 | 核心契约与独立验收 |
| --- | --- | --- | --- |
| `v13a-worker-registry` | ① | `src/postgres/workers.ts`、`src/postgres/tasks.ts`、`tests/worker-registry.test.ts`（迁移 `014` / `016` 与 `migrate.ts` 登记 → **人工工单 `v13h`**，因为 `migrations/` 整个目录在 TCB 内） | 两张新表 + 两个可空列纯 Expand（既有表索引拆到 `016` 非事务执行）；能力亲和、公平轮转、`SKIP LOCKED` 零重复领取、`fencing_epoch` 拒旧心跳、`draining` 与 `abandoned` 计数；`claim` 未传新参数时行为与 v12 逐字节一致 |
| `v13b-migration-guard` | ② | `scripts/check-migration-safety.mjs`（新建，**不在** `VERIFIER_SCRIPTS` 与 TCB 清单内，可自动产出）、`tests/migration-safety.test.ts`、`tests/release.test.ts`、`tests/harness.test.ts`（`scripts/check-harness.mjs`、`scripts/aap-release.mjs`、`scripts/aap-release.d.mts`、`scripts/windows.pyw` 全在 TCB 内 → **人工工单 `v13h`**） | 七类各一正一反；白名单放行 `001`–`013`（`014`–`016` 由 Wave 1.5 补齐）；v3 清单 `pack`/`verify`/`activate`；v1 与早期 v2 仍可 `verify`/`activate`/`rollback`；发行目录内起启动器回读版本 |
| `v13c-plugin-registry` | ③ | `src/plugins/registry.ts`、`plugins/compliance-audit/`（`manifest.json`、`run.mjs`、`policy.json`、`README.md`）、`tests/plugin-registry.test.ts`、`tests/business-compliance.test.ts` | 13 个拒绝原因码负样本；零凭据 env 断言；进程树杀干净；`compliance-audit` 端到端产物 + SHA-256；外部动作类无 `approvalId` 返回 `blocked_approval` 且零账本触碰 |
| `v13d-optimizer-policy` | ④ | `src/rsi/optimizer-policy.ts`、`tests/optimizer-policy.test.ts`（迁移 `015` 与 `migrate.ts` 登记 → **同一人工工单 `v13h`**） | 判定链六步 fail-closed；单轨 STOP 后其余三轨各至少一次 `granted`；六类越权提案各一条负样本；审计表拒绝 `UPDATE`/`DELETE`/`TRUNCATE` |

> **迁移与 `migrate.ts` 全部走人工工单 `v13h`（不是流程偷懒，是 TCB 硬约束）**。[policy.ts](../src/rsi/policy.ts) 的 `TCB_IMMUTABLE_PATHS` 里有 `'migrations/'` 这条**目录前缀**，因此 `isTcbProtected('migrations/014_worker_registry_and_fairness.sql')` 实测返回 `true`，`agent.code-worktree.v1` 在 verify 前就会 fail-closed。三份迁移与 `migrate.ts` 的登记（含 `NON_TRANSACTIONAL`）由**同一份**人工工单一次落地，正好也避免两路各改同一文件造成冲突。`v13a` / `v13d` 的自动工单只写模块与测试，验证时依赖 `v13h` 已合流——因此 `v13h` 排在这两路**任何一路开始验证之前**落地，或在它们的 `verifyChecks` 里先跑一次 `harness-check` 探到迁移缺失就停。

### 6.2 Wave 1.5（接口冻结，不写业务代码）

Wave 1 收口后，把四处接口冻结成可被 Wave 2 直接调用的形状，**不改 Wave 1 模块内部**：

- `workers.ts` → `PgWorkers.list()` 返回 `{ workerId, backend, hostname, capabilities, concurrency, status, inFlight, heartbeatAgeMs, claims[] }`；`drain(workerId)` 返回 `{ status, drainRequestedAt }`。
- `registry.ts` → `PluginRegistry.capabilities()` 返回 `{ id, version, capabilities[], externalActions[] }`；`invoke(...)` 返回 `{ ok, output?, artifactId?, sha256?, reason? }`。
- `optimizer-policy.ts` → `authorize(track, experimentId)` 返回 `{ granted, decision, reason, auditId, usedEvals, maxEvals }`。
- `check-migration-safety.mjs` → `--json` 输出 `{ ok, violations: [{file, line, class, statement, reason, remedy}] }`。

同样在 Wave 1.5 收口（属于护栏口径而非业务代码）：

- `check-migration-safety.mjs` 的 `LEGACY_MIGRATIONS` 补登 `014` / `015` / `016` 的 sha256，并断言三者实跑零违规——这是 3.2「波次间协调点」的收尾条件；
- `check-harness.mjs` 的迁移份数断言（现为 13）随迁移增加更新，`check-harness` 的输出摘要与 [operations.md](operations.md) 的「当前 13 份」同步修改，避免文档与脚本各说一套。

### 6.3 Wave 2（三路，依赖 Wave 1 接口）

| 工单 | 板块 | 核心落点 | 核心契约与独立验收 |
| --- | --- | --- | --- |
| `v13e-cluster-api` | ①②③④ | `src/server/http.ts`、`src/server/main.ts`、`packages/sdk/src/index.ts`、`packages/sdk/src/types.ts`、`tests/m4-cluster-api.test.ts` | 七个新端点 + SDK 方法 + 健康检查对 `014`/`015` 的迁移前置；插件工作流 `business.compliance-audit.v1` 接入装配（`AAP_PLUGINS_ENABLED=1` 才挂载）；`resolveWindowsLauncher` 增加 `AAP_RELEASE_ROOT` 查找级；端到端覆盖「派单 → 插件执行 → 产物验收」与「drain → 不接新单 → stopped」 |
| `v13f-uig-cluster-plugin-views` | ①③ | `apps/uig/src/cluster-view.tsx`、`apps/uig/src/plugin-registry-view.tsx`、`apps/uig/src/labels.ts`、`apps/uig/src/main.tsx`、`tests/browser.e2e.ts` | 仅经 `@aap/sdk`；Worker 列表含心跳年龄与 `draining`；插件面板显式展示拒绝原因码；浏览器实测断言 `pageErrors` 为空并产出 `clusterViewMs` / `pluginRegistryMs` 指标 |
| `v13g-worker-failover-stress` | ① | `tests/worker-failover.test.ts`、`tests/support/worker-harness.ts` | ≥3 个**独立子进程** Worker 共享一个隔离库；随机 `kill -9` 其中一个（含持有在途步骤的进程）；断言接管 ≤2×lease、零重复采纳（`late_receipt` 计数与 `done` 次数自洽）、零任务永久停在 `running`、`draining` 排水 `abandoned: 0` |

### 6.4 Wave 3（收口、真实自举实证与上线）

1. 在 `package.json` 登记全部 v13 新测试：现有 37 份 + 新增 7 份（`worker-registry` / `worker-failover` / `migration-safety` / `plugin-registry` / `business-compliance` / `optimizer-policy` / `m4-cluster-api`）= **44 份**；
2. 用 [agent.lead-orchestrate.v1](../src/orchestration/lead.ts) 真实跑完至少 2 个 Wave 1 工单的端到端闭环，留下 commit SHA、评审 JSON、返工轮次与成本；
3. 跑成三进程 kill 故障转移压测，产出结构化回执；
4. 跑成一次真实业务插件交付（`business.compliance-audit.v1`），回执如实标注观测来源；
5. 同步 `architecture.md`、`harness.md`、`operations.md`、`roadmap.md`、`README.md`、`history/releases.md` 与 `docs/evidence/`，跑 `build` / `test` / `browser-test` / `docs-check` / `harness-check`，经 `aap-release` **v3** 双通道不可变打包上线 **v13**；
6. 迁移先于激活对生产库只追加落地（`014` + `015` + `016`，登记 sha256），`016` 走非事务路径并在 `pending` 态人工核对后置为完成；并验证 v12 发行仍可 `verify` 与回滚。

**合并波次统一挂链**：本文档合流本身**只**新建 `docs/m4-plan.md` 一个文件。`docs/README.md`、`docs/roadmap.md` 等入口对本文的链接由 Wave 3 收口波次一次性补充，避免多路同时改同一文件。

### 6.5 TCB 改动清单（只能由人工计划工单落地）

| 文件 | 改动 | 为什么 RSI / 编码工作流不能做 |
| --- | --- | --- |
| `src/postgres/migrate.ts` | `files` 数组登记 `014`、`015`、`016`；新增 `NON_TRANSACTIONAL = new Set([16])` 并在事务外单独执行该类迁移（见 2.2.1） | 在 `TCB_IMMUTABLE_PATHS` 内，`isTcbProtected` 一票否决 |
| `scripts/check-harness.mjs` | 接入迁移安全校验 + `plugins/` 结构守卫 | 验收判据本身；`VERIFIER_SCRIPTS` 与 TCB 双重保护 |
| `scripts/aap-release.mjs` | v3 清单、受控根 `scripts`、`entry.launcher`、`verifyRelease` 接受 `1|2|3` | 发行是红线：`release.activate` 动作族永久豁免自动放行 |
| `scripts/aap-release.d.mts` | v3 类型（`entry.launcher` / `entry.scripts`） | 同上 |
| `scripts/windows.pyw` | `AAP_LAUNCHER_ROOT` 覆盖、清单版本 `(1,2,3)`、校验器解析顺序 | 启动器是本机进程树的唯一受控入口 |
| `src/postgres/workers.ts`、`src/plugins/registry.ts`、`src/rsi/optimizer-policy.ts`（**Wave 3 追加入 TCB**） | 文件追加进 `TCB_IMMUTABLE_PATHS` | 它们是调度、插件执行与门禁预算的信任边界；进入 TCB 之后不得再由 RSI 自改 |

> 上表与 `policy.ts` 的实际清单对齐是 Wave 3 的验收项之一：新增 TCB 条目必须与 `TCB_IMMUTABLE_PATHS` 逐字一致，且 `tests/rsi-proxy-policy.test.ts` 的 TCB 用例继续通过。

### 6.6 人工工单 `v13h`（TCB 改动与三份迁移的唯一落地单）

6.5 表里所有 TCB 内文件的改动，加上 `migrations/014` / `015` / `016` 三份迁移，合并为**一份**人工计划工单 `v13h`。理由有两条：`migrations/` 是 TCB 目录前缀，任何迁移都不可能由自动编码工作流产出；`migrate.ts` 的 `files` 登记与 `NON_TRANSACTIONAL` 又要与三份迁移一次对齐，拆开会制造两次改同一文件的冲突。

`v13h` 的验收（人工执行、逐步留证）：

1. `isTcbProtected` 对三份迁移与 6.5 表列出的每个文件返回 `true`（[policy.ts](../src/rsi/policy.ts) 未放宽）；
2. `migrate()` 在真实 PostgreSQL 上按序落 `014` → `015` → `016`，`016` 在事务外执行且 `CONCURRENTLY` 成功、无 `INVALID` 索引残留；
3. 迁移落地后旧版（v12）发行仍可 `start` 并把在途任务做完——这是零停机承诺的可证伪断言；
4. `check-harness.mjs` 接入迁移安全校验后，`001`–`016` 全部 `exit 0`；
5. `aap-release.mjs`（`aap-release.d.mts` 同步）产出 v3 清单，`entry.launcher` 在清单内；v1 与早期 v2 发行逐个 `verify` / `activate` / `rollback` 通过；
6. `scripts/windows.pyw` 的 `AAP_LAUNCHER_ROOT`、清单版本 `(1,2,3)`、校验器解析顺序三项改动各有单测或实测回执。

`v13h` 必须在 `v13a` / `v13b` / `v13d` 的**验证阶段之前**合流（见 6.1 的协调说明），否则这三路会在 `harness-check` 或迁移探针上失败。

## 七、M4 验收门禁（Definition of Done）

1. **多进程零误杀**：≥3 个独立 Worker 进程共享一个队列，任一进程被 `kill -9` 后，其在途步骤在 ≤2×lease 内被接管；全程零任务因「能力未注册」被误判 `failed`（能力亲和断言为 0 次误领）。
2. **至多一次采纳**：压测中每个步骤的 `done` 采纳次数恰为 1，迟到回执全部落 `step.late_receipt`；不存在两个 Worker 同时把同一任务推进到终态。
3. **公平轮转有界**：3 个项目各 20 个**声明了 `projectId`** 的可运行任务、2 个 Worker，前 20 次领取中每个项目各 ≥5 次；任一项目不出现连续 10 次领取全部落空。前提是任务确实声明了项目（2.2 已说明未声明的任务落同一 `'∅'` 桶）；全部未声明的单桶场景不适用本条，回执里必须写明适用与否。
4. **优雅排水**：`drain` 后不再领取新步骤，在途步骤全部正常结束，Worker 转 `stopped`，`abandoned: 0`；超时场景下 `abandoned` 计数与真相一致。
5. **迁移护栏**：七类 DDL 各有至少一条正例被拒、一条反例放行；`001`–`016` 真实文件执行 `node scripts/check-migration-safety.mjs` 与 `node scripts/check-harness.mjs` 均 `exit 0`（`chmod`/权限、`ALTER TABLE … ENABLE ROW LEVEL SECURITY` 等非破坏性语句在反例集中各有一条）。
6. **发行自带启动器且回滚兼容**：v3 发行 `verify` 通过且 `entry.launcher` 在清单内；从发行目录直接启动后 `GET /api/v1/version` 精确返回该 SHA；v1 与早期 v2 发行仍可 `verify` / `activate` / `rollback`。
7. **插件治理**：13 类拒绝原因码负样本全部被拒且原因码稳定；`plugin.compliance-audit.v1` 端到端产出产物与 SHA-256，重复执行同输入同摘要；超时/超限/非法 JSON 三类失败后进程树无残留。
8. **外部动作插件不越权**：无 `approvalId` 时零账本触碰、零外部调用返回 `blocked_approval`；有审批才进四步状态机；`unknown` 只 `reconcile` 不重发。
9. **优化器不连坐且零放宽**：单轨 STOP 后其余三轨各至少完成一次 `granted` 评测；六类越权提案（TCB / 门禁阈值 / 迁移 / 脚本 / 自增预算 / 跨层）100% 被拒；审计表拒绝 `UPDATE` / `DELETE` / `TRUNCATE`。
10. **自举实证与不可变上线**：至少 2 个 Wave 1 工单由 AAP 自身闭环产出（commit SHA + 评审 JSON + 返工轮次可复核）；`docs-check`、`harness-check`（迁移 16 份）、全量回归（44 份）与隔离 `browser-test` 全绿；主发行与 UIG 独立通道双通道可打包、校验、激活、回滚，线上 `GET /api/v1/health` 与 `GET /api/v1/version` 精确返回已校验的 **v13 SHA**。

## 八、风险与未决项（如实记录）

| 项 | 现状 | 处理 |
| --- | --- | --- |
| 插件不是 OS 级文件系统沙箱 | Job Object 只管进程树与资源，不管文件读 | 4.3 明文声明；边界靠零凭据 + 只读协议 + 平台侧校验。真正的 OS 级隔离留 M5+（容器或独立用户） |
| 迁移护栏是**文本级**静态判定 | 对 `DO $$ … $$` 块、动态 SQL、函数体内的 DDL 覆盖有限 | 七类覆盖真实历史上出现过的形态；`DO` 块内出现 `EXECUTE` 含 DDL 关键字时按「无法证明安全」拒绝，宁可人工放行 |
| 公平轮转的偏差界依赖桶数量 | 单桶（全部任务同项目）时退化为 FIFO，属预期 | DoD 第 3 条以多桶为前提；单桶场景在回执里写明不适用 |
| `review.ts` 与共享上下文共用 `92614009` 键域 | 键值别名，非独立域 | 2.3 登记为「顺手核对项」；修复需 TCB 改动，排在 M4 之后的独立工单 |
| `VERIFY_CHECKS` 不含 `test` | 编码工作流不可能自己跑数据库回归 | 5.6 与 DoD 第 10 条把全量回归放在监督进程的合流后门禁，回执如实区分「工作流跑过」与「监督进程跑过」 |
| 四路 Wave 1 超过 3 个子代理上限 | 会话并发上限 3 | 按「3 路并行 + 1 路轮转」执行，不压缩工单边界（与 M3 同型） |
