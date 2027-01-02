---
name: mcp-and-benchmark
description: 开发、优化、打包或实机回归 AAP Browser Use 与 Computer Use MCP 时加载，覆盖共享层、热重载 Supervisor、Windows 无黑框隐藏链与 滚动 Browser Use 和桌面 Benchmark 规范。
---

# MCP 开发与实机端到端回归（mcp-and-benchmark）

## 触发条件

- 修改 `mcp/hub.mjs`、`mcp/browser_task/`、`mcp/computer_use/`、`mcp/shared/`、`mcp/supervisor.mjs`、`mcp/catalog.mjs` 或 `mcp/clients.mjs`。
- 调整 Chrome 扩展 `stagehand-extension/worker.js` 或 Windows 原生桌面助手 `helper-win/*.cs`。
- 需要执行 Browser Use（常规 74 条，完整 80 条）与 Computer Use（65 条）真实端到端 Benchmark 回归。

## 权威源码入口

| 事项 | 权威入口 |
| --- | --- |
| 统一精简外骨骼 Hub（10 核心工具 / `<5KB` Schema） | [mcp/hub.mjs](../../../mcp/hub.mjs) |
| 跨 MCP 共享底座（路径/状态内核/租约锁/原子写/GC/认证/VLM/尾窗 Trace/视频编码） | [mcp/shared/](../../../mcp/shared/) |
| MCP 无感热重载常驻外壳 | [mcp/supervisor.mjs](../../../mcp/supervisor.mjs)、[mcp/supervisor.test.mjs](../../../mcp/supervisor.test.mjs) |
| MCP 注册发现与客户端配置迁移 | [mcp/catalog.mjs](../../../mcp/catalog.mjs)、[mcp/clients.mjs](../../../mcp/clients.mjs) |
| Browser Use 服务端与配对浏览器 | [mcp/browser_task/server.mjs](../../../mcp/browser_task/server.mjs)、[mcp/browser_task/stagehand-paired-browser.mjs](../../../mcp/browser_task/stagehand-paired-browser.mjs) |
| Computer Use 服务端与 VLM 循环 | [mcp/computer_use/server.mjs](../../../mcp/computer_use/server.mjs)、[mcp/computer_use/agent-loop.mjs](../../../mcp/computer_use/agent-loop.mjs) |
| Windows 原生桌面助手（partial class） | [mcp/computer_use/helper-win/DesktopHelper.cs](../../../mcp/computer_use/helper-win/DesktopHelper.cs)、[mcp/computer_use/setup-windows.mjs](../../../mcp/computer_use/setup-windows.mjs) |
| 统一 Release 打包清单 | [scripts/aap-bundle.mjs](../../../scripts/aap-bundle.mjs) |
| 产品使用指南（对外同步） | [skills/aap/SKILL.md](../../../skills/aap/SKILL.md) |

## 分步开发与 Agent-First 同步规范

1. **共享逻辑下沉**：两端共用的编码、认证、索引逻辑统一放在 `mcp/shared/`，确认已包含在 `scripts/aap-bundle.mjs` 的 `MCP_SHARED_FILES` 中。
2. **Windows 隐藏链红线**：所有子进程设置 `windowsHide: true`，stdio MCP 入口通过 `mcp/stdio.pyw` 包装；禁止弹出控制台黑框或修改用户终端配置。
3. **固定 `current` 路径意识**：涉及目录遍历（如 `catalog.mjs`）必须兼容 Windows junction（`isSymbolicLink()` + `stat().isDirectory()`）；涉及路径持久化（如 `setup-stagehand-native.mjs`）避免把 `updates/current/mcp/...` 解引用为带版本号的快照路径。
4. **上下游同步**：新增或改名公开工具、参数或重要能力时，同步更新 `mcp/*/mcp.json` 版本号、`skills/aap/SKILL.md` 与对应单测，运行 `pnpm run check:harness` 校验无漂移。
5. **本机一键热更新生效（非远端发版）**：改完 MCP / Chrome 扩展 / Native Host 并通过单测与门禁后，**直接用统一热更新命令将改动热切到本机生效**（可随时 `aap update rollback`、不推远端），**禁止让用户手动打开 `chrome://extensions` 点刷新**（仅当 Chrome 未打开导致回执 `extensionReloads` 报离线跳过时，才提醒打开 Chrome）：
   - 仅改 MCP / 扩展 / Native Host（无需重编 CLI `dist/`，同版本重复热切自动派生不可变 `-local.<ts>` 快照）：
     `aap update --source local --only mcp,extension,native-host --json`
   - 同时改了 CLI / Skill 全量本机热切：
     `aap update --source local --client all --json`
   - 热切后可用 `aap update status --json` 或 `aap doctor --json` 核验最新已激活版本与在线重载回执。

## 验证与实机 Benchmark 命令

改动 Hub 入口时，分别验证 `aap mcp serve aap` 与 Supervisor 能初始化、列出工具并在输入关闭后退出。macOS 安装后核对 `aap doctor --json` 的桌面助手路径。

Browser Benchmark 的 attempts[].timings 仅收录可用的毫秒数。queueMs 是等待调度槽的时间，toolsMs 包含动作、导航、稳定等待和快照等子阶段，不能相加。首试与重试分开分析。Trace 优化建议需有可编译的留存详情，只跑 dry-run 核验。

