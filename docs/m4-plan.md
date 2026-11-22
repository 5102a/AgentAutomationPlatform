# AAP M4（v13）多 Worker 协同、零停机迁移护栏、领域插件与受控优化器详细设计

[知识库入口](README.md) · [目标中态规划（M1–M3）](midstate-plan.md) · [M3（v12）详细设计](m3-plan.md) · [现行架构](architecture.md) · [工程 Harness](harness.md) · [操作手册](operations.md) · [路线与差距](roadmap.md) · [发布验收证据](history/releases.md)

本文是 M4（v13）的落地设计与文件互斥工单表。承接基线是 v12 双通道不可变上线 `ab18f1326709125af0d8a2c24be5c4b387c370de`，真实回执见[发布验收证据](history/releases.md#回执跟踪)与[结构化回执](evidence/2026-11-21.json)的 `m3FinalVerification`。

> **本文的性质**：第一至八节保留 M4 立项时的**设计与工单表**。文中代码字体书写的路径（例如 `src/postgres/workers.ts`）在 Wave 1 交付前并不存在，因此一律不写成 Markdown 链接，避免制造死链。落地的真实形状、字段名、路由与差异逐条列在[第九节「实际落地对照」](#九实际落地对照v13-wave-11523-收口后核对)——**凡与源码冲突，一律以第九节与源码为准**。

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

> 上表是**立项时**的 v12 基线快照。M4 落地后的真实数字见[第九节](#九实际落地对照v13-wave-11523-收口后核对)：迁移 **14 份**（`001`–`014`）、回归 **43 份**、`harness-check` 迁移 **14 份**。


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

> **实际落地（以此为准）**：最终只落了**一份**迁移 `014`，表名与设计稿不同。
> 真实两张表是 `worker_heartbeats`（`worker_id` / `host` / `pid` / `capabilities jsonb` /
> `max_concurrency` / `inflight` / `status ∈ {active,draining,stopped}` / `release_sha` /
> `started_at` / `last_heartbeat_at` / `drained_at` / `metadata`，索引
> `idx_worker_heartbeats_status_hb(status, last_heartbeat_at DESC)`）与
> `worker_step_leases`（`step_id` 主键 + `worker_id` 外键 + `attempt` + `claimed_at`，
> `ON DELETE CASCADE`，索引 `idx_worker_step_leases_worker`）。**没有** `worker_registry`、
> `step_claims`、`tasks.project_id` / `tasks.root_task_id` 两个可空列，也**没有** `015`
> （优化器轨道策略）与 `016`（`tasks_sched` 并发索引）：四轨优化器直接读既有的
> `rsi_experiments` / `rsi_epoch_budgets`，`migrate.ts` 仍是单一事务 + `NON_TRANSACTIONAL`
> 不存在。公平性不是靠额外列分桶，而是在领取 SQL 里按「同一任务当前在途运行步骤数升序 →
> `tasks.created_at` → `steps.position`」排序（见 2.4）。心跳保活是 Wave 3 追加的：
> `PgWorkerRegistry.heartbeat(workerId)` 只刷新 `last_heartbeat_at`，绝不覆写 `status`
> 等其余列，由 `startWorkerPool` 的独立定时器按 `max(1s, min(10s, staleAfterMs/3))` 驱动。
>
> 下面这段是立项时的设计稿，保留以说明取舍理由；**不要**照它建表。

只追加，不改动 `001`–`013` 与既有表结构；独占咨询锁键 `92614013`（键空间见 2.3）。全部是**纯 Expand**：只新建两张**新表**（含其自身的普通索引），不改 `tasks` 表，因此旧版 Worker 在迁移提交后的整个窗口里继续按原 SQL 工作。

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

> **实际落地（以此为准）**：本节的三条决定**没有落地**。`migrate.ts` 仍是「单一事务 + `pg_advisory_xact_lock(92614001)`」，**没有** `NON_TRANSACTIONAL` 登记，**没有** `016_tasks_sched_index.sql`，`tasks` 表也没有新增任何列。真正的取舍是：`014` 只建两张**新表**并只对新表建普通索引（空表建索引瞬时完成，无锁竞争），既有表完全不动——这既满足「纯 Expand」，也不需要先去改执行器。下面保留立项时的分析，用于解释「为什么最终没有走 `CONCURRENTLY` 那条路」。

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

> **实际落地（以此为准）**：模块导出的是 `PgWorkerRegistry`，方法为 `register` /
> `registerOrHeartbeat` / `heartbeat` / `requestDrain` / `resumeWorker` / `markStopped` /
> `listWorkers` / `getWorker` / `reapDeadWorkerLeases` / `claimFairStep` / `releaseStep`；
> 常量 `WORKER_POOL_LOCK = 92614013`、`WORKER_POOL_LOCK_KEY = 1`、`WORKER_STATUSES`、
> `WORKER_MAX_CONCURRENCY = 64`、`DEFAULT_STALE_AFTER_MS = 30_000`，错误类型
> `WorkerRegistryError`。**不存在** `PgWorkers`、`selectClaimCandidate`、`assertWorkerId`，
> 也没有改 `PgTasks.claim` 的签名：公平领取是独立方法 `claimFairStep`，未调用时
> `PgTasks.claim` 逐字节保持 v12 行为。

新增模块导出：`PgWorkers`（`register` / `heartbeat` / `drain` / `reap` / `list` / `get` / `releaseClaimsOf`）、纯函数 `selectClaimCandidate`（SQL 片段与参数）与 `assertWorkerId`。`PgTasks.claim` 改为接受可选的 `{ workerId, capabilities, concurrency }`，**未传时行为与 v12 逐字节一致**（`backendId = 'local'`、原 SQL、原事件），保证既有回归不动。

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
| **`92614015`** | **RSI 独立评测尝试（`review.ts`，Wave 1C 迁入）** | **双参 `pg_advisory_xact_lock(92614015, hashtext(<评测绑定>))`** |

> **已修（Wave 1C P2-1）**：[review.ts](../src/rsi/review.ts) 原先的 `reviewLock = 92614009` 与共享上下文共用同一键域（都是 `(92614009, hashtext(text))`）。两者绑定的字符串不同，实际碰撞概率极低，但这是键域**别名**而不是独立域——一次重构就能让两个不相干的子系统互相阻塞，且从锁等待日志上看不出来。全景优化 Wave 1C 已把它迁到本模块独占的 `92614015`，导出 `RSI_REVIEW_ADVISORY_LOCK`，并由 [rsi-hardening 测试](../tests/rsi-hardening.test.ts)对全部键做两两不重叠的静态断言。

### 2.4 能力亲和、公平轮转与负载感知

> **实际落地（以此为准）**：`claimFairStep` 在**一个** `db.transaction` 里做三件事，与下文三步口径一致但实现更简单：① `JOIN plans` 后按 `s.capability = ANY($1::text[])` 过滤（能力亲和，空能力集天然领不到任何步骤）；② 排序键是「同一任务当前 `running` 且未过租约的步骤数 `ASC` → `t.created_at` → `s.position` → `s.id`」，即**负载感知的公平轮转**，未按项目分桶（没有 `project_key`）；③ `FOR UPDATE OF t SKIP LOCKED` 抢不到即返回 `null`，不重试、不阻塞。领取成功后同一事务写 `worker_step_leases` 与 `worker_heartbeats.inflight+1`，并追加 `step.claimed` / `step.reclaimed` 事件（与 `PgTasks.finish` 的 attempt 围栏同源）。没有独立的 `in_flight` / `utilization` 列，在途数由 `worker_step_leases` 关联计数得出。

领取过程在一个事务里分三步，全部确定性：

1. **能力亲和**。候选集只保留 `s.capability = ANY($caps)` 的步骤。空能力集的 Worker 只领取 `workflow` 不声明能力的步骤（不可能出现），因此**空集 Worker 一律不领取**并打一行 `worker.idle_no_capability` 日志——宁可空转也不误领。
2. **公平轮转**。候选按桶 `coalesce(t.project_id, E'∅')` 分组，桶的顺序是「该桶当前全局在途数升序 → 桶内最早可运行任务的 `created_at` 升序 → 桶名升序」，桶内再按 `t.created_at, t.id, s.position` 取首条。这给出确定性的加权轮转：一个项目灌满队列也只能占满一个桶名额，其他桶至少获得 `1/(桶数)` 的领取机会。偏差界写进 DoD（第七节第 3 条）。
3. **加锁与重试**。先只读算出候选 `task_id`（不锁行），再 `SELECT ... WHERE id = $1 FOR UPDATE SKIP LOCKED`；抢不到就在同一事务里取**下一条**候选，最多 4 次，仍失败返回 `null` 让上层退避 400ms。**绝不对多行同时加锁**，因此与既有 `lockTask`（`FOR UPDATE` 单行）以及 `GRAPH_LOCK` 之间不存在锁序反转。

负载感知不进 SQL，而是落在 Worker 侧：`work()` 改为最多并行 `concurrency` 个领取（默认 1，保持现状），每次心跳把 `in_flight` / `utilization` 写进 `worker_registry`；调度只看跨进程的**在途计数**，不看 CPU，避免引入采样噪声导致的不确定性。

### 2.5 失联僵尸接管与围栏

**判定（实际落地）**：`reapDeadWorkerLeases({ staleAfterMs })` 在 `(92614013, 1)` 事务锁下扫描 `status <> 'stopped'` 且 `last_heartbeat_at < now() - staleAfterMs`（默认 30s）的 Worker，删除其全部 `worker_step_leases`、把 `inflight` 归零并返回 `{ reapedWorkers, releasedStepCount }`。步骤本身**不做任何改写**：`steps.lease_until` 过期后，既有 `runnable` 谓词（[001_tasks.sql](../migrations/001_tasks.sql) 的 `s.lease_until <= clock_timestamp()`）天然让它重新可领取。`worker.drain_timeout` 与 `abandoned` 之外，没有额外的事件族。

**围栏（实际落地）**：沿用 `PgTasks.finish` 的 `attempt = $2` 相等判断，把「复活的旧 Worker 的迟到回执」挡在外面并写 `step.late_receipt`。`worker_heartbeats` **没有** `fencing_epoch` 列；同 `worker_id` 被新进程复用时靠 `register` 的 UPSERT 语义与 `status` 粘性（`draining` 不会被普通心跳改回 `active`，只能 `resumeWorker`）保证，旧进程后续心跳若命中 `stopped` 行返回 `false`，进程据此自行退出。

**如实声明的一致性问题**：多 Worker 提供的是**至少一次执行、至多一次采纳**。「同一任务不会被两个 Worker 同时推进到 `done`」由 attempt 围栏保证；「同一外部副作用不会被执行两次」由 `PgLedger` 的幂等键与四步状态机保证（v11 已实测）。文档与 DoD 都不声称 exactly-once 执行。

### 2.6 `draining` 优雅排水

- 入口：`POST /api/v1/workers/:id/drain`（Wave 2 已接线）。写 `status = 'draining'`、`drained_at`；未注册的 `id` 返回 404，其余入参非法返回 400。粘性状态：普通心跳不会把它改回 `active`，只能显式 `resumeWorker` 或换一个新 `worker_id` 重新注册。
- Worker 侧：`startWorkerPool` 每轮先看本进程是否已被要求排水（信号触发 `requestDrain()`），`draining` 时**停止领取**，但继续心跳；在途步骤全部结束后 `markStopped`，`status = 'stopped'`、交还全部 `worker_step_leases` 并返回，进程以 0 退出。第二次信号走 `forceStop()`：立刻中止在途执行，回执不会被伪造，租约到期后由他人接管。
- 超时：`AAP_WORKER_DRAIN_DEADLINE_MS`（默认 600000，上限 3600000）。到点仍有在途步骤则放弃它们（停止续租，等租约自然过期被接管），写 `worker.drain_timeout` 事件，并在 `worker.stopped` 汇总与 `WorkerRunSummary` 里给出 `abandoned: n`。**绝不强杀在途步骤后声称完成**。
- 排水与发行：v3 激活流程（板块 ②）把「全部 Worker 进入 `draining` → 全部 `stopped` → 停机 → 切指针」作为标准步骤，使迁移的 Contract 阶段有可观测的前置条件（见 3.3）。

> **实际落地差异**：`stopped_at` 列名实为 `drained_at`；`requestDrain` 的 HTTP 入口没有额外的调用方身份校验（沿用本机 API 边界）。

### 2.7 板块 ① 独立验收

> **实际落地（以此为准）**：测试文件名与设计稿不同。真实回归为
> [worker-pool.test.ts](../tests/worker-pool.test.ts)（单进程池：保活定时器、排水、僵尸回收、
> `metadata` 省略保留现值）、[multiprocess-worker-stress.test.ts](../tests/multiprocess-worker-stress.test.ts)
> （多进程故障转移与优雅排水压测）与 [m4-api-sdk.test.ts](../tests/m4-api-sdk.test.ts)（HTTP/SDK 投影）。
> **没有** `tests/worker-registry.test.ts` 与 `tests/worker-failover.test.ts` 两个文件名。

`tests/worker-pool.test.ts`（真实 PostgreSQL）覆盖：能力亲和、负载感知公平领取、`SKIP LOCKED` 并发领取零重复、接管后迟到回执落 `late_receipt`、`draining` 拒绝新领取与停机收敛、心跳保活不覆写 `status`。多进程故障转移压测在 [multiprocess-worker-stress.test.ts](../tests/multiprocess-worker-stress.test.ts)，见 6.3。

## 三、板块 ②：零停机 Expand-Contract 迁移护栏与发行内置启动器

### 3.1 现状与两个具体缺口

- **迁移没有任何静态护栏**。`migrate()` 在单事务里按 `files` 数组顺序执行（[migrate.ts](../src/postgres/migrate.ts)），逐版本核 sha256。它能挡住「改已发布迁移」（摘要冲突），但**挡不住追加一条破坏性 DDL**：[002_generic_plans.sql](../migrations/002_generic_plans.sql) 的 `DROP COLUMN` 就是历史证据——同一类语句今天再写一次，会让正在跑的旧版 Worker 立刻 `SELECT` 失败。
- **发行包不含启动器**。[aap-release.mjs](../scripts/aap-release.mjs) 的 `SOURCES` 只有 `dist` / `packages/*/dist` / `migrations` / `package.json` / `pnpm-lock.yaml`，`scripts/` 完全不进包；v12 只能靠 [main.ts](../src/server/main.ts) 的 `resolveWindowsLauncher` + `AAP_CODE_LAUNCHER` 让运维手工指路，发行目录自身无法独立启动。

### 3.2 `scripts/check-migration-safety.mjs` 的七类拦截

> **实际落地（以此为准）**：[check-migration-safety.mjs](../scripts/check-migration-safety.mjs)
> 已落地并登记为 `pnpm run migration-check`，同时被 [check-harness.mjs](../scripts/check-harness.mjs)
> 的 `checkMigrationSafety` 直接 `import` 调用（即 `harness-check` 已包含它，不必再单独跑）。
> 相对设计稿的**加强项**：⑦ `DO [LANGUAGE …] $tag$ … $tag$` 与 `CREATE [OR REPLACE] FUNCTION … AS $tag$`
> 的块体被按 PL/pgSQL 口径**递归扫描**，块内 DDL 一律拦截，动态 `EXECUTE` 直接报
> `dynamic-execute-forbidden`（静态无法证明安全）；`DROP TRIGGER|POLICY|RULE` 单列为
> `drop-guard-object`（防止迁移静默摘掉只追加表的防篡改触发器）；`RENAME` 简写、
> `TRUNCATE [TABLE]`、`ALTER TABLE … SET SCHEMA`、`ALTER COLUMN … SET NOT NULL`、
> `ADD CONSTRAINT … CHECK` 缺 `NOT VALID` 全部补齐；`ADD COLUMN … DEFAULT` 只放行确定的
> 非 NULL 常量字面量（`DEFAULT NULL` → `add-column-default-null`，`DEFAULT (1/0)` / `nextval(...)`
> → `add-column-default-unsafe`）。历史例外采用**双锁**：`文件名 + LF SHA-256 + 违例码白名单`
> 三重锁定，只登记已上线的 `002_generic_plans.sql`（删列 + `SET NOT NULL`）与
> `012_rsi_scope_layers.sql`（`CHECK` 缺 `NOT VALID`），改动任一字节即失效。当前 14 份迁移零违规。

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

> **实际落地（以此为准）**：清单版本仍是 **2**，没有升到 3，也**没有** `entry.scripts`
> 整目录根。真实做法是：`SOURCES` 追加**单文件** `['scripts/windows.pyw', 'scripts/windows.pyw']`，
> 由 `entry.launcher` 声明；`MANAGED_ROOTS_V2` 追加 `plugins` 与 `scripts`（`scripts` 只在
> 清单确实登记了启动器时才允许存在，且目录内只允许那一个文件，夹带打包工具或验收脚本一律
> 按清单外条目拒绝）。v1 与早期 v2 发行仍按各自清单实际声明的根比对，向下兼容代价为零行。
> `scripts/windows.pyw` 的两处改造（`AAP_LAUNCHER_ROOT` 显式覆盖、发行根出现 `.local/`
> 时给出可操作报错）已落地；`verifyRelease` 也接受 `entry.launcher`。设计稿中的
> 「`verifyRelease` 接受 `1 | 2 | 3`」与「`entry.scripts` 受控子集」**未落地**——因为没必要：
> 单文件启动器 + 既不引入脚本目录也不引入新清单版本就解决了「发行自带启动器」这一目标。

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

> **实际落地（以此为准）**：[migration-safety.test.ts](../tests/migration-safety.test.ts)
> 对七类各给正例（拒绝）与反例（放行），并断言历史双锁（`002` / `012`）与现有 14 份迁移实跑
> `exit 0`；[harness.test.ts](../tests/harness.test.ts) 另有一条「往树里加一条 `DROP TABLE`
> 迁移必须被 `harness-check` 拦下」的端到端用例。[release.test.ts](../tests/release.test.ts)
> 覆盖 `entry.launcher` 在清单内、发行 `scripts/` 目录只允许启动器、`verifyRelease` 对发行根
> `.local/` 的可操作报错，以及 v1 与早期 v2 发行仍可 `verify` / `activate` / `rollback`。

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

> **实际落地（以此为准）**：[registry.ts](../src/plugins/registry.ts) 导出
> `loadDomainPlugins` / `buildPluginWorkflows` / `buildPluginWorkflow` / `runPluginEntry` /
> `validatePluginPayload` / `pluginInputSchema` / `readTrustedPluginEntry` /
> `assertPluginEntryTrusted` / `createLedgerDomainPluginActionGuard` / `domainPluginSha256Bytes` /
> `pluginEntryTcbProtected`，以及常量 `DOMAIN_PLUGIN_SCHEMA` / `PLUGIN_SAFE_ENV_NAMES` /
> `EXTERNAL_ACTION_APPROVAL_FIELD` 等与错误类型 `DomainPluginError`（带稳定 `reason`）。
> **没有** `PluginRegistry.load/invoke`、`parsePluginManifest`、`assertPluginDigests` 这几个名字。
> 清单是**严格 flat 结构**（`additionalProperties: false`）：`schema` / `pluginId` / `workflow`
> （`plugin.<id>.v<n>`）/ `title` / `description` / `version` / `kind`（`readonly-local` |
> `external-action`）/ `entry`（插件目录内相对 `.mjs`）/ `entrySha256` / `timeoutMs` /
> `maxOutputBytes` / `inputFields[]`。**没有** `id`、`runtime`、`capabilities`、`externalActions`、
> `files[]` 这几个字段——「入口摘要」取代了全量 `files[]`，目录内文件集合不做等值断言。
> 入口摘要按 **LF 归一**的 SHA-256 计算（与 `migrate.ts` 的迁移摘要同口径），避免 Windows
> 上 `core.autocrlf` 把合法插件误判成被篡改。

清单结构如下（与实际 `plugins/compliance-audit/plugin.json` 同形）：

```json
{
  "schema": "domain-plugin-v1",
  "pluginId": "compliance-audit",
  "workflow": "plugin.compliance-audit.v1",
  "title": "合规审计（敏感凭据与必备条款）",
  "description": "只读扫描一份文档……",
  "version": "1.0.0",
  "kind": "readonly-local",
  "entry": "run.mjs",
  "entrySha256": "<64 hex，LF 归一>",
  "timeoutMs": 10000,
  "maxOutputBytes": 262144,
  "inputFields": [
    { "name": "documentTitle", "type": "string", "required": true, "description": "…" },
    { "name": "content", "type": "string", "required": true, "description": "…" },
    { "name": "requiredClauses", "type": "string[]", "required": true, "description": "…" }
  ]
}
```

`loadDomainPlugins` 返回 `{ plugins, rejected }`，拒绝项带稳定原因码（`RejectedDomainPlugin.reason`）。实际原因码集合：

| 原因码 | 判据 |
| --- | --- |
| `plugin_root_missing` / `plugin_root_not_directory` | 插件根不存在或不是目录 |
| `plugin_dir_unreadable` | 插件目录 `realpath` 失败 |
| `plugin_manifest_missing` / `plugin_manifest_unreadable` | `plugin.json` 不存在或读不出 |
| `plugin_manifest_too_large` | 清单 > 64 KiB |
| `plugin_manifest_invalid_json` | 清单非法 JSON |
| `plugin_manifest_schema_invalid` | 字段缺失/多余/类型错/`schema` 不等于 `domain-plugin-v1` |
| `plugin_id_directory_mismatch` | 清单 `pluginId` 与目录名不一致 |
| `plugin_workflow_reserved` / `plugin_workflow_namespace_mismatch` | 工作流落在 `local.` / `mv.` / `agent.` / `rsi.` 保留命名空间，或不是 `plugin.<pluginId>.v<n>` |
| `plugin_input_field_duplicate` / `plugin_input_field_reserved` | 输入字段重名，或只读插件声明了保留字段 `approvalId` |
| `plugin_approval_field_required` | `external-action` 插件未声明必填 `string` 字段 `approvalId` |
| `plugin_entry_path_invalid` | `entry` 含 `..`、绝对路径、盘符、反斜杠、非 `.mjs` |
| `plugin_entry_missing` / `plugin_entry_not_file` | 入口不存在或不是普通文件 |
| `plugin_entry_tcb_protected` | 入口落在本插件目录之外，或占用 `src/` / `scripts/` 等保留命名空间（见 4.7） |
| `plugin_symlink_escape` | `realpath` 后目录或入口不在 `plugins/<id>/` 之内 |
| `plugin_entry_sha256_mismatch` | 入口 LF 归一摘要与清单不符（加载期与每次执行前都核验） |
| `plugin_id_conflict` / `plugin_workflow_conflict` | 同名插件/工作流冲突（后者被拒，合法者保留） |
| `plugin_inspect_failed` | 非预期异常（兜底） |

运行期另有 `plugin_payload_invalid` / `plugin_payload_unknown_field` / `plugin_payload_missing_field` / `plugin_payload_type_invalid` / `plugin_payload_too_large`、`plugin_output_invalid_json` / `plugin_output_invalid_shape` / `plugin_output_limit_exceeded` / `plugin_output_missing`、`plugin_timeout` / `plugin_run_failed`、`plugin_plan_mismatch`、`plugin_artifact_conflict`、`external_action_guard_required` / `external_action_blocked`、`plugin_launcher_missing` / `plugin_launcher_invalid` / `plugin_node_invalid` / `plugin_pythonw_invalid` 等稳定原因码。

插件目录内**不得**出现符号链接、二进制载荷或 `src/` 引用；`plugins/` 整体在 TCB 内（`TCB_IMMUTABLE_PATHS`），RSI 与 `agent.code-worktree.v1` 一律不得写入（见 4.7）。

### 4.3 执行契约与隔离能力（如实声明边界）

> **实际落地（以此为准）**：唯一执行入口是 `runPluginEntry(plugin, payload, options)`，
> 由 `buildPluginWorkflow` 的 `prepare → execute → verify` 三步能力调用；HTTP 侧不暴露
> 「直接 invoke 一个插件」的端点。输入与输出都走本次运行专属临时目录里的 JSON 文件
> （`--input` / `--output`），**不是** stdin/stdout——这样避免命令行长度限制与参数注入，
> 也避免插件把 stdout 刷屏撑爆缓冲。Windows 上经
> `pythonw scripts/windows.pyw tree-argv <秒> <workDir> <cancelMarker> <node> entry.mjs …`
> 启动：子进程在 Win32 Job Object（`KILL_ON_JOB_CLOSE`）里创建，超时/取消时整棵进程树一起终止；
> 取消通过运行目录里的标记文件传播。POSIX 上直接 `execFile(node, argv)`。

执行只走一条路径：`runPluginEntry(plugin, payload, options)`。

- 输入：JSON 写 `--input` 指定文件（≤ 一轮 envelope），输出：插件写 `--output` 指定的单个 JSON 对象，≤ `maxOutputBytes`；stderr 只保留前 200 字符进错误消息。
- 进程：Windows 上经 `windows.pyw tree-argv`（Job Object + `KILL_ON_JOB_CLOSE`）启动，确保**整棵进程树**在超时或取消时被杀；子进程 cwd 固定为隔离工作目录，不是插件发布目录。
- **防 TOCTOU**：入口一次性读入内存并核对 LF 归一摘要，执行的是这份字节在本次运行专属目录里的只读副本（`0o444`），写入后再核验一次；`finally` 中恢复可写并整目录重试清理。核验的字节与执行的字节是同一份。
- 环境：`buildPluginSandboxEnv(process.env)`，只保留 `PATH` / `PATHEXT` / `ComSpec` / `SystemRoot` / `WINDIR` / `TEMP` / `TMP`；`AAP_*` / `PG*` / `DATABASE_URL` / `ANTHROPIC_*` / `OPENAI_*` / `DEEPSEEK_*` / `T3CODE_*` 全部剥离（回归直接注入假凭据再核对）。
- 校验：输出必须是 `{ schema: 'domain-plugin-result-v1', output: object }`，含未声明键即 `plugin_output_invalid_shape`；产物字节数受 `maxOutputBytes` 限制。
- 产物：插件**不写盘**。它只回 JSON，由平台侧原子落盘（临时文件 + fsync + hard link）并计算 SHA-256；这与 v12 交付物的原子落盘契约一致。同名产物只接受逐字节相同的内容。

**边界必须说清（不夸大）**：插件进程**不是** OS 级文件系统沙箱。Windows 上 Job Object 只管进程树生命周期与资源回收，不阻止读文件。真实边界是「零凭据 + 只读协议 + 平台侧校验」：插件拿不到任何数据库口令、模型凭据或平台密钥；它不能写任务状态（只有平台能）；它的输出必须过严格 schema 才能成为产物。任何声称「插件无法读取宿主文件」的表述都是错的，本设计不做这个承诺。

### 4.4 外部动作类插件的强制审批与账本

> **实际落地（以此为准）**：`buildPluginWorkflow` 在**注册期**就要求注入
> `DomainPluginActionGuard`，缺失即抛 `external_action_guard_required`（不留「能派单、
> 跑起来才报错」的工作流）。平台唯一实现是 `createLedgerDomainPluginActionGuard`：
> 它把守卫拆成**两段**——`authorize` **只**做审批门禁与 `PgLedger.reserve`（预算预留），
> **绝不**调 `adapter.dispatch`（否则平台先真发一次、插件再发一次，形成双重外部副作用）；
> `settle` 在插件执行后按真实回执收敛。回执编号只认插件自己返回的非空字符串，平台绝不自造；
> 缺回执编号时退化为只读 `reconcile`。插件**已成功**而 `settle` 抛错时，步骤**不**抛错重试
> （重试会再发一次外部副作用），而是在回执里记 `{ settled: false, settleStatus: 'unsettled', settleError }`。
> 超时/取消归为 `unknown`，只 `reconcile`、绝不自动释放预留。运行期还需输入带非空
> `approvalId`，否则 `external_action_guard_required`。服务装配侧没有该守卫，因此
> `external-action` 插件在启动期被显式记入 `rejected`，不注册（见 4.5 的落地说明）。

清单声明 `kind: 'external-action'` 的插件，注册与执行都必须经守卫：

1. 必须携带非空 `approvalId`，否则零账本触碰、零外部调用，直接 `external_action_guard_required`；
2. 守卫的 `authorize` 只做「审批门禁 + `PgLedger.reserve`」；`settle` 才按真实回执收敛（`executor.settle` / `reconcile` / `releaseUnsent` 三者按状态择一）；
3. `unknown` 只允许只读 `reconcile`，**严禁重发**（v11 已实测的契约）；
4. `auto-policy.ts` 的 `isIrreversibleSideEffect` 已把 `external.` 与各生产适配器动作族列为硬红线，插件这类工作流即使策略全开也不会被自动放行。

### 4.5 首个真实插件 `plugins/compliance-audit/`

> **实际落地（以此为准）**：清单只有 `plugin.json` + `run.mjs` 两个文件（**没有**
> `manifest.json`、`policy.json`、`README.md` 三件套）。工作流键就是清单里的
> `plugin.compliance-audit.v1`（**不叫** `business.compliance-audit.v1`），三条步骤能力为
> `plugin.compliance-audit.v1.prepare` / `.execute` / `.verify`（**没有** `.evaluate`）。
> 输入是 `documentTitle` / `content` / `requiredClauses`（不是业务简报 JSON + 策略），
> 产物是 `domain-plugin-report-v1`（含 `checks[]` 与 `output`），`verify` 复算产物摘要。
> 装配侧由 `loadPluginsForStartup` 从 `AAP_PLUGINS_DIR`（默认仓库根 `plugins/`）加载，
> `external-action` 插件在装配侧因缺守卫被记入 `rejected`、不注册。

`plugin.compliance-audit.v1`（`kind: readonly-local`），承载一条**非 ACP、非 JSONL** 的真实业务工作流 `prepare → execute → verify`。

- 输入：`documentTitle`（≤ 200 字符）、`content`（待审计正文，≤ 65536 字符）、`requiredClauses`（必备条款清单，≤ 64 项，比对时忽略大小写与多余空白）。
- 行为：**确定性**校验——敏感凭据命中（仅脱敏摘要，不回显原文密钥）与必备条款覆盖率；输出确定性 JSON 审计报告 `{ passed, findings, coverage }`。零模型调用、零网络、零外部写入。
- 产物：`domain-plugin-report-v1`（`pluginId` / `workflow` / `pluginVersion` / `kind` / `title` / `entrySha256` / `manifestSha256` / `inputSha256` / `resultSha256` / `output` / `checks`），原子落盘并给 SHA-256；`verify` 步骤复算 `output` 摘要并断言一致。
- **如实标注观测来源**：这条工作流证明的是**插件执行链与治理链**（清单校验、零凭据执行、产物验收、审批红线）可用，**不证明模型质量**。回执里按 M3 的先例写 `observationSource: "deterministic-rule-control"`，不用它替代任何模型能力结论。

### 4.6 板块 ③ 独立验收

> **实际落地（以此为准）**：回归文件是 [domain-plugins.test.ts](../tests/domain-plugins.test.ts)
> （**不是** `plugin-registry.test.ts` / `business-compliance.test.ts`）。覆盖：真实插件加载与
> 两条端到端（命中凭据 + 缺条款 → `passed: false`；干净文档 + 条款齐全 → `passed: true`）、
> 篡改 1 字节拒载与执行前实时核验、路径穿越与符号链接/目录联接逃逸、命名空间冲突、
> 零凭据环境变量、超时强杀与 Job Object 整树回收、只读副本执行、外部动作守卫两段语义、
> `settle` 失败不重跑、原型名按普通字段处理、产物上限与严格形状。
> `plugins/` 结构守卫落在 **TCB 内**的 [check-harness.mjs](../scripts/check-harness.mjs)
> （随 `plugins/` 入 TCB 一起受保护），未另建 `check-plugin-safety.mjs`。

`tests/domain-plugins.test.ts`：每条拒绝原因码各一条负样本；`compliance-audit` 端到端产出产物与 SHA-256；超时/输出超限/非法 JSON 三类都以固定原因码失败且**进程树被杀干净**。

### 4.7 `plugins/` 入 TCB 与注册中心的唯一跨分支耦合

Wave 3A（P1-11）把 `'plugins/'` 加进 [policy.ts](../src/rsi/policy.ts) 的 `TCB_IMMUTABLE_PATHS`——RSI 候选与 `agent.code-worktree.v1` 一律不得改写插件清单或入口，否则就能绕过插件审查把任意代码塞进平台执行链。这与注册中心本身要加载 `plugins/<id>/run.mjs` 直接冲突：按字面前缀判定，合法插件入口会被误报成 `plugin_entry_tcb_protected`。

Wave 3B 的对齐方式（fail-closed，不削弱任何防护）：

1. `TCB_IMMUTABLE_PATHS` 里 `'plugins/'` **保持不动**，`isTcbProtected('plugins/<id>/run.mjs') === true` 对 RSI 与 code-worktree 持续生效；
2. 注册中心改用导出函数 `pluginEntryTcbProtected(repoRelativeEntry, pluginDirName)` 判定入口，判据是「**是否越出本插件自身目录**」而不是「是否命中 `plugins/` 前缀」：
   - 只接受规范化形态 `plugins/<pluginDirName>/…`；反斜杠、盘符、绝对路径、`.`/`..`/空段一律视为受保护；
   - 目录段必须与本插件目录名**逐字**一致：大小写不同、指向同级另一插件目录、或 `plugins/` 之外（`src/`、`scripts/`、`migrations/` 等）一律受保护；
   - 目录内剩余路径仍要过一遍 `isTcbProtected`，且首段不得占用仓库顶层保留命名空间（`src` / `scripts` / `packages` / `apps` / `migrations` / `harness` / `.agents` / `node_modules` / `dist` / `plugins` / `tests` / `docs` / `public`，以及 `package.json` 一类控制文件），防止插件在自身目录里伪造一条「看起来像仓库受保护路径」的执行面；
3. 物理围栏仍是 `realpath`：入口与插件目录都必须落在已解析的插件根之内，符号链接指向 `src/`、`scripts/` 或另一个插件目录时先被 `plugin_symlink_escape` 拦下；
4. 判定输入改为**解析后的真实相对路径**（`relative(dirReal, entryReal)`），字面清单写什么都无法获得额外授权。

回归在 [domain-plugins.test.ts](../tests/domain-plugins.test.ts)：一条用例同时断言「`plugins/` 仍受 TCB 保护」+「本插件自身目录的普通入口放行」+「`src/`、`scripts/`、`migrations/`、`package.json`、`packages/`、`apps/`、`harness/`、`.agents/`、另一个插件目录、大小写变体、`..`/反斜杠/绝对路径/空段一律拒载」+「真实仓库插件端到端仍跑通」；另一条用例断言插件目录内伪造 `src/`、`scripts/`、`packages/`、`migrations/`、`harness/` 子目录的入口必须以 `plugin_entry_tcb_protected` 拒载。

## 五、板块 ④：多轨受控优化器策略编排与 M4 自举闭环

### 5.1 四轨预算与 STOP 不连坐

四轨与 [policy.ts](../src/rsi/policy.ts) 的 `MUTABLE_PREFIXES` 一一对应：`general` / `repo-aap` / `uig` / `business`。现有停止语义已经是**按试验**的：`rsi_experiments.consecutive_failures` 与 `status = 'paused_stop'`（[009_rsi_experiments.sql](../migrations/009_rsi_experiments.sql)），`runMetaEvolutionCycle` 在进入时读该状态直接返回 `stopped_by_breaker`（[meta-loop.ts](../src/rsi/meta-loop.ts)）。缺口不在停止判定，而在**调度裁决**：

- 没有任何地方把「四轨各自还能消耗多少」放在一张表里统一回答，于是并行开跑时先到先得；
- 没有机制阻止「A 轨停了之后，把 A 的剩余预算挪给 B 轨」这种隐性越权；
- 提案侧没有一道与 TCB 正交的第二道门（现在完全依赖 `TCB_IMMUTABLE_PATHS` 单点）。

### 5.2 `migrations/015_optimizer_track_policies.sql`

> **实际落地（以此为准）**：**没有**这份迁移，也没有 `optimizer_track_policies` /
> `optimizer_track_audit` / `optimizer_control` 三张表，`92614014` 锁键未使用。
> 四轨优化器是**纯函数 + 既有表只读投影**：[optimizer-policy.ts](../src/rsi/optimizer-policy.ts)
> 从既有 `rsi_experiments` 与 `rsi_epoch_budgets` 读出 `readMultiTrackSnapshot`，用
> `planNextTrackAllocation` 做确定性轮转裁决（`round_robin_rotation` / `single_eligible_track` /
> `all_tracks_halted`），并用 `auditOptimizerProposal` 对提案做纯函数审计。**不写任何新表**，
> 也不新建审计表——审计结论作为纯函数返回值由调用方自行落盘/上报。这是刻意的取舍：
> 多轨策略的价值在**确定性裁决与零放宽审计**，不在再造一套与 `013` 并行的审计表。

立项时的设计稿（**不要**照它建表）：只追加，独占锁键 `92614014`；同样是纯 Expand。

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

> **实际落地（以此为准）**：导出的是纯函数与常量，**没有** `OptimizerPolicy` 仓储类，也没有
> `readTracks` / `upsertTrack` / `readControl` / `freezeAll` / `unfreezeAll` / `listAudit` /
> `authorize` 这些方法。真实导出：`readMultiTrackSnapshot(pool, options)`（只读投影，读
> `rsi_experiments` / `rsi_epoch_budgets`）、`planNextTrackAllocation(tracks, options)`（确定性
> 轮转裁决）、`auditOptimizerProposal(input)`（零放宽审计）、`optimizerProposalSchema`，以及常量
> `OPTIMIZER_TRACK_ORDER`（`general` / `repo-aap` / `uig` / `business`）、
> `OPTIMIZER_STOP_THRESHOLD_MIN|MAX|BASELINE`（2 / 5 / 3）、`OPTIMIZER_MAX_TRACK_WEIGHT`、
> `OPTIMIZER_ALLOCATION_SCHEMA`、`OPTIMIZER_REJECTION_PRIORITY`。判定链落在
> `planNextTrackAllocation` 的每轨状态（`haltReasons: quota_exhausted | stop_breaker`）与
> `auditOptimizerProposal` 的拒绝码里，而不是 `authorize` 方法。

`planNextTrackAllocation` 的判定链严格按序、fail-closed：

1. 纪元预算耗尽或封存（`rsi_epoch_budgets`）→ 该轨 `haltReasons` 含 `quota_exhausted`；
2. 连续拒绝达到阈值（`stopAfterConsecutiveRejections`，默认 3，即 `OPTIMIZER_STOP_THRESHOLD_BASELINE`）→ 该轨 `haltReasons` 含 `stop_breaker`；
3. 剩余配额为 0 的轨不参与轮转；
4. 全部轨被停 → `selectedTrack: null`、`reason: 'all_tracks_halted'`，绝不越界消耗预算；
5. 仅一轨可调度 → `single_eligible_track`；多轨 → 按「最久未调度优先」轮转（`round_robin_rotation`）。

每次裁决给出确定性 `digest`（同输入同摘要）。**单轨 STOP 不连坐**的两条硬约束：

- 裁决只读本轨状态，**从不写**其他轨的任何行；
- 全局冻结沿用既有的 `auto_release_control` / `rsi_epoch_budgets` 语义，优化器不新增第二套熔断入口。

### 5.4 受控提案的零放宽不变量

> **实际落地（以此为准）**：入口是纯函数 `auditOptimizerProposal(input)`，返回
> `{ approved, requiresHumanApproval, reasonCode, violations[], normalizedProposal, digest }`；
> 拒绝码是七个，按 `OPTIMIZER_REJECTION_PRIORITY` 取最靠前者作为 `reasonCode`。

`auditOptimizerProposal` 在**任何**候选进入评测之前执行，任一条命中即拒（每个命中项带 `{ code, field, detail }`）：

| 原因码 | 判据 |
| --- | --- |
| `tcb_immutable_violation` | `changes.files[]` 任一命中 `isTcbProtected`（含编码变形，先做路径变形校验再看 TCB） |
| `gate_relaxation_forbidden` | 提案 `kind` 本身就是改统计门禁，或带 `changes.gateTuning`（门禁阈值只能人工调） |
| `stop_threshold_out_of_bounds` | `changes.stopThreshold` 不在 `[2, 5]`（`OPTIMIZER_STOP_THRESHOLD_MIN/MAX`），或低于基线 3 却未标 `requiresHumanApproval` |
| `invalid_effort_tier` | `changes.effortTier` 不在登记档位集合内 |
| `out_of_scope_path` | `changes.files[]` 不在本轨的 `MUTABLE_PREFIXES[targetTrack]` 之内 |
| `missing_evidence_digest` | 缺 `evidenceDigest` 或不是 64 位十六进制（没有真实观测证据一律拒） |
| `invalid_proposal` | 结构不符合 `optimizerProposalSchema`（字段缺失/类型不符/含未声明字段） |

这是一道**与 TCB 正交**的第二道门：TCB 被绕过时它仍然拦得住；反过来它也绝不因为「TCB 没列」就放宽。审计通过的提案才允许进入 `auditCandidateDiff` 与 `evaluateStatisticalGate`（两处**原样调用，不复制、不调参**）。

> **方向性审批（Wave 3A 追加）**：`stop_threshold` 的审批方向是**单向**的——阈值高于基线 3（放宽熔断）强制 `requiresHumanApproval: true`；收紧或维持基线可自动通过。审计 `digest` 随结论变化，便于回执逐位复现。

### 5.5 M4 Wave 2：集群与插件观测视图

> **实际落地（以此为准）**：真实 HTTP 路由是六条（不是七条），位于
> [http.ts](../src/server/http.ts)：`GET /api/v1/workers`（可选 `?staleAfterMs=`）、
> `POST /api/v1/workers/:id/drain`、`POST /api/v1/workers/reap`、
> `GET /api/v1/plugins`、`GET /api/v1/rsi/optimizer/tracks`、
> `POST /api/v1/rsi/optimizer/audit-proposal`。**没有** `GET /api/v1/workers/:id`、
> `GET /api/v1/plugins/:id`、`GET /api/v1/optimizer/tracks`、`GET /api/v1/optimizer/audit`。
> 未装配对应仓储时整组端点返回 **503**（不是空列表）。`/health` 的健康门禁**未**追加
> `014` / `015` 检查（`015` 不存在；`014` 缺失时 Worker 注册表在第一次领单/列表时才会暴露）——
> 这是与设计稿的差异，写在这里以免运维误以为健康检查覆盖迁移。

- HTTP（[http.ts](../src/server/http.ts)，非 TCB）：`GET /api/v1/workers`、`POST /api/v1/workers/:id/drain`、`POST /api/v1/workers/reap`、`GET /api/v1/plugins`、`GET /api/v1/rsi/optimizer/tracks`、`POST /api/v1/rsi/optimizer/audit-proposal`。`drain` 与 `reap` 是写入口，`reap` 的 `staleAfterMs` 与列表同区间校验。
- 健康检查（[http.ts](../src/server/http.ts) 的 `/health`）：沿用 v12 对 `013` 的形态，未装配 Worker/优化器时不额外要求迁移版本。
- SDK（[packages/sdk/src/index.ts](../packages/sdk/src/index.ts)）：`listWorkers`、`drainWorker`、`reapDeadWorkers`、`listDomainPlugins`、`getOptimizerTracks`、`auditOptimizerProposal`，类型进 [types.ts](../packages/sdk/src/types.ts)（`WorkerListView` / `WorkerHeartbeatView` / `ReapWorkersResult` / `DomainPluginCatalogView` / `OptimizerTracksView` / `OptimizerProposalAuditView` 等）。
- UIG：[platform-runtime-panel.tsx](../apps/uig/src/platform-runtime-panel.tsx) 一个面板承载三块只读投影（Worker 池 / 领域插件目录 / 多轨优化器），**默认折叠、折叠态不发任何请求**，展开后才并发读取；三块各自独立三态，任一块读取失败即作废旧快照并显示「状态未知（读取失败）」，Worker 块未知时禁用排水与回收按钮（fail-closed）。**只经 `@aap/sdk`**，`apps/uig` 不导入 `src/`（[check-harness.mjs](../scripts/check-harness.mjs) 的 UIG 红线继续生效）。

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

> **实际落地（以此为准）**：工单名与白名单与下文不同，真实交付见第 6.4 的落点与[第九节](#九实际落地对照v13-wave-11523-收口后核对)。下表保留立项时的分配。

| 工单 | 板块 | 允许改动/新建白名单 | 核心契约与独立验收 |
| --- | --- | --- | --- |
| `v13a-worker-registry` | ① | `src/postgres/workers.ts`、`tests/worker-pool.test.ts`（迁移 `014` 与 `migrate.ts` 登记 → **人工工单 `v13h`**，因为 `migrations/` 整个目录在 TCB 内） | 两张新表纯 Expand；能力亲和、确定性公平领取、`SKIP LOCKED` 零重复领取、心跳粘性、优雅排水；`claim` 未传新参数时行为与 v12 逐字节一致 |
| `v13b-migration-guard` | ② | `scripts/check-migration-safety.mjs`（新建）、`tests/migration-safety.test.ts`、`tests/release.test.ts`、`tests/harness.test.ts`（`scripts/check-harness.mjs`、`scripts/aap-release.mjs`、`scripts/aap-release.d.mts`、`scripts/windows.pyw` 全在 TCB 内 → **人工工单 `v13h`**） | 七类各一正一反；历史双锁放行 `002` / `012`；v1 与早期 v2 仍可 `verify`/`activate`/`rollback`；发行目录内起启动器回读版本 |
| `v13c-plugin-registry` | ③ | `src/plugins/registry.ts`、`plugins/compliance-audit/`（`plugin.json`、`run.mjs`）、`tests/domain-plugins.test.ts` | 稳定拒绝原因码负样本；零凭据 env 断言；进程树杀干净；`compliance-audit` 端到端产物 + SHA-256；外部动作类无 `approvalId` 即拒且零账本触碰；`plugins/` TCB 与合法入口的对齐（4.7） |
| `v13d-optimizer-policy` | ④ | `src/rsi/optimizer-policy.ts`、`tests/rsi-optimizer-policy.test.ts` | 多轨确定性裁决 fail-closed；单轨 STOP 不连坐；七类越权提案各一条负样本；阈值放宽强制人工审批 |

> **迁移与 `migrate.ts` 全部走人工工单 `v13h`（不是流程偷懒，是 TCB 硬约束）**。[policy.ts](../src/rsi/policy.ts) 的 `TCB_IMMUTABLE_PATHS` 里有 `'migrations/'` 这条**目录前缀**，因此 `isTcbProtected('migrations/014_worker_registry_and_fairness.sql')` 实测返回 `true`，`agent.code-worktree.v1` 在 verify 前就会 fail-closed。迁移与 `migrate.ts` 的登记由**同一份**人工工单一次落地，正好也避免两路各改同一文件造成冲突。

### 6.2 Wave 1.5（接口冻结，不写业务代码）

> **实际落地（以此为准）**：冻结出来的真实形状是——`PgWorkerRegistry.listWorkers()`
> 返回 `{ workerId, host, pid, capabilities[], maxConcurrency, inflight, status,
> releaseSha, startedAt, lastHeartbeatAt, drainedAt, alive }[]`；`requestDrain(id)` 返回
> 同型快照；`loadDomainPlugins()` 返回 `{ plugins: LoadedDomainPlugin[], rejected }`；
> `readMultiTrackSnapshot()` 返回 `{ tracks, schema, tables, readOnly, digest }`，
> `planNextTrackAllocation()` 返回 `{ schema, selectedTrack, reason, trackStates,
> stopAfterConsecutiveRejections, round, digest }`；`check-migration-safety.mjs` 的 CLI
> **只支持 `--root`**（输出人类可读文本、`exit 0` 表示零违规），**没有** `--json` 开关——
> 需要机器可读结果时直接 `import` 它的 `checkMigrationsDirectory(root)`，返回
> `{ root, directory, files, violations: [{ filename, line, column, code, message }] }`。

Wave 1 收口后，把接口冻结成可被 Wave 2 直接调用的形状，**不改 Wave 1 模块内部**：

- `workers.ts` → `listWorkers({ staleAfterMs })` 返回带 `alive` 的快照数组；`requestDrain(workerId)` 返回更新后的同型快照。
- `registry.ts` → `loadDomainPlugins(dir)` 返回 `{ plugins, rejected }`；每个插件带 `manifest` / `dir` / `pluginDirName` / `entryPath` / `entrySha256` / `manifestSha256`。
- `optimizer-policy.ts` → `readMultiTrackSnapshot()` 返回 `{ tracks, schema, tables, readOnly, digest }`；`planNextTrackAllocation(tracks, { stopAfterConsecutiveRejections })` 返回 `{ schema, selectedTrack, reason, trackStates, stopAfterConsecutiveRejections, round, digest }`。
- `check-migration-safety.mjs` → CLI 只接受 `--root`；需要机器可读结果时 `import` 其 `checkMigrationsDirectory(root)`，返回 `{ root, directory, files, violations: [{ filename, line, column, code, message }] }`。

同样在 Wave 1.5 收口（属于护栏口径而非业务代码）：

- `check-migration-safety.mjs` 的历史双锁登记 `002` / `012`，并断言现有 14 份迁移实跑零违规；
- `check-harness.mjs` 的迁移份数断言随迁移增加更新，[operations.md](operations.md) 同步修改，避免文档与脚本各说一套。

### 6.3 Wave 2（三路，依赖 Wave 1 接口）

> **实际落地（以此为准）**：真实三路是 `v13e`（HTTP/SDK/装配）、`v13f`（UIG 面板 + `browser.e2e.ts`）、
> `v13g`（多进程故障转移压测）。测试文件名为 [m4-api-sdk.test.ts](../tests/m4-api-sdk.test.ts)、
> [multiprocess-worker-stress.test.ts](../tests/multiprocess-worker-stress.test.ts)；
> UIG 是一个 [platform-runtime-panel.tsx](../apps/uig/src/platform-runtime-panel.tsx)（不是
> `cluster-view.tsx` + `plugin-registry-view.tsx` 两个文件）。插件**没有** `AAP_PLUGINS_ENABLED`
> 开关，而是 `AAP_PLUGINS_DIR` 目录存在即装配。`/health` 未追加 `014` 前置检查。

| 工单 | 板块 | 核心落点 | 核心契约与独立验收 |
| --- | --- | --- | --- |
| `v13e-cluster-api` | ①②③④ | `src/server/http.ts`、`src/server/main.ts`、`packages/sdk/src/index.ts`、`packages/sdk/src/types.ts`、`tests/m4-api-sdk.test.ts` | 六条新端点 + SDK 方法；插件装配走 `AAP_PLUGINS_DIR`；`resolveWindowsLauncher` 增加 `AAP_RELEASE_ROOT` 查找级；端到端覆盖「派单 → 插件执行 → 产物验收」与「drain → 不接新单 → stopped」 |
| `v13f-uig-runtime-panel` | ①③④ | `apps/uig/src/platform-runtime-panel.tsx`、`apps/uig/src/main.tsx`、`apps/uig/src/style.css`、`tests/browser.e2e.ts` | 仅经 `@aap/sdk`；默认折叠、折叠态零请求；三块独立三态 fail-closed；Worker 块未知时禁用排水/回收；浏览器实测断言 `pageErrors` 为空并产出运行时面板指标 |
| `v13g-worker-failover-stress` | ① | `tests/multiprocess-worker-stress.test.ts` | ≥3 个**独立子进程** Worker 共享一个隔离库；随机 `kill -9` 其中一个（含持有在途步骤的进程）；断言接管有界、零重复采纳（`late_receipt` 计数与 `done` 次数自洽）、零任务永久停在 `running`、排水后无租约残留 |

### 6.4 Wave 3（收口、真实自举实证与上线）

> **实际落地（以此为准）**：`package.json` 的 `test` 清单最终是 **43 份**（v12 的 37 份 + v13 新增 6 份：`worker-pool` / `multiprocess-worker-stress` / `migration-safety` / `domain-plugins` / `rsi-optimizer-policy` / `m4-api-sdk`）。设计稿列的 `worker-registry` / `worker-failover` / `plugin-registry` / `business-compliance` / `optimizer-policy` / `m4-cluster-api` 六个文件名**全部没有落地**（合并后是上面的六份）。迁移只有 `014` 一份（无 `015` / `016`），发行清单仍是 **v2**（单文件启动器 + `plugins` 根，不是 v3）。

1. 在 `package.json` 登记全部 v13 新测试：现有 37 份 + 新增 6 份 = **43 份**；
2. 用 [agent.lead-orchestrate.v1](../src/orchestration/lead.ts) 真实跑完至少 2 个 Wave 1 工单的端到端闭环，留下 commit SHA、评审 JSON、返工轮次与成本；
3. 跑成三进程 kill 故障转移压测，产出结构化回执（[multiprocess-worker-stress.test.ts](../tests/multiprocess-worker-stress.test.ts)）；
4. 跑成一次真实业务插件交付（`plugin.compliance-audit.v1`），回执如实标注观测来源；
5. 同步 `architecture.md`、`harness.md`、`operations.md`、`roadmap.md`、`README.md`、`history/releases.md` 与 `docs/evidence/`，跑 `build` / `test` / `browser-test` / `docs-check` / `harness-check`，经 `aap-release` 双通道不可变打包上线 **v13**；
6. 迁移先于激活对生产库只追加落地（`014`，登记 sha256）；并验证 v12 发行仍可 `verify` 与回滚。

**合并波次统一挂链**：本文档合流本身**只**新建 `docs/m4-plan.md` 一个文件。`docs/README.md`、`docs/roadmap.md` 等入口对本文的链接由 Wave 3 收口波次一次性补充，避免多路同时改同一文件。

### 6.5 TCB 改动清单（只能由人工计划工单落地）

> **实际落地（以此为准）**：`migrate.ts` 只登记 `014`，**没有** `NON_TRANSACTIONAL`；
> `aap-release.d.mts` 与 `scripts/windows.pyw` 落的是单文件启动器 + `AAP_LAUNCHER_ROOT`
> 方案，没有清单版本 3；`plugins/` 已作为**目录前缀**追加进 `TCB_IMMUTABLE_PATHS`
> （P1-11），与 `src/postgres/workers.ts` / `src/plugins/registry.ts` /
> `src/rsi/optimizer-policy.ts` 一起受保护。

| 文件 | 实际改动 | 为什么 RSI / 编码工作流不能做 |
| --- | --- | --- |
| `src/postgres/migrate.ts` | `files` 数组登记 `014`（**无** `NON_TRANSACTIONAL`） | 在 `TCB_IMMUTABLE_PATHS` 内，`isTcbProtected` 一票否决 |
| `scripts/check-harness.mjs` | 接入迁移安全校验（`import checkMigrationsDirectory`）+ `plugins/` 结构守卫 | 验收判据本身；`VERIFIER_SCRIPTS` 与 TCB 双重保护 |
| `scripts/check-migration-safety.mjs` | 新建（零停机迁移静态门禁，七类 + PL/pgSQL 递归扫描 + 历史双锁） | 验收判据本身；Wave 3 追加入 TCB |
| `scripts/aap-release.mjs` | `SOURCES` 追加单文件启动器、`entry.launcher`、`plugins` 可变根、发行根 `.local/` 拒绝 | 发行是红线：`release.activate` 动作族永久豁免自动放行 |
| `scripts/aap-release.d.mts` | `entry.launcher` / `entry.plugins` 类型 | 同上 |
| `scripts/windows.pyw` | `AAP_LAUNCHER_ROOT` 覆盖、顶层不建 `.local`、`tree-argv` 持超时 | 启动器是本机进程树的唯一受控入口 |
| `src/rsi/policy.ts` | `TCB_IMMUTABLE_PATHS` 追加 `plugins/`、`src/postgres/workers.ts`、`src/plugins/registry.ts`、`src/rsi/optimizer-policy.ts`、`scripts/check-migration-safety.mjs` | 红线清单本身 |
| `src/postgres/workers.ts`、`src/plugins/registry.ts`、`src/rsi/optimizer-policy.ts`（**Wave 3 追加入 TCB**） | 文件追加进 `TCB_IMMUTABLE_PATHS` | 它们是调度、插件执行与门禁预算的信任边界；进入 TCB 之后不得再由 RSI 自改 |

> 上表与 `policy.ts` 的实际清单对齐是 Wave 3 的验收项之一：新增 TCB 条目必须与 `TCB_IMMUTABLE_PATHS` 逐字一致，且 `tests/rsi-proxy-policy.test.ts` 的 TCB 用例继续通过。

### 6.6 人工工单 `v13h`（TCB 改动与迁移的唯一落地单）

> **实际落地（以此为准）**：`v13h` 实际落的是**一份迁移 `014`** + 6.5 表里的 TCB 文件改动；
> `015` / `016` 与 `NON_TRANSACTIONAL` 均未落地，验收项也相应收敛（见下）。

6.5 表里所有 TCB 内文件的改动，加上 `migrations/014`，合并为**一份**人工计划工单 `v13h`。理由：`migrations/` 是 TCB 目录前缀，任何迁移都不可能由自动编码工作流产出；`migrate.ts` 的 `files` 登记又要与迁移一次对齐，拆开会制造两次改同一文件的冲突。

`v13h` 的验收（人工执行、逐步留证）：

1. `isTcbProtected` 对 `migrations/014_worker_registry_and_fairness.sql` 与 6.5 表列出的每个文件返回 `true`（[policy.ts](../src/rsi/policy.ts) 未放宽）；
2. `migrate()` 在真实 PostgreSQL 上按序落 `014`，两张新表与索引齐备；
3. 迁移落地后旧版（v12）发行仍可 `start` 并把在途任务做完——这是零停机承诺的可证伪断言；
4. `check-harness.mjs` 接入迁移安全校验后，`001`–`014` 全部 `exit 0`；
5. `aap-release.mjs`（`aap-release.d.mts` 同步）在清单里带 `entry.launcher`；v1 与早期 v2 发行逐个 `verify` / `activate` / `rollback` 通过；
6. `scripts/windows.pyw` 的 `AAP_LAUNCHER_ROOT` 覆盖、发行根不建 `.local`、`tree-argv` 持超时三项改动各有单测或实测回执。

`v13h` 必须在 `v13a` / `v13b` / `v13d` 的**验证阶段之前**合流（见 6.1 的协调说明），否则这三路会在 `harness-check` 或迁移探针上失败。

## 七、M4 验收门禁（Definition of Done）

1. **多进程零误杀**：≥3 个独立 Worker 进程共享一个队列，任一进程被 `kill -9` 后，其在途步骤在 ≤2×lease 内被接管；全程零任务因「能力未注册」被误判 `failed`（能力亲和断言为 0 次误领）。
2. **至多一次采纳**：压测中每个步骤的 `done` 采纳次数恰为 1，迟到回执全部落 `step.late_receipt`；不存在两个 Worker 同时把同一任务推进到终态。
3. **公平领取有界**：`claimFairStep` 按「同任务在途运行步骤数 → `created_at` → `position`」确定性排序；未按项目分桶，因此**不**声称项目间公平轮转的偏差界。压测断言的是「最空闲的任务优先、`SKIP LOCKED` 零重复领取」。
4. **优雅排水**：`drain` 后不再领取新步骤，在途步骤全部正常结束，Worker 转 `stopped`，`abandoned: 0`；超时场景下 `abandoned` 计数与真相一致（`worker.drain_timeout` + `worker.stopped` 摘要）。
5. **迁移护栏**：七类 DDL 各有至少一条正例被拒、一条反例放行；`001`–`014` 真实文件执行 `node scripts/check-migration-safety.mjs` 与 `node scripts/check-harness.mjs` 均 `exit 0`（`chmod`/权限、`ALTER TABLE … ENABLE ROW LEVEL SECURITY` 等非破坏性语句在反例集中各有一条）。
6. **发行自带启动器且回滚兼容**：发行 `verify` 通过且 `entry.launcher` 在清单内；从发行目录直接启动后 `GET /api/v1/version` 精确返回该 SHA；v1 与早期 v2 发行仍可 `verify` / `activate` / `rollback`。
7. **插件治理**：全部稳定拒绝原因码负样本被拒且原因码稳定；`plugin.compliance-audit.v1` 端到端产出产物与 SHA-256，重复执行同输入同摘要；超时/超限/非法 JSON 三类失败后进程树无残留。
8. **外部动作插件不越权**：无 `approvalId` 时零账本触碰、零外部调用；有审批才进 `reserve` + 真实回执 `settle`；`unknown` 只 `reconcile` 不重发；`settle` 失败不重跑并在回执里记 `unsettled`。
9. **优化器不连坐且零放宽**：单轨 STOP 后其余三轨仍可被轮转选中；七类越权提案（TCB / 门禁放宽 / 阈值越界 / 非法档位 / 跨层 / 缺证据 / 结构非法）100% 被拒；阈值放宽方向强制人工审批。
10. **自举实证与不可变上线**：至少 2 个 Wave 1 工单由 AAP 自身闭环产出（commit SHA + 评审 JSON + 返工轮次可复核）；`docs-check`、`harness-check`（迁移 14 份）、全量回归（43 份）与隔离 `browser-test` 全绿；主发行与 UIG 独立通道双通道可打包、校验、激活、回滚，线上 `GET /api/v1/health` 与 `GET /api/v1/version` 精确返回已校验的 **v13 SHA**。


## 八、风险与未决项（如实记录）

| 项 | 现状 | 处理 |
| --- | --- | --- |
| 插件不是 OS 级文件系统沙箱 | Job Object 只管进程树与资源，不管文件读 | 4.3 明文声明；边界靠零凭据 + 只读协议 + 平台侧校验。真正的 OS 级隔离留 M5+（容器或独立用户） |
| 迁移护栏是**文本级**静态判定 | 对 `DO $$ … $$` 块、动态 SQL、函数体内的 DDL 覆盖有限 | 七类覆盖真实历史上出现过的形态；`DO` 块内出现 `EXECUTE` 含 DDL 关键字时按「无法证明安全」拒绝，宁可人工放行 |
| 公平轮转的偏差界依赖项目分桶 | 实际实现未引入 `project_id`，只在任务内按在途数排序 | DoD 第 3 条已按真实实现改写；项目间公平留待引入 `project_id` 快照列 |
| `review.ts` 与共享上下文共用 `92614009` 键域 | 键值别名，非独立域 | 2.3 登记为「顺手核对项」；修复需 TCB 改动，排在 M4 之后的独立工单 |
| `VERIFY_CHECKS` 不含 `test` | 编码工作流不可能自己跑数据库回归 | 5.6 与 DoD 第 10 条把全量回归放在监督进程的合流后门禁，回执如实区分「工作流跑过」与「监督进程跑过」 |
| 四路 Wave 1 超过 3 个子代理上限 | 会话并发上限 3 | 按「3 路并行 + 1 路轮转」执行，不压缩工单边界（与 M3 同型） |
| 公平性只按「任务内负载」不按项目 | `claimFairStep` 未引入 `project_id` 列与分桶 | 项目间公平留到引入 `project_id` 快照列时再做；当前 DoD 第 3 条已按真实实现改写 |
| `abandoned` 计数与 `worker.drain_timeout` 事件 | **已落地**：排水超期计入 `abandoned`，写 `worker.drain_timeout` 与 `worker.step_abandoned` 事件 | 强制停止同样计入 `abandoned`，绝不写伪造回执 |
| 优化器无独立策略表与审计表 | 纯函数 + 既有 `rsi_experiments` / `rsi_epoch_budgets` 只读投影 | 多轨裁决与零放宽审计已可证伪；持久化策略与审计表留待 M5（迁移只能人工追加） |
| 发行清单仍是 v2 | 单文件 `scripts/windows.pyw` + `entry.launcher` + `plugins` 可变根 | 已满足「发行自带启动器」目标；`entry.scripts` 整目录与清单 v3 未落地，也不必落地 |

## 九、实际落地对照（v13 Wave 1–1.5–2–3 收口后核对）

本节是 M4 收口时点的逐项核对结果，供后续波次对照。凡与上文设计稿冲突，一律以本节与源码为准。

| 设计稿 | 实际落地 | 证据 |
| --- | --- | --- |
| 迁移 `014` + `015` + `016` 三份 | **只有 `014_worker_registry_and_fairness.sql`**；无 `015` / `016`，无 `NON_TRANSACTIONAL` | [014_worker_registry_and_fairness.sql](../migrations/014_worker_registry_and_fairness.sql) · [migrate.ts](../src/postgres/migrate.ts) |
| 表 `worker_registry` / `step_claims` + `tasks` 两个可空列 | 表 `worker_heartbeats` / `worker_step_leases`；`tasks` 表**未改** | 同上 |
| `fencing_epoch` 围栏与 `lost` 状态 | 状态只有 `active` / `draining` / `stopped`；围栏靠 `finish` 的 `attempt` 相等判断 + `step.late_receipt` | [workers.ts](../src/postgres/workers.ts) · [tasks.ts](../src/postgres/tasks.ts) |
| `PgWorkers`（`register`/`heartbeat`/`drain`/`reap`/`list`/`get`/`releaseClaimsOf`） | `PgWorkerRegistry`：`register` / `registerOrHeartbeat` / `heartbeat` / `requestDrain` / `resumeWorker` / `markStopped` / `listWorkers` / `getWorker` / `reapDeadWorkerLeases` / `claimFairStep` / `releaseStep` | 同上 |
| 公平轮转按 `project_id` 分桶 | 按「同任务在途运行步骤数 → `created_at` → `position`」确定性排序，不分桶 | `claimFairStep` 的 SQL |
| `PgTasks.claim` 接受 `{ workerId, capabilities, concurrency }` | **未改签名**；公平领取是独立方法 `claimFairStep`，`claim` 逐字节保持 v12 | [tasks.ts](../src/postgres/tasks.ts) |
| `scripts/aap-release.mjs` v3 + `entry.scripts` 受控子集 | 清单仍为 **v2**；`SOURCES` 追加单文件 `scripts/windows.pyw` + `entry.launcher`；`MANAGED_ROOTS_V2` 追加 `plugins` 与 `scripts`（目录内只允许启动器） | [aap-release.mjs](../scripts/aap-release.mjs) |
| `check-migration-safety.mjs` 七类文本判定 | 七类 + PL/pgSQL 块体递归扫描 + `dynamic-execute-forbidden` + `drop-guard-object`；历史双锁只登记 `002` / `012` | [check-migration-safety.mjs](../scripts/check-migration-safety.mjs) · [migration-safety.test.ts](../tests/migration-safety.test.ts) |
| `PluginRegistry.load/invoke` + `parsePluginManifest` | `loadDomainPlugins` / `buildPluginWorkflows` / `runPluginEntry` / `validatePluginPayload` / `createLedgerDomainPluginActionGuard` / `pluginEntryTcbProtected` | [registry.ts](../src/plugins/registry.ts) |
| 清单 `id` / `runtime` / `capabilities` / `files[]` | flat 清单：`pluginId` / `workflow` / `kind` / `entry` / `entrySha256` / `inputFields[]` 等 | [compliance-audit/plugin.json](../plugins/compliance-audit/plugin.json) |
| 插件 I/O 走 stdin/stdout | I/O 落隔离目录的 `--input` / `--output` 文件；执行已核验字节的 `0o444` 只读副本（消除 TOCTOU） | `runPluginEntry` |
| `business.compliance-audit.v1` + 能力 `.evaluate` | 工作流 `plugin.compliance-audit.v1`，能力 `.prepare` / `.execute` / `.verify` | [registry.ts](../src/plugins/registry.ts) |
| 外部动作守卫经 `createGuardedExternalExecutor` | `authorize` 只做审批 + `PgLedger.reserve`（绝不 dispatch）；`settle` 按真实回执收敛，失败不重跑 | `createLedgerDomainPluginActionGuard` |
| `optimizer_track_policies` / `_audit` / `_control` 三表 + `OptimizerPolicy` 类 | 纯函数 `readMultiTrackSnapshot` / `planNextTrackAllocation` / `auditOptimizerProposal`，**不写新表** | [optimizer-policy.ts](../src/rsi/optimizer-policy.ts) |
| 优化器拒绝码 `proposal_*` 六类 | `tcb_immutable_violation` / `gate_relaxation_forbidden` / `stop_threshold_out_of_bounds` / `invalid_effort_tier` / `out_of_scope_path` / `missing_evidence_digest` / `invalid_proposal` 七类 | `OPTIMIZER_REJECTION_PRIORITY` |
| HTTP 七个端点（含 `:id` 与 `/optimizer/*`） | **六条**：`GET /workers`、`POST /workers/:id/drain`、`POST /workers/reap`、`GET /plugins`、`GET /rsi/optimizer/tracks`、`POST /rsi/optimizer/audit-proposal` | [http.ts](../src/server/http.ts) |
| `/health` 追加 `014` / `015` 前置 | 未追加（仅沿用 `002` 与装配自动放行时的 `013`） | 同上 |
| SDK `getWorker` / `getPlugin` / `listPlugins` / `listOptimizerTracks` / `listOptimizerAudit` | `listWorkers` / `drainWorker` / `reapDeadWorkers` / `listDomainPlugins` / `getOptimizerTracks` / `auditOptimizerProposal` | [SDK](../packages/sdk/src/index.ts) · [类型](../packages/sdk/src/types.ts) |
| UIG `cluster-view.tsx` + `plugin-registry-view.tsx` | 单文件 [platform-runtime-panel.tsx](../apps/uig/src/platform-runtime-panel.tsx)，默认折叠、折叠态零请求、三块独立三态 fail-closed | [browser.e2e.ts](../tests/browser.e2e.ts) |
| 测试文件名 `worker-registry` / `worker-failover` / `plugin-registry` / `business-compliance` / `optimizer-policy` / `m4-cluster-api` | 实为 [worker-pool](../tests/worker-pool.test.ts) / [multiprocess-worker-stress](../tests/multiprocess-worker-stress.test.ts) / [migration-safety](../tests/migration-safety.test.ts) / [domain-plugins](../tests/domain-plugins.test.ts) / [rsi-optimizer-policy](../tests/rsi-optimizer-policy.test.ts) / [m4-api-sdk](../tests/m4-api-sdk.test.ts) 六份 | [package.json](../package.json) 的 `test` 清单（43 份） |
| TCB 追加 `workers.ts` / `registry.ts` / `optimizer-policy.ts` | 已追加，另外还追加了 `'plugins/'` 目录前缀与 `scripts/check-migration-safety.mjs` | [policy.ts](../src/rsi/policy.ts) |
| `plugins/` 入 TCB 会误伤合法插件入口 | Wave 3B 用 `pluginEntryTcbProtected` 做「是否越出本插件目录」判定，物理围栏仍是 `realpath`；测试双向证明（见 4.7） | [registry.ts](../src/plugins/registry.ts) · [domain-plugins.test.ts](../tests/domain-plugins.test.ts) |

### 9.1 v13 发布前门禁实测（本收口波次）

本节的数字在干净 `main` 上实测，逐项命令与结果见发布回执；文档与证据文件（`docs/history/releases.md`、`docs/evidence/`）留待上线后回执提交，本页不预填。

