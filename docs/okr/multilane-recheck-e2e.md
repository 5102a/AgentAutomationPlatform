# 多泳道联动原位复验 E2E（隔离 headless Chrome）

本基线覆盖 L9 / KR1.6c：在**隔离 headless Chrome + 回环 `127.0.0.1` fixture** 条件下，对多泳道联动面板与标注层做端到端原位复验，补齐“双临时 Profile 并发 + 标注点击/跨泳道路由 + 几何一致 + 断连重连 + 标注→修复→同状态复验 + 跨账号/泳道/越域零请求”证据。

- 入口脚本：`scripts/okr-multilane-recheck-e2e.mjs`
- 回归测试：`tests/okr-multilane-recheck-e2e.test.mjs`
- 输出 schema：`aap.okr.multilane-recheck-e2e.v1`（`version: 1`）

> 口径声明：本基线是隔离 headless Chrome 与回环 fixture 模拟，**不是**真实扩展 service worker、真实后端、真实账号、真机移动设备、外网或真实模型验证；详见下文「模拟边界与未覆盖」。

## 目标与判定

脚本输出 6 个用例 / 25 个不变量，任一不变量失败、缺失或清理残留都会以非零退出；`validateSummary` 对计数守恒、通过态零残留、失败 invariant 必须带 `error`、清理完整性与证据阈值执行 fail-closed 校验。唯一允许的稳定状态是 `ok === passed === true` 且 `exitCode === 0`。

| 用例 | 不变量数 | 验证内容 |
| --- | --- | --- |
| HUB-01 | 4 | 双临时 Profile 加载回环多泳道 fixture；标注层与面板同时显示时点击不被拦截；跨泳道切换与点击路由携带正确 lane 头；目标泳道隐藏时标注隐藏、恢复后重新对齐 |
| GEO-01 | 4 | 滚动、桌面/移动窗口尺寸、页面缩放（1.5x）、移动横竖屏旋转后标注几何跟随，且面板状态/滚动/连接状态不变 |
| CONC-01 | 4 | 两个 Profile 并发：`client-a` 回环后端成功、`client-b` 接口超时模拟（服务端延迟 1500ms + 页面 `AbortController` 350ms 中止）后错误可见并可重试恢复；并发跨泳道事件零串台；请求头/体/Cookie/存储审计零跨账号与跨泳道泄漏 |
| RECON-01 | 4 | 断连仅隔离目标客户端、另一泳道继续工作；重连补齐遗漏事件并重放排队事件；双泳道客户端均可独立断连重连；重复重连事件幂等无重复 |
| RECHECK-01 | 4 | 移动模拟（390x844 DPR2）下 `reviewAudit` 程序化发现小触控目标问题；修复前同状态复验保持 `open`；环境变化（不同视口/DPR）复验不误判 `resolved`；原位修复（同一状态、`scrollY=0`）后复验 `resolved` |
| CLEAN-01 | 5 | 临时 Profile 目录已删除；无残留 Chrome/Edge 进程；回环 fixture 服务已关闭且无清理错误；网络审计仅回环且请求头/体/主机零越域；浏览器无脚本/控制台/非预期失败请求 |

关键判定字段（见输出 JSON）：`cases`、`invariants`、`failed`、`summary`、`network`（含 `requestAudit`）、`audit`、`cleanup`、`runtime`、`config`、`limitations`、`failures`、`fatalError`。

### 请求审计口径

回环 fixture 记录全部 HTTP 请求；审计计划按 `client-a → lane-a`、`client-b → lane-b` 绑定期望，逐条检查：

- 请求主机必须是本次 `127.0.0.1:<port>`，`nonLoopbackRequests` 与 `hostViolations` 记为 0；
- `x-aap-client` / `x-aap-lane` 头、`Cookie`、POST body 的 `client`/`lane` 必须匹配绑定关系，`/api/event` 的 `eventId` 前缀必须与客户端一致；
- 除 `/`、`/api/state`、`/api/event`、`/api/stream` 外只允许忽略 `/favicon.ico`，其余路径计入 `unexpectedPaths`；
- `laneHeaderLeaks`、`clientHeaderLeaks`、`bodyLaneMismatches`、`crossClientLeaks` 在通过态必须全为 0，`crossTalkTotal` 等于四项之和。

## 运行架构

