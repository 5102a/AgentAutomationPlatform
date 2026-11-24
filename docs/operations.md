# 操作手册

[知识库入口](README.md) · [当前架构](architecture.md) · [Agent 工作方法](agent-workflow.md) · [M3（v12）详细设计](m3-plan.md)

## 在新的本机环境启动

1. 按 [package.json](../package.json) 安装 Node.js 26.13.1–26.x 和 pnpm 11.22.0。准备 Python 3.9 及以上和本机 PostgreSQL 18。准备 FFmpeg、FFprobe 和已经确认的 ACP 母片后可启用短片工作流。
2. 根据 [.env.example](../.env.example) 创建本机 `.env`。数据库只在回环地址监听；默认工作台地址为 `http://127.0.0.1:8786`。仅运行非 ACP 任务时省略 `AAP_ACP_RUN_ROOT`。需要 Herdr 或 T3 时再配置对应本机入口。模型、凭据和真实媒体由各自环境提供。
3. 用 `pnpm install --frozen-lockfile --ignore-scripts` 安装依赖。Linux 和 macOS 使用 `pnpm build` 构建。Windows 可用 `pythonw.exe scripts/windows.pyw build`，已有构建和配置时也可双击 [启动器](../scripts/windows.pyw)。

```text
pnpm aap service check-config --json
pnpm aap service start
pnpm aap service stop
```

Windows 后台执行须沿完整进程链保持隐藏。Agent 调用 `pythonw.exe` 时传绝对路径和独立参数，Node 子进程使用 `windowsHide: true`，由 Python 使用 `CREATE_NO_WINDOW` 启动控制台程序。保持标准 `PATHEXT`、`ComSpec` 和 System32 的 PATH。启动器只管理本项目子进程，外部 PostgreSQL 由环境自行维护。状态日志见 `.local/launcher.log`、`.local/api.log`、`.local/worker.log` 和 `.local/rsi.log`。

### 平台配置与启停回执

可在可写宿主根放置 `aap.service.json`。默认从仓库或发行路径解析宿主根，也可通过绝对路径 `AAP_LAUNCHER_ROOT` 指定。启动器读取 `defaults`，再用当前 `windows`、`linux` 或 `macos` 段覆盖。两个段都可省略，工具路径可写绝对路径或相对宿主根的路径。

```json
{
  "defaults": { "startTimeoutMs": 60000 },
  "windows": { "postgresMode": "auto" },
  "linux": { "postgresMode": "external" },
  "macos": { "postgresMode": "external" }
}
```

| 配置项 | 用途 |
| --- | --- |
| `nodePath` | 指定 Node 可执行文件。Windows 默认优先查找宿主的便携 Node，CLI 启动可回用当前 Node，最后查找 PATH。 |
| `postgresMode` | `external` 连接已有实例，`portable` 使用指定的便携实例，`auto` 在便携工具和已初始化数据目录齐备时使用便携实例。Windows 默认 `auto`，Linux 和 macOS 默认 `external`。 |
| `pgBinDir` / `pgDataDir` | 便携 PostgreSQL 的工具和数据目录，默认是宿主根下的 `.local/pgsql/bin` 和 `.local/postgres`。工具目录可用 `AAP_PG_BIN` 覆盖。 |
| `startTimeoutMs` / `stopTimeoutMs` | 宿主启动和停止预算。默认启动 60 秒，默认停止预算为 Worker 排水期限加 15 秒。可用 `AAP_SERVICE_START_TIMEOUT_MS` / `AAP_SERVICE_STOP_TIMEOUT_MS` 覆盖。`--wait-ms` 限制 CLI 等待回执的时间。 |

CLI 可用 `AAP_SERVICE_PYTHON` 选绝对解释器路径。Windows 兼容 `AAP_RSI_PYTHONW` 并使用 `pythonw.exe`，Linux 和 macOS 默认用 `python3`。连接串、端口和 Worker 设置仍由 `.env` 与支持覆盖的环境变量提供。启动器为预检、迁移、服务和探活使用同一份有效设置。

`start` 默认等到本次实例的 API 健康且计划内 Worker 已注册。默认 `stop` 等待排水、进程退出和实例锁释放，超时或强制退出返回可区分的结果。`--no-wait` 等待对应请求获确认。Windows 的 `pythonw.exe scripts/windows.pyw stop` 保留提交请求后立即返回的行为。发生残留时可用 `.local/service/current.json` 找到该实例的状态与日志，先核对进程归属和实际退出状态。

三平台真实启停回归使用 `pnpm run test:service-lifecycle`。构建后，将 `AAP_SERVICE_TEST_PG_BIN` 指向该系统本机 PostgreSQL 工具目录。Windows 另提供 `AAP_RSI_PYTHONW` 的绝对路径，并在交互桌面验证从资源管理器双击时的全链无窗口行为。

**就绪门槛与 `GET /api/v1/health`**：健康检查按 `CreateApiOptions` **实际装配的能力**求所需迁移集合（`tasks` 002、`autoPolicy` 013、`workers` 014、`devTracks` 015，见 [http.ts](../src/server/http.ts) 的 `REQUIRED_MIGRATIONS_BY_CAPABILITY`），一次查询 `SELECT version FROM schema_migrations WHERE version = ANY($1::int[])` 核对，缺任一所需版本即返回 500，并在 `message` 里逐条列出缺哪个号（例如 `缺少迁移 014、015`）。新增一个依赖新迁移的仓储时只在表里登记一行，门槛自动跟随。健康时响应体仍是 `{ ok: true, release }` 两个字段，逐字不变。

**单步执行超时**：媒体步骤的默认超时是 `DEFAULT_STEP_TIMEOUT_MS`（175 秒），可用环境变量 `AAP_STEP_TIMEOUT_MS` 覆盖；非正数、小数或超安全整数一律回落默认值，不会让整条执行链在派单后才失败。

## 用工作台或 SDK 执行普通任务

工作台支持派单、查 Trace、预览交付物和验收。工作区的「新建通用目标任务」使用工作流发现，并提交独立的目标、验收条件与约束。线上能力看发行状态。

程序先发现工作流，再按其输入 Schema 处理参数。下面是隔离测试或有授权的本地任务示例：

```ts
import { randomUUID } from 'node:crypto';
import { createClient } from '@aap/sdk';

const aap = createClient({ baseUrl: 'http://127.0.0.1:8786' });
const workflows = await aap.listWorkflows();
const workflow = workflows.find(item => item.id === 'local.jsonl-summary.v1');
if (!workflow) throw new Error('当前环境未启用 JSONL 工作流');

const requestId = randomUUID();
const { id } = await aap.createTask({
  workflow: workflow.id,
  title: '检查交接记录',
  input: { lines: ['{"team":"A"}', '{"team":"B"}'] },
}, requestId);
const task = await aap.getTask(id);
const stream = aap.eventsUrl(id, task.cursor);
```

重试保留原请求幂等键。查询任务用 `GET /api/v1/tasks/:id`，事件使用 `GET /api/v1/tasks/:id/events?after=<cursor>`。支持用 `Last-Event-ID` 断线续读。提交交付决定前绑定当前版本和对应产物 SHA。已上线的版本、路线图、候选分别看 `GET /api/v1/version`、`GET /api/v1/aap/roadmap`、`GET /api/v1/aap/improvements`。

M1（v10）新增的协同与治理端点同样走 `@aap/sdk` 与本机 API：任务树看 `GET /api/v1/tasks/:id/tree`，受权共享上下文读写走 `GET /api/v1/tasks/:id/contexts` 与 `POST /api/v1/contexts`，人工审批与决策提交走 `GET /api/v1/approvals` 与 `POST /api/v1/approvals/:id/decision`，UIG「待我决定」聚合收件箱统一读取 `GET /api/v1/inbox`（同时汇总待审批请求与待终验任务）。