```powershell
# 1. 快速单测与门禁（含 Supervisor 热重载、Catalog、Shared、Extension Worker）
pnpm run test:mcp-unit
pnpm run test:computer-mcp
pnpm run test:browser-mcp
pnpm run check:docs
pnpm run check:harness
pnpm run check

# 2. 全量实机端到端 Benchmark（必须在非沙箱真实桌面/配对 Chrome 下串行执行；默认单 Profile concurrency=16 / heavy=3 与 pass@2/3 智能早停，禁止随意覆盖 baseline.json）
node mcp/browser_task/benchmarks/run.mjs --no-clear-locks --pass-k 2/3 --check-baseline
# --regular fixed 原 65 + 移动 9；all 再加 6 道新题；legacy 原 65；默认 rolling 以 --seed 和 selectedIds 回放。
node mcp/computer_use/benchmarks/run.mjs --pass-k 3 --check-baseline

# 3. macOS 真机验收基线（需辅助功能 + 录屏 TCC；仅在已授权桌面手动运行，CI 只跑无 TCC 路径）
node mcp/computer_use/benchmarks/macos/smoke.mjs --json /tmp/aap-macos-smoke.json
node mcp/computer_use/benchmarks/macos/metrics.mjs --check-baseline
node mcp/computer_use/benchmarks/macos/run.mjs --pass-k 1 --check-baseline
```

macOS 真机夹具为自建 AppKit `FixtureApp.swift`（临时目录自清理、恢复用户剪贴板）；CI macOS job 执行 `cargo test/build`、`node --test mcp/computer_use/test/background-zero-interference.test.mjs`、`pnpm run test:computer-mcp`（`AAP_MACOS_SKIP_UI=1`）与 `run.mjs --validate-only`。真机发现的既有缺陷记录在 [metrics-baseline.md](../../../mcp/computer_use/benchmarks/macos/metrics-baseline.md)，本批不修。

`browser_batch` 的回归覆盖唯一选择器、跨页等待、结果校验与中途失败回执。普通配对 `browser_task` 复用同一个批量执行器，检查中途中断的副作用记录以及只读、导览和受保护任务的适用边界。与其他浏览器工具竞速时使用同一配对 Profile 和独立测试页，计入开页、动作、验证及关页。并发截图对照同时核对保存产物的尺寸、PNG 格式和完成状态。

## 实机回归注意事项

- 虚拟光标回归用后台测试页，核对默认点击、悬停、填写、拖拽和坐标操作的落点及淡出。验证只读提取和 `recordVideo: { enabled: false, showCursor: false }` 不创建光标，渲染失败也不重复派发输入。
- Header 回归同时验证扩展「导入 / 导出」与 `browser_headers` 的 `import/export` 和旧操作。核对自动识别、开关、脱敏、同名覆盖、文件下载和错误输入不改配置。确认两个包都含 `stagehand-extension/header-io.mjs`。
- 自动配对回归使用隔离的测试配置与已启用 AAP 扩展的浏览器，检查首次连接、重启、撤销后不重绑、同名目录和并发登记。用两个本地 HTTP 站点验证跨站点击和结果回读。仍需覆盖实际高危操作审批和请求头隔离。


- **macOS 授权引导**：用实际 MCP 客户端运行 `aap_discover({ topic: "windows" })` 或 `desktop_windows({})`，分别核验 AX 与录屏。仅在用户明确请求时传 `promptPermissions: true`，系统开关由用户决定。授权后回到同一客户端去掉该参数回验，见 [桌面权限步骤](../../../docs/computer-use-spec.md#macos-桌面权限)。
- **禁止并行跑两套 Benchmark**：防止 Chrome 与桌面应用争抢前台焦点。
- **Windows UIPI 检查**：跑 Computer Use 65 条前确认前台无管理员权限（`TokenElevation=1`）全屏窗口占用，否则非提权 Helper 会触发 `FOREGROUND_LOCKED_BY_ELEVATED_WINDOW`。
- **禁止特化拟合**：任何 Benchmark 失败修复必须基于通用机制，不得针对具体测试用例 ID 或固定标题写特判。

## Web 走查实机验收

见[走查与接管](../../../docs/web-review.md)。先运行 `test:mcp-unit`，再指定测试用 `AAP_REVIEW_PROVIDER` 和独立 `AAP_REVIEW_OUTPUT` 跑 `test:browser-mcp`，分别核对未改动报告、接管时序、独立点击计数、前后截图及同一问题复验结果。

## Trace 离线诊断回归

调整 [失败细分](../../../docs/trace-diagnosis.md) 时运行 `node scripts/trace-diagnosis.mjs` 离线回放。保留错误码跳过、默认零外发和人工复核边界。真实 MCP 验证仅用已授权合成样本，禁止自动重发。

## 执行可靠性回归

- 取消后用不回包和迟到进度两种下游验证一秒收尾上限，未决写入只查 `aap_resume({op:"status", traceId})`。同一写入号不能跨步骤指纹与业务目标重复绑定。覆盖超过 5000 条的历史父子索引和 GC 后查账，隐式与显式未决操作都应保留。
- 用测试页重复接管已有 Tab，核对主上下文与单次点击、原有位置与分组。检查 `ATTACH_TAB_CONTEXT_NOT_READY`、`INVALID_PARAMS`、Batch 失败码及副作用在调用回执和 Trace 中保持一致。
- 会话恢复同时测只读同源同路径重建、不同账号拒绝和已写保护。桌面比较 `completionStatus` 与窗口实际读回，不能把模型自报当成独立验证。
- 查看 `attemptGate` 的首试、含重试的 P95 和配置可比性，旧基线标记为 legacy。Trace 报告先看 coverage、taskMetrics 和 versionComparison.reasons。跨平台脚本用同一组离线夹具，实机依赖和结果按平台分别记录。

移动 Web 实测另设 AAP_MOBILE_OUTPUT，使用上述 browser-mcp 套件。确认横向轮播、原生滚动、触摸提交和旋转恢复都成功，并核对服务端请求、精确 PNG 尺寸及 mobileVerified。仅缩小桌面宽度不能算移动模拟通过。