1. **隔离 headless Chrome**：复用 `scripts/okr-panel-perf-baseline.mjs` 的 `CdpClient`、`buildChromeArgs`、`waitForDebugEndpoint`、`cleanupResources`、`classifyNetworkUrl`，构建参数包含 `--headless=new`、`--user-data-dir=<temp>`、`--remote-debugging-port=0`、`--disable-extensions`、`--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost`、`--no-proxy-server` 与后台节流禁用；每个 Profile 使用 `mkdtemp` 创建的独立临时目录，结束后按目录 marker 扫描残留进程并删除目录。
2. **双临时 Profile 并发**：`profile-a`（`client-a` / `lane-a`，桌面 1440x900 DPR1）与 `profile-b`（`client-b` / `lane-b`，移动模拟 390x844 DPR2，Android Pixel UA + 触摸模拟来自 `mcp/browser_task/mobile-device.mjs` 的 `isolatedPhone`）并发启动。
3. **回环 fixture 服务**：`createLaneFixtureServer` 绑定 `127.0.0.1`，提供 `/`（页面 fixture）、`/api/state`（对 `client-b` 延迟 1500ms 模拟超时）、`/api/event`（校验 client/lane/eventId 并按 `eventId` 幂等去重后广播 SSE）、`/api/stream`（按 `client` + `since` 游标重放缺失事件）；监听失败包装为 `LISTEN_FAILED`。
4. **真实仓库 DOM 函数注入**：标注层与审看审计直接注入仓库真实函数 `renderAnnotationsInPage`（`mcp/browser_task/annotate.mjs`）与 `reviewAudit`（`mcp/browser_task/review-audit.mjs`），不重写简化版。
5. **页面 fixture**：内联脚本维护泳道面板、事件列表、SSE 断连/重连队列与游标、超时重试状态，并暴露只读诊断钩子；标注层容器使用仓库约定的 `__aap_ui_annotations`，`reviewAudit` 支持 `audit` / `verify` / `reset` 操作。

## 模拟边界与未覆盖

以下内容在输出 JSON 的 `limitations` 中逐条披露，文档口径保持一致：

- **未加载真实扩展 service worker**：不加载 `mcp/browser_task/stagehand-extension/`，不验证扩展消息协议、真实 DNR 规则或 worker 重连；多泳道面板、标注层与引导层由回环 fixture 页面模拟。
- **未使用真实用户浏览器会话/账号**：所有浏览器均为隔离 headless 临时 Profile，不读取用户数据、不登录账号、不访问外网。
- **接口超时为模拟**：服务端延迟 1500ms + 页面 `AbortController` 350ms 中止；不是真实后端超时。
- **移动端为 CDP Emulation 模拟**：Android Pixel UA + 触摸模拟 + 390x844 DPR2，不是真机；横竖屏旋转通过 `Emulation.setDeviceMetricsOverride` 切换 `screenOrientation` 模拟。
- **缩放为页面缩放模拟**：通过 `Emulation.setPageScaleFactor(1.5)` 验证 `visualViewport.scale` 与标注几何；headless 桌面默认 `screen` 为 800x600，与 `Emulation` 视口尺寸不同属预期。
- **断连重连为回环 SSE 流主动关闭 + 页面队列/游标重放模拟**：不是真实扩展 `worker-reconnect` 或 service worker 重连。
- **未运行 H1 与全量测试**：仅运行本切片定向脚本、回归与静态门禁。
- **未调用真实模型**：脚本与回归不调用任何模型接口。

## 命令、退出码与负向验证

```bash
node --test tests/okr-multilane-recheck-e2e.test.mjs
node scripts/okr-multilane-recheck-e2e.mjs --out <仓库外 JSON 路径> --json
```

参数：`--out <json>`、`--json`、`--samples <1..3>`（默认 1）、`--timeout-ms <3000..120000>`（默认 30000）、`--port <0..65535>`（默认 0 自动分配）、`--browser/--chrome <路径>`（或环境变量 `CHROME_PATH`）、`--help`。

退出码约定：

| 场景 | 退出码 | 说明 |
| --- | --- | --- |
| 全部通过 | `0` | `ok === passed === true`，`summary` 全绿且清理完成 |
| 找不到浏览器 | `1` | 输出 `CHROME_NOT_FOUND`；缺 `--out` 不写文件 |
| 回环端口占用 / 监听失败 | `1` | 输出 `LISTEN_FAILED`，不启动浏览器；带 `--out` 写失败摘要 |
| 不变量失败 / 校验失败 | `1` | 输出 `passed: false`、`failed` 与 `failures` |
| 非法参数 | `2` | stderr 输出 `INVALID_ARGS: ...` 与用法 |
| `--help` | `0` | 仅打印用法 |

