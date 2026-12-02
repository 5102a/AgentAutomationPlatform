# AAP Computer Use 能力规格与端到端评测规范

[返回知识库](README.md) · [MCP 目录](../mcp/README.md) · [Browser Use 能力规格](browser-use-spec.md)

## 1. 定位与边界

`aap_computer_use`（源码位于 [mcp/computer_use](../mcp/computer_use/mcp.json)）面向**本机原生桌面应用与跨应用 GUI 自动化**，与面向浏览器的 `aap_browser_use` 互补。

核心设计原则（对齐 Browser Use 演进路线）：
1. **无头/零编译工具链原生后端**：Node.js MCP 协议层 + 常驻 NDJSON over stdio 原生 Helper（Windows 使用内置 `.NET Framework 4.x csc.exe` 编译 [DesktopHelper.cs](../mcp/computer_use/helper-win/DesktopHelper.cs)；macOS 使用 Rust Helper [protocol.rs](../mcp/computer_use/helper/src/protocol.rs)；Linux 沿用同一协议契约）。
2. **后台优先、语义优先**：优先基于 UI Automation / Accessibility 语义树读取控件状态（`toggleState`、`isSelected`、`expandCollapseState`、`rangeValue`、`automationId`）并用 `ax_press` / `ax_set_value`（含 `RangeValuePattern`）静默驱动，必要时再回退物理键鼠。
3. **平台感知**：自动识别 `win32` / `darwin` / `linux`，在系统提示词与快捷键示例上区分 `ctrl` 与 `cmd`。
4. **验收产物齐备**：支持 `desktop_inspect` / `annotate` 编号 UI 缺陷标注 PNG、归一化 `region` ROI 局部裁剪，以及 `recordVideo` 窗口/区域动态录屏（整段恒定倍速 MP4/HTML 回放 + 同帧同步虚拟光标/点击光圈 + 可配置操作/按键 HUD）。
5. **全链路统一 Trace 回捞**：`desktop_windows`、`desktop_inspect`、`desktop_act`、`desktop_task` 统一落盘明细 `.jsonl` 并追加写入 `traces/index.jsonl`，支持 `desktop_trace` 按 `traceId` 读取或省略 `traceId` 按工具/失败筛选回捞。

## 2. MCP 工具契约（v1.3.8）

- **并发隔离与健壮性**：`desktop_task`（非只读）与物理键鼠 `desktop_act` 通过服务端桌面独占互斥租约串行保护（超时返回结构化 `DESKTOP_BUSY`），Windows 原生 Helper 按 `windowId` 分桶隔离 `A11yCache`（跨窗口 `desktop_inspect` 不清空在途任务控件引用），单次 UIA 遍历受时间预算保护并在无缩放/无叠加截屏时走免重绘快速编码；
- **流式 VLM、进度心跳与统一自愈**：`desktop_task` 复用 `mcp/shared/messages-client.mjs`（SSE 流式、首事件/空闲超时、429/5xx 退避重试），每步及周期发送 `notifications/progress` 心跳，错误回执统一携带 `recovery: { mode, action }`。

| 工具 | 内部子模型 | 能力与新增特性 |
| --- | --- | --- |
| `desktop_windows` | 无 | 查询多屏拓扑、DPI、可见窗口、前景应用与系统权限；写入统一 Trace 索引 |
| `desktop_inspect` | 无 | 全屏/单窗截屏 + 语义 A11y 树（含 `toggleState`/`isSelected`/`expandCollapseState`/`rangeValue`），支持 `includeOcr`（Windows 原生 `Windows.Media.Ocr` / macOS Vision OCR）、`region`（0..1000 裁剪）与 `annotations`（编号 `bug`/`warning`/`ok`/`info` 标注） |
| `desktop_act` | 无 | 单步确定性动作，支持键鼠、剪贴板（`clipboard_read`/`clipboard_write`）、窗口生命周期（`move/resize/minimize/maximize/restore/close_window`）、连续绘画与游戏原语（`drag_path`/`mouse_down`/`mouse_up`/`mouse_move_relative`/`key_down`/`key_up`/`key_hold`+`useScanCode`）、桌面显露（`show_desktop`）及纯视觉等待（`wait_for_settle`/`wait_for_visual`） |
| `desktop_task` | 有（默认 `deepseek-v4.1-flash`） | 自治闭环，支持 `groundingMode: "auto" \| "a11y" \| "vision" \| "hybrid"`、`showIndicator`（默认 `true`，顶部置顶状态条 + 红色「停止退出」按钮 + 全局 `Ctrl+Alt+F12` 随时手动中断）、多屏切换（`switch_display`）、`show_desktop`、`drag_path`、`key_hold`、`mouse_move_relative`、`wait_for`（含 `visual_change`/`visual_settle`）、`clipboard`、`window_manage`、`annotate`、`recordVideo` |
| `desktop_trace` | 无 | 传入 `traceId` 读取单次脱敏事件与耗时拆解；**省略 `traceId`** 从 `traces/index.jsonl` 列表回捞最近轨迹（支持 `tool` 与 `onlyFailed` 过滤） |

