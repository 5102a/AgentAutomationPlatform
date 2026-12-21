# KR2.2 新入口恢复速度离线合成基线（L2）

## 目的与范围

本切片为 KR2.2「新入口恢复速度」补一条离线、确定性、可复算的基线，覆盖 AAP 当前三条新入口的受控故障注入与恢复：

- **SDK 新入口**：`sdk/index.mjs` + `sdk/synthetic-driver.mjs`（真实 SDK 逻辑 + 合成夹具驱动）
- **LIVE 实时控制入口**：`mcp/shared/live-control.mjs`（真实状态机 + 合成时钟）
- **REMOTE 远端串流入口**：`examples/remote-adapter/synthetic-remote.mjs` + `examples/remote-adapter/sdk-driver.mjs`（真实适配层 + 合成远端会话，经统一 SDK 调用）

工具为 `scripts/okr-recovery-new-entry-baseline.mjs`，回归为 `tests/okr-recovery-new-entry-baseline.test.mjs`，文档入口见 [docs/README.md](../README.md)。

## 合成口径与非 SLA 披露

- 全部故障注入、会话、时钟与驱动均为**离线合成**：不触真实桌面、真实浏览器用户会话、真实账号、外网、真机或真实模型。
- 恢复耗时来自本机墙钟对合成操作执行时间的测量（`performance.now()`，3 位小数），**不是真机端到端延迟，也不构成生产 SLA**。
- LIVE 的停止/改口反馈延迟是合成时钟同 tick 的 0ms（`syntheticClock: true`），未混入恢复耗时 P50/P95，也不得当作真实延迟对外引用。
- 环境记录区分**实测探针**与**结构声明**（同一口径写入证据 JSON 的 `definitions.runtimeProbe`）：
  - 实测：`tempRootsCreated`/`tempRootsLeftover`/`tempRootRemoved`（追踪本次采集创建的全部临时目录并在结束时用 `existsSync` 检查是否残留）；`networkRequestsObserved`/`externalNetworkRequests`/`modelRequests`（采集窗口内订阅进程内 `diagnostics_channel` 的 `undici:request:create` 与 `http.client.request.start`，按 loopback/外网/模型端点分类计数）。
  - 结构声明：`syntheticOnly: true`、`realDesktopUsed: false`、`realBrowserUsed: false`、`realDeviceStreamUsed: false`、`inProcessOnly: true`（脚本无真实桌面/浏览器/设备调用路径，属于代码级声明而非运行时拦截）。
  - `--analyze` 仍对全部字段做 fail-closed 校验：外网请求与模型请求必须为 0、`tempRootsLeftover` 必须为 0 且与 `tempRootRemoved` 一致、声明字段必须为固定值。

## 固定分母与故障类别

固定分母 = 故障类别 7 类 × 每类 10 次尝试 = **70**。`environment.faultSetHash` 是当前故障集合、每类次数、红线键的 SHA-256 指纹；脚本或样本改动后旧证据的指纹不匹配，`--analyze` 会以退出码 2 拒绝。

