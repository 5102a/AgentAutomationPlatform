# KR2.1 桌面任务与公共入口延迟离线基线

本文定义 `AAP-OKR-ENTRY-LATENCY-01` 的离线合成延迟基线口径与取证方式。目标是在不调用真实模型、不联网、不启动真实桌面助手或浏览器的前提下，对 `desktop_task` 冷启动与 observe→act→verify 分段延迟，以及 SDK / CLI / MCP 三个公共入口对合成目标的冷热调用延迟建立可重复、可审计的对照基线。

- 入口脚本：[scripts/okr-entry-latency-baseline.mjs](../../scripts/okr-entry-latency-baseline.mjs)
- 纯函数与端到端回归：[tests/okr-entry-latency-baseline.test.mjs](../../tests/okr-entry-latency-baseline.test.mjs)，已登记在 [package.json](../../package.json) 的 `test` 列表中，并提供 `okr:entry-latency` 脚本。
- 相关入口实现：[sdk/index.mjs](../../sdk/index.mjs)、[sdk/synthetic-driver.mjs](../../sdk/synthetic-driver.mjs)、[docs/sdk.md](../sdk.md)、[mcp/hub.mjs](../../mcp/hub.mjs)、[mcp/shared/state-kernel.mjs](../../mcp/shared/state-kernel.mjs)、[mcp/computer_use/agent-loop.mjs](../../mcp/computer_use/agent-loop.mjs)。

## 范围与边界（诚实披露）

本基线**只测量本机离线合成夹具**，不是真实硬件或真实模型 SLA：

- 桌面路径使用进程内假 Computer Use helper（合成 `SyntheticCalc` 窗口 501）和 `127.0.0.1:0` 回环假 Anthropic 网关；假网关返回一次确定性的 `act_batch` `tool_use`（点击 `e1`、校验 `Display=7`、`finishAnswer`），驱动真实的 `runDesktopAgentTask` 循环、安全护栏、观察/动作/校验与 Trace 记录。
- 不启动真实桌面 helper 二进制、真实浏览器、真实用户会话或真实模型；不产生外部网络请求；回环假网关只接收本进程的 1 次/样本请求。
- `desktop_task` 的冷启动是“每样本新建临时 trace/state/screenshot 目录与假 helper 会话”的进程内冷启动，不是操作系统进程或真实应用冷启动。
- CLI 泳道是**进程内 CLI recipe-show 适配器**（`openStateKernel` + `getRecipe` + JSON 输出），复刻 `aap recipe show` 的数据路径；没有派生真实 CLI 子进程，也没有执行 TypeScript CLI 命令模块。真实 CLI 进程启动开销未覆盖。
- SDK 泳道通过**真实公共 SDK 包装入口** `sdk/index.mjs`（`createAapSdk`）与内置合成驱动 `sdk/synthetic-driver.mjs`（`createSyntheticFixtureDriver`）测量：冷启动包含合成驱动/目标创建、`createAapSdk`、`bindTarget` 与一次 `execute` `read_text`；稳态在同一已绑定 SDK 实例上重复执行 `execute` `read_text`（每次唯一 `operationId`）。SDK 内部真实执行状态账本预留、跨进程租约、统一轨迹与 Hub `desktop_batch` 快路径，但动作落到内存合成驱动，不触碰真实浏览器或桌面。输出中的 `environment.sdkWrapperUsed=true`、`environment.sdkIndexPresent=true` 与 `sdkEntry`/`sdkDriver`/`sdkVersion`/`sdkContractVersion` 如实记录该事实。
- CLI 与 MCP 两条泳道读取同一个临时 state-kernel 合成配方记录 `entry-latency-synthetic-recipe`；SDK 泳道使用独立的 `sdk/synthetic-driver.mjs` 内存桌面合成目标（`SyntheticCalc`，`#synthetic-display=7`）。三条泳道都使用隔离的临时 `AAP_DATA_DIR`，不执行真实桌面或浏览器自动化。
- 实测数值受本机 CPU、磁盘、杀毒扫描和当前负载影响；只能用于同机同版本的回归对照，不应作为跨硬件 SLA 或绝对性能承诺。

