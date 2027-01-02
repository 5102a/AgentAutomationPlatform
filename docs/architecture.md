# 现行架构与代码入口

[知识库入口](README.md) · [工程 Harness 与上下文地图](harness.md) · [CLI 手册](cli.md) · [操作手册](operations.md)

## 一、定位与分层：Split-Plane 双平面分离

AAP 是任意 Personal Agent（Claude Code、Codex、T3 Code、Pi、OMP、Antigravity 等）的**跨宿主物理外骨骼**：主 Agent 拥有唯一大脑、个人记忆与对话审批主权；AAP 专注**无状态执行放大**与**极小有状态信任根**，严守**空闲态常驻后台进程 = 0**。

三能力面与平台优先级：

- **Browser Use（`aap_browser_use`）**：真实登录态 Chrome 与隔离无头浏览器执行，配合浏览器插件使用。
- **Computer Use（`aap_computer_use`）**：原生桌面控制，与 Browser Use 同等重要；macOS 为第一优先平台，Windows 保持稳健可用与无黑框基线，Linux 桌面显式声明未实现。
- **浏览器插件（配合 Browser Use）**：MV3 扩展 `mcp/browser_task/stagehand-extension/`（AAP Stagehand Runtime）经 Native Messaging Host 配对，把真实登录态 Chrome 标签页以 CDP 暴露给 `aap_browser_use`；未配对时 Browser Use 可走隔离无头路径。

1. **L0 永不断连边界层**：
   - [mcp/supervisor.mjs](../mcp/supervisor.mjs)：按需 stdio 监督器，监控 `.generation` 与 `mcp/shared/`，热切升级零断连，新版握手失败或 60s 内连续崩溃 3 次自动拉黑并回滚上一稳定版。
   - [mcp/hub.mjs](../mcp/hub.mjs)：统一精简外骨骼 MCP 入口（`aap`），纯 `node:*` 零第三方依赖，仅暴露 10 个核心工具（`<5KB` Schema，45ms 冷启动；浏览器统一暴露 L2 `browser_task`（Anthropic Messages 兼容，默认 `claude-sonnet-4-5`，可按需覆盖）并内嵌零 LLM 确定性配方快路径与漂移自动回退自愈，配合 `browser_headers` 管理每 Chrome Profile 独立 Header Profile，保留桌面外骨骼与 `aap_recipe`/`aap_trace`/`aap_guide`/`aap_resume`），支持纯 MCP 配方编译沉淀、progress/cancel 透明透传、动态超时与无状态 MCP Elicitation 人机确认。
   - [src/cli/index.ts](../src/cli/index.ts)：极简纯本机 CLI（6 个命令域：`mcp`、`doctor`、`update`、`recipe`、`trace`、`version`）。
2. **平面一：无状态执行平面（Crash-Only · 原生多并发）**：
   - 隔离无头浏览器只读提取、确定性批处理（`browser_batch` / `desktop_batch`）、安全护栏纯函数、无还原窗桌面只读感知、VLM 推理与媒体转码。
   - 崩溃或超时直接强杀进程树（[scripts/windows.pyw](../scripts/windows.pyw) Win32 Job Object `tree-argv`），不落库、不上写锁。
