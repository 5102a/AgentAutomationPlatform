# 双 Chrome Profile 并发隔离与 Header 泳道 E2E

本基线补齐 KR1.6（WEB-04 / WEB-05）缺失的**真实 headless 双 Chrome Profile 并发**证据：不是 mock worker，而是同时启动两个相互隔离的临时 `--user-data-dir` Chrome 实例，加载仓库真实扩展（`mcp/browser_task/stagehand-extension/`）与真实 `worker.js`，驱动真实 Service Worker、真实 `declarativeNetRequest` 会话规则和真实 `chrome.debugger` CDP。

- 入口脚本：`scripts/okr-profile-isolation-e2e.mjs`
- 纯函数/摘要/CLI 回归：`tests/okr-profile-isolation-e2e.test.mjs`
- Worker 失败路径回归：`mcp/browser_task/profile-header-isolation.test.mjs`
- 结构化证据默认写到仓库外路径（通过 `--out` 指定），不提交进仓库。

## 目标与判定

| 用例 | 验证内容 |
| --- | --- |
| WEB-04 | 两 Profile 并发时会话/标签/Cookie/localStorage/sessionStorage/托管账本不串线；终止其中一个 Profile 后另一个继续成功操作。 |
| WEB-05 | 两 Profile 各自使用独立 Header Profile 落盘文件、手动 Header DNR 规则与 scoped lane 规则；fixture 服务器逐请求记录实收头，断言只带自身 Header 且零跨线串用。 |
| DNR-01 | 子标签关闭、重复开/关、`open_tab` 失败路径、任务停止后 scoped 规则被清理；规则不叠加、重复规则 ID 为 0、无跨 Profile 规则残留。 |
| CLEANUP-01 | 临时 profile/扩展副本目录删除、Chrome 进程树退出且按唯一 marker 统计残留为 0、fixture/桥接服务关闭、网络仅回环。 |

脚本输出的 JSON 摘要（`schema: "aap.profile-isolation-e2e"`，`version: 1`）包含 `cases`、`invariants`、`failed`、`summary`、`cleanup`、`network`、`runtime`、`config`、`commit` 字段；`validateSummary` 对计数守恒、通过态零残留、`dnrScopedRulesAfterTaskClose`、`commit`/`runtime`/`config`/`network` 结构、失败 invariant 必须带 `error`、清理完整性等执行 fail-closed 校验。唯一允许的稳定状态是 `ok === passed === true`；任一失败、缺失 invariant 或清理残留都会以非零退出。

## 运行架构

1. **临时隔离目录**：每个 Profile 创建唯一 marker 目录（`user-data` 与扩展副本），Chrome 参数包含 `--headless=new`、`--remote-debugging-port=0`、`--disable-gpu`、`--user-data-dir=<temp>`、`--no-first-run` 与网络隔离参数；两个 Profile 并发启动。
2. **真实扩展加载**：Chrome 158 上 `--load-extension` 不再可靠，脚本使用 `--enable-unsafe-extension-debugging` + CDP `Extensions.loadUnpacked({ path })` 加载临时扩展副本；校验扩展 ID 与 `manifest.json` 的 `key` 派生值一致（`bmkplgjdhmffemhekfojlngboolcnfaf`，版本 `1.3.11`）。
3. **Native Port 边界垫片**：不修改 HKCU 注册表、不安装系统 Native Messaging Host。临时扩展副本中仅把 `worker.js` 唯一一处 `port = chrome.runtime.connectNative(HOST);` 替换为 loopback WebSocket 客户端垫片（`__aapLoopbackConnectNative`），JSON 帧协议与真实 Native Port 一致（`request`/`reply`/`event`/`status`/`header_profiles_*`）。原扩展与 `worker.js` 仓库文件不变；垫片只在本机 `127.0.0.1` 随机端口通信并带随机 token 与 profile 参数校验。摘要中记录 `bridgeMode`、替换次数、替换前后 `worker.js` SHA-256。
4. **Header Profile 真实落盘**：使用 `mcp/shared/header-profiles.mjs` 的写读 API 分别写入两个 provider 的 `stagehand-native-<provider>.headers.json`，通过 `mcp/browser_task/lane-headers.mjs` 的真实解析器解析 `lanePreset` 与 `laneUrlPrefixes`，验证同名修改在指定 provider 时隔离、未指定 provider 时因多个 Chrome Profile 拒绝歧义。
5. **DNR 内省**：附加扩展 Service Worker target，通过 `Runtime.evaluate` 读取 `chrome.declarativeNetRequest.getSessionRules()`、`chrome.storage.local.get(null)`、`chrome.tabs.query({})`，逐阶段断言规则 ID、优先级、`tabIds`、`regexFilter`、Header 映射与手动规则的 `excludedTabIds`。
6. **fixture 服务**：HTTP 服务只绑定 `127.0.0.1:0`，记录每个请求的序号、路径、`Host` 与全部请求头；脚本不访问任何外网地址，Chrome 启动参数附加 `--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost`、`--no-proxy-server`、`--disable-background-networking` 等隔离项，并要求所有到达 fixture 的请求 `Host` 精确匹配 `127.0.0.1:<port>`。

