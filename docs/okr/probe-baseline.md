# 浏览器探查基线（AAP-OKR-PROBE-01 / KR4 Q1）

本文冻结 KR4 Q1 的浏览器探查基线口径与复现方式。基线工具：`scripts/okr-probe-baseline.mjs`；纯函数回归：`tests/okr-probe-baseline.test.mjs`。

## 1. 冻结口径（Q1）

Q1 只冻结以下指标，**不对 Q3 或年末目标做达标判定**：

| 指标 | 定义 |
| --- | --- |
| P50 / P95 / max（ms） | 探查请求发出到结果返回的耗时；最近秩（nearest-rank）分位数，与 `mcp/browser_task/benchmarks/run.mjs` 同口径 |
| 成功率 | `ok / total` |
| 超时率（头条） | `unexpectedTimeout / total`，即 `summary.unexpectedTimeoutRate`；引擎级 CDP 超时、探针超时或单次尝试超过 20s 硬上限 |
| 错误率（头条） | `unexpectedError / total`，即 `summary.unexpectedErrorRate`；准备阶段失败、协议错误、断言不符、结果校验失败均计入 |
| 超时率（原始） | `rawTimeoutCount / total`，即 `summary.rawTimeoutRate`；含场景 6 设计上的预期超时 |
| 错误率（原始） | `rawErrorCount / total`，即 `summary.rawErrorRate`；含场景 6 设计上的预期错误 |

状态集合只有 `ok` / `timeout` / `error` 三种（`STATUSES`），不存在 `failed` 状态；错误率口径即 `error / total`（预期项除外，见下）。

分母 = 全部真实尝试（6 场景 × 30 = 180）。**失败、超时、错误一律留在分母里并计为失败**，分母不得为 0 或缩小。

### 1.1 场景 6 的预期故障豁免

场景 6 `timeout-error-path` 的两条故障路径是**被测能力本身**：4s 忙循环配 300ms 引擎级超时必须表现为超时，读取不存在的选择器必须报 `PROBE_SELECTOR_MISSING`。这两类出现属于预期，按以下规则处理：

- 逐次记录带 `expectedTimeout` / `expectedError` 布尔标记与 `timeoutText` / `errorText` 原文（原文上限 2000 字符，超出显式标注 `[truncated]`）；
- **头条口径**（`unexpectedTimeoutRate` / `unexpectedErrorRate`）只统计非预期失败，预期项不稀释头条；
- **原始口径**（`rawTimeoutCount` / `rawErrorCount` / `rawTimeoutRate` / `rawErrorRate`）含预期项，与头条口径**同时输出**，不隐藏任何一次失败；
- 恒等式 `rawTimeoutCount = unexpectedTimeout + expectedTimeout`、`rawErrorCount = unexpectedError + expectedError` 由闸门强制校验，原始计数永不超过分母。

### 1.2 两套全局分位数与比较基准

全局延迟分位数**输出两套**：

| 口径 | 样本 | 用途 |
| --- | --- | --- |
| `summary.latencyMs` | 全部 180 次（含场景 6） | 完整性口径：样本数必须等于总分母 |
| `summary.comparisonBaseline.latencyMs` | 剔除 `timeout-error-path` 后的 5 场景 × 30 = 150 次 | **Q3 / 年末 0.70x / 0.50x 的唯一比较基准** |

- `summary.comparisonBaseline` 同时带 `scenarioIds`、`excludedScenarioIds`、`excludedReason`、`attempts` 与 `latencyMs`，闸门校验其场景集合恰为 5 个非合成场景、分母 ≥ 150、样本数等于分母、分母等于所含场景分母之和。
- **全局 P95 / max 不得用作比较基准**：场景 6 的延迟由合成 300ms 超时常数主导（实测场景 6 p50/p95 = 308.26/311.19ms，其余五场景 p95 ≤ 29.01ms），会把全局 P95 抬到 309.14ms，掩盖真实探查耗时。
- 逐场景 P50/P95/max 始终单独输出（`summary.perScenario[].latencyMs`）。

## 2. 场景与判定

| # | 场景 ID | 探查内容 | 通过判定 |
| --- | --- | --- | --- |
| 1 | `ax-tree-structure` | CDP `Accessibility.getFullAXTree` + 纯函数 AX 摘要 | 节点数 ≥ 60、具名节点 ≥ 10，含 `heading` 与 `button` 角色 |
| 2 | `interactive-element-locate` | `extractInteractiveMapInPage`（穿透开放 Shadow DOM 与同源 Iframe） | 控件 ≥ 5，命中 `#primary-action`、Shadow 按钮与 Iframe 按钮 |
| 3 | `table-text-extract` | `executeReadOnlyProbe` + `helpers.table` / `text` / `title` | 标题、`Metric\|Value` 表头、12 行、首行与摘要文本一致 |
| 4 | `iframe-shadow-probe` | 主文档 `helpers.frames()` + `#shadow-host >>> #shadow-action`，再以 `frame: '#child-frame'` 作用域探查 | 同源 Iframe 1 个、Shadow 文本与 Iframe 标题/按钮文本一致 |
| 5 | `scroll-then-locate` | 探针内 `scrollIntoView` + 两帧 `requestAnimationFrame` 后读取 `#tail-target` 文本与视口几何 | `scrollTop > 200` 且目标落入视口内 |
| 6 | `timeout-error-path` | 4s 忙循环配 300ms 引擎级超时（必须表现为超时），随后读取不存在的 `#absent-control`（必须报 `PROBE_SELECTOR_MISSING`） | 两条路径都按预期出现；否则记错误 |