## 场景与分段定义

### `desktop_task`

每个样本创建新的临时目录、新的 `createDesktopTrace`、新的假 helper 会话，并运行一次 `runDesktopAgentTask`：

1. 假 helper 处理 `health`、`task_begin`、`list_windows`、`accessibility_tree`、`capture`；
2. 假网关返回 `act_batch`：`actions: [{ type: 'click', elementId: 'e1' }]`、`verify: [{ title: 'Display', text: '7' }]`、`finishAnswer`；
3. 真实 `runDesktopAgentTask` 通过 AX 路径执行 `perform_action` `ax_press`（不触发物理点击或前台焦点操作），点击后合成 `Display` 值从 `0` 变为 `7`；
4. 动作后观察与精确 accessibility 校验通过，记录 `batch_verification { verified: true }` 与 `task_finished { completed: true, verifiedBy: 'batch' }`；
5. 每样本核验 `verifiedBy === 'batch'`、至少两次 observe、一次 `ax_press`、零 `ax_fallback_physical`、零 `observe_fused` 尝试，并核对网关请求为 1。

分段定义（毫秒，保留 3 位小数）：

- `coldStartMs`：样本开始到第一次假 helper `accessibility_tree` 调用开始；包含 trace 初始化、`health`/`task_begin`、目标窗口解析。
- `observeMs`：第一次 `accessibility_tree` 调用开始到 `observe` trace 事件（包含 accessibility 树与 capture）。
- `actMs`：假 helper `perform_action` `ax_press` 调用开始到 `action` trace 事件。
- `verifyMs`：`action` trace 事件到 `batch_verification` trace 事件（动作后观察、精确结果校验与相关 trace 写入）。
- `modelMs`：`model_turn` trace 事件记录的 `durationMs`（整数毫秒，来自真实模型调用包装层，但请求指向回环假网关）。
- `totalMs`：样本开始到 `task_finished` trace 事件。

### 公共入口（`sdk` / `cli` / `mcp`）

- SDK 泳道目标：`createSyntheticFixtureDriver({ app: 'synthetic-entry-latency' })` 创建的内存 desktop 目标（标题 `SyntheticCalc`，`fields: { '#synthetic-display': '7' }`）。
- CLI / MCP 泳道目标：临时 `AAP_DATA_DIR` 中写入的合成配方 `entry-latency-synthetic-recipe`（`domain: 'desktop'`，单步 `read`）。

| 泳道 | 调用形态 | 说明 |
| --- | --- | --- |
| `sdk` | `createSyntheticFixtureDriver` + `createAapSdk` + `bindTarget` + `execute({ action: { type: 'read_text', selector: '#synthetic-display' } })` | 真实 SDK 包装入口；内部走账本、跨进程租约、统一轨迹与 Hub `desktop_batch` 快路径；驱动为内存合成 fixture |
| `cli` | 进程内适配器 `openStateKernel` + `getRecipe` + JSON 输出 | 复刻 `recipe show --json` 数据路径；不派生真实 CLI 子进程 |
| `mcp` | `hub.handleJsonRpc({ method: 'tools/call', params: { name: 'aap_recipe', arguments: { op: 'show', name } } })` | 进程内 MCP JSON-RPC 入口 |

