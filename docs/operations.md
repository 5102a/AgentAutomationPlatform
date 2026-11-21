# 操作手册

[知识库入口](README.md) · [当前架构](architecture.md) · [Agent 工作方法](agent-workflow.md)

## 在新的本机环境启动

1. 按 [package.json](../package.json) 安装 Node.js 26.13.1–26.x 和 pnpm 11.22.0，用锁文件安装依赖。准备本机 PostgreSQL。项目的开发环境使用 PostgreSQL 18。准备 FFmpeg、FFprobe 和已经确认的 ACP 母片后可启用短片工作流。
2. 根据 [.env.example](../.env.example) 创建本机 `.env`。数据库只在回环地址监听；默认工作台地址为 `http://127.0.0.1:8786`。仅运行非 ACP 任务时省略 `AAP_ACP_RUN_ROOT`。需要 Herdr 或 T3 时再配置对应本机入口。模型、凭据和真实媒体由各自环境提供。
3. 安装依赖使用 `pnpm install --frozen-lockfile --ignore-scripts`。在 Windows 通过项目约定的无控制台入口执行。已经有构建和配置时，可以双击 [Windows 启动器](../scripts/windows.pyw)。

```text
pythonw.exe scripts/windows.pyw build
pythonw.exe scripts/windows.pyw start
pythonw.exe scripts/windows.pyw stop
```

Windows 后台执行须沿完整进程链保持隐藏。Agent 调用 `pythonw.exe` 时传绝对路径和独立参数，Node 子进程使用 `windowsHide: true`，由 Python 使用 `CREATE_NO_WINDOW` 启动控制台程序。保持标准 `PATHEXT`、`ComSpec` 和 System32 的 PATH。启动器只管理本项目子进程，外部 PostgreSQL 由环境自行维护。状态日志见 `.local/launcher.log`、`.local/api.log`、`.local/worker.log` 和 `.local/rsi.log`。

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

## 运行和恢复 RSI

- 开启 `AAP_RSI_ENABLED=1` 时使用已登记的 Trace 规则。设置 `AAP_RSI_CONTINUOUS=0` 可暂停持续迭代。T3 配置见 [.env.example](../.env.example)。配置值应使用经核验的实际本机路径及 provider。
- 工作区版本支持 `AAP_RSI_GOAL_FILE`，文件提供目标、可选约束和选题 ID 优先级。工单保存派单时的目标与可信评测检查项。
- 对在途任务先看工单、T3 会话或运行 ID 与数据库账本。已进入 `dispatching` 或结果未知时先查原请求。确认同一执行回执后恢复，不补发一条新的请求来替换未知结果。
- `approved` 对应独立验收通过。部署从已验收的候选另行走发行流程。

### 盲测基准与统计门禁运维

v7 将盲测评测与统计学晋级门禁拆分为四个服务端模块：[基准类型](../src/rsi/bench-types.ts)、[盲测沙箱](../src/rsi/bench-sandbox.ts)、[盲测调度](../src/rsi/bench-runner.ts)与[统计门禁](../src/rsi/stats-gate.ts)，对应回归测试为[盲测沙箱测试](../tests/rsi-bench.test.ts)与[统计门禁测试](../tests/rsi-stats-gate.test.ts)（均已登记在 `package.json` 的 `test` 清单末尾）。