任意场景的载荷不满足判定即记为该次尝试失败（`status: "error"`，`errorCode: "SCENARIO_ASSERTION_FAILED"`），不会静默跳过。场景 6 的两条路径按预期出现时，该次尝试 `status` 仍为 `ok`，同时带 `expectedTimeout` / `expectedError` 标记与原文（见 §1.1）；若整次尝试失败（`status` 非 `ok`），预期标记会被清空并按非预期失败计入，证据中若出现预期标记与非 `ok` 状态并存则被 `EXPECTED_FAULT_STATUS_CONFLICT` 拒绝。

## 3. 测量点与隔离

- **测量点**：从发出场景探查请求（CDP 命令或 AAP 探针调用）到结果返回；页面导航与就绪等待属于 setup，单列 `stage: "setup"`，仅在 setup 失败时以其墙钟时间计入分母样本。
- **隔离浏览器**：`--headless=new --no-first-run --no-default-browser-check --disable-gpu --disable-extensions`，独立临时 profile（`mkdtemp`，前缀 `aap-okr-probe-`），`--remote-debugging-port=0`，`--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1`。
- **网络**：fixture 由进程内 `node:http` 服务在 `127.0.0.1` 随机端口提供，页面不含外链资源。
- **探查链路**：复用 `mcp/browser_task/browser-readonly-probe.mjs`（`executeReadOnlyProbe` / `validateReadOnlyProbeCode`）、`mcp/browser_task/browser-interactive-map.mjs`（`extractInteractiveMapInPage`）与 `mcp/browser_task/stagehand-navigation-heal.mjs`（`evaluateWithContextHeal`），经原生 CDP（Node 全局 `WebSocket`）驱动。本环境未安装 `node_modules`，MCP stdio 服务端与需要付费模型的 L2 浏览器代理均不可用，故不经过 MCP stdio。
- **只读护栏**：所有探针代码在启动前通过 `validateReadOnlyProbeCode` 静态校验，并验证凭证读取（`document.cookie`）被 `READ_ONLY_PROBE_REJECTED` 拦截。
- **超时分类**：`isTimeoutError` 只认显式超时码（`CDP_TIMEOUT` / `ATTEMPT_DEADLINE` / `PROBE_TIMEOUT`）与超时语义消息；CDP 裸 `Internal error` **不再**按消息归为超时，仅当本次请求显式带了引擎级 `timeout` 参数（`engineTimeoutRequested`）时才视为 V8 强中断超时。

## 4. Fail-closed 清单

以下情况均以非零退出且**不写出报告**：

- 未知参数、`--out` 缺值、`--self-test` 与 `--json`/`--out` 混用（退出码 2）；
- 探查模块缺失、只读护栏未生效、未找到 Chrome、无法读取完整 git 提交哈希；
- 任一场景尝试数 < 30、总尝试数 < 180、场景集合与冻结集合不一致；
- 尝试记录畸形（状态非法、耗时非有限数、重复序号、跳号）；
- `expectedTimeout` / `expectedError` 非布尔值，或在 `timeout-error-path` 以外的场景上为 `true`（`UNEXPECTED_FAULT_FLAG`）；
- `expectedTimeout` / `expectedError` 为 `true` 但 `status` 不是 `ok`（`EXPECTED_FAULT_STATUS_CONFLICT`），或 summary 中 `unexpectedTimeout ≠ timeout` / `unexpectedError ≠ error`（`COUNT_MISMATCH`）；
- 出现超时或错误（含预期项）却未保留 `timeoutText` / `errorText` 原文（`RAW_TEXT_MISSING`）；
- 原始计数与 `unexpected + expected` 恒等式不符，或原始计数超过分母；
- 比较基线缺失、场景集合不是 5 个非合成场景、分母 < 150 或样本数与分母不一致；
- 清理未核验（浏览器未关闭、子进程未退出、临时 profile 未删除、残留进程数非 0）。

基线尝试本身失败不会让运行失败（失败是数据），但样本缩水或清理异常绝不产出有效报告。

## 5. 复现

```powershell
node scripts/okr-probe-baseline.mjs --self-test
node scripts/okr-probe-baseline.mjs --json --out "$env:USERPROFILE\.orca\bots\aap\okr-evidence\probe-browser-6x30.json"
```