## 3. 动态录屏（`recordVideo`）契约

与 `aap_browser_use` 保持同一套用户心智与参数风格：
- `mode`: `"auto"`（默认，覆盖任务全程）或 `"manual"`（由模型按需调用 `recording({ action: "start" | "stop" | "status" })` 分段录制）。
- `speed`: `"auto"`（默认按总耗时自动挑选 1x / 1.5x / 2x / 2.5x **整段恒定倍速**）或 `0.25..8` 显式倍率，不出现局部忽快忽慢导致动效失真。
- `showCursor`（默认 `true`）：在录制帧上**同帧绘制**虚拟鼠标箭头与同步点击波纹光圈（左键蓝、右键紫、双击/拖拽琥珀），彻底消除光标与光圈不同步。
- `showActionHud`（默认 `true`）：在底部居中显示当前操作与按键胶囊（如 `Left Click`、`Right Click`、`Key: ctrl+k`、`Type: ...`）。
- `region`（可选）：0..1000 归一化区域裁剪，契合目标窗口或局部区域。
- 编码器：优先调用本机 `ffmpeg`（`windowsHide: true`）输出 `+faststart` H.264 MP4；无 `ffmpeg` 时自动降级输出自包含 HTML 帧回放页。

## 4. 三端适配与验收状态

| 平台 | Helper 实现 | 前置条件 | 当前验收状态 |
| --- | --- | --- | --- |
| Windows | `helper-win/DesktopHelper.cs`（内置 `.NET 4.x csc.exe` 零依赖编译） | 已解锁的交互式桌面会话；操作提权窗口需匹配权限 | Helper 编译、NDJSON 协议、离线全工具 E2E（含录屏/标注/剪贴板/窗口管理/Trace 索引）与 24 条原生 WinForms 真机基准已实机验收通过 |
| macOS | `helper/` Rust 二进制（CoreGraphics / AXUIElement / Vision OCR） | 系统「辅助功能」与「屏幕录制」授权 | 基础协议已实现；v1.1 剪贴板/窗口管理/标注叠加待 macOS 实机补齐与验收 |
| Linux | 预留同协议 `DesktopBackend` | X11 / Wayland 桌面会话与 AT-SPI | 待实现与实机验收 |

## 5. 分层端到端基准套件（`mcp/computer_use/benchmarks/`）

为避免单靠 mock 测试掩盖真实桌面问题，仓库提供零外部依赖的原生 WinForms 测试应用 [FixtureApp.cs](../mcp/computer_use/benchmarks/FixtureApp.cs)、24 条分层去重（Jaccard < 0.79）基准任务 [tasks.json](../mcp/computer_use/benchmarks/tasks.json) 与执行器 [run.mjs](../mcp/computer_use/benchmarks/run.mjs)：

- **A. 结构化感知与原子能力（`C01`–`C05`、`C19`）**：语义 A11y 状态、ROI 裁剪与标注、后台 UIA 填表/滑块、剪贴板读写与窗口生命周期、敏感密码窗口安全护栏硬拦截、纯视觉 + 原生 OCR 锚点提取。
- **B. 表单、快捷键与指针原语（`C06`–`C09`）**：中文工单表单、下拉框与滑块、`Ctrl+K` 快捷键与剪贴板、右键上下文菜单与双击卡片。
- **C. 异步等待、弹窗与拖拽（`C10`–`C12`、`C20`）**：`wait_for(text_appear)` 异步确认、原生模态弹窗、跨控件拖拽投放、纯视觉帧差等待（`visual_change` / `visual_settle`）。
- **D. 窗口管理、多屏与多窗口协同（`C13`–`C14`、`C21`）**：窗口尺寸/坐标调整、跨 Source/Target 双原生窗口令牌同步、多显示器切换。
- **E. 验收产物、创意绘图/游戏控制与人工接管（`C15`–`C18`、`C22`–`C24`）**：视觉缺陷自动标注 PNG、自动 1.5x 录屏、手动分段录屏、多阶段综合工作流、`drag_path` 连续绘制、`key_hold` 扫描码长按及浮窗/快捷键即时人工中止。

常用命令：
```powershell
# 1. 离线回归与协议校验（无需解锁桌面）
pnpm run test:computer-mcp
node mcp/computer_use/benchmarks/run.mjs --validate-only

# 2. 在已解锁的 Windows 交互式桌面运行真机端到端基准并固化基线
node mcp/computer_use/benchmarks/run.mjs --pass-k 1 --update-baseline
```