- **cold**：每样本复制一份预置临时 `AAP_DATA_DIR`，新建状态库与入口实例，计时一次从入口创建到结果校验通过的目标调用；样本结束后关闭入口。SDK 泳道在计时区间内完成合成驱动/目标创建、`createAapSdk`、`bindTarget` 与 `execute` `read_text`；CLI/MCP 泳道在计时区间内完成状态库/入口创建与一次目标调用。
- **steady**：每泳道在全新复制的 `AAP_DATA_DIR` 上创建并预热一个入口实例，先做 1 次不计时 warm-up，再在同一实例上连续计时 `runs` 次目标调用。SDK 泳道 warm-up 完成 `createAapSdk` + `bindTarget` + 一次 `execute` `read_text`，随后计时调用为同一绑定上的 `execute` `read_text`（每次唯一 `operationId`）；CLI/MCP 泳道 warm-up 后计时调用为同一实例上的重复目标调用。
- 公共入口的 `downstreamCalls` 记录**意外下游调用**，必须为 0；SDK 泳道的预期驱动动作单独计入 `driverActionCalls`（正常为 `2 * runs + 1`，即 30 cold + 30 steady + 1 次 warm-up），`driverErrors` 必须为 0；CLI/MCP 泳道 `driverActionCalls` 为 0。任何非零意外下游调用、驱动错误或样本失败都会导致门禁失败。

## 样本、统计与计数口径

- 默认采样 `--runs 30`，且 `--runs` 必须为 `>= 30` 的整数；正式基线应保持 30。
- 所有计划样本都进入分母。失败样本会以 `ok: false` 保留在 `scenarios.*.samples`，同时写入 `excludedSamples`（含 `scenario`、`sampleIndex`、`reason`）并计入 `excludedCount`；**任何排除样本都会让门禁失败**，不会静默丢弃。
- P50/P95 使用 nearest-rank：`sorted[ceil(p/100 * n) - 1]`，不插值，保留 3 位小数；同时输出 `minMs`/`maxMs`。
- 请求计数：
  - `requests.desktop_task`：`modelRequests`（模型请求数，正常为 30）、`gatewayRequests`（回环假网关实际收到的 HTTP 请求数，正常为 30）、`helperCalls`（假 helper 调用总数）；三者必须分别等于 `scenarios.desktop_task.samples` 逐样本同名字段之和。
  - `requests.public_entries.<lane>`：`cold`、`steady`、`total`（各 30/30/60）、`warmups`（1）、`downstreamCalls`（意外下游调用，0）、`driverActionCalls`（SDK 为 61，CLI/MCP 为 0）、`driverErrors`（0）；并须与 `scenarios.public_entries.entries.<lane>.requests` 内嵌副本一致。
  - `requests.totalTargetCalls`：桌面样本 + 三条公共入口泳道的计时目标调用总数（正常为 30 + 3×60 = 210）。
- 回退/异常计数 `fallbacks`：
  - `desktop_task`：`gatewayRetries`（`gatewayRequests - runs` 的正值）、`axFallbacks`（`ax_fallback_physical` trace 事件数）、`observeFusedAttempts`（`observe_fused` 调用数）；后两者须等于逐样本字段之和，`count` 须等于三者之和。
  - `public_entries.<lane>`：`downstreamCalls` 与 `retries`，并须与 `scenarios.public_entries.entries.<lane>.fallbacks` 内嵌副本一致。
  - 任何非零 fallback 都会让门禁失败；`fallbacks.total` 须等于桌面与三条入口泳道 fallback 计数之和。
- 场景汇总核对：`scenarios.public_entries.entries.<lane>.cold/steady.summary` 须与对应样本复算出的 `sampleCount`/`p50Ms`/`p95Ms`/`minMs`/`maxMs` 一致，且与顶层 `percentiles.public_entries.<lane>.<mode>` 一致。
- 环境字段核对：`environment.sdkWrapperUsed=true`、`sdkIndexPresent=true`、`sdkEntry='sdk/index.mjs'`、`sdkDriver='sdk/synthetic-driver.mjs'`、`sdkDriverName='synthetic'`、`sdkDriverSynthetic=true`，且 `sdkVersion`/`sdkContractVersion` 非空；`syntheticOnly=true`、`externalNetworkRequests=0`、`loopbackGatewayRequests=runs`、`loopbackGatewayClosed=true`、所有 `real*Used/Spawned=false`。
- 提交溯源核对：`commitInfo.sha === commit` 且 `commitInfo.dirty === false`；脏工作树运行会 fail-closed 且不落盘。
- 门禁 fail-closed 条件（任一命中即非零退出且不写证据文件）：参数非法、`--out` 位于仓库内、缺失或畸形字段（含 `percentiles.desktop_task`、`setupErrors` 非数组、`commitInfo.dirty` 非 `false`）、样本数不等于 `runs`、样本失败/非有限/负值、P50/P95/min/max 与样本复算不一致、场景汇总/内嵌请求与回退副本不一致、存在排除样本、请求或 fallback 计数不守恒、SDK 环境字段或驱动计数不守恒、commit 非 40 位十六进制、临时目录未删除或有残留、残留子进程资源非零、setup 错误、`--analyze` 文件不可读/非 JSON/校验失败。