## 20 个不变量

| 用例 | 不变量 ID | 断言要点 |
| --- | --- | --- |
| WEB-04 | `web04.extension_loaded_both` | 两 Profile 均加载真实扩展、握手包含 lane/header/多标签能力、补充垫片状态披露。 |
| WEB-04 | `web04.cookie_storage_isolated` | A 写入 Cookie/localStorage/sessionStorage 后 B 初始为空；B 写入后 A 的 `/user/a/final` 仍只带自身状态；无跨 Profile 标记。 |
| WEB-04 | `web04.session_tab_ledger_isolated` | 标签 URL/ID、扩展 storage、`aapManagedTabsV1` 托管账本仅含自身 `taskId` 与自身标签，无其它 Profile 标记。 |
| WEB-04 | `web04.close_one_profile_other_continues` | A 在第二任务活跃时被硬终止并删除目录；B 的 DNR 规则不变，连续完成 `samples` 轮导航与 fetch（零失败）。 |
| WEB-04 | `web04.cookie_isolation_requests` | 最终审计中所有 `/user/*/after|final` 请求的 Cookie 断言通过，Cookie 跨 Profile 泄漏为 0。 |
| WEB-05 | `web05.header_store_files_isolated` | 两个 provider 的落盘文件路径不同、内容仅含自身标记；真实 lane 解析仅取自身 Header；未指定 provider 的同名 preset 被拒绝。 |
| WEB-05 | `web05.manual_profile_rule_isolated` | 两 Profile 的手动 Header DNR 规则（ID `200000000`）仅含各自 Header，`aapHeaderProfilesV1` 持久化的 provider 与内容仅属自身。 |
| WEB-05 | `web05.lane_scoped_rule_isolated` | A 打开任务不改变 B 规则，B 打开任务不改变 A 规则；scoped 规则仅绑定自身主标签、`regexFilter` 精确匹配自身前缀、Header 仅含自身泳道头；手动规则仅排除自身任务标签而保留用户标签。 |
| WEB-05 | `web05.concurrent_samples` | 两 Profile 并发导航并各自 fetch 自己的泳道路径与范围外路径；实收 Header 断言通过且零泄漏。 |
| WEB-05 | `web05.no_cross_line_leaks` | 最终审计所有必达路径均已观测，Header 断言全通过，跨线泄漏 0，未登记路径 0，非回环 Host 0，各泳道/用户/范围外样本齐全。 |
| DNR-01 | `dnr.child_close_cleans_rules` | A 打开子标签后出现第二条 scoped 规则并排除手动规则；B 规则不变；`chrome.tabs.remove` 后收到 `AAP.childTabClosed`（无 `cleanupError`），A 规则回到仅主任务 1 条，子标签残留 0，手动规则取消排除。 |
| DNR-01 | `dnr.repeated_apply_no_accumulation` | `samples` 轮并发打开/关闭子标签，活跃规则峰值 ≤ 2，重复规则 ID 0，每轮关闭后残留 0。 |
| DNR-01 | `dnr.failed_open_tab_cleans_rules` | 两 Profile 分别对非法/受限/失败 URL（`http://`、`not a url`、`chrome://settings/`、`file:///C:/Windows/win.ini`、Chrome Web Store）调用 `open_tab`：全部被拒绝，规则/标签/手动排除项不变，另一 Profile 规则不变。 |
| DNR-01 | `dnr.task_close_clears_scoped_rules` | A 正常停止任务后 A 的 scoped 规则归零、手动规则保留、任务标签移除、托管账本清空；B 规则与后续 fetch 仍成功且 Header 正确。 |
| DNR-01 | `dnr.final_close_clears_scoped_rules` | B 最终停止任务后 scoped 规则归零、手动规则重新作用于用户标签、`/user/b/final` 带自身手动头与 Cookie、账本清空。 |
| DNR-01 | `dnr.no_cross_profile_rule_residue` | 累计所有 DNR 快照检查：规则 Header 值与 `regexFilter` 均不含其它 Profile 标记，残留 0。 |
| CLEANUP-01 | `cleanup.temp_and_profile_dirs_removed` | 两个 profile 临时目录与临时根目录均已删除。 |
| CLEANUP-01 | `cleanup.no_residual_chrome_processes` | 两 Profile 的 Chrome 进程树退出/终止，按唯一 marker 统计残留进程为 0（Windows 使用 `Win32_Process` 命令行匹配，非 Windows 使用 `ps`）。 |
| CLEANUP-01 | `cleanup.servers_and_bridges_closed` | fixture HTTP 服务、loopback 桥接服务与所有桥接连接关闭/断开。 |
| CLEANUP-01 | `cleanup.network_loopback_only` | fixture 与桥接服务监听地址均为 `127.0.0.1`，所有观测请求 Host 精确为 `127.0.0.1:<port>`，隔离 Chrome 参数已应用。 |