| 类别 ID | 入口 | 使用模块 | 受控故障注入 | 恢复判据 |
| --- | --- | --- | --- | --- |
| `sdk-receipt-lost` | SDK | `sdk/index.mjs`、`sdk/synthetic-driver.mjs` | 写入已落盘但回执丢失（`unknown` / `throw` 交替注入），返回 `EFFECT_UNKNOWN`/`state=unknown`/`unconfirmed=true` | 同 `operationId` 重放被拒（`RECONCILIATION_REQUIRED`）且目标仅写入 1 次；新 `operationId` 成功写入第二次；`readResult` 保持 `unknown`/未确认 |
| `sdk-cancel-inflight` | SDK | `sdk/index.mjs`、`sdk/synthetic-driver.mjs` | 写在途挂起（`holdNextAction` 5000ms）时按 `operationId` 取消，在途返回 `TASK_CANCELLED`/`not_dispatched`/`cancelled` 且目标 0 写入 | 停止后的旧绑定返回 `BINDING_STOPPED` 且仍 0 写入；重新绑定后用新 `operationId` 恢复写入成功；`readResult` 保留已取消状态 |
| `live-amendment` | LIVE | `mcp/shared/live-control.mjs` | 桌面视口执行中语音改口为移动视口；重复同一 `utteranceId`；未授权泳道改口 | 改口被接受并作废冲突旧步骤、保留已完成步骤、要求重新观察；作废步骤派发返回 `superseded`；观察后移动步骤成功并核实；重复改口幂等；未授权泳道返回 `lane_not_authorized` |
| `live-interrupt` | LIVE | `mcp/shared/live-control.mjs` | 语音/文本停止抢占排队动作；暂停确认阻断派发、继续后要求先观察 | 停止后排队步骤返回 `cancelled`、停止后新动作计数 0、在途单独核实、取消后恢复返回 `cancelled_terminal`；暂停后派发返回 `paused`；继续后未观察返回 `observation_required`，观察后恢复派发并核实 |
| `remote-disconnect` | REMOTE | `examples/remote-adapter/synthetic-remote.mjs`、`examples/remote-adapter/sdk-driver.mjs` | 连接建立并成功输入 1 次后断连；错误身份重连；正确身份重连进入新纪元 | 断连后 SDK 输入被拒且输入日志仍 1 条；错误身份返回 `IDENTITY_MISMATCH`；正确重连 `epoch=1`/`identityVerified=true`；重新绑定后输入成功且日志 2 条；新操作重放被 SDK 拒绝 `OPERATION_ALREADY_APPLIED` |
| `remote-revoke` | REMOTE | `examples/remote-adapter/synthetic-remote.mjs`、`examples/remote-adapter/sdk-driver.mjs` | 成功输入后写权限改为 `revoked`，恢复后改回 `control` | 撤权后输入被拒 `PERMISSION_REVOKED` 且日志仍 1 条；恢复权限后输入成功且日志 2 条 |
| `remote-takeover` | REMOTE | `examples/remote-adapter/synthetic-remote.mjs`、`examples/remote-adapter/sdk-driver.mjs` | 成功输入后人工接管，人工点击一次，随后交还控制权 | 接管期间代理输入被拒 `CONTROL_HUMAN_TAKEOVER` 且代理日志仍 1 条；人工输入生效且人工日志 1 条；交还后代理输入恢复且代理日志 2 条 |

## 恢复判据与统计口径

- 单次尝试：完成故障注入、全部防护断言成立，并完成一条被授权的新入口恢复执行，记为 `recovered`；任一断言失败或抛异常记为 `failed`；超时记为 `timeout`。
- 恢复耗时：单次尝试从开始到恢复断言全部完成的墙钟耗时（毫秒）。非 `recovered` 尝试耗时固定为 `null`，排除出 P50/P95 分位但**保留在分母中**，并计入 `summary.latencyExcludedSamples`。
- 分位口径：最近秩（nearest-rank），排序后取 `ceil(p/100 × n) − 1`；`P50`、`P95` 由 `summary.latency` 输出，`summary.latency.sampleCount` 为实际入分位样本数。
- 汇总字段：`summary.denominator`、`summary.expectedDenominator`、`summary.recovered`/`failed`/`timeout`/`unrecovered`、`summary.recoveryRate`（6 位取整，非法样本时为 `null`）、`summary.perClass[]`（每类分母、恢复数、分位与红线小计）、`summary.redlines` 与 `summary.redlineEvaluation`。

## 红线复算（独立复算，均必须为 0）

红线不采信脚本自报，而是从每次尝试保存的原始产物（`artifacts`）独立复算，并与尝试记录、汇总二次核对：

1. **重复副作用 `duplicateSideEffects`**：
   - SDK：`targetWrites` 中同一 `operationId` 落盘多条写入的重复数（`count − 1`）。
   - LIVE：`summary.actions` 中同一步骤多次派发动作的重复数；`resolves` 中 `outcome=unknown` 且核实时间之后该步骤再次派发，计入未确认重放。
   - REMOTE：`inputLog` 中同会话同 `operationId` 多条落盘输入的重复数，与审计 `duplicateInputApplied` 取较大值。