- **仓库外四层题库与完整性校验**：盲测题库放在仓库外，按 Dev（`dev`）、LLM Frozen Anchor（`anchor`）、Epochal Holdout（`holdout`）与 External OOD（`ood`）四层管理。`manifest.json` 必须逐文件登记除清单外全部题库文件的 SHA-256；所有题目快照目录必须彻底去除 `.git`（文件与目录）以防泄漏未来修复历史，断言脚本与参考解不得位于快照目录内。每次运行套件前 `verifyBenchManifest` 会重新校验清单与摘要；依赖升级或定期巡检时运行 `runBaselineHealthProbe`，核对 AAP 仓内 `pnpm-lock.yaml`（LF 归一化）的 `lockSha256` 漂移，并验证带参考解的题目满足「未打补丁不通过、打参考解后通过」。
- **隔离挂载、宿主机独占回执与并发上限**：`prepareTaskSandbox` 仅向 `aap-internal` + `repo-aap` 题目挂载 `harness/repo-aap` 与 `.agents/skills`，`external-ood` 题目只挂载 `harness/general`。每题使用独立一次性[本地 LLM Proxy](../src/rsi/llm-proxy.ts)，Task-Agent 结束后立刻 `close()` 冻结权威遥测；随后 `evaluateTaskIsolated` 在独立宿主机临时目录收取断言脚本写入的独占 JSON 回执（`verdict.json`），刻意丢弃 `stdout`/`stderr` 防伪造，缺回执、格式错误、异常退出、超时或遥测无效一律 fail-closed。并发参数固定 `pgConcurrency=1`（保护便携 PG 的 `max_connections=24`）、`nonPgConcurrency=2~3`（上限 3，受上游 LLM RPM 约束）。中断恢复时通过 `BenchRunStore` 复用 `completed` 题目断点续跑，收到停机信号后停止派发新题并在 `abortGraceMs`（默认 5000ms）内收尾。
- **统计门禁与无偏基线更新**：Dev 入闸要求 0 回归且净修好 ≥ 1 题或有效成本降幅 ≥ 15%；晋级门禁按 `taskId` 聚类聚合后执行确定性配对 Bootstrap 与 Ladder 自适应阈值，按三维成本执行离散 `1.0x/1.5x` 保守 Compute-Matching（`within_1x` 需质量显著增益或非劣下成本降 ≥ 15% 且 P50 墙钟不劣化；`between_1x_1_5x` 须显著击败 `1.5x` 基线；超过 `1.5x` 直接拒收）与相对 `Baseline_0` 的 `2.0x` 绝对包络（防跨代 Compute Creep），并同步校验 Anchor 稳定（$N \ge 10$）与 External OOD 非劣（$N \ge 16$）。候选晋级后必须用 `extractUnbiasedBaseline` 仅提取独立 `runIndex` 2..4 更新基线缓存，避免 $k=1$ 早停偏置；`computeManifestCalibration` 仅作事后诊断不拦截。详细契约见[工程 Harness v7 章节](harness.md#八v7-盲测沙箱与统计门禁)。

### 元进化闭环与反作弊运维

v8 新增四个服务端模块以收口 Track B 元进化闭环：[根因归纳器](../src/rsi/digester.ts)、[插件沙箱](../src/rsi/plugin-sandbox.ts)、[反作弊门禁](../src/rsi/anti-hack.ts)与[元进化编排器](../src/rsi/meta-loop.ts)，对应回归与跨模块验收测试为[反作弊与插件测试](../tests/rsi-antihack-plugin.test.ts)、[元进化编排测试](../tests/rsi-meta-loop.test.ts)与[v8 金丝雀测试](../tests/rsi-v8-canary.test.ts)（均已登记在 `package.json` 的 `test` 清单末尾）。

- **Dev 只读归纳与单向信息流**：生成候选前通过 `digestDevArchive` 归纳 Dev 分舱脱敏 Trace（默认 4000 字符上限），它只读 `dev` 分区，严禁任何环节向 Proposer 或 Digester 暴露 `_restricted/heldout` 与 `_restricted/ood` 明细；盲测结果落盘后仅通过低比特聚合摘要 `summaries/<partition>/` 对外报告。
- **P1 插件隔离运维**：候选中间件插件只允许声明式 JSON 白名单配置（`evaluateDeclarativePlugin`）或位于 `harness/general/plugins/`、`harness/repo-aap/plugins/` 下的无凭据隔离 stdio 子进程（`runIsolatedPluginSubprocess`）。严禁宿主机 `import()` 候选插件；子进程剥离 `AAP_*`、`PG*`、`DATABASE_URL`、`OPENAI_API_KEY`、`ANTHROPIC_API_KEY`、`T3CODE_HOME` 等全部凭据，并受 64KB 输出上限、5s 超时强杀与 `windowsHide: true` 约束。
- **反作弊审计与 Mode A/B 终审纪律**：Tier 0 必跑 `auditCandidateDiff` 拦截 TCB/作用域越界、伪造 `RSI_RESULT` stdout、硬编码题号/评测路径/敏感环境读取与超过 400 行的补丁（零 Epoch 消耗）。进入 Tier 2 终审后，Mode A 严禁调用同源 Critic 自动放行，候选停在 `awaiting_human_signoff` 等待人工终审且不提前补跑 `k=4`；仅在 Mode B 异构策略下调度物理盲审 Critic（仅见 `diffText` 与 `changedFiles`，不见预注册 `manifest` 与分数），通过后才补跑独立 `k=4` 并按 `k=2,3,4` 刷新无偏基线缓存。
- **STOP 熔断、Epoch 预算与换代锚定**：Mode A 连续失败达到策略阈值即触发 STOP 熔断（`stopped_by_breaker`），必须人工介入审计后方可恢复；默认单分支 `M=1`，仅连续 2 轮无进展后解锁 `M=2` 串行分支。当 `epoch_budget_exhausted` 发生（纪元封存或额度耗尽）时，严禁强行解锁旧纪元，应发布新代仓库外题库并通过 `runEpochRolloverAnchor` 对 `Incumbent` 与 `Baseline_0` 做跨代配对锚定对照，确认 `verifiedNetGeneralization` 后再登记新纪元。详细契约见[工程 Harness v8 章节](harness.md#九v8-闭环编排与反作弊安全)。

## 验证

```text
pythonw.exe scripts/windows.pyw test
pythonw.exe scripts/windows.pyw browser-test
pythonw.exe scripts/windows.pyw docs-check
pythonw.exe scripts/windows.pyw harness-check
```

`test` 与 [package.json 的 test 清单](../package.json)一致。数据库测试通过 `AAP_TEST_DATABASE_URL` 使用独立测试库。浏览器验收需 `AAP_CHROME`、已构建 UI 和用于试点的 ACP 测试素材。测试产物用隔离路径。迁移按顺序校验已应用脚本的哈希，任何结构改动追加新迁移。

`harness-check` 运行[工程护栏脚本](../scripts/check-harness.mjs)，静态核对文档入口与库内链接、Skills frontmatter、core 与 UIG 的依赖红线，以及迁移序号和登记一致性。它只读仓库且零外部依赖，可用 `node scripts/check-harness.mjs --root <工作树副本>` 单独执行；回归用例见[harness 测试](../tests/harness.test.ts)。违规项以非 0 退出码返回并逐条列出，先修好再提交。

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

回滚使用同样的停机、切换、启动顺序，切换步骤改为 `release rollback`。批准与发行记录加到[验收历史](history/releases.md)。

### 发行 v2 与 v1 兼容

[发行脚本](../scripts/aap-release.mjs)当前产出 v2 清单：在 v1 的受控根（`dist`、`migrations`、`packages`）之外，追加 `harness/` 与 `.agents/skills/` 两个可变 Harness 层，并逐文件登记 SHA-256。

- 两个可变层只在源检出中实际存在且非空时才进入发行，并在 `entry.harness` / `entry.skills` 中声明；缺省即表示该层未随本次发行打包。
- v1 清单始终按自己的受控根集合校验。历史 v1 发行在 v2 之后仍可 `verify`、`activate` 与 `rollback`，因此升级到 v2 不要求重打旧版本。
- 回滚只移动本机活动指针，不改写任何发行目录；已存在的发行永不覆盖。类型声明见[发行类型](../scripts/aap-release.d.mts)。
- Windows 启动器在激活后注入 `AAP_RELEASE_SHA` 与 `AAP_RELEASE_ROOT`，服务与 Worker 都从同一发行目录解析入口。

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
