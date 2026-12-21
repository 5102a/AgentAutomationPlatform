# 面板布局与 Mock 错误矩阵证据（KR1.6b / WEB-02 + WEB-06）

本切片为 [Stagehand 扩展面板](../../mcp/browser_task/stagehand-extension/pair.html) 补齐桌面/窄屏/移动模拟布局约束，并把接口 Mock 在 handler 失败、宿主超时/断连与未知 decision 下的行为改为 fail-closed。所有自动化验证均在隔离 headless Chrome + 回环静态夹具上完成，不代表真实扩展、真实测试后端或真机移动浏览器。

## 结论与边界

| 验证面 | 状态 | 说明 |
| --- | --- | --- |
| 桌面 `1440x900` / `1180x800`、窄屏 `360x780` | 已模拟通过 | 隔离 headless Chrome，视口模拟；面板宽度 ≤ 420px 并居中，无横向溢出，浮层在视口内 |
| 移动 `390x844` 竖屏 / `844x390` 横屏 | 已模拟通过 | Android UA、DPR 2、`mobile:true`、`screen`/`orientation`/5 点触控模拟；`reviewAudit` 的 `mobileVerified=true` |
| 同页横竖旋转与状态保持 | 已模拟通过 | 竖屏 → 横屏 → 竖屏后配对 Tab 仍为激活态，无程序级布局问题 |
| 坏对照页 / 正常对照页 | 已模拟通过 | 坏页命中 `mobile-viewport`、`responsive-width`、`small-touch-target`、`interaction-hit`；正常页 0 issue |
| 声明式 Mock 状态矩阵 | 已测试通过 | 200 成功、空列表、204 空体、409、503、超时 fail、延迟均按预期命中并记录事件 |
| 编码 handler 与宿主失败路径 | 已测试通过 | Request 阶段抛错/超时/非法返回值/宿主超时/断连/未知 decision 均 fail-closed；Response 阶段 handler 失败返回 502 且不泄漏真实响应 |
| 真实扩展 + 真实 Native Host + 真实测试后端 | 未验证 | 本切片不加载真实扩展 worker，不连接真实后端；需后续端到端实机验收 |
| 真机移动浏览器 / 原生触摸 / 软键盘 | 未验证 | 仅 Chrome 设备模拟与 CDP 触摸事件；软键盘、滚动惯性、安全区等未覆盖 |

## 改动清单

- [pair.html](../../mcp/browser_task/stagehand-extension/pair.html)：补充 `viewport` meta（`width=device-width, initial-scale=1`）。
- [popup.css](../../mcp/browser_task/stagehand-extension/popup.css)：`html/body` 与 `.app` 改为 `width: 100%` + `max-width: var(--popup-width)` 并居中；`.p-body` 增加 `min-height: 0` 且直接子项 `flex-shrink: 0`（修复矮视口下 Header 列表被压缩为 0 高度）；`.dd-menu` 限制最大高度并内部滚动；`.toast` 限制最大宽度并允许换行；新增 `max-width: 400px`、`max-height: 600px` 与 `pointer: coarse` 媒体查询，保证窄屏换行、矮视口不越界、触控目标至少 24×24 CSS px。
- [mock-routes.mjs](../../mcp/browser_task/mock-routes.mjs)：编码 handler 异常/超时/非法返回值由 `continue` 改为 `{ action: 'fail', failReason: 'Failed', handlerError, ... }`，不再静默走真实网络。
- [stagehand-native-host.mjs](../../mcp/browser_task/stagehand-native-host.mjs)：`mock_eval` 在 evaluator 不可用、`evaluate` 抛错、回执发送失败时返回 fail；记录 `capturedRequests` 前检查诊断容器存在。
- [worker.js](../../mcp/browser_task/stagehand-extension/worker.js)：新增 `failHandler`，Request 阶段使用 `Fetch.failRequest`（`Failed`），Response 阶段用 502 JSON 替换真实响应并带 `x-aap-mock-error: handlerError`；命中但 handler 失败不再静默 `continue`/`release`。204 空响应不再下发空 `body`。
- [panel-layout.test.mjs](../../mcp/browser_task/stagehand-extension/panel-layout.test.mjs) 与 [worker-mock-matrix.test.mjs](../../mcp/browser_task/stagehand-extension/worker-mock-matrix.test.mjs)：新增静态/行为回归，并登记到 `package.json` 的 `test:mcp-unit`。
- [okr-panel-layout-baseline.mjs](../../scripts/okr-panel-layout-baseline.mjs)：隔离 headless Chrome 布局走查工具；复用 [okr-panel-perf-baseline.mjs](../../scripts/okr-panel-perf-baseline.mjs) 的隔离/清理/夹具逻辑（仅导出既有内部函数，不改变其行为）。

## 红 → 绿证据

