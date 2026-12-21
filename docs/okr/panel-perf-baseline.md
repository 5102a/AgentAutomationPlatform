# 插件面板交互性能基线

本工具为 [Stagehand 扩展面板](../../mcp/browser_task/stagehand-extension/pair.html) 提供可复现的离线交互响应基线，对应 `aap-okr-ds-01` 固定提交 `9660e52`。脚本只依赖 Node 内置模块与系统 Chrome/Edge，不调用模型、不访问外网、不加载真实扩展 worker，也不产生真实外部副作用。

## 隔离与运行方式

- 真实 Chrome/Edge 以 `--headless=new` 启动，使用全新临时 `--user-data-dir`，通过 `--remote-debugging-port=0` 与 `DevToolsActivePort` 连接 CDP；脚本结束后关闭浏览器并删除临时 profile。
- 仅启动绑定 `127.0.0.1:0` 的本地静态服务，挂载仓库内 `mcp/browser_task/stagehand-extension/pair.html` 及其同目录资源。
- 通过 `Page.addScriptToEvaluateOnNewDocument` 注入只读 `chrome.runtime` fixture 和 `PerformanceObserver(longtask)`；不加载扩展 worker，不写入扩展配置。
- 浏览器附带 `--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost`，并审计 `Network.requestWillBeSent`；出现非回环网络请求时退出非零。
- 视口固定为 `420x590`、`deviceScaleFactor=2`；每次计时前将页面重置为 `about:blank` 并完成 fixture 准备。

复现命令（Windows PowerShell）：

```powershell
node scripts/okr-panel-perf-baseline.mjs --out "$env:USERPROFILE\.orca\bots\aap\okr-evidence\panel-perf-9660e52.json"
```

可选参数：`--samples <n>`（最小 20，默认 20）、`--timeout-ms <ms>`（默认 5000，最小 100）、`--browser <chrome或edge路径>`、`--out <json路径>`、`--help`。脚本把完整 JSON 打印到 stdout，并在提供 `--out` 时同时写入文件。

## 场景与计时口径

每个场景至少执行 20 个样本。准备阶段（清空页面、切换 fixture、聚焦输入框或预滚动）不计入交互耗时；准备失败时以 `phase: "prepare"` 记录并计入样本分母。动作阶段从最后一次准备完成到目标状态被校验且连续两帧 `requestAnimationFrame` 完成，使用 Node `performance.now()` 计时。

| 场景 | 动作与校验 |
| --- | --- |
| `panel_open_first_paint` | `Page.navigate` 打开 populated `pair.html`，等待版本、状态文案、背景色、profile 标签与 Header 行就绪，再等待两帧 |
| `theme_switch` | 通过 CDP `Emulation.setEmulatedMedia` 在 dark/light 间交替切换，校验 `colorScheme` 与背景亮度，再等待两帧 |
| `tab_switch` | CDP 真实鼠标点击 headers/pair 标签，校验 `aria-selected`、面板可见性和另一面板隐藏，再等待两帧 |
| `input_type` | 聚焦第一行 Header 值输入框，CDP `Input.insertText` 输入 `perf-value`，校验值与焦点，再等待两帧 |
| `input_clear` | 聚焦预置 `perf-clear-me` 的第一行 Header 值输入框，发送全选与 Backspace，校验空值与焦点，再等待两帧 |
| `button_action` | 真实鼠标点击 `#btn-add-header`，校验新增一行且焦点进入新行输入框，再等待两帧 |
| `allow_action` | empty fixture 中真实鼠标点击 `#allow-current`，校验 `#unpair` 可见可用、`#allow-current` 隐藏及 mock `canUnpair` 为真，再等待两帧 |

每个样本记录成功/失败/超时与耗时。失败和超时均计入样本分母；超时按 `--timeout-ms` 计入耗时并取消未完成的动作，再继续下一样本。分位数采用最近秩法：排序后取第 `ceil(p/100 * n)` 个值；同时输出 `maxMs`、`minMs`、`meanMs` 与完整 `rawSamples`。

## 遥测与退出码

- 每个场景与全局 `summary` 均输出：`sampleCount`、`successes`、`failures`、`timeouts`、`longTaskCount`、`consoleErrorCount`、`pageErrorCount`、`failedRequestCount`、`httpErrorCount`、`crashCount`、`logErrorCount`、`unexpectedRequestCount`，以及对应错误明细。
- 请求审计统计 `Network.requestWillBeSent` 的总数、回环请求、非网络请求与意外外网请求；`Network.loadingFailed` 与 HTTP `>=400` 响应分别计入失败请求和 HTTP 错误。
- 退出码：`0` 表示全部场景通过；`1` 表示任一失败、超时、样本不足、缺失场景、错误、崩溃、意外外网请求、浏览器未退出、强制终止、残留进程、服务或 profile 清理失败、输出写入失败；`2` 表示命令行参数错误。
- 报告包含 `commit`（SHA、分支、提交标题）、Node/V8 版本、Chrome 版本与可执行文件路径、设备信息、实际命令、退出码和清理回执（PID、是否强制终止、profile 删除状态）。

完整证据 JSON 保存到仓库外默认证据目录（由 `os.homedir()` 自动推断）：

`~/.orca/bots/aap/okr-evidence/panel-perf-9660e52.json`

## 局限

基线反映单机 Windows headless Chrome 在合成 `chrome.runtime` fixture 上的渲染与输入响应，不代表真实用户设备、真实扩展 worker、真实网络配置或带扩展后台任务时的端到端延迟；不同 Chrome/Edge 版本、CPU 负载和系统缩放会改变绝对值，应固定提交、浏览器与设备后纵向对比。