3. **平面二：极小有状态舱壁层（物理分治四原语）**：
   - **强事务信任根**：[mcp/shared/state-kernel.mjs](../mcp/shared/state-kernel.mjs)（`~/.local/share/aap/state/aap.db`，Node.js `>=22.18.0` 原生 `node:sqlite` WAL，硬顶 ≤ 5 张表：`operations`、`approvals`、`recipes`、`policy_rules`、`kv_meta`；损坏自动 `.corrupt.<ts>` 隔离重建）。
   - **跨进程物理互斥**：[mcp/shared/cross-process-lease.mjs](../mcp/shared/cross-process-lease.mjs)（OS 文件租约锁 + `bootBucket` + 写入宽限防 TOCTOU + 死 PID 自动回收，覆盖 `desktop:physical`、`desktop:clipboard`、`browser-op`、`browser-route`、`mcp:install`、`update:lifecycle`）。
   - **低频配置与发版指针**：[mcp/shared/atomic-fs.mjs](../mcp/shared/atomic-fs.mjs) + [src/cli/update-engine.ts](../src/cli/update-engine.ts)（`fsync+rename` + `.last-good` 备份 + `{schemaVersion, minReaderVersion}` 双向兼容，支持随时 `aap update` ↔ `aap update rollback`）。
   - **高频轨迹与媒体产物**：[mcp/shared/trace-engine.mjs](../mcp/shared/trace-engine.mjs) + [mcp/shared/trace-index.mjs](../mcp/shared/trace-index.mjs) + [mcp/shared/artifact-gc.mjs](../mcp/shared/artifact-gc.mjs)（Hub / Browser / Desktop / Runtime 全工具统一因果链 `parentTraceId`、自动根因诊断与优化分析、按 ID 分片 Append-Only JSONL + TTL/条数/字节三锁滚动 GC）。
   - **外部物理会话（零镜像复用）**：配对 Chrome Profile（MV3 扩展 + Native Host）与按需自愈的 `DesktopHelper`（超时强杀重启、UIPI 拦截检测、人工抢鼠标硬熔断）。

## 二、模块与代码入口总表

| 模块 / 路径 | 职责 | 依赖红线 |
| --- | --- | --- |
| [mcp/hub.mjs](../mcp/hub.mjs) | 统一精简外骨骼 MCP 入口（`aap`） | 纯 `node:*` 零第三方依赖 |
| [mcp/supervisor.mjs](../mcp/supervisor.mjs) | MCP 零断连热重载与自动回滚监督器 | 纯 `node:*` |
| [mcp/catalog.mjs](../mcp/catalog.mjs)、[mcp/clients.mjs](../mcp/clients.mjs) | 本机 MCP 发现与 6 类宿主客户端配置注册 | 纯 `node:*` |
| [mcp/shared/](../mcp/shared/) | `aap-paths`、`state-kernel`、`header-profiles`、`recipe-compiler`、`cross-process-lease`、`atomic-fs`、`artifact-gc`、`messages-client`、`gateway-auth`、`trace-engine`、`trace-index`、`video-encoder` | 纯 `node:*`（`check-harness` 强制） |
| [mcp/browser_task/](../mcp/browser_task/) | Browser Use MCP、Native Host 与含 9 项手机验收的 74 题[常规 Benchmark](browser-use-spec.md#常规-browser-use-benchmark) | 独立子目录按需安装 |
| [mcp/browser_task/stagehand-extension/](../mcp/browser_task/stagehand-extension/) | 浏览器插件（MV3 扩展，AAP Stagehand Runtime）：经 Native Messaging Host 配对，把真实登录态 Chrome 标签页以 CDP 暴露给 `aap_browser_use`，并提供配对面板、Header Profile 与接口 Mock 配置 | 独立子目录按需安装 |
| [mcp/computer_use/](../mcp/computer_use/) | Computer Use MCP、macOS 第一优先 Rust Helper / Windows C# Helper、65 题 Benchmark；Linux 桌面显式声明未实现 | 独立子目录按需安装 |
| [sdk/](../sdk/index.mjs) | 公共 SDK（能力发现、目标身份绑定、无害动作执行、账本/轨迹读回与停止；内置合成 fixture 驱动） | 纯 `node:*` + 仓内共享底座 |
| [src/cli/](../src/cli/) | 极简本机 CLI、热更新引擎、体检自愈、配方与 Trace 分析 | 纯 `node:*` 且总行数 `<= 3,800` |
| [scripts/aap-bundle.mjs](../scripts/aap-bundle.mjs) | 统一跨平台 Release 资产打包与 SHA-256 校验 | 纯 `node:*` |
| [scripts/windows.pyw](../scripts/windows.pyw) | Windows 无黑框隐藏执行链（`exec-argv`/`media-argv`/`tree-argv`） | Python 标准库 |
| [scripts/check-harness.mjs](../scripts/check-harness.mjs)、[scripts/check-docs.mjs](../scripts/check-docs.mjs) | 静态架构红线与文档链接/路径门禁 | 纯 `node:*` |