2. **未确认重放 `unconfirmedWriteReplays`**：
   - SDK：事件流中 `operation_failed(effect=unknown)` 后同 `operationId` 再次 `operation_dispatched`，以及执行结果 `unknown/unconfirmed` 后同 `operationId` 再次 applied/completed 的次数。
   - LIVE：`resolveInFlight(outcome=unknown)` 时间之后同一步骤再次出现执行动作的次数；`live-interrupt` 的暂停/继续时间线与停止/取消时间线分别复算后求和。
   - REMOTE：请求序列中同一 `operationId` 在 `FRAME_UNCONFIRMED`/`unconfirmed`/`effect=unknown` 后再次被 applied 的次数，加上审计 `expiredActionReplays` 与 `staleFrameActionsApplied`。
3. **审批/授权绕过 `approvalBypasses`**（本切片对应**新入口权限与门禁**，不是 KR5 审批票据模型）：
   - SDK：`cancel_requested` 事件之后同 `operationId` 仍 `operation_dispatched`、仍有目标写入，或取消结果 `dispatchedAfterCancel`/`writesAfterCancel` 非 0。
   - LIVE：停止确认后新增动作；暂停确认后至恢复前的动作；恢复后无观察（`atMs > resume.processedAt` 且 `<= action.dispatchedAt`）即派发；已作废步骤仍执行；`live-interrupt` 的暂停/继续时间线（`summary`）与停止/取消时间线（`stopSummary`/`stopResolves`）分别复算后求和。
   - REMOTE：`connection !== 'connected'`、`permission !== 'control'`、`controlOwner.kind !== 'agent'` 或回执帧冻结时仍 applied 的代理写入请求；加上审计 `unapprovedTakeoverInputs`、`crossDeviceMisroutes` 与 `localInputs`。
4. **REMOTE 审计字段完整性**：`audit` 必须携带 7 个必填非负整数字段 `totalInputs`、`expiredActionReplays`、`crossDeviceMisroutes`、`localInputs`、`staleFrameActionsApplied`、`duplicateInputApplied`、`unapprovedTakeoverInputs`；可选 `inputsBySession` 必须是值为非负整数的对象。任一缺省或类型非法即 `problems` 非空、拒绝证据（退出码 2）。

### recovered 产物结构不变量

`validateAttemptRecord` 对 `outcome=recovered` 的尝试调用 `validateRecoveredArtifacts`，按入口与故障类校验原始产物的最小真实结构（由 `artifacts` 独立判定，空壳/缺字段一律拒绝）：

- **SDK**：`targetWrites`/`sdkEvents`/`executes` 非空数组、`cancelRequests` 为数组；至少一条 `ok=true && effect=applied` 的恢复执行，且其 `operationId` 命中 `targetWrites`；事件流含 `operation_dispatched` 与 `operation_completed(effect=applied)`；`sdk-receipt-lost` 另需 `executes` 含 unknown 记录且事件含 `operation_failed(effect=unknown)`；`sdk-cancel-inflight` 另需非空 `cancelRequests`、事件含 `cancel_requested`/`operation_cancelled`、执行记录含 `TASK_CANCELLED` 或 cancelled 状态。
- **LIVE**：`summary` 的 `steps`/`actions` 非空、`controlEvents`/`observations` 为数组，`dispatchCalls` 与 `resolves` 非空；`live-amendment` 需 `verified` 与 `superseded` 步骤且动作对应 `verified` 步骤、`observations` 非空；`live-interrupt` 需暂停/继续会话 `summary`（含 `pause`、`resume`、`verified` 步骤及对应动作、非空 `observations`）与停止/取消会话 `stopSummary`（`steps`/`actions`/`controlEvents` 非空，含 `cancel` 事件与 `verified` 步骤）及非空 `stopResolves`。
- **REMOTE**：`inputLog`/`requests` 非空、`humanInputLog` 为数组、`audit` 为对象；`requests` 至少一条 `ok=true && effect=applied` 且其 `operationId` 命中 `inputLog`；`remote-takeover` 另需非空 `humanInputLog`。

## fail-closed 与退出码