## 命令、退出码与红→绿修复

### 基线命令

```bash
node scripts/okr-profile-isolation-e2e.mjs --json --out <仓库外路径>/profile-isolation-e2e.json
```

- 参数：`--out`、`--json`、`--samples`（1..20，默认 3）、`--timeout-ms`（500..120000，默认 15000）、`--chrome`、`--help`（`-h` 不受支持，按非法参数退出 2）。
- 退出码：`0` 全部不变量与清理通过；`1` 断言/运行/清理失败或找不到 Chrome（`CHROME_NOT_FOUND`）；`2` 参数错误（`INVALID_ARGS`，含 `-h`）。

本机实测（Windows，Chrome `158.0.8127.108`，扩展 `1.3.11`，Node `v24.19.0`，默认 `samples=3`）：退出码 `0`。

| 指标 | 实测值 |
| --- | --- |
| cases / invariants | 4 / 4 通过，20 / 20 通过 |
| requestsObserved | 含可选 favicon 请求，随 favicon 噪声与样本数浮动（本机默认 `samples=3` 多次实测约 40–44；favicon 单列 `ignoredFaviconCount` 且不参与断言），不硬编码固定值 |
| headerAssertionsTotal / Passed / Failed | 随 `samples` 线性变化，固定基数 28 + 每样本 8 条（`28 + 8 × samples`）：本机实测 `samples=1` 为 36/36/0、`samples=3` 为 52/52/0 |
| crossLineLeaks / headerCrossLeaks / cookieCrossLeaks | 0 / 0 / 0 |
| postDisconnectSuccesses | required 3，observed 3，failed 0 |
| childCycles | required 6，completed 6 |
| dnrMaxActiveScopedRules | 2（活跃主任务 + 当前子标签，无叠加） |
| dnrScopedRulesAfterFinalClose / childTabRuleResiduals / failedOpenRuleResiduals / crossProfileResidues / duplicateRuleIds / dnrResiduals | 0 / 0 / 0 / 0 / 0 / 0 |
| residualChromeProcesses / tempDirsRemoved | 0 / true |
| durationMs | 约 8.7 秒（本机观测，随主机负载波动） |

### 红→绿：`open_tab` 非法 URL 校验

真实 E2E 扩展失败路径时暴露既有缺陷：`worker.js` 的 `open_tab` 只依赖 `chrome.tabs.update` 校验最终导航，导致 `'not a url'`、`chrome://settings/`、`file:///...`、Chrome Web Store URL 被 Chrome 接受并创建标签/注册 scoped 规则，或留下未回收状态。修复前用同一脚本（`--samples 1`）记录红色：

- 退出码 `1`，失败 invariant `dnr.failed_open_tab_cleans_rules`，错误：`profile-a 非法 URL 的 open_tab 未被拒绝：not a url`。

最小修复：`mcp/browser_task/stagehand-extension/worker.js` 在 `open_tab` 创建标签前，对显式传入的 `requestedUrl` 复用既有 `classifyAttachableUrl` 校验（仅允许可附加的 `http(s)` URL，拒绝非 HTTP、空 URL 与 Chrome Web Store 受限 URL），失败即抛出 `Invalid child tab URL: <reason>`，不创建标签、不注册规则、不污染手动规则排除项。同步在 `mcp/browser_task/profile-header-isolation.test.mjs` 增加回归测试（基座 480），并让 E2E 的 `dnr.failed_open_tab_cleans_rules` 覆盖 5 类非法/失败 URL。

