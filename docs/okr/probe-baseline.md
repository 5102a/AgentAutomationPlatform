# 浏览器探查基线（AAP-OKR-PROBE-01 / KR4 Q1）

本文冻结 KR4 Q1 的浏览器探查基线口径与复现方式。基线工具：`scripts/okr-probe-baseline.mjs`；纯函数回归：`tests/okr-probe-baseline.test.mjs`。

## 1. 冻结口径（Q1）

Q1 只冻结以下指标，**不对 Q3 或年末目标做达标判定**：

| 指标 | 定义 |
| --- | --- |
| P50 / P95 / max（ms） | 探查请求发出到结果返回的耗时；最近秩（nearest-rank）分位数，与 `mcp/browser_task/benchmarks/run.mjs` 同口径 |
| 超时率 | `timeout / total`；引擎级 CDP 超时、探针超时或单次尝试超过 20s 硬上限 |
| 错误率 | `(error + failed) / total`；准备阶段失败、协议错误、断言不符、结果校验失败均计入 |

分母 = 全部真实尝试（6 场景 × 30 = 180）。**失败、超时、错误一律留在分母里并计为失败**，分母不得为 0 或缩小；分位数样本覆盖全部 180 次尝试（含失败尝试）。

## 2. 场景与判定

| # | 场景 ID | 探查内容 | 通过判定 |
| --- | --- | --- | --- |
| 1 | `ax-tree-structure` | CDP `Accessibility.getFullAXTree` + 纯函数 AX 摘要 | 节点数 ≥ 60、具名节点 ≥ 10，含 `heading` 与 `button` 角色 |
| 2 | `interactive-element-locate` | `extractInteractiveMapInPage`（穿透开放 Shadow DOM 与同源 Iframe） | 控件 ≥ 5，命中 `#primary-action`、Shadow 按钮与 Iframe 按钮 |
| 3 | `table-text-extract` | `executeReadOnlyProbe` + `helpers.table` / `text` / `title` | 标题、`Metric\|Value` 表头、12 行、首行与摘要文本一致 |
| 4 | `iframe-shadow-probe` | 主文档 `helpers.frames()` + `#shadow-host >>> #shadow-action`，再以 `frame: '#child-frame'` 作用域探查 | 同源 Iframe 1 个、Shadow 文本与 Iframe 标题/按钮文本一致 |
| 5 | `scroll-then-locate` | 探针内 `scrollIntoView` + 两帧 `requestAnimationFrame` 后读取 `#tail-target` 文本与视口几何 | `scrollTop > 200` 且目标落入视口内 |
| 6 | `timeout-error-path` | 4s 忙循环配 300ms 引擎级超时（必须表现为超时），随后读取不存在的 `#absent-control`（必须报 `PROBE_SELECTOR_MISSING`） | 两条路径都按预期出现；否则记错误 |

任意场景的载荷不满足判定即记为该次尝试失败（`status: "error"`，`errorCode: "SCENARIO_ASSERTION_FAILED"`），不会静默跳过。

## 3. 测量点与隔离

- **测量点**：从发出场景探查请求（CDP 命令或 AAP 探针调用）到结果返回；页面导航与就绪等待属于 setup，单列 `stage: "setup"`，仅在 setup 失败时以其墙钟时间计入分母样本。
- **隔离浏览器**：`--headless=new --no-first-run --no-default-browser-check --disable-gpu --disable-extensions`，独立临时 profile（`mkdtemp`，前缀 `aap-okr-probe-`），`--remote-debugging-port=0`，`--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1`。
- **网络**：fixture 由进程内 `node:http` 服务在 `127.0.0.1` 随机端口提供，页面不含外链资源。
- **探查链路**：复用 `mcp/browser_task/browser-readonly-probe.mjs`（`executeReadOnlyProbe` / `validateReadOnlyProbeCode`）、`mcp/browser_task/browser-interactive-map.mjs`（`extractInteractiveMapInPage`）与 `mcp/browser_task/stagehand-navigation-heal.mjs`（`evaluateWithContextHeal`），经原生 CDP（Node 全局 `WebSocket`）驱动。本环境未安装 `node_modules`，MCP stdio 服务端与需要付费模型的 L2 浏览器代理均不可用，故不经过 MCP stdio。
- **只读护栏**：所有探针代码在启动前通过 `validateReadOnlyProbeCode` 静态校验，并验证凭证读取（`document.cookie`）被 `READ_ONLY_PROBE_REJECTED` 拦截。

## 4. Fail-closed 清单

以下情况均以非零退出且**不写出报告**：

- 未知参数、`--out` 缺值、`--self-test` 与 `--json`/`--out` 混用（退出码 2）；
- 探查模块缺失、只读护栏未生效、未找到 Chrome、无法读取完整 git 提交哈希；
- 任一场景尝试数 < 30、总尝试数 < 180、场景集合与冻结集合不一致；
- 尝试记录畸形（状态非法、耗时非有限数、重复序号、跳号）；
- 清理未核验（浏览器未关闭、子进程未退出、临时 profile 未删除、残留进程数非 0）。

基线尝试本身失败不会让运行失败（失败是数据），但样本缩水或清理异常绝不产出有效报告。

## 5. 复现

```powershell
node scripts/okr-probe-baseline.mjs --self-test
node scripts/okr-probe-baseline.mjs --json --out "$env:USERPROFILE\.orca\bots\aap\okr-evidence\probe-browser-6x30.json"
```

- `--self-test`：只跑纯函数自检（不启动浏览器、不写文件）。
- `--json`：将完整报告输出到 stdout；`--out <path>`：同时写入文件（目录自动创建）。
- 报告字段：`schema`、`measurement`、`environment`（git 提交与脏标记、Node、Chrome 版本与路径、模式与隔离标记、场景集哈希与 fixture 哈希、只读护栏）、`coverage`、`summary`（全局与逐场景 P50/P95/max、超时率、错误率）、`attempts`（逐次记录）、`cleanup`、`limitations`。

## 6. 未覆盖的阻塞项

| 项目 | 状态 | 说明 |
| --- | --- | --- |
| Desktop AX（3 应用 × 30 = 90 次） | `blocked_not_measured` | 受 HOST-SAFE-01 约束：本机禁止真实桌面抓屏、输入注入与显示模式切换。本轮 0 次尝试，不进浏览器基线分母，也不以 mock 替代 |

## 7. 已知限制

- 样本来自同一主机、同一 Chrome 进程的串行探查，不代表跨机器或跨版本分布。
- 本基线只覆盖浏览器探查；桌面/显卡/权限差异不在口径内。
- 隔离无头模式不含扩展与用户登录态，与真实登录态浏览器会话的耗时不具可比性。