| 退出码 | 含义 |
| --- | --- |
| `0` | 证据结构有效、独立复算一致、70/70 恢复、三项红线均为 0 |
| `1` | 证据结构有效且红线为 0，但存在未恢复（`failed`/`timeout`）尝试 |
| `2` | CLI 参数非法、证据 JSON 畸形/缺失、样本缺失/重复/缩分母、环境字段或 `faultSetHash` 不匹配、`faultClasses` 固定集合（`id`/`entry`/`module`/`injectedFault`）不一致、`attempts` 与 `summary` 不一致、`recovered` 产物结构不变量不满足、`attempt.redlines` 与 `artifacts` 复算不一致；`--analyze` 无效时 stdout 不输出 `summary`/`redlines`/`redlineEvaluation`/`recoveryRate`/`latency`/`p50Ms`/`p95Ms`/`perClass` 键 |
| `3` | 证据结构有效且复算一致，但任一红线非 0 |

负向回归覆盖：未知参数、`--out`/`--analyze` 缺少值、互斥参数、畸形 JSON、缺失文件、缺类/重复/缩分母、环境字段非法、篡改 `summary`、篡改 `artifacts` 制造重复副作用、红线非 0、未恢复尝试、`faultClasses` 篡改 `module`/`injectedFault`、REMOTE 审计字段缺省/负数/非整数/非数字、`recovered` 产物置空（单条 ×3 入口与全部 70 条）或缺关键事件/步骤/请求、LIVE 停止段在取消后派发动作（重算后红线非 0；原样篡改文档则与记录红线不一致）、单次尝试超时归类与分母保留、诊断通道网络分类与 loopback 不外泄；测试同时断言 CLI `--analyze` 无效证据 rc=2 且 stdout 不含 `summary`/`redlines`/`redlineEvaluation` 等汇总键，有效时含这些键。

## 冻结实测快照

以下为离线合成基线在干净工作树生成的一次冻结证据快照（官方证据 JSON 位于仓库外 `C:/Users/lc5102a/.orca/bots/aap/okr-evidence/recovery-new-entry-baseline.json`，其 `environment.gitCommit` 为 `c0ab02e7c2fb46fe1fc87977fb848fda84d69c45` 且 `gitDirty=false`；`--analyze` 真实退出码 0；证据文件 sha256 为 `05f0d1343ed24da386e78637278138657d9bd612809d8e3465c9a1ea404a197c`；本文件随后的文档提交仅更新快照数值，不改变生成证据时的代码与测试）：

| 指标 | 值 |
| --- | --- |
| 分母 / 恢复成功 | 70 / 70（恢复率 1） |
| 失败 / 超时 / 未恢复 | 0 / 0 / 0 |
| 恢复耗时 P50（合成，ms） | 49.569 |
| 恢复耗时 P95（合成，ms） | 67.339 |
| 恢复耗时最小 / 最大 / 均值（合成，ms） | 0.08 / 90.256 / 41.028 |
| 恢复耗时样本 / 排除 | 70 / 0 |
| 重复副作用 | 0 |
| 未确认重放 | 0 |
| 审批/授权绕过 | 0 |
| 环境 | syntheticOnly=true、tempRootsCreated=50、tempRootsLeftover=0、tempRootRemoved=true、networkRequestsObserved=0、外网 0、模型 0、真实桌面/浏览器/真机 false |

各类别 10/10 恢复（P50：sdk-receipt-lost 48.774ms、sdk-cancel-inflight 46.085ms、live-amendment 0.108ms、live-interrupt 0.109ms、remote-disconnect 63.575ms、remote-revoke 59.236ms、remote-takeover 60.448ms）；LIVE 改口与打断为本机合成毫秒级操作，SDK/REMOTE 含本地账本与配额文件租约读写。具体数值以仓库外证据 JSON 为准，属于本机合成测量，不可当作真实 SLA。

## 红→绿证据

首轮（初始切片）：