本机单次实测（Windows，Chrome `158.0.8127.108`，Node `v24.19.0`，`--samples 1`）：主命令退出码 `0`，6/6 用例、25/25 不变量通过；`requestsObserved=26`、`requestAuditTotal=159`、`requestAuditFailed=0`、`laneHeaderLeaks=0`、`clientHeaderLeaks=0`、`bodyLaneMismatches=0`、`crossClientLeaks=0`、`timeoutResponsesObserved=1`、`timeoutRecovered=1`、`disconnectObserved=3`、`reconnectRecovered=3`、`reconnectDuplicates=0`、`annotationChecksPassed=14`、`annotationChecksFailed=0`、`auditProgramIssuesBeforeFix=1`、`auditVerifyResolvedAfterFix=1`、`incomparableContextNotResolved=1`、`consoleErrors=0`、`pageErrors=0`、`unexpectedFailedRequests=0`、`expectedAbortedRequests=1`、`residualChromeProcesses=0`、`profilesRemoved/serverClosed/tempDirsRemoved=true`。请求计数随重试次数浮动，以每次产物 JSON 为准。

负向实测（真实退出码）：

- `--help` → `0`；
- `--bogus` → `2`，stderr 含 `INVALID_ARGS: 未知参数: --bogus`；
- `--browser <不存在路径> --json` → `1`，输出 `CHROME_NOT_FOUND`；
- 先占用 `127.0.0.1` 端口再传入 `--port <占用端口>` → `1`，输出 `LISTEN_FAILED`（`EADDRINUSE`），不启动浏览器进程。

### 红→绿记录

- **红测试**：实现前运行 `node --test tests/okr-multilane-recheck-e2e.test.mjs`，退出码 `1`，`tests 1 / pass 0 / fail 1`（`ERR_MODULE_NOT_FOUND`：`scripts/okr-multilane-recheck-e2e.mjs` 尚不存在）。
- **绿测试**：实现后运行同一命令，退出码 `0`，`tests 9 / pass 9 / fail 0`（覆盖 `parseArgs`、`resolveChromePath`、`buildIsolatedChromeArgs`、`auditRequests`、`validateSummary`、回环 fixture 服务、监听失败、零依赖导入边界与 CLI 真实退出码）。

### 实现过程处理的问题

- 移动旋转断言中 `screen.orientation.type` 实际返回连字符形式 `landscape-primary` / `portrait-primary`，按真实 API 修正断言，并在 `finally` 中恢复竖屏以保证后续移动复验上下文可比。
- 跨泳道切换后 Chrome 滚动锚定可能让下一个目标移出视口：`elementCenter` 在目标不在视口时先 `scrollIntoView({ block: 'center' })` 再重测坐标，保持点击确定性。
- fixture 页面中原 `client-badge` id 会命中 `client-b` 文本扫描，改为 `client-label`；并暴露 `window.__aapRefreshAnnotations` 供标注刷新调用。
- 运行级致命错误保留原始 `E2EValidationError.code`（如 `LISTEN_FAILED`），避免被外层包装成通用 `E2E_FAILED`；并发的两个 Profile 用 `Promise.allSettled` 启动，任一失败仍清理已启动实例。

## 残余风险与后续建议

- 真实扩展 service worker / DNR / 真实后端 / 真实账号 / 真机移动 / 外网链路仍未验证，需要独立真机/实网切片补齐；在补齐前，上述能力只能视为“隔离 headless + 回环 fixture 已验证”。
- headless 桌面 `screen` 尺寸固定 800x600，页面缩放与旋转依赖 CDP `Emulation` 域；若 Chrome 改变 `visualViewport` 或 `screen.orientation` 行为，需同步更新断言与文档口径。
- 断连重连以回环 SSE 流关闭与页面队列/游标重放模拟，真实扩展断线重连的退避、去重与心跳逻辑仍需独立验证。
- 多轮样本（`--samples 2|3`）仅由脚本参数支持，本次证据以 `--samples 1` 产出，未做长时间稳定性采样。

## 安全与清理声明

- 无可见窗口、无桌面捕获/输入注入/剪贴板/锁键鼠操作（HOST-SAFE-01）。
- 两个浏览器均为 `--headless=new` + 独立临时 `--user-data-dir` + `--disable-extensions` + `--host-resolver-rules` 仅放行回环 + `--no-proxy-server`；不打开用户 Profile，不加载扩展，不访问外网。
- 回环 fixture 仅绑定 `127.0.0.1`；结束后关闭服务、终止并回收两个 Profile 的浏览器进程（按目录 marker 扫描残留）、删除临时目录，`cleanup.profiles[].exited/dirRemoved` 与 `residualChromeProcesses` 计入输出并做零残留校验。
- 证据 JSON 与日志保存在仓库外证据目录，不写入仓库；仓库内仅含脚本、回归与本文档。