修复后实测：

- `node --test mcp/browser_task/profile-header-isolation.test.mjs` → 退出码 `0`，14 项测试全部通过（含新增回归）。
- `node scripts/okr-profile-isolation-e2e.mjs --samples 1 --json --out <路径>` → 退出码 `0`，20/20 不变量通过（headerAssertions 36/36/0）。
- 默认 `samples=3` 基线 → 退出码 `0`，数值见上表。

### 纯函数与 CLI 回归

```bash
node scripts/run-node-test.mjs tests/okr-profile-isolation-e2e.test.mjs
```

覆盖：`parseArgs` 合法/非法矩阵（含 `-h` 按非法参数拒绝）、`resolveChromePath`、`scanTextForTokens` 边界、`buildHeaderAuditPlan`、`auditRecordedRequests` 正负例（lane/manual/cookie/host/unexpected/missing）、`buildCasesFromInvariants`、`validateSummary` 正例与 fail-closed 负例矩阵（含 `dnrScopedRulesAfterTaskClose` 与 `commit`/`runtime`/`config`/`network` 结构）、`patchExtensionWorker` 唯一标记断言，以及 CLI 非法参数退出码 2（含 `-h`）、`--help` 退出码 0 与缺少 Chrome 退出码 1（不启动 Chrome）。

## 覆盖缺口与残余风险

- **真实 Native Messaging Host 未覆盖**：E2E 用临时扩展副本中的 loopback WebSocket 垫片替代 `connectNative` 边界；验证了扩展侧 JSON 协议、Service Worker、Header Profile 持久化与 DNR 行为，但不验证 `native-host` 安装/注册表、真实配对文件与 Native Host 进程启动链路（这些由既有单测与配对测试覆盖）。
- **不触碰用户真实 Chrome Profile**：两个 Profile 均为全新临时 `--user-data-dir`，不验证用户日常 Profile 中已有扩展/登录态/历史数据的迁移或兼容行为。
- **无外网真实站点验证**：脚本不访问外网，只验证本机回环 fixture 与 DNS 阻断参数下的行为；未验证真实外网请求在 `--host-resolver-rules` 下的 DNS 错误呈现或慢速网络超时行为。
- **WEB-05 非目标域与 Header Profile 运行时控制未覆盖**：非目标域只测与 fixture 同源的 `/outside/a` 与 `/outside/b` 路径，未测跨源/第三方站点；未测 Header Profile 运行时切换（provider 切换）、总开关以及单条 Header 启用/禁用。
- **平台与版本**：仅在 Windows + Chrome 158 上实测；`resolveChromePath` 为 Linux/macOS 提供常见路径候选，但未在对应平台实跑；旧版 Chrome（不支持 `--enable-unsafe-extension-debugging` / `Extensions.loadUnpacked`）不适用。
- **无头窗口差异**：使用 `--headless=new`，不验证可见窗口下的任务栏/前景窗口焦点/用户手工切换标签等交互差异。
- **直接 host 协议入口**：E2E 通过桥接直接发送 `open`/`open_tab`/`command`/`close` 请求，未走完整 MCP `direct-tools.mjs` 工具层与 `lanePreset` 参数解析全链路；Header store 落盘与 lane 解析器已由本脚本真实验证，扩展线协议与 MCP 层组合由既有测试覆盖。
- **Profile A 强制终止**：为模拟断开，测试对 Profile A 使用 `terminate({ graceful: false })`（`taskkill /T /F` 兜底），Profile B 使用优雅关闭；因此 Profile A 的 `forced: true` 是预期行为，不能据此推断正常退出耗时。
- **时间相关阈值**：每个等待步骤有 `--timeout-ms` 上限，极慢主机可能需要调大；E2E 不测量性能分位数，只验证隔离与清理不变量。

## 安全与清理声明

- 无可见窗口、无桌面捕获/输入注入/剪贴板/锁键鼠操作（HOST-SAFE-01）。
- 不修改 HKCU 注册表、不安装系统级 Native Messaging 宿主、不触碰用户真实 Chrome Profile。
- 仅监听与访问 `127.0.0.1`；fixture 与桥接服务使用随机端口与随机 token。
- 无论成功或失败均在 `finally` 中终止两个 Chrome 进程树、删除临时根目录、关闭 HTTP/WebSocket 服务，并在摘要中记录每个 Profile 的 `exited`/`forced`/`dirRemoved`/`residualProcesses` 与按唯一 marker 的进程残留计数。
