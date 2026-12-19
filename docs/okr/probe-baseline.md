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
- **全局 P95 / max 不得用作比较基准**：场景 6 的延迟由合成 300ms 超时常数主导（首轮实测场景 6 p50/p95 = 310.87/325.30ms，其余五场景 p95 ≤ 31.29ms），会把全局 P95 抬到 313.62ms，掩盖真实探查耗时。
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

任意场景的载荷不满足判定即记为该次尝试失败（`status: "error"`，`errorCode: "SCENARIO_ASSERTION_FAILED"`），不会静默跳过。场景 6 的两条路径按预期出现时，该次尝试 `status` 仍为 `ok`，同时带 `expectedTimeout` / `expectedError` 标记与原文（见 §1.1）。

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

## 6. Q1 冻结数值（首轮实测）

来源：首轮 180/180 成功运行证据（提交 `65245d4`，`gitDirty=false`，Chrome `158.0.8127.108`，Node `v24.19.0`，`startedAt=2026-12-19T20:18:43.604Z`，`durationMs=20387.38`，清理核验 `browserClosed/childExited/profileRemoved=true`、`residualProcesses=0`）。

| 口径 | 样本 | P50 | P95 | max | min | mean |
| --- | --- | --- | --- | --- | --- | --- |
| 全局（全部场景） | 180 | 9.87 | 313.62 | 325.52 | 0.88 | 59.06 |
| 比较基准（剔除场景 6） | 150 | 1.84 | 25.43 | 40.94 | 0.88 | 8.42 |

- 全局口径 180 次：`ok=180`、`timeout=0`、`error=0`，成功率 1.0。
- 比较基线 150 次的数值由同一份证据按同一 nearest-rank 口径重算得到；全局 P95=313.62ms / max=325.52ms 由场景 6 的合成 300ms 超时常数主导，**不得**用作 Q3/年末比较基准。
- 逐场景（各 n=30，全部 `ok`）：

| 场景 | P50 | P95 | max | mean |
| --- | --- | --- | --- | --- |
| `ax-tree-structure` | 16.33 | 17.90 | 18.18 | 16.44 |
| `interactive-element-locate` | 1.53 | 3.33 | 4.53 | 1.75 |
| `table-text-extract` | 0.97 | 1.21 | 3.02 | 1.06 |
| `iframe-shadow-probe` | 1.62 | 4.04 | 10.83 | 2.12 |
| `scroll-then-locate` | 19.97 | 31.29 | 40.94 | 20.76 |
| `timeout-error-path` | 310.87 | 325.30 | 325.52 | 312.25 |

- 首轮证据早于 §1.1 的预期/原始口径拆分，因此不含 `expectedTimeout` / `expectedError` / `timeoutText` / `errorText` 字段；按设计，场景 6 的 30 次尝试在重跑后应记 `expectedTimeout=30`、`expectedError=30`、`unexpectedTimeout=0`、`unexpectedError=0`、`rawTimeoutCount=30`、`rawErrorCount=30`。**重跑后须用新证据刷新本节数值。**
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