1. 先写红测试：
   - 命令：`node --test mcp/browser_task/stagehand-extension/panel-layout.test.mjs mcp/browser_task/stagehand-extension/worker-mock-matrix.test.mjs`
   - 首次运行退出码 `1`：10 个测试中 3 通过、7 失败；失败集中在缺少 viewport meta、`html/body/.app` 固定 420px、缺少窄屏/`pointer: coarse` 规则，以及 handler 抛错/宿主超时/Response handler 失败被静默放行。
2. 最小修复后转绿：
   - 命令：`node --test mcp/browser_task/stagehand-extension/panel-layout.test.mjs mcp/browser_task/stagehand-extension/worker-mock-matrix.test.mjs mcp/browser_task/mock-routes.test.mjs mcp/browser_task/stagehand-extension/worker-mock-release.test.mjs mcp/browser_task/stagehand-extension/design-system.test.mjs`
   - 结果：31 tests / 31 pass / 0 fail，退出码 `0`。
3. 隔离 headless Chrome 布局走查首轮也暴露了真实问题：
   - 矮视口（`844x390`）下 `.headers-list` 作为 `.p-body` 的 flex 子项被压缩到 0 高度，导致 Header 输入框不可点击；修复为 `.p-body { min-height: 0 }` + `.p-body > * { flex-shrink: 0 }` 后，26 个可见控件遮挡检查全部通过。
   - 走查工具自身的指标/事件问题（桌面横向溢出误算、后台 target 触摸超时、`synthesizeScrollGesture` 在 headless 下不滚动、桌面滚轮坐标落在面板外）已修正；未放宽产品断言。

## Headless 布局走查

工具：[scripts/okr-panel-layout-baseline.mjs](../../scripts/okr-panel-layout-baseline.mjs)。使用系统 Chrome/Edge（实测 `Chrome/158.0.8127.108`，`--headless=new`）、全新临时 profile、仅 `127.0.0.1:0` 静态服务、`--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost`，不加载扩展、不访问外网。

- 视口矩阵：`desktop-1440`（1440×900）、`desktop-1180`（1180×800）、`narrow-360`（360×780）、`mobile-390-portrait`（390×844，DPR 2）、`mobile-390-landscape`（844×390，DPR 2）。
- 状态：`headers`、`dropdown`、`pair`、`modal-export`、`toast`；每状态执行 `reviewAudit`（`op: audit`，移动视口传 `mobile: true` 与 Android 平台）、布局指标（横向溢出、`.app` 宽度/边界、浮层在视口内）与控件点击命中检查（`scrollIntoView` 后 `elementsFromPoint`）。
- 交互：移动视口用 CDP 触摸事件点击 Tab 并拖拽滚动 Header 面板；桌面用鼠标滚轮滚动；同页竖屏→横屏→竖屏验证 Tab 状态保持。
- 对照：预置坏页（无 viewport、1200px 固定宽度、全屏遮挡层、16px 按钮）在移动模拟下命中 4 类规则；正常对照页 0 issue。
- 截图：`--screenshots <仓库外目录>` 可输出 27 张 PNG（25 个状态 + 2 张旋转），已人工抽查桌面、窄屏导出弹窗、移动横竖屏截图确认无截断/重叠。
- 清理：浏览器退出、静态服务关闭、临时 profile 删除、残留进程 0。

实测结果（仓库外临时报告）：`ok: true`，`failures: []`，退出码 `0`；27 张截图；坏对照规则 `interaction-hit, mobile-viewport, responsive-width, small-touch-target`；正常对照 `issueCount: 0`；所有视口/状态控件遮挡失败数为 0；移动交互 `touchTabTap: true`，触摸滚动与桌面滚轮均实际改变滚动位置；旋转后 `mobileVerified: true` 且状态保持。

## WEB-06 Mock / CDP 错误矩阵

回归文件：[worker-mock-matrix.test.mjs](../../mcp/browser_task/stagehand-extension/worker-mock-matrix.test.mjs) 与 [mock-routes.test.mjs](../../mcp/browser_task/mock-routes.test.mjs)。

| 输入/故障 | 预期行为 | 测试覆盖 |
| --- | --- | --- |
| 声明式路由 200 / 空列表 / 204 空体 | 命中路由，204 不下发 `body` 字段 | `worker-mock-matrix.test.mjs` |
| 声明式 409 / 503 / 超时 fail / 延迟 | 按声明返回或失败，并记录命中事件 | `worker-mock-matrix.test.mjs` |
| 未命中任何路由 | `continue`，保留原请求路径 | `mock-routes.test.mjs` / `worker-mock-matrix.test.mjs` |
| 编码 handler 条件命中/跳过 | 命中返回模拟响应，跳过走原路径 | `worker-mock-matrix.test.mjs` |
| 编码 handler 抛错 / 死循环超时 / 非法返回值 | Request 阶段 `Fetch.failRequest`（`Failed`），记录 `handlerError`，不静默走真实网络 | `mock-routes.test.mjs`、`worker-mock-matrix.test.mjs` |
| 宿主 3000ms 超时 / 断连 / 未知 decision（Request） | fail-closed，记录 `handlerError` | `worker-mock-matrix.test.mjs` |
| Response 阶段 handler 失败 | 用 502 JSON 替换真实响应，不泄漏真实响应体；捕获事件标记 `action: handlerError`、`status: 502`、`failReason: Failed` | `worker-mock-matrix.test.mjs` |
| 关闭任务 / 重新打开无 `mockRoutes` 任务 | 发送 `Fetch.disable`，不启用拦截 | `worker-mock-matrix.test.mjs` |
| Response 阶段 `mock_eval` 宿主超时/断连/不可用等 catch 路径 | 仍保留 `Fetch.continueResponse`（由 `worker-mock-release.test.mjs` 钉住）；这是已知残余面 | `worker-mock-release.test.mjs` |