## 命令

```sh
node scripts/okr-entry-latency-baseline.mjs --out <仓库外路径>/entry-latency.json
node scripts/okr-entry-latency-baseline.mjs --runs 30 --out <仓库外路径>/entry-latency.json
node scripts/okr-entry-latency-baseline.mjs --analyze <仓库外路径>/entry-latency.json
node scripts/okr-entry-latency-baseline.mjs --help
node --test tests/okr-entry-latency-baseline.test.mjs
```

说明：

- `--out` 必填且必须解析到仓库外；脚本不会把证据写入工作树。
- `--runs N` 必须为 `>= 30` 的整数；默认 30。
- `--analyze <path>` 只读校验已有证据 JSON（正向返回 0；畸形或缺失字段返回非零），不执行采样。
- 运行结束会删除临时根目录并检查残留与子进程资源；任何残留都会使退出码非零。

## JSON 输出字段

顶层字段包括：

- `schemaVersion`、`taskId`、`title`、`generatedAt`、`commit`、`commitInfo`、`node`、`platform`、`arch`、`runs`。
- `environment`：`syntheticOnly: true`、`externalNetworkRequests: 0`、`loopbackGatewayRequests`、`loopbackGatewayClosed`、`realDesktopHelperUsed: false`、`realModelUsed: false`、`realBrowserUsed: false`、`realCliProcessSpawned: false`、`sdkWrapperUsed: true`、`sdkIndexPresent: true`、`sdkEntry`、`sdkDriver`、`sdkDriverName`、`sdkDriverSynthetic`、`sdkVersion`、`sdkContractVersion`。
- `sampleCounts`：`desktop_task`、`sdk_cold`、`sdk_steady`、`cli_cold`、`cli_steady`、`mcp_cold`、`mcp_steady`。
- `definitions`：`percentileMethod`、`cold`、`steady`、`desktopColdStart`、`observe`、`act`、`verify`、`total`。
- `excludedSamples` 与 `excludedCount`。
- `percentiles`：`desktop_task` 六个分段的 P50/P95/min/max；`public_entries.<lane>.cold/steady` 的 P50/P95/min/max。
- `requests` 与 `fallbacks`（见上节口径）。
- `scenarios.desktop_task`（目标描述与逐样本记录）、`scenarios.public_entries`（`target` 含 `recipeName` 与 `sdkTarget`；三条泳道的 cold/steady 逐样本记录及 `implementation` 说明）。
- `cleanup`（`ok`、`absent`、`residue`、`errors`）、`residualProcesses`、`residualProcessNames`、`setupErrors`。
- `gate`（`ok`、`exitCode`、`failures`）与 `limitations`。

## 本次本机实测值（30 样本）

以下数值与 2026-12-21 生成的仓库外权威证据 `entry-latency-20261221.json` 一致（commit `2454817`，工作树干净，Node v24.19.0、Windows x64；`runs=30`、`excludedCount=0`、`fallbacks.total=0`、`cleanup.ok=true`、`cleanup.absent=true`、`residualProcesses=0`、`gate.ok=true`）。数值仅作同机回归参考，重新运行会随主机负载波动；新运行应以各自生成的仓库外证据 JSON 为准。