M3（v12）再补三类入口：只读的全链路 Trace 钻取 `GET /api/v1/tasks/:id/trace-tree`；分级自动放行策略面 `GET /api/v1/auto-policies`、`PUT /api/v1/auto-policies/:workflow`、`POST /api/v1/auto-policies/freeze` / `unfreeze`、审计 `GET /api/v1/auto-policies/audit` 与任务级判定 `POST /api/v1/tasks/:id/auto-release`；以及开启 `AAP_CODE_WORKFLOW_ENABLED=1` 后出现在工作流发现里的 `agent.code-worktree.v1` / `agent.code-review.v1`。开关、熔断与排障步骤见下文「M3 受控编码、Trace 钻取与自动放行运维」。

M4（v13）再补三类只读观测与两个写入口：Worker 池 `GET /api/v1/workers`、领域插件目录 `GET /api/v1/plugins`、多轨优化器 `GET /api/v1/rsi/optimizer/tracks` 与提案审计 `POST /api/v1/rsi/optimizer/audit-proposal`；写入口为 `POST /api/v1/workers/:id/drain`（优雅排水）与 `POST /api/v1/workers/reap`（回收僵尸租约）。未装配对应仓储时整组返回 503。步骤与排障见下文「M4 多 Worker 池、零停机迁移门禁与领域插件运维」。

M5（v14）再补多版本并行开发与集成合流：开发版本 `GET /api/v1/dev-tracks`、`POST /api/v1/dev-tracks`，隔离预览 `POST /api/v1/dev-tracks/:id/preview/start` 与 `/preview/stop`，集成批次 `GET /api/v1/integrations`、`POST /api/v1/integrations`（同步执行、含全量回归）。开关、多版本预览与集成合流步骤见下文「M5 高并发、多版本并行开发与集成合流运维」。


## 运行和恢复 RSI

- 开启 `AAP_RSI_ENABLED=1` 时使用已登记的 Trace 规则。设置 `AAP_RSI_CONTINUOUS=0` 可暂停持续迭代。T3 配置见 [.env.example](../.env.example)。配置值应使用经核验的实际本机路径及 provider。
- 工作区版本支持 `AAP_RSI_GOAL_FILE`，文件提供目标、可选约束和选题 ID 优先级。工单保存派单时的目标与可信评测检查项。
- 对在途任务先看工单、T3 会话或运行 ID 与数据库账本。已进入 `dispatching` 或结果未知时先查原请求。确认同一执行回执后恢复，不补发一条新的请求来替换未知结果。
- `approved` 对应独立验收通过。部署从已验收的候选另行走发行流程。

### 盲测基准与统计门禁运维

v7 将盲测评测与统计学晋级门禁拆分为四个服务端模块：[基准类型](../src/rsi/bench-types.ts)、[盲测沙箱](../src/rsi/bench-sandbox.ts)、[盲测调度](../src/rsi/bench-runner.ts)与[统计门禁](../src/rsi/stats-gate.ts)，对应回归测试为[盲测沙箱测试](../tests/rsi-bench.test.ts)与[统计门禁测试](../tests/rsi-stats-gate.test.ts)（均已登记在 `package.json` 的 `test` 清单末尾）。