## 复现命令

```bash
node --test mcp/browser_task/stagehand-extension/panel-layout.test.mjs mcp/browser_task/stagehand-extension/worker-mock-matrix.test.mjs mcp/browser_task/stagehand-extension/design-system.test.mjs mcp/browser_task/mock-routes.test.mjs mcp/browser_task/stagehand-extension/worker-mock-release.test.mjs
node scripts/okr-panel-layout-baseline.mjs --out <仓库外临时报告.json> --screenshots <仓库外临时目录>
```

静态门禁与最终测试结果见提交回执；基线脚本在仓库外输出报告与截图，不把本机路径或截图写入仓库。

## 验证命令与结果

| 命令 | 结果 |
| --- | --- |
| `node --test mcp/browser_task/stagehand-extension/panel-layout.test.mjs mcp/browser_task/stagehand-extension/worker-mock-matrix.test.mjs mcp/browser_task/stagehand-extension/design-system.test.mjs mcp/browser_task/mock-routes.test.mjs mcp/browser_task/stagehand-extension/worker-mock-release.test.mjs mcp/browser_task/stagehand-extension/worker-reconnect.test.mjs mcp/browser_task/stagehand-extension/worker-reconciler.test.mjs mcp/browser_task/stagehand-native.test.mjs mcp/browser_task/stagehand-extension/panel-perf-baseline.test.mjs mcp/browser_task/review-audit.test.mjs mcp/browser_task/mobile-device.test.mjs` | 72 tests / 72 pass / 0 fail，退出码 `0` |
| `node scripts/okr-panel-layout-baseline.mjs --out <仓库外临时报告.json> --screenshots <仓库外临时目录>` | `ok: true`，27 张截图，退出码 `0` |
| `node scripts/check-design-tokens.mjs` / `--self-test` | 退出码 `0`；18/18 条负向样例全部拦截 |
| `node scripts/check-docs.mjs` | 退出码 `0`；31 份 Markdown、339 个库内链接、38 处正文库内路径 0 违规 |
| `node scripts/check-harness.mjs` | 退出码 `0`；103 个测试归类、3799/3800 行、反过拟合检查 144 个文件 |
| `pnpm run build` / `pnpm run check` | 根依赖离线安装后均退出码 `0` |
| `git diff --check` | 退出码 `0` |
| `node scripts/check-modules.mjs` | 退出码 `1`：原始环境实测 10 个模块、11 项失败（3 项缺 `@modelcontextprotocol/sdk`，8 项缺 `zod`）；其中 `browser-agent-loop.mjs` 在模块加载与关键导出阶段各失败一次。本切片涉及的 `mock-routes.mjs`、`review-audit.mjs`、`mobile-device.mjs` 等均可加载。MCP 子包依赖未完整安装，回归时临时复用了本机已存在的 `zod`/`ws` 目录（未写入仓库）。 |

## 遗留缺口

- 未运行真实扩展 + 真实 Native Host 的端到端 CDP 链路；编码 handler 在真实 Chrome 扩展进程中的 VM/消息时序需实机验收。
- 未连接真实测试后端验证 Mock 与真实网络共存时的行为。
- 未在真机移动浏览器（iOS/Android）验证原生触摸、软键盘、惯性滚动、安全区与浏览器地址栏收放。
- Response 阶段 `worker.js` 的 `catch` 仍调用 `release()`（`Fetch.continueResponse`），残余面不止 3000ms 宿主超时，还包含宿主断连/不可用与其他评估异常（`worker-mock-release.test.mjs` 明确断言该既有行为）；本切片只将 Response 阶段返回的 `handlerError`/未知 decision 改为 502，若需 Response 阶段 catch 也 fail-closed，需同步修订该既有契约。
- `stagehand-native-host.mjs` 的 `mock_eval` 失败分支（evaluator 不可用/抛错/回执失败）目前仅由 `worker-mock-matrix.test.mjs` 的伪宿主模拟覆盖，无真实 Native Host 分支的直接测试。
- 面板布局在 Chrome 设备模拟下通过，未覆盖 Firefox/Safari 对 `anchor()`、`100dvh`、`pointer: coarse` 的差异。