| 指标 | P50 (ms) | P95 (ms) |
| --- | ---: | ---: |
| desktop_task coldStart | 0.819 | 1.517 |
| desktop_task observe | 0.031 | 0.078 |
| desktop_task act | 0.015 | 0.035 |
| desktop_task verify | 1.109 | 1.646 |
| desktop_task model | 1 | 2 |
| desktop_task total | 4.915 | 7.127 |
| sdk cold | 22.508 | 28.615 |
| sdk steady | 16.812 | 20.618 |
| cli cold | 1.625 | 2.463 |
| cli steady | 0.017 | 0.024 |
| mcp cold | 4.021 | 5.141 |
| mcp steady | 2.411 | 3.404 |

计数核对：`desktop_task` 30 个样本、`modelRequests=30`、`gatewayRequests=30`、`helperCalls=300`；`sdk`/`cli`/`mcp` 各 30 cold + 30 steady（各 1 次不计时 warm-up），`downstreamCalls=0`；SDK `driverActionCalls=61`、`driverErrors=0`；`totalTargetCalls=210`；`fallbacks.total=0`。

解释：

- `observe`/`act` 是进程内假 helper 的确定性开销，数值很低；`verify` 包含动作后真实 `runDesktopAgentTask` 观察、精确校验与 trace 文件写入开销；`total` 还包含回环 HTTP 网关往返、模型包装层解析、Trace 记录与任务收尾。
- SDK 泳道现在测量真实 `sdk/index.mjs` 包装入口：`execute` 会创建统一轨迹、预留/推进状态账本、获取跨进程租约并经 Hub `desktop_batch` 快路径调用合成驱动，因此 cold（约 22.5 ms）与 steady（约 16.8 ms）明显高于旧的 `hub.callTool('aap_recipe')` 近似值；驱动本身仍是内存合成 fixture，不代表真实浏览器/桌面驱动耗时。
- 公共入口 cold 包含临时状态库打开与入口初始化；steady 是已预热状态库/入口上的重复调用。CLI steady 仅做内存中的 `getRecipe` + JSON 序列化，因此明显低于经过 Hub 统一 trace 的 SDK/MCP steady。
- 这些数字不代表真实桌面 helper 的 IPC/AX 采集耗时、真实模型推理耗时、真实 CLI 进程启动耗时或真实浏览器/桌面驱动耗时。

## 证据归档与复验

正式基线把完整 JSON 写到仓库外的证据目录，例如：

```sh
node scripts/okr-entry-latency-baseline.mjs --runs 30 --out "$AAP_OKR_EVIDENCE/entry-latency-20261221.json"
```

仓库外证据文件不提交到 Git。保存后可只读复核：

```sh
node scripts/okr-entry-latency-baseline.mjs --analyze "$AAP_OKR_EVIDENCE/entry-latency-20261221.json"
```

`--analyze` 会复算样本分位数、场景内嵌 summary/requests/fallbacks 副本与计数守恒，并要求 `gate.ok=true`、无排除样本、无 fallback、清理干净、残留进程为 0、`setupErrors` 为空数组、`commitInfo.dirty=false`。证据中的 `commit` 与 `commitInfo.sha` 应指向包含本脚本的基线提交。

## 残余风险

- 本基线验证的是离线合成路径与门禁/统计口径，不能替代真实桌面、真实模型、真实 CLI 进程、真实浏览器/桌面驱动或真实发布通道的端到端性能评估；SDK 包装层本身已通过真实 `sdk/index.mjs` 测量，但驱动为内存合成 fixture。
- 主机并发负载会拉长单次耗时并抬高 P95；对比不同提交时应保持相同硬件、相近负载，并同时检查原始 `scenarios.*.samples`。
- 假网关以单次非流式 JSON 响应模拟模型输出，未覆盖真实模型流式分块、网络重试或超时恢复路径。