- `--self-test`：只跑纯函数自检（不启动浏览器、不写文件）。
- `--json`：将完整报告输出到 stdout；`--out <path>`：同时写入文件（目录自动创建）。
- 报告字段：`schema`、`measurement`（测量点、分位数口径、状态集合、头条/原始口径说明、原文保留上限、比较基准说明）、`environment`（git 提交与脏标记、Node、Chrome 版本与路径、模式与隔离标记、场景集哈希与 fixture 哈希、只读护栏）、`coverage`、`summary`（全局两套分位数、逐场景分位数、预期/非预期/原始计数与比率、`comparisonBaseline`）、`attempts`（逐次记录，含 `expectedTimeout` / `expectedError` / `timeoutText` / `errorText`）、`cleanup`、`limitations`。

## 6. Q1 冻结数值（实测）

来源：180/180 成功运行证据 `probe-browser-6x30.json`（sha256 `ac3889808c26a52c02aa5bf940e8dd24565c61f56b5e2af3b54a547376bf2148`，96250 字节；提交 `3b555af379133b6e2e9ebfb08fa267e90c36a04e`，`gitDirty=false`，Chrome `158.0.8127.108`，Node `v24.19.0`，`startedAt=2026-12-19T21:34:27.393Z`，`finishedAt=2026-12-19T21:34:47.701Z`，`durationMs=20307.89`，清理核验 `browserClosed/childExited/profileRemoved=true`、`residualProcesses=0`；首轮证据已备份为 `probe-browser-6x30.round1-superseded.json`）。

| 口径 | 样本 | P50 | P95 | max | min | mean |
| --- | --- | --- | --- | --- | --- | --- |
| 全局（全部场景） | 180 | 8.13 | 309.14 | 317.19 | 0.76 | 58.47 |
| 比较基准（剔除场景 6） | 150 | 2.34 | 23.18 | 30.29 | 0.76 | 8.41 |

- 全局口径 180 次：`ok=180`、`timeout=0`、`error=0`；`successRate=1`、`unexpectedTimeoutRate=0`、`unexpectedErrorRate=0`。
- 预期/原始计数：`expectedTimeout=30`、`expectedError=30`、`unexpectedTimeout=0`、`unexpectedError=0`、`rawTimeoutCount=30`、`rawErrorCount=30`，对应 `rawTimeoutRate=0.166667`、`rawErrorRate=0.166667`（30/180，全部来自场景 6 设计上的预期故障）；`rawTimeoutCount = unexpectedTimeout + expectedTimeout` 与 `rawErrorCount = unexpectedError + expectedError` 均成立。
- 全局 P95=309.14ms / max=317.19ms 由场景 6 的合成 300ms 超时常数主导，**不得**用作 Q3/年末比较基准；比较基准使用剔除场景 6 后的 150 次口径。
- 逐场景（各 n=30，全部 `ok`）：

| 场景 | P50 | P95 | max | min | mean |
| --- | --- | --- | --- | --- | --- |
| `ax-tree-structure` | 17.02 | 20.69 | 21.44 | 16.22 | 17.33 |
| `interactive-element-locate` | 1.55 | 3.61 | 6.28 | 1.36 | 1.97 |
| `table-text-extract` | 0.97 | 3.69 | 8.51 | 0.76 | 1.44 |
| `iframe-shadow-probe` | 1.72 | 3.25 | 6.91 | 1.39 | 2.05 |
| `scroll-then-locate` | 19.49 | 29.01 | 30.29 | 8.13 | 19.26 |
| `timeout-error-path` | 308.26 | 311.19 | 317.19 | 305.73 | 308.75 |

- 场景 6 的 30 次尝试逐次核对：`status=ok` 30/30、`expectedTimeout=true` 30/30、`expectedError=true` 30/30；`timeoutText` 全部为 `Internal error`（300ms 引擎级超时），`errorText` 全部为 `PROBE_SELECTOR_MISSING: #absent-control` 的原始错误文本。
- Desktop AX：`blocked_not_measured`，`attempts=0`，`denominatorIncluded=false`（见 §7）。

## 7. 未覆盖的阻塞项

| 项目 | 状态 | 说明 |
| --- | --- | --- |
| Desktop AX（3 应用 × 30 = 90 次） | `blocked_not_measured` | 受 HOST-SAFE-01 约束：本机禁止真实桌面抓屏、输入注入与显示模式切换。本轮 0 次尝试，不进浏览器基线分母，也不以 mock 替代 |

## 8. 已知限制

- 样本来自同一主机、同一 Chrome 进程的串行探查，不代表跨机器或跨版本分布。
- 本基线只覆盖浏览器探查；桌面/显卡/权限差异不在口径内。
- 隔离无头模式不含扩展与用户登录态，与真实登录态浏览器会话的耗时不具可比性。
- 场景 6 的延迟是合成超时（300ms 引擎超时 + 忙循环）而非真实探查耗时，只用于验证超时/错误路径，不参与比较基准。