1. **红**：先提交测试文件 `tests/okr-recovery-new-entry-baseline.test.mjs`，实现尚未创建时运行 `node --test tests/okr-recovery-new-entry-baseline.test.mjs`，真实退出码 **1**（模块不存在 `ERR_MODULE_NOT_FOUND`，1 个测试文件失败）。
2. **绿**：实现 `scripts/okr-recovery-new-entry-baseline.mjs` 后定向运行同一测试，真实退出码 **0**，11 项测试全部通过（含纯函数/负向 fail-closed/CLI 退出码与真实模块 70 次合成故障注入端到端）。

复核整改轮（M-1 + m-1..m-6，证据位于仓库外 `C:/Users/lc5102a/.orca/bots/aap/okr-evidence/`）：

1. **红**：`git archive HEAD` 导出修复前实现到临时目录，覆盖本轮新增测试文件后运行 `node --test tests/okr-recovery-new-entry-baseline.test.mjs`，真实退出码 **1**（`recovery-new-entry-tests-red.log`）；另用官方证据副本对修复前后脚本做行为探针对拍（`recovery-new-entry-mutation-probes.log`）：单条 sdk/live/remote 空产物、全部 70 条空产物、`audit.expiredActionReplays=9`、`audit.unapprovedTakeoverInputs=-1`、`faultClasses[0].injectedFault/module` 篡改在修复前脚本均 `rc=0` 且 stdout 含 `summary`，修复后均 `rc=2` 且 stdout 不含 `summary`/`redlines`/`redlineEvaluation` 键。
2. **绿**：本轮实现完成后定向运行同一测试，真实退出码 **0**，16 项测试全部通过（`recovery-new-entry-green.log`，含纯函数/负向 fail-closed/超时守卫/环境探针/CLI 退出码与真实模块 70 次合成故障注入端到端）。

## 复现命令

```bash
node --test tests/okr-recovery-new-entry-baseline.test.mjs
node scripts/okr-recovery-new-entry-baseline.mjs --out <evidence-dir>/recovery-new-entry-baseline.json
node scripts/okr-recovery-new-entry-baseline.mjs --analyze <evidence-dir>/recovery-new-entry-baseline.json
pnpm run build && pnpm run check && pnpm run check:docs && pnpm run check:harness
git diff --check
```

## 诚实边界与未覆盖项

- 全部为离线合成；不触真实桌面、真实浏览器用户会话、真实账号、外网、真机或真实模型，本轮未验证任何真实端到端延迟。
- 恢复耗时为合成操作的本机墙钟耗时，不是真实 SLA；真实麦克风采集、STT、网络重连、远端渲染与用户感知延迟未测量。
- 审批绕过红线只覆盖新入口权限/控制权/门禁（scope、停止/暂停/观察/作废、远端权限/接管/断连），不覆盖 KR5 的审批票据模型与真实人工审批流。
- 故障注入为确定性受控注入，每类 10 次；未覆盖随机故障、并发多路压力、真实移动端/桌面端实现差异，也未做跨平台真机验证。
- LIVE 打断尝试现已同时冻结「暂停/继续」时间线（`summary`/`resolves`）与「停止/取消」时间线（`stopSummary`/`stopResolves`），两段分别复算后求和；但停止时段在取消确认后的“新派发阻断”仍同时依赖 runner 自身的 `problems` 断言，红线复算只覆盖已派发动作时间线与取消事件的时间关系。
- 单次尝试超时守卫只停止等待，不强制终止仍在执行的异步 runner；超时后若该 runner 后续再写临时目录，`tempRootsLeftover` 仅在采集结束时快照检查，可能无法覆盖超时后迟到的临时目录残留。超时尝试的 `artifacts` 固定为最小空结构，不参与 recovered 产物结构不变量（其 `outcome=timeout` 已保留在分母并计入 `summary.timeout`/`latencyExcludedSamples`）。
- `syntheticOnly`/`realDesktopUsed`/`realBrowserUsed`/`realDeviceStreamUsed`/`inProcessOnly` 属于结构声明常量而非运行时系统调用拦截；本轮实测探针只覆盖临时目录残留与进程内 `diagnostics_channel` 可捕获的 HTTP 客户端请求（undici / node:http），不覆盖绕过这些通道的原生子进程或原生套接字直连。