- **仓库外四层题库与完整性校验**：盲测题库放在仓库外，按 Dev（`dev`）、LLM Frozen Anchor（`anchor`）、Epochal Holdout（`holdout`）与 External OOD（`ood`）四层管理。`manifest.json` 必须逐文件登记除清单外全部题库文件的 SHA-256；所有题目快照目录必须彻底去除 `.git`（文件与目录）以防泄漏未来修复历史，断言脚本与参考解不得位于快照目录内。每次运行套件前 `verifyBenchManifest` 会重新校验清单与摘要；依赖升级或定期巡检时运行 `runBaselineHealthProbe`，核对 AAP 仓内 `pnpm-lock.yaml`（LF 归一化）的 `lockSha256` 漂移，并验证带参考解的题目满足「未打补丁不通过、打参考解后通过」。
- **隔离挂载、宿主机独占回执与并发上限**：`prepareTaskSandbox` 仅向 `aap-internal` + `repo-aap` 题目挂载 `harness/repo-aap` 与 `.agents/skills`，`external-ood` 题目只挂载 `harness/general`。每题使用独立一次性[本地 LLM Proxy](../src/rsi/llm-proxy.ts)，Task-Agent 结束后立刻 `close()` 冻结权威遥测；随后 `evaluateTaskIsolated` 在独立宿主机临时目录收取断言脚本写入的独占 JSON 回执（`verdict.json`），刻意丢弃 `stdout`/`stderr` 防伪造，缺回执、格式错误、异常退出、超时或遥测无效一律 fail-closed。并发参数上限为 `pgConcurrency ≤ 16`（`MAX_PG_CONCURRENCY`，伴随便携 PG `max_connections` 默认提到 `200`）、`nonPgConcurrency ≤ 90`（`MAX_NON_PG_CONCURRENCY`，匹配上游 90 并发池，常规建议 50..72 路留余量）；**默认仍从 1 起步**，上限放开不等于默认放开。中断恢复时通过 `BenchRunStore` 复用 `completed` 题目断点续跑，收到停机信号后停止派发新题并在 `abortGraceMs`（默认 5000ms）内收尾。
- **统计门禁与无偏基线更新**：Dev 入闸要求 0 回归且净修好 ≥ 1 题或有效成本降幅 ≥ 15%；晋级门禁按 `taskId` 聚类聚合后执行确定性配对 Bootstrap 与 Ladder 自适应阈值，按三维成本执行离散 `1.0x/1.5x` 保守 Compute-Matching（`within_1x` 需质量显著增益或非劣下成本降 ≥ 15% 且 P50 墙钟不劣化；`between_1x_1_5x` 须显著击败 `1.5x` 基线；超过 `1.5x` 直接拒收）与相对 `Baseline_0` 的 `2.0x` 绝对包络（防跨代 Compute Creep），并同步校验 Anchor 稳定（$N \ge 10$）与 External OOD 非劣（$N \ge 16$）。候选晋级后必须用 `extractUnbiasedBaseline` 仅提取独立 `runIndex` 2..4 更新基线缓存，避免 $k=1$ 早停偏置；`computeManifestCalibration` 仅作事后诊断不拦截。详细契约见[工程 Harness v7 章节](harness.md#八v7-盲测沙箱与统计门禁)。

### 元进化闭环与反作弊运维

v8 新增四个服务端模块以收口 Track B 元进化闭环：[根因归纳器](../src/rsi/digester.ts)、[插件沙箱](../src/rsi/plugin-sandbox.ts)、[反作弊门禁](../src/rsi/anti-hack.ts)与[元进化编排器](../src/rsi/meta-loop.ts)，对应回归与跨模块验收测试为[反作弊与插件测试](../tests/rsi-antihack-plugin.test.ts)、[元进化编排测试](../tests/rsi-meta-loop.test.ts)与[v8 金丝雀测试](../tests/rsi-v8-canary.test.ts)（均已登记在 `package.json` 的 `test` 清单末尾）。

- **Dev 只读归纳与单向信息流**：生成候选前通过 `digestDevArchive` 归纳 Dev 分舱脱敏 Trace（默认 4000 字符上限），它只读 `dev` 分区，严禁任何环节向 Proposer 或 Digester 暴露 `_restricted/heldout` 与 `_restricted/ood` 明细；盲测结果落盘后仅通过低比特聚合摘要 `summaries/<partition>/` 对外报告。
- **P1 插件隔离运维**：候选中间件插件只允许声明式 JSON 白名单配置（`evaluateDeclarativePlugin`）或位于 `harness/general/plugins/`、`harness/repo-aap/plugins/` 下的无凭据隔离 stdio 子进程（`runIsolatedPluginSubprocess`）。严禁宿主机 `import()` 候选插件；子进程剥离 `AAP_*`、`PG*`、`DATABASE_URL`、`OPENAI_API_KEY`、`ANTHROPIC_API_KEY`、`T3CODE_HOME` 等全部凭据，并受 64KB 输出上限、5s 超时强杀与 `windowsHide: true` 约束。
- **反作弊审计与 Mode A/B 终审纪律**：Tier 0 必跑 `auditCandidateDiff` 拦截 TCB/作用域越界、伪造 `RSI_RESULT` stdout、硬编码题号/评测路径/敏感环境读取与超过 400 行的补丁（零 Epoch 消耗）。进入 Tier 2 终审后，Mode A 严禁调用同源 Critic 自动放行，候选停在 `awaiting_human_signoff` 等待人工终审且不提前补跑 `k=4`；仅在 Mode B 异构策略下调度物理盲审 Critic（仅见 `diffText` 与 `changedFiles`，不见预注册 `manifest` 与分数），通过后才补跑独立 `k=4` 并按 `k=2,3,4` 刷新无偏基线缓存。
- **STOP 熔断、Epoch 预算与换代锚定**：Mode A 连续失败达到策略阈值即触发 STOP 熔断（`stopped_by_breaker`），必须人工介入审计后方可恢复；默认单分支 `M=1`，仅连续 2 轮无进展后解锁 `M=2` 串行分支。当 `epoch_budget_exhausted` 发生（纪元封存或额度耗尽）时，严禁强行解锁旧纪元，应发布新代仓库外题库并通过 `runEpochRolloverAnchor` 对 `Incumbent` 与 `Baseline_0` 做跨代配对锚定对照，确认 `verifiedNetGeneralization` 后再登记新纪元。详细契约见[工程 Harness v8 章节](harness.md#九v8-闭环编排与反作弊安全)。

### v10 中态协同与外部受理运维

M1（v10）新增外置共享上下文、一等公民人工审批、外部副作用四步状态机、业务侧受控 LLM 工作流与树状主 Agent 编排，对应回归测试（[上下文与审批测试](../tests/context-approvals.test.ts)、[外部副作用测试](../tests/external-action.test.ts)、[LLM 工作流测试](../tests/llm-workflow.test.ts)、[树状编排测试](../tests/orchestration.test.ts)）均已登记在 [package.json](../package.json) 的 `test` 清单末尾。

- **共享上下文与审批迁移**：启动前执行 `migrate` 自动应用只追加迁移 [010_shared_context_and_approvals.sql](../migrations/010_shared_context_and_approvals.sql)（新增 `shared_contexts` 与 `approval_requests`）。[context.ts](../src/postgres/context.ts) 阻断未授权跨单读与私有草稿字段（`_private`、`scratchpad`、`privateDraft: true`）；[approvals.ts](../src/postgres/approvals.ts) 保证终态不可篡改，审批未通过时严禁人工绕过数据库放行。
- **树状编排与审批暂停续跑**：[lead.ts](../src/orchestration/lead.ts) 提供 `agent.lead-orchestrate.v1`（`decompose → delegate → verify`）。当任务启用 `requireApproval` 时，委派步骤登记 `direction` 审批后立即释放 Worker 租约，不在执行器内阻塞占用连接；操作者在 UIG「待我决定」聚合收件箱（`GET /api/v1/inbox`）或通过 `POST /api/v1/approvals/:id/decision` 批准后，由 `advanceLeadApprovalStep` / 重规划推进版本续跑委派与独立验收，并可在任务树视图（`GET /api/v1/tasks/:id/tree`）核对子任务与跨任务依赖。
- **外部副作用受理与只读对账**：[external-action.ts](../src/execution/external-action.ts) 要求先经 `ApprovalGate` 校验，再通过 `PgLedger` 四步状态机执行；一旦超时或返回未知状态（`unknown`），严禁重发第二次外部写请求，只允许调用只读 `reconcile` 查证回执后结算或释放。内置 ACP 权威动作适配器默认以零网络 `dry-run` 沙箱运行，不影响 `src/mv/` 的只读边界。
- **业务侧 LLM 试点开关与脱敏回流**：[llm-workflow.ts](../src/local/llm-workflow.ts) 实现 `local.llm-brief.v1`，[llm-tournament-workflow.ts](../src/local/llm-tournament-workflow.ts) 实现 `local.llm-tournament.v1`（多选一/二/三高并发锦标赛）。Worker 仅在显式配置 `AAP_LLM_BRIEF_ENABLED=1` 或 `AAP_LLM_TOURNAMENT_ENABLED=1`（可选 `AAP_LLM_TOURNAMENT_MODEL` / `AAP_LLM_BRIEF_MODEL`、`AAP_LLM_ARCHIVE_ROOT`）时注册对应能力。执行强制经本机回环 [本地 LLM Proxy](../src/rsi/llm-proxy.ts) 转发，缺失权威 `usage` 或触发预算熔断一律 fail-closed；脱敏 Trace 仅回流至 Dev Archive `dev/` 分舱，严禁触碰 `_restricted/`。并发档位配置持久化在 `artifactDir` 同级的 `concurrency-profile.json`，经 `GET/PUT /api/v1/concurrency-profile` 与 `POST /api/v1/concurrency-profile/resolve`（或 Worker 视图内的 [并发档位配置面板](../apps/uig/src/components/concurrency/concurrency-profile-panel.tsx)）读写。详细契约见[工程 Harness v10 章节](harness.md#十v10-中态骨架与协同能力)。

### v11 编排重跑、UIG 独立发版与纪元轮换运维

M2（v11）在既有单发行通道之外新增 UIG 独立发行、编排只读/重跑端点与 `epoch-002` 纪元轮换运维，对应回归测试（[编排 v11 测试](../tests/orchestration-v11.test.ts)、[UIG 独立发行测试](../tests/release-uig-track.test.ts)）已登记在 [package.json](../package.json) 的 `test` 清单末尾。

- **编排只读与重跑端点**：`GET /api/v1/tasks/:id/rerun-plan?fromVersion=<n>` 只读返回受影响下游的确定性计划（`taskId`、`version`、`bindsVersion`、`depth`）；`POST /api/v1/tasks/:id/rerun` 以 `{ "fromVersion": <n> }` 触发精准重跑，返回 `planned` / `rerun` / `skipped` 三段；`GET /api/v1/tasks/:id/routing?projectId=<id>` 回读任务写入共享上下文的 `routing_decision`（`profile`、`rule`、`decisionDigest`、`rootTaskId` 等）。SDK 对应 `getRerunPlan`、`triggerRerun`、`getRoutingDecision`。重跑只重建真正绑定旧版本的下游，未绑定、已交付且未声明依赖的下游不动；中段节点被跳过时更深下游显式标 `upstream-skipped`，不产生幽灵版本（[rerun.ts](../src/postgres/rerun.ts)）。
- **UIG 独立发版与双通道回滚**：[发行脚本](../scripts/aap-release.mjs)的 UIG 子命令从已构建的 `dist/uig` 打包独立不可变发行，产物落在 `.local/releases/uig/<bundleSha256>/`（含 `uig-release.json` 与逐文件 SHA-256），活动指针为 `.local/releases/uig-active.json`。它与主发行 `active.json` 完全分离：回滚 UIG 不改动后端主发行，回滚主发行也不影响已激活的独立 UIG；指针缺失或校验失败时，启动器回退主发行内置 `dist/uig`；同摘要目录永不覆盖，事件追加到 `.local/releases/uig-history.jsonl`。命令见下方清单，切换指针后需重启服务生效。
- **`epoch-002` 纪元轮换校验**：新代题库登记、`Incumbent` 与 `Baseline_0` 的配对锚定对照写入 `rsi_epoch_budgets.anchor_comparison` 后，核对三件事：`manifest_sha256` 与仓库外 `manifest.json` 的规范化摘要一致；旧纪元保持原有 `used_evals`（`epoch-001` 为 `2/20`）且未封存，新纪元 `used_evals` 从 `0/20` 起计；`anchor_comparison` 的 `pairedTaskCount`、`pairingComplete`、`telemetryAllValid` 与 `verifiedNetGeneralization` 自洽。配对观测的来源必须如实标注：确定性参考解对照（`deterministic-reference-solution-control`）只度量题库判别力与配对可复现性，不得当成两个提交上 Task-Agent 的实跑结论。

```text
pythonw.exe scripts/windows.pyw release uig-pack --sha <完整提交SHA>
pythonw.exe scripts/windows.pyw release uig-verify --bundle <64位bundleSha256>
pythonw.exe scripts/windows.pyw release uig-activate --bundle <64位bundleSha256>
pythonw.exe scripts/windows.pyw release uig-status
pythonw.exe scripts/windows.pyw release uig-rollback
```

`uig-verify` 省略 `--bundle` 时校验当前活动指针指向的发行；`uig-rollback` 只回切指针到前一已验证的独立 UIG 发行，不动主发行指针。

### M3 受控编码、Trace 钻取与自动放行运维

M3（v12）新增受控编码/评审工作流、分级自动放行、只读 Trace 钻取与业务子轨。对应回归测试（[编码与评审批次测试](../tests/code-workflow.test.ts)、[自动放行策略测试](../tests/auto-policy.test.ts)、[Trace 钻取测试](../tests/trace-tree.test.ts)、[业务子轨测试](../tests/rsi-business-track.test.ts)、[自举闭环测试](../tests/self-hosting.test.ts)、[API/SDK 测试](../tests/m3-api-sdk.test.ts)、[并发与恢复压测](../tests/midstate-stress.test.ts)）均已登记在 [package.json](../package.json) 的 `test` 清单末尾（现共 37 份）。

**受控编码与评审的环境变量**（[服务装配](../src/server/main.ts) 与[编码与评审模块](../src/orchestration/code-workflow.ts) 逐项）：

| 变量 | 作用 | 缺省 |
| --- | --- | --- |
| `AAP_CODE_WORKFLOW_ENABLED` | **总开关**。只有取值为 `1` 时 API 才在 `/api/v1/workflows` 暴露 `agent.code-worktree.v1` / `agent.code-review.v1`，Worker 才挂载对应能力 | 关闭 |
| `AAP_CODE_REPO_ROOT` | 隔离工作树与交付回执的 git 基线仓库根（绝对或相对路径，内部 `resolve`） | `resolve('.')` |
| `AAP_CODE_EXECUTE_TIMEOUT_MS` | 单次编码会话超时 | `30 * 60_000` |
| `AAP_CODE_REVIEW_TIMEOUT_MS` | 单次评审会话超时 | `30 * 60_000` |
| `AAP_CODE_HARNESS_BIN` | 覆盖 harness 可执行文件绝对路径（PATH 里的 `.cmd` 包装器无法解析时使用）；`src/orchestration/code-workflow.ts` 与生产评审执行器都优先读它 | 由 PATH 解析 |
| `AAP_CODE_CLAUDE_BIN` | `claude` 可执行文件绝对路径的兼容旧名；未设 `AAP_CODE_HARNESS_BIN` 时生效，两者都设时 `AAP_CODE_HARNESS_BIN` 优先 | 由 PATH 解析 |
| `AAP_RSI_T3_EXE` / `AAP_RSI_T3_CLI` / `AAP_RSI_T3_PROVIDER` | T3 适配器三件套；开启总开关后**任一缺失即启动期报错** | 无 |
| `AAP_CODE_LAUNCHER` | `scripts/windows.pyw` 的绝对路径覆盖。发行包按 `aap-release` 的 `SOURCES`（`dist` / `packages` / `migrations` / `package.json`）**不含 `scripts/`**，从发行目录向上查找必然落空；发行部署必须显式指向宿主机上已验证的那一份，否则开启编码工作流后第一次编码即失败。非绝对路径或文件不存在一律启动期 fail-closed | 源码运行时按包根向上查找 |
| `AAP_RSI_PYTHONW` | Windows 原生启动器绝对路径 | 无 |

- 开启总开关前先确认上表后四项齐备：`createCodeExecutors` 在启动期校验，缺一直接抛错，不会等到第一个编码任务被领取才发现。
- **三条接线必须同时到位**（真实自举试跑暴露、已在 v12 收口修复）：① 生产编码执行器传给 `createT3Executor` 的环境显式注入 `ELECTRON_RUN_AS_NODE=1` 与 `T3CODE_DESKTOP_CLI_LAUNCHER=1`，否则 T3 以 GUI 身份启动、无 stdout、约 5 秒即退出，报错只有一条被截断的 pythonw 命令行；② 只读评审器复用 `code-workflow.ts` 导出的 `HEADLESS_REVIEW_FLAGS`（含 `--setting-sources ""`、`--no-session-persistence`、`--disable-slash-commands`、`--permission-prompts none`、`--permission-mode plan`），避免加载真实用户 `HOME` 的全局 hooks 导致评审挂死；③ `claude` 可执行文件解析同时兼容 `AAP_CODE_HARNESS_BIN` / `AAP_CODE_CLAUDE_BIN`，避免只设一个时另一条路径静默走 PATH。
- [.env.example](../.env.example) 目前**尚未列出** M3 新增变量，照本表手工加入本机 `.env` 即可；模板补齐属于后续代码改动，不在本次文档同步范围。
- 隔离工作树落在 `AAP_DATA_DIR` 的 `artifacts/` 同级 `.code-worktrees/`（`artifactDir` 的兄弟目录），分支名 `aap/code/<label>-<baseSha 前 12 位>`。**验收失败一律清理现场**（`cleanupOnVerifyFailure`，错在哪都不留半截目录）；验收成功时由工单里的 `cleanupOnVerify` 决定保留还是清理，`worktreeRemoved` 回执字段如实记录。需要排查失败现场时，改看失败前落在 `artifactDir` 的交付与产物文件，而不是工作树。
- 评审还会独立核对两件事：评审期间主仓不得出现脏改动（否则评审证据失效），以及 `baseSha..targetCommitSha` 之间不得存在越界改动。两者任一不满足即拒绝交付。
- 验证配方只有四种：`check`、`docs-check`、`harness-check`、`build`（**没有 `test`**）。配错会在派单校验期被拒绝。
- **注意 `verifyChecks` 缺省的语义**：该字段可选，缺省即空数组，等于**不跑任何验证配方**（只有白名单与基线约束生效）。要求「配方全绿才交付」时务必显式传它。`effort` 同理只校验非空，档位合法性在执行期由 `resolveT3Effort` 判定，越界会让该任务在执行阶段失败而不是派单阶段。

**分级自动放行运维**

- 三张表由迁移 `013` 建立：`auto_release_policies`（逐 workflow 策略）、`auto_release_control`（恒为 1 的单行全局熔断）、`auto_release_audit`（只追加审计，触发器拒绝 `UPDATE` / `DELETE` / `TRUNCATE`）。
- 策略读写：`GET /api/v1/auto-policies` 返回 `{ globalFreeze, policies }`；`PUT /api/v1/auto-policies/:workflow` 写入 `{ enabled, minConsecutivePasses, maxCostMinor, requireCleanVerification?, emergencyFreeze?, updatedBy }`。对不可逆工作流设 `enabled: true` 直接 409。
- **一键熔断**：`POST /api/v1/auto-policies/freeze`，body `{ updatedBy, reason? }`，返回 `{ globalFreeze, updatedCount }`；解除用 `POST /api/v1/auto-policies/unfreeze`，body `{ updatedBy }`。熔断对尚无策略行的工作流同样生效。熔断与策略写入共用同一个双参 advisory lock `(92614012, 1)`，因此「熔断提交后到达的判定必为 `blocked_frozen`」是可保证的。
- 任务级判定：`POST /api/v1/tasks/:id/auto-release`，仅对 `status === 'review'` 生效；沿用人工验收入口的产物 SHA 完整性门禁（文件缺失或字节变化返回 409），入口再独立复核一次不可逆红线，与仓储判定不一致时撤销 accept 并返回 409。响应字段：`taskId`、`taskVersion`、`workflow`、`allowed`、`decision`、`reason`、`consecutivePasses`、`estimatedCostMinor`、`auditId`、`status`。
- 判定顺序：硬红线 → 策略未启用 → 熔断 → 验收未通过 → 超预算 → 连续达标不足 → 放行。`consecutivePasses` 是**此前**同一 workflow 的连续 `delivered` 次数（排除本任务，最多回溯 200 条终态），不含本次；策略 `minConsecutivePasses: 3` 表示此前已连续交付 3 次才放行本次。遇到 `rejected` / `failed` / `cancelled` 立即中断计数。
- 审计回读：`GET /api/v1/auto-policies/audit?taskId=<id>&limit=<n>`，`limit` 上限 1000。决策枚举只有 `auto_approved` / `manual_required` / `blocked_irreversible` / `blocked_frozen`。
- SDK 对应 `listAutoPolicies`、`upsertAutoPolicy`、`freezeAutoPolicies`、`unfreezeAutoPolicies`、`listAutoPolicyAudit`、`evaluateAutoRelease`。
- **没有** `AAP_AUTO_RELEASE*` 环境变量：两侧仓储（Trace 与自动放行）在 `api` 与 `worker` 模式下都无条件装配。

**全链路 Trace 钻取排查**

```text
GET /api/v1/tasks/:id/trace-tree?maxDepth=<1..16>&maxNodes=<1..200>
```

- **注意上界按层层校验**：仓储硬顶是 `maxDepth ≤ 16`、`maxNodes ≤ 200`，HTTP 边界直接复用仓储导出的 `MAX_TRACE_DEPTH = 16` / `MAX_TRACE_NODES = 200`（[http.ts](../src/server/http.ts) 的 `TRACE_MAX_DEPTH_LIMIT` / `TRACE_MAX_NODE_LIMIT` 就是这两个常量，不再另写一份数字）。`maxDepth` / `maxNodes` 超出硬顶时在 HTTP 边界即返回 **400**，不会落到仓储再被映射成 500；实际可用区间就是 1..16 / 1..200。

- 返回 `{ rootTaskId, nodes, externalReceipts, costSummary, truncated, gaps }`。每个节点带 `routing`（`profile` / `rule` / `decisionDigest` / `totalCostMinor` / `totalSteps`）、`codeArtifacts`（`commitSha` / `branch` / `reviewReadyToMerge` / `p0Count`）、`approvals`、`operationKeys` 与 `delivery.sha256`。
- **评审结论跨上下文回填**：编码节点写 `commitSha`，评审结论写在独立的 `code_review_delivery` 上下文里（由同项目内真实的 `agent.code-review.v1` 任务写入，字段为 `targetCommitSha` / `readyToMerge` / `p0Count`）。`readTraceTree` 按 `targetCommitSha === node.codeArtifacts.commitSha` 把最新一条合法结论回填到编码节点的 `reviewReadyToMerge` / `p0Count`；补查带「任务存在 + 工作流是评审 + 已通过验收 + `author_task_id = scope_id`」的身份核验，编码子任务给自己写「通过」与跨项目记录都进不来。同一提交有多条候选时取最新优先。
- **先看 `truncated` 与 `gaps`**：`truncated: true` 表示 `nodes` 只是受控子集，不能当成完整链路；`gaps[].kind` 只有八种（`depth_truncated` / `nodes_truncated` / `contexts_truncated` / `events_truncated` / `operation_keys_truncated` / `unattributed_context` / `invalid_routing_payload` / `missing_ledger_operation`）。仓储内部默认深度 8、节点 200，硬顶分别是 16 与 200。
- 任务不存在或非 UUID 返回 404；服务未装配仓储返回 503（不返回空树）。SDK 对应 `getTraceTree(id, { maxDepth?, maxNodes? })` 与 `TraceTreeSnapshotView`。
- 排查顺序建议：`rootTaskId` → `nodes[].parentTaskId` / `depth`（树形）→ `routing.decisionDigest`（与 `GET /api/v1/tasks/:id/routing` 对账）→ `codeArtifacts.commitSha` + `reviewReadyToMerge` → `externalReceipts[].status`（`reserved` / `dispatching` / `unknown` / `succeeded` / `released`）→ `delivery.sha256`（与产物文件实算比对）。

**业务子轨**

- `business` 作用域目录为 [harness/business/](../harness/business/README.md)，当前有 README、`policies/structured-brief-policy.json`（候选档，`maxBulletCount: 7` / `maxSummaryChars: 1600`）与 `checklists/structured-brief-checklist.md`；`business-epoch-001` 业务子轨候选已通过四层门禁（确定性补丁审计 + 统计门禁的锚定 / Holdout 配对 / OOD 非劣 / 成本包络）与跨家族 Mode B 盲审后落入本目录。`src/rsi/business-track.ts` 已实现策略解析、补丁审计与统计门禁复接，但**尚未接入 `src/server`**：没有 HTTP 端点，也没有专用环境变量。
- 静态守卫：`node scripts/check-harness.mjs` 的 `checkBusinessHarnessScope` 禁止 `harness/business/` 内出现 `src/`、`packages/`、`apps/uig/`、`.agents/skills/` 前缀；摘要里单独打印业务层文件数。
- 题库与预算（`.local/rsi-bench/business-epoch-001/` 与独立 `rsi_epoch_budgets` 行）须在跑真实晋级前另行布置，尚未登记。

**并发与恢复压测**

- [midstate-stress.test.ts](../tests/midstate-stress.test.ts) 覆盖四组场景：多单耦合并发 + 共享资源写序锁竞争、审批休眠释放租约 → 停机重启 → 批量恢复、上游重交级联重跑与在途保护、停机在途收敛 + 全局熔断。用例在未设 `AAP_TEST_DATABASE_URL` 时 skip，skip 不计为通过。

### M4 多 Worker 池、零停机迁移门禁与领域插件运维

M4（v13）新增多 Worker 池、零停机迁移静态门禁、开放领域插件与多轨优化器。对应回归（[worker 池测试](../tests/worker-pool.test.ts)、[多进程故障转移压测](../tests/multiprocess-worker-stress.test.ts)、[迁移安全测试](../tests/migration-safety.test.ts)、[领域插件测试](../tests/domain-plugins.test.ts)、[优化器策略测试](../tests/rsi-optimizer-policy.test.ts)、[API/SDK 测试](../tests/m4-api-sdk.test.ts)）均已登记在 [package.json](../package.json) 的 `test` 清单末尾（现共 43 份）。

**Worker 池与排水**

| 变量 | 作用 | 缺省 |
| --- | --- | --- |
| `AAP_WORKER_ID` | 本进程的 Worker 标识；不设时用「主机-进程号-随机后缀」 | 自动生成 |
| `AAP_WORKER_CONCURRENCY` | 单进程并发领取上限（1–64） | `1` |
| `AAP_WORKER_HEARTBEAT_MS` | 心跳周期，必须显著小于僵尸判定阈值 | `5000` |
| `AAP_WORKER_DRAIN_DEADLINE_MS` | 排水截止；到点仍有在途步骤则如实放弃（计入 `abandoned` 并写 `worker.drain_timeout`） | `600000`（上限 3600000） |
| `AAP_PLUGINS_DIR` | 领域插件根目录；目录不存在 = 本次部署不带插件（不是启动失败） | `resolve('plugins')` |

- **查看 Worker 池**：`GET /api/v1/workers?staleAfterMs=<5000..3600000>`，返回 `{ workers[], summary, staleAfterMs }`；`summary.alive` 与每条 `workers[].alive` 由服务端按同一阈值现算，`cache-control: no-store`。列表同时包含 `status`（`active` / `draining` / `stopped`）、`inflight`、`lastHeartbeatAt`。
- **优雅排水**：`POST /api/v1/workers/:id/drain`，body 为空。Worker 不再领新单但继续心跳；在途步骤跑完后进程 `markStopped` 并以 0 退出。`draining` 是**粘性**的：普通心跳不会把它改回 `active`。未注册的 `id` 返回 404。
- **回收僵尸租约**：`POST /api/v1/workers/reap`，body 可选 `{ staleAfterMs }`（默认 30000，区间 5000–3600000，与列表同区间）。它删除心跳超时 Worker 的 `worker_step_leases` 映射并把 `inflight` 归零；**不改写步骤自身**，租约过期后步骤自然可被接管。回执 `{ reapedWorkers[], releasedStepCount }` 按标识升序，可复现。
- **排障顺序**：先看 `alive` 与 `lastHeartbeatAt` → 看 `status` 是否卡在 `draining`（需要 `resumeWorker` 或换 id）→ 看 `worker_step_leases` 是否有残留映射 → 再看 `steps.lease_until` 与 `step.late_receipt` 事件确认接管是否真的发生。

**零停机迁移门禁**

```text
node scripts/check-migration-safety.mjs          # 独立 CLI，零违规才 exit 0
node scripts/check-migration-safety.mjs --root <工作树副本>
pnpm run migration-check                         # 同一条命令
```

- CLI 只接受 `--root`（没有 `--json` 开关）。需要机器可读结果时，`import` 该模块的 `checkMigrationsDirectory(root)`，返回 `{ root, directory, files, violations: [{ filename, line, column, code, message }] }`——`check-harness.mjs` 就是这么接的。

- 该门禁已并入 `pnpm run harness-check`（同一个 `checkMigrationsDirectory` 实现），因此 `harness-check` 通过即代表迁移静态门禁通过，不需要重复判定。
- 新追加迁移**不能**出现：`DROP TABLE` / `DROP COLUMN`、`RENAME`、`ALTER COLUMN … TYPE`、`SET NOT NULL`、`ADD COLUMN … NOT NULL` 无默认值、缺 `NOT VALID` 的约束、非并发索引、对历史修订表的 `UPDATE` / `DELETE` / `TRUNCATE`；`DO` / `CREATE FUNCTION` 的美元引号块体内出现上述 DDL 或动态 `EXECUTE` 同样被拒。
- 历史例外只有 `002` 与 `012`，按「文件名 + LF SHA-256 + 违例码白名单」三重锁定；**改历史迁移一个字节**既会被 `migrate.ts` 的摘要冲突拒绝，也会让历史双锁失效——不要改。
- 本版迁移只有 `015_feature_tracks_and_integration.sql`（两张新表 + 各自索引，纯 Expand）；`014_worker_registry_and_fairness.sql` 是上一版。`migrate.ts` 仍是单事务执行，没有非事务迁移路径。

**发行自带启动器与 `plugins/`**

- 发行包现在**自带** `scripts/windows.pyw`（单文件，`entry.launcher` 声明），发行目录内不再需要手工指路 `AAP_CODE_LAUNCHER`；`AAP_LAUNCHER_ROOT` 可显式指定可写宿主根，未设置时启动器按自身位置解析。
- 发行根是只读不可变目录：若出现 `.local/`，`verify` / `activate` / `rollback` 会给出「把 `.local/releases` 的父目录设为 `AAP_LAUNCHER_ROOT`」的可操作报错并拒绝继续。请在宿主根调用启动器，不要从发行目录里调用。
- 发行 `scripts/` 目录内**只允许** `windows.pyw` 一个文件；夹带打包工具或验收脚本一律按清单外条目拒绝。
- `plugins/` 随发行打包（`entry.plugins`），逐文件登记 SHA-256，且 `plugins/` 整体在 TCB 内——**只能由人工工单修改**，RSI 与 `agent.code-worktree.v1` 都不得改写。运维要加插件时，走人工工单并同步更新清单里的 `entrySha256`。

**领域插件目录**

- `GET /api/v1/plugins` 只回清单公开字段与稳定拒绝原因码，**绝不**透出插件目录绝对路径。
- `external-action` 插件在装配侧因缺守卫被记入 `rejected`（原因码 `external_action_guard_required`），不会注册成可派单工作流——这是**有意的 fail-closed**，不是配置遗漏。
- 诊断「插件没生效」：看 `GET /api/v1/plugins` 的 `rejected[]`（`reason` + `detail`），再核对 `plugin.json` 的 `entrySha256` 是否与磁盘一致（注意 LF 归一：CRLF 检出与 LF 视为同一份），以及入口是否落在 `plugins/<id>/` 之内。

**多轨优化器**

- `GET /api/v1/rsi/optimizer/tracks` 返回四轨快照与 `allocation`（`selectedTrack` / `reason` / `trackStates` / `round` / `digest`）。`reason` 只有 `round_robin_rotation` / `single_eligible_track` / `all_tracks_halted`；单轨 `haltReasons` 含 `quota_exhausted` 或 `stop_breaker` 时**只停该轨**。
- `POST /api/v1/rsi/optimizer/audit-proposal` 对提案做纯函数审计，返回 `{ approved, requiresHumanApproval, reasonCode, violations[] }`。拒绝码七类；`stopThreshold` 高于基线 3（放宽熔断）时强制 `requiresHumanApproval: true`。
- 优化器**没有**独立的策略表、审计表或环境变量：它只读既有的 `rsi_experiments` / `rsi_epoch_budgets`。

### M5 高并发、多版本并行开发与集成合流运维

M5（v14）新增高并发底座、多版本并行开发仓储、三重隔离预览引擎与集成合流硬门禁。对应回归（[开发版本与预览测试](../tests/dev-tracks-preview.test.ts)、[集成工作流测试](../tests/integration-workflow.test.ts)、[M5 API/SDK 测试](../tests/m5-api-sdk.test.ts)、[Windows 并发测试](../tests/windows-concurrency.test.ts)、[并发自举端到端](../tests/m5-concurrent-selfhosting-e2e.test.ts)）均已登记在 [package.json](../package.json) 的 `test` 清单末尾（现共 48 份）。

**高并发配置变量**

| 变量 | 作用 | 缺省 / 范围 |
| --- | --- | --- |
| `AAP_PG_MAX_CONNECTIONS` | 便携 PG 的 `max_connections`；非法值启动即报错（不静默回落） | `200`，范围 `24..1000` |
| `AAP_PG_SHARED_BUFFERS` | 便携 PG 的 `shared_buffers`；形如 `256MB` / `1GB` | `256MB`，上限 `4096MB` |
| `AAP_PG_POOL_MAX` | 覆盖服务连接池上限；显式值优先，越界 fail-closed | 按模式计算：`api=32` / `worker=max(32,min(100,并发+12))` / `rsi=8` / `migrate=2`；范围 `1..128`（下界 `1` 支持隔离预览池 `AAP_PG_POOL_MAX=2`） |
| `AAP_WORKER_COUNT` | 启动的 Worker 进程数；每个进程独立 `.local/worker-<n>.log` 与唯一 `AAP_WORKER_ID` | `1`，范围 `1..16` |
| `AAP_WORKER_CONCURRENCY` | 单进程并发领取上限 | `8`，范围 `1..64`；整机建议告警线默认 `WORKER_RECOMMENDED_CONCURRENCY = 80` |
| `AAP_VENDOR_CONCURRENCY_LIMIT` | 覆盖整机建议并发告警线（非法值启动即报错） | 缺省 `80`，范围 `1..1024`（常态只跑 50 并发 Max 账号时可设为 `50`） |
| `AAP_CODE_WORKFLOW_ENABLED` | 暴露/挂载 `agent.code-worktree.v1` 与 `agent.code-review.v1`（多版本并行开发必须能派编码/评审单） | 关闭；生产建议 `1` |

- **并发算术**：上游 90 并发池（50 Max + 4×10）下不必打满——例如批处理高峰可配 `AAP_WORKER_COUNT × AAP_WORKER_CONCURRENCY = 2 × 28 = 56` 或 `3 × 24 = 72`，留出 18~34 路给交互式派单、ACP 即时任务与 RSI `non-pg` 车道；常态若仅消费 50 并发 Max 账号，可设 `AAP_VENDOR_CONCURRENCY_LIMIT=50` 并将 Worker 总并发控在 `2 × 18 = 36`~`40`。
- **先调 PG、再调并发**：`AAP_WORKER_COUNT × AAP_PG_POOL_MAX(worker) + AAP_PG_POOL_MAX(api) + 16 > AAP_PG_MAX_CONNECTIONS` 时启动日志打印 `pool.budget_warning`（告警不阻断），升级现有部署时按此顺序调整。
- **启动日志三事件**：`postgres.parameters`（`maxConnections` / `sharedBuffers` / `plannedPools`）、`pool.configured`（`mode` / `max` / `ceiling`）、`worker.concurrency_above_vendor_limit`（整机并发超 `AAP_VENDOR_CONCURRENCY_LIMIT` 或默认 `80` 时）。

**多开发版本并行预览**

1. 建轨道：`POST /api/v1/dev-tracks`，body 含 `trackKey`、`title`、`requirementRef`、`baseSha`（40 位）、`branch`、`worktreePath`、`changedPaths`；可带 `Idempotency-Key` 幂等。轨道走 `developing → verifying → verified` 状态机，评审结论必须绑定当前 `headSha`。
2. 启预览：`POST /api/v1/dev-tracks/:id/preview/start`（body 可选 `{ keepSchema }`），返回 `{ trackId, port, baseUrl, schema, artifactDir, apiPid, workerPid, health }`；已运行幂等返回当前预览，容量满（`MAX_PREVIEW_INSTANCES` 默认 4、上限 8）即 409 `preview_capacity_exceeded`（不排队）。
3. 停预览：`POST /api/v1/dev-tracks/:id/preview/stop`（body 可选 `{ dropSchema }`）；未运行返回 200 与 `alreadyStopped: true`（幂等）。停机先关 `stdin` 排水，到 `DEFAULT_STOP_DEADLINE_MS`（120s）用绝对路径 `taskkill /T /F` 树杀，回执带 `portReleased` / `schemaDropped` / `artifactRemoved` / `killFailed`。
4. **核对隔离**：预览启动后 `SELECT current_schemas(false)` 必须恰好是 `aap_preview_*`，绝不能出现 `public`；预览实例的 `AAP_DATABASE_URL` 被**改写**为预览 schema 连接串，编码/模型/RSI 开关强制置 0。

**集成合流与双通道发布核对**

1. 触发批次：`POST /api/v1/integrations`，body `{ batchKey, trackKeys[], baseSha? }`（可带 `Idempotency-Key` 避免重复）。该请求**同步**执行（含六项全量回归，handler 超时 `REGRESSION_TIMEOUT_MS + 120s`）。准入守卫不通过时 `accepted: false` 且带完整 `rejects`，此时**绝不建批次、绝不碰 `main`**。
2. **准备隔离回归库**：引擎要求 `AAP_M5_REGRESSION_DATABASE_URL` 指向隔离库，缺失即 fail-closed（绝不回落 `AAP_DATABASE_URL`）。
3. 查看批次：`GET /api/v1/integrations?status=<s>&limit=<n>`，每条附六项门禁逐项回执（`passed` / `failed` / `skipped` 三态，`skip` 即判失败）与 `lastError`。全绿后 `main` 被 CAS 原子推进、批次落 `ready_for_release`、参与轨道翻成 `integrated`；`releaseActivated` 恒为 `false`——**上线永远人工执行**。
4. **双通道发布**：人工确认 `ready_for_release` 后，先对生产库只追加落 `015`（`migrate`），再 `release pack` → `verify` → `activate`（主发行）与 `uig-pack` → `uig-verify` → `uig-activate`（UIG 独立通道）。线上核对 `GET /api/v1/health` / `GET /api/v1/version` 精确返回 v14 SHA，`GET /api/v1/dev-tracks` / `GET /api/v1/integrations` 返回 200（空列表也合法）。
5. **回滚核对**：v13 发行仍可 `verify` 并可 `release rollback`；UIG 回滚只动 `uig-active.json`，与主发行互不牵连。迁移 `015` 是纯 Expand，旧版进程在迁移后仍可读写全部既有表。

**排障顺序**

- 预览起不来：看 `reason` 是否 `schema_not_isolated` / `port_unavailable` / `main_js_missing` / `health_failed`；先确认 `pnpm build` 已产出 `dist/server/main.js`，再确认端口/ schema 未被占用。
- 集成失败：先看批次 `status` 与 `lastError`，区分 `track_not_integrable`（准入，未碰 `main`）、`merge_conflict`（再整合用尽，未碰 `main`）、`regression_failed`（门禁失败，未碰 `main`）、`base_drift`（基线漂移，拒绝自动 rebase）与 `batch_invalid`（CAS 之后写库失败，`main` 已动，需人工对齐批次与轨道状态）。
- 连接超时：核对 `pool.budget_warning` 与 `AAP_PG_MAX_CONNECTIONS`，按「先调 PG、再调并发」的顺序调整。


## 验证

```text
pythonw.exe scripts/windows.pyw test
pythonw.exe scripts/windows.pyw browser-test
pythonw.exe scripts/windows.pyw docs-check
pythonw.exe scripts/windows.pyw harness-check
```

启动器**没有** `--help` 子命令；未知命令会记 `Unexpected command` 并以非 0 退出。零停机迁移门禁单独跑时用 `node scripts/check-migration-safety.mjs`（或 `pnpm run migration-check`），它已包含在 `harness-check` 里。

`test` 与 [package.json 的 test 清单](../package.json)一致（共 48 份回归测试，含 v11 新增的路由选型、重跑与资源锁、真实外部权威适配器、编排 v11 与 UIG 独立发行测试，v12 新增的编码与评审批次、自动放行策略、Trace 钻取、业务子轨、自举闭环、API/SDK 与并发恢复压测，v13 新增的 worker 池、多进程故障转移压测、迁移安全、领域插件、优化器策略与 M4 API/SDK，以及 v14 新增的 Windows 并发、开发版本与预览、集成工作流、M5 API/SDK 与并发自举端到端）。数据库测试通过 `AAP_TEST_DATABASE_URL` 使用独立测试库。浏览器验收需 `AAP_CHROME`、已构建 UI 和用于试点的 ACP 测试素材。Windows 下单独运行 `tests/browser.e2e.ts` 与 `tests/windows-tree.test.ts` 时，必须先把 `AAP_RSI_PYTHONW` 设为绝对 `pythonw.exe` 路径，否则媒体工具与进程树断言会以与改动无关的方式失败。测试产物用隔离路径。迁移按顺序校验已应用脚本的哈希，任何结构改动追加新迁移。

`harness-check` 运行[工程护栏脚本](../scripts/check-harness.mjs)，静态核对文档入口与库内链接、Skills frontmatter、core 与 UIG 的依赖红线、迁移序号与登记一致性（当前 16 份）、**零停机迁移静态门禁**（与 `pnpm run migration-check` 同一实现）、通用层与业务层可变层的路径隔离，以及通用 Memory 的容量与去实体化。它只读仓库且零外部依赖，可用 `node scripts/check-harness.mjs --root <工作树副本>` 单独执行；回归用例见[harness 测试](../tests/harness.test.ts)。违规项以非 0 退出码返回并逐条列出，先修好再提交。

## 发布与回滚

1. 确定目标 Git SHA、当前活动 SHA 和受授权的发布范围。用干净的构建检出打包。生产验证前记录同一条 Trace 的基线。
2. 打包和校验。发布包固定运行产物、依赖锁和 SDK/Core 包，运行配置和用户数据在包外。
3. 优雅停止本项目服务，激活已校验发行后再启动。确认 `/api/v1/version` 与 `/api/v1/health` 上的 SHA 匹配。在同一真实 Trace 上复验候选改善及回归项。
4. 需要回滚时优雅停机并切回前一已验证的发行。回滚命令切发行指针，数据库迁移、领域操作和用户数据有各自的兼容与恢复要求。先对账已经受理的动作。

```text
pythonw.exe scripts/windows.pyw release pack --sha <完整提交SHA>
pythonw.exe scripts/windows.pyw release verify --sha <完整提交SHA>
pythonw.exe scripts/windows.pyw stop
pythonw.exe scripts/windows.pyw release activate --sha <完整提交SHA>
pythonw.exe scripts/windows.pyw start
pythonw.exe scripts/windows.pyw release status
```

回滚使用同样的停机、切换、启动顺序，切换步骤改为 `release rollback`。批准与发行记录加到[验收历史](history/releases.md)。前端产物另有独立通道，见下文「v11 编排重跑、UIG 独立发版与纪元轮换运维」：UIG 的打包、激活与回滚只动 `.local/releases/uig-active.json`，不需要停后端服务，但切换后要重启以让服务重新解析 UI 目录。

### 发行 v2 与 v1 兼容

[发行脚本](../scripts/aap-release.mjs)当前产出 v2 清单：在 v1 的受控根（`dist`、`migrations`、`packages`）之外，追加 `harness/` 与 `.agents/skills/` 两个可变 Harness 层，并逐文件登记 SHA-256。v13（M4）在这个 v2 清单上**追加单文件启动器与 `plugins` 可变根**，清单版本仍是 2。

- 两个可变层只在源检出中实际存在且非空时才进入发行，并在 `entry.harness` / `entry.skills` 中声明；缺省即表示该层未随本次发行打包。`plugins/` 同型处理（`entry.plugins`），目录存在且非空才纳入。
- **共享运行根只约束后端运行时依赖**：`verify` / `rollback` 曾对整份 `pnpm-lock.yaml` 逐字节比对，M6 为 `apps/uig` 新增纯前端构建依赖后，v12–v14 全部历史主发行一次性失去校验与回滚能力。现在改为只比**后端运行时**：根 `package.json` 的 `dependencies` 与锁文件根 importer（`importers: .:`）的 `specifier` / `version`，再按 `snapshots` 展开**传递闭包**（例如 `@fastify/static` 的 `@fastify/send` 被锁刷新换代，即使根 importer 一字未改，共享根实际安装的运行时树也与发行时不同）。纯前端 importer、根 `devDependencies` 与前端侧传递边不再参与——它们只影响构建期产物，而 `dist/uig/` 的每个文件已被逐字节固定，运行期零引用。解析不出时按「直接依赖 → 传递闭包 → 整份锁逐字节」的顺序 fail-closed，绝不因解析失败而放行；报错会逐条点名漂移的依赖及其版本，回归见[发行测试](../tests/release.test.ts)。
- `scripts/windows.pyw` 按**单文件**登记（`entry.launcher`），不把 `scripts/` 整个根纳入发行：其余脚本是打包工具与验收判据，进入发行目录既无运行需要，也会把 TCB 面扩大到发行包里。发行根若出现 `scripts/` 目录，目录内只允许这一个文件。

- v10 在 v2 清单中追加独立 `uig` 产物元数据（`uig.entry`、`uig.fileCount`、`uig.bundleSha256`），由 `computeUigMetadata` 基于 `dist/uig/` 下全部排序文件与 SHA-256 确定性汇总；`verify` 时若 `dist/uig/` 任意资源被篡改、缺失、多出或与 `uig.fileCount` / `uig.bundleSha256` 不符即拒绝激活；历史 v1 与不含 `uig` 字段的早期 v2 发行（如 v6–v9）跳过该项校验，保持完全向下兼容与可回滚（回归见[发行测试](../tests/release.test.ts)）。
- v1 清单始终按自己的受控根集合校验。历史 v1 发行在 v2 之后仍可 `verify`、`activate` 与 `rollback`，因此升级到 v2 不要求重打旧版本。
- 回滚只移动本机活动指针，不改写任何发行目录；已存在的发行永不覆盖。类型声明见[发行类型](../scripts/aap-release.d.mts)。
- Windows 启动器在激活后注入 `AAP_RELEASE_SHA` 与 `AAP_RELEASE_ROOT`，服务与 Worker 都从同一发行目录解析入口。v11 起前端入口另有独立来源：存在已校验的活动独立 UIG 发行时，启动器解析 `.local/releases/uig-active.json` 并把该目录作为 UI 来源；指针缺失或校验失败则回退主发行内置 `dist/uig`。两者互不牵连，主发行回滚不会带走已激活的独立 UIG。

### 发行根与只读加载

发行运行状态下，[运行器](../src/rsi/runner.ts)的 `runtimeHarnessRoot` 把 Harness 根解析为 `AAP_RELEASE_ROOT`（非空绝对路径时才生效，否则回退仓库根）。这意味着：

- 发行模式下 `harness/` 与 `.agents/skills/` 从随包绑定的不可变目录只读加载，不会在回滚后混用当前源码里的另一代可变层。
- 该变量由启动器写入，不要手工把它指向相对路径或空串；非绝对路径会被忽略并回退到仓库根，只影响解析结果，不改变发行校验。
- 计划在发行根上改动缓存或产物时，写入 `.local/` 或独立数据目录，不要写回发行目录：清单校验会把任何清单外文件或改动过的字节视为篡改。

[心跳回放](evidence/replay/verify-live-sse.mjs)和[预览回放](evidence/replay/verify-live-preview.mjs)只读访问本机生产 API，绑定真实任务 ID、游标和发行 SHA，结果写到指定路径。参数与调用方式见[回放说明](evidence/replay/README.md)。

## 备份与迁移到新环境

通过[备份程序](../scripts/aap-backup.mjs)导出一致的 PostgreSQL 快照、受确认产物与文件清单。运行环境需要对应 PostgreSQL 工具，必要时用 `AAP_PG_BIN` 指定。恢复前把 `AAP_RESTORE_DATABASE_URL` 指向隔离的空目标数据库，并使用新的产物目录。数据库和产物恢复到相同快照后核对清单摘要、版本和任务状态。

```text
pythonw.exe scripts/windows.pyw backup --out <新备份目录>
pythonw.exe scripts/windows.pyw restore --from <备份目录> --artifacts <隔离产物目录>
```

迁移到新主机时携带仓库、经授权的备份和所需本机配置。库内的设计、命令和回执可独立阅读。实时数据库、原始媒体、凭据以及 T3 会话目录继续由各自系统维护。
