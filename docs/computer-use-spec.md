# AAP Computer Use 能力规格与端到端评测规范

[返回知识库](README.md) · [MCP 目录](../mcp/README.md) · [Browser Use 能力规格](browser-use-spec.md)

## 1. 定位与边界

`aap_computer_use`（源码位于 [mcp/computer_use](../mcp/computer_use/mcp.json)）面向**本机原生桌面应用与跨应用 GUI 自动化**，与面向浏览器的 `aap_browser_use` 同等重要；**macOS 为 Computer Use 第一优先平台**，Windows 保持稳健可用与无黑框基线，Linux 桌面显式声明未实现。

核心设计原则（与 Browser Use 同等重要的独立演进路线）：
1. **无头/零编译工具链原生后端**：Node.js MCP 协议层 + 常驻 NDJSON over stdio 原生 Helper（Windows 使用内置 `.NET Framework 4.x csc.exe` 编译 [DesktopHelper.cs](../mcp/computer_use/helper-win/DesktopHelper.cs)；macOS 使用 Rust Helper [protocol.rs](../mcp/computer_use/helper/src/protocol.rs)；Linux 沿用同一协议契约）。
2. **后台优先、语义优先**：优先基于 UI Automation / Accessibility 语义树读取控件状态（`toggleState`、`isSelected`、`expandCollapseState`、`rangeValue`、`automationId`）并用 `ax_press` / `ax_set_value`（含 `RangeValuePattern`）静默驱动；需要物理键鼠的前台动作仅在显式前台模式执行，严格后台模式不回退而是 fail-closed。
3. **平台感知**：自动识别 `win32` / `darwin` / `linux`，在系统提示词与快捷键示例上区分 `ctrl` 与 `cmd`。
4. **验收产物齐备**：支持 `desktop_inspect` / `annotate` 编号 UI 缺陷标注 PNG、归一化 `region` ROI 局部裁剪，以及 `recordVideo` 窗口/区域动态录屏（整段恒定倍速 MP4/HTML 回放 + 同帧同步虚拟光标/点击光圈 + 可配置操作/按键 HUD）。
5. **全链路统一 Trace 回捞**：`desktop_windows`、`desktop_inspect`、`desktop_act`、`desktop_batch`、`desktop_task`、`desktop_guide` 统一落盘明细 `.jsonl` 并通过 `mcp/shared/trace-index.mjs` 追加写入 `traces/index.jsonl`，支持 `desktop_trace` 按 `traceId` 读取或省略 `traceId` 按工具/失败筛选回捞。

## 2. MCP 工具契约（7 项核心工具）

- **并发隔离与健壮性**：`desktop_task`（非只读）与物理键鼠 `desktop_act` 通过服务端桌面独占互斥租约串行保护（超时返回结构化 `DESKTOP_BUSY`），Windows 原生 Helper 按 `windowId` 分桶隔离 `A11yCache`（跨窗口 `desktop_inspect` 不清空在途任务控件引用），单次 UIA 遍历受时间预算保护并在无缩放/无叠加截屏时走免重绘快速编码；
- **流式 VLM、进度心跳与统一自愈**：`desktop_task` 复用 `mcp/shared/messages-client.mjs`（SSE 流式、首事件/空闲超时、429/5xx 退避重试），每步及周期发送 `notifications/progress` 心跳，错误回执统一携带 `recovery: { mode, action }`。

| 工具 | 内部子模型 | 能力与新增特性 |
| --- | --- | --- |
| `desktop_windows` | 无 | 查询多屏拓扑、DPI、可见窗口、前景应用与系统权限。macOS 上显式传 `promptPermissions: true` 请求下一项权限。写入统一 Trace 索引。 |
| `desktop_inspect` | 无 | 全屏/单窗截屏 + 语义 A11y 树（含 `toggleState`/`isSelected`/`expandCollapseState`/`rangeValue`），支持 `includeOcr`（Windows 原生 `Windows.Media.Ocr` / macOS Vision OCR）、`region`（0..1000 裁剪）与 `annotations`（编号 `bug`/`warning`/`ok`/`info` 标注） |
| `desktop_act` | 无 | 单步确定性动作，支持键鼠、剪贴板（`clipboard_read`/`clipboard_write`）、窗口生命周期（`move/resize/minimize/maximize/restore/close_window`）、连续绘画与游戏原语（`drag_path`/`mouse_down`/`mouse_up`/`mouse_move_relative`/`key_down`/`key_up`/`key_hold`+`useScanCode`）、桌面显露（`show_desktop`）及纯视觉等待（`wait_for_settle`/`wait_for_visual`），接入 `state-kernel.mjs` 策略拦截与幂等账本 |
| `desktop_batch` | 无 | 按给定步骤序列或已沉淀命名配方（`aap recipe`）零模型批处理执行确定性动作，首错即停并接入策略门禁与幂等账本 |
| `desktop_task` | 有（Anthropic Messages 兼容，默认 `claude-sonnet-4-5`） | 自治闭环，支持 `groundingMode: "auto" \| "a11y" \| "vision" \| "hybrid"`、`showIndicator`（默认 `true`，顶部置顶状态条 + 红色「停止退出」按钮 + 全局 `Ctrl+Alt+F12` 随时手动中断）、多屏切换（`switch_display`）、`show_desktop`、`drag_path`、`key_hold`、`mouse_move_relative`、`wait_for`（含 `visual_change`/`visual_settle`）、`clipboard`、`window_manage`、`annotate`、`recordVideo` |
| `desktop_guide` | 无 | 屏幕高亮引导（零注入请人类亲手点击/输入敏感或受限步骤，支持 `show`/`clear`） |
| `desktop_trace` | 无 | 传入 `traceId` 读取单次脱敏事件与耗时拆解；**省略 `traceId`** 从 `traces/index.jsonl` 列表回捞最近轨迹（支持 `tool` 与 `onlyFailed` 过滤） |

### 桌面任务的完成证据

`desktop_task` 在执行循环结束后，回执与轨迹索引都提供 `completionStatus`、`stopReason` 和 `effect`。旧字段 `completed` 仍兼容普通模型自报。需要确定性结果时检查以下证据。

| completionStatus | 含义 |
| --- | --- |
| verified | 本地核验通过。verifiedBy 为 goal 时证明调用方要求的界面状态，batch 时证明批次断言的变化，annotation 时只证明标注图片已保存。 |
| self_reported | 模型报告已完成，未独立验证。 |
| partial | 已收到部分动作回执，整体目标未确认。 |
| incomplete | 未完成，且没有派发写操作。 |
| unknown | 已尝试派发，效果无法确认。 |

可传 `verify: [{ "title": "Display", "text": "924" }]`（Hub 通过 advanced.verify）要求在初始目标窗口重新读取无障碍树。支持 1 至 8 项，每项的文本与可选标题均为非空字符串，少于 120 个 UTF-16 码元。有标题时按唯一标题核对值，省略时按唯一标题或值精确匹配。窗口或进程变更、敏感窗口、树被截断、仅视觉模式、匹配不唯一均无法通过。目标校验只证明当时的界面状态，无法证明动作次数或远端业务已生效。要求审批的任务（含宽松策略放行）和带审批票据的写任务必须提供校验条件，缺少时返回 VERIFICATION_REQUIRED。仅视觉模式传入校验条件时返回 VERIFICATION_UNAVAILABLE。这两种情形会在核销票据、登记操作和派发动作前拒绝。执行后未通过校验时返回 VERIFICATION_FAILED。

自报写入、仅凭标注确认的其他写入和中断后的未确认写入均为 `effect=unknown`，先核对目标，禁止盲重试。重复使用相同 operationId 会要求对账。未派发写入为 not_dispatched。只有已派发且目标或批次的前后观测证明状态变化时才标记 applied。例如将显示值设为 7，从 0 变到 7 可标记 applied，原本就是 7 时只确认最终状态，效果仍为 unknown。

模型主动结束但未完成返回 MODEL_INCOMPLETE。提醒后仍未调用 finish 返回 NO_FINISH_TOOL_CALL。只有实际耗尽预算且无法结束时返回 MAX_STEPS_REACHED。连续两次相同请求明确失败后，第三次在派发前以 NO_PROGRESS 停止。无障碍摘要未变或短暂采样未见变化时，只升级观察，避免截断方向键、绘图等操作。对应 stopReason 使用小写。可在 Windows、macOS 及 Linux 上用合成 Helper 与本地模拟网关复验，真实目标校验依赖桌面原生 Helper 和无障碍权限。

### 严格后台零干扰模式（`desktop_task background:true`）

`desktop_task` 默认 `background: false`（前台/常规模式，必要时可聚焦目标窗口）。显式传 `background: true` 启用下列严格后台契约：

- **允许的动作**：只读观察/等待/标注工具（`list_windows`、`observe`、`wait`、`wait_for`、`switch_display`、`annotate` 保存本地标注图；其中 `observe` 内部可按需调用只读 helper 方法 `accessibility_tree`/`capture`，二者不是 `desktop_task` 工具名），以及针对**已存在可见窗口**的后台无障碍语义动作：`click` / `type_text` 必须带 `e#` 形式的 Accessibility `elementId`（`click` 仅单击左键，走 UIA `ax_press`；`type_text` 不得 `submit: true`，走 UIA `ax_set_value`；`axAction` 支持 `expand`/`collapse`/`toggle`/`select`），`act_batch` 中的 `ax_expand` / `ax_collapse` / `ax_toggle` / `ax_select` 与等价 `click` / `type_text` 同样允许。
- **前台专属动作显式拒绝（fail-closed）**：物理输入（裸坐标或 OCR `t#` 点击、双击/右键/中键、无 `e#` 或 `submit:true` 的 `type_text`、`hotkey`、`scroll`、`drag`、`drag_path`、`key_hold`、`mouse_move_relative`、`key_press`）、焦点/启动（`focus_app`、`focus_pid`、`open_app`）、共享剪贴板（`clipboard_read`、`clipboard_write`）、窗口管理（`window_manage`）、`show_desktop`，以及 `guideMode` 浮层与 `recordVideo` 录屏，均以稳定错误码 `BACKGROUND_FOREGROUND_REQUIRED` 拒绝；返回信息声明未派发动作（`No action was dispatched.`），`act_batch` 在首个被拒动作处停止且不执行其余步骤。`background:true` 下即使传入 `showIndicator:true` 也不会显示顶部状态浮窗，`targetApp` 没有现存可见窗口时也不会自动启动/聚焦应用。
- **无静默物理回退**：后台 `ax_*` / `ax_press` / `ax_set_value` 遇到 `A11Y_ACTION_UNSUPPORTED` 或 `A11Y_ELEMENT_NOT_FOUND` 时不再回退物理鼠标/键盘，而是返回 `BACKGROUND_FOREGROUND_REQUIRED`。Node Helper 客户端边界另有防御性白名单，仅放行后台 `perform_action` 允许集合。
- **与 `desktop_act` / `desktop_batch` 的边界**：当前入口的 AX 支持集不同：`desktop_act` 的 action enum 与 `desktop_batch` 的 step enum 仅接受 `ax_press` / `ax_set_value`（其余 `ax_expand`/`ax_collapse`/`ax_toggle`/`ax_select` 会被 Zod 拒绝）；`desktop_task` 的 `act_batch` 才支持 `ax_expand` / `ax_collapse` / `ax_toggle` / `ax_select` 及 `click` / `type_text`。`desktop_act`/`desktop_batch` 的这两个显式 AX 动作走后台 UIA 路径、绕过自动焦点守卫且不自动 `focus_app`；其余物理、剪贴板、窗口管理、`show_desktop` 等动作属于显式前台能力（带可见副作用），由调用方自行选择，不在 `desktop_task background:true` 的零干扰保证内。
- **残余风险与真机边界**：后台 UIA 模式不是安全沙箱；目标应用自身的回调副作用（例如触发新窗口或修改自身内容）不由本契约约束。Windows `DesktopHelper.Input.cs` 的 `ax_*` 分支不调用前台聚焦、`SendInput`、剪贴板、窗口激活或应用启动 API；其中 `ax_toggle` 在 UIA TogglePattern 不可用时的兜底仅为向目标窗口 `hostHwnd` 发送 `PostMessage` 的 `VK_SPACE` 窗口消息（非全局物理 `SendInput`）。合成测试覆盖 Node 策略、后台动作路径与 Windows Helper 源码静态边界；真实桌面 Helper 与原生 UIA/截图可用性仍需在 Windows 交互式桌面做真机回归，不在离线合成测试内执行。

### 控件与视觉操作、前台受限与人工接管（DESK-04 / DESK-05）

以下契约由**纯函数策略、合成 Helper、本地模拟网关**离线验收，不触发任何真实桌面捕获、输入注入或浮层显示（HOST-SAFE-01）：

- **语义控件优先（DESK-04）**：前台模式下的 `e#` 控件动作（`click`→`ax_press`、`type_text`→`ax_set_value`、显式 `ax_expand`/`ax_collapse`/`ax_toggle`/`ax_select`）走 UIA 语义路径，动作账本与 Trace 标注 `executionMode: "semantic_ax"`、`targeting: "a11y_id"`、`background: false`；严格后台模式仍为 `background_ax` 且 `background: true`。前台 AX 不支持时记录 `ax_fallback_physical` 后物理回退（使用最新观察到的控件中心，`targeting: "a11y_id"`）；严格后台 AX 失败保持 `BACKGROUND_FOREGROUND_REQUIRED` 且零回退。
- **仅视觉定位（DESK-04）**：`groundingMode: "vision"` 不调用 `accessibility_tree` / `observe_fused`，观察事件显式记录 `a11ySkipReason: "grounding_mode_vision"` 与 `a11yCount: 0`；OCR `t#` 点击或文本输入标 `targeting: "ocr_id"`（物理 `type_text` 同样区分 OCR 与 A11y），裸坐标标 `raw_coord`。结果回执附带 `grounding: { mode, a11yEnabled, a11yElementsObserved, screenOnly }`；`screenOnly` 在仅视觉模式、或最近一次观察未获得任何 A11y 元素（含 `a11y` 模式空树）时为 `true`；仅视觉模式下 `verify` 在观察与派发前直接返回 `stopReason: "verification_unavailable"` 与 `effect: "not_dispatched"`。
- **标注、引导与虚拟光标（DESK-04）**：`annotate` 只按最新 Accessibility 快照解析 `elementId` 的 bounds（刷新后目标消失则失败，不沿用旧 bounds），合成捕获校验 PNG 落盘、编号计数与回执文案，不产生真实 HUD 或浮层调用；`guide_step` 将最新观察 bounds 解析为引导标记，交还/结束时清理引导状态；虚拟光标与操作 HUD 仅通过录制帧 `capture` 的 `cursorOverlay` 参数写入捕获帧（`recording` 的 start/click/stop 帧携带归一化位置、光圈与 HUD 文案），编码后临时帧目录被清理，不创建真实覆盖窗口。
- **前台受限策略（DESK-05）**：`background: true` 下混用前台动作与语义动作时，前台动作在派发前被拒绝；`action_error` 事件记录 `code: "BACKGROUND_FOREGROUND_REQUIRED"`、`foregroundOnly: true`、`effect: "not_dispatched"`，结果回执含 `foregroundRequired: true`。前台模式物理动作前可按需显式 `focus_app`；该聚焦调用不是被拒动作的静默回退。
- **人工接管与交还状态机（DESK-05）**：`safety_revoked`（`humanTakeover: true`）或 `AAP_STRICT_HUMAN_TAKEOVER=1` 前台光标位移超过阈值（`HUMAN_INTERRUPT_THRESHOLD_PX`，默认 180px）时立即中止任务：不再请求下一轮模型，不派发后续动作；动作账本追加 `human_takeover` 阻塞项（`mode: "blocked"`、`targeting: "none"`、`effect: "not_dispatched"`），Trace 记录 `human_takeover` 与 `user_aborted`（光标接管与 helper `safety_revoked` 两条路径均记录），结果回执带 `humanTakeover: { state, epoch, reason, source, requiresReobservationToResume, resume }`，`blocked: "human_takeover"`。server 的 `desktop_task` 结果路径统一附带顶层 `recovery: { mode: "human", action }`，光标接管的 `error.recovery` 同步为同一指引；helper 接管结果同时保留 `humanTakeover.resume`，均提示不要重放旧计划、重新 `desktop_task` 并先观察。纯状态机 `createHumanTakeoverStateMachine`（位于 [mcp/computer_use/safety-guard.mjs](../mcp/computer_use/safety-guard.mjs)）固定转换为 `idle → automating → human_takeover → awaiting_reobservation → automating`：接管时 epoch 递增并封锁派发；交还（`handBack`）后必须重新观察；`authorizeDispatch` 必须显式传入非负整数 `planEpoch`（缺失或无效返回 `PLAN_EPOCH_REQUIRED`）；旧 epoch 计划返回 `STALE_PLAN`，接管期间观察被忽略；不会自动重启或重放被中断的动作。当前实现不跨 `desktop_task` 调用保存状态，恢复方式是新起任务并重新观察，不是自动续跑。
- **离线证据命令**：
  ```powershell
  node --test mcp/computer_use/test/desk04-controls-and-vision.test.mjs
  node --test mcp/computer_use/test/desk05-foreground-and-takeover.test.mjs
  node --test mcp/computer_use/test/background-zero-interference.test.mjs mcp/computer_use/test/safety-guard-and-trace.test.mjs mcp/computer_use/test/desktop-observation.test.mjs
  node scripts/check-node.mjs
  node scripts/check-docs.mjs
  node scripts/check-harness.mjs
  ```
  合成夹具见 [mcp/computer_use/test/desktop-controls-harness.mjs](../mcp/computer_use/test/desktop-controls-harness.mjs)。执行记录与聚合口径在 [mcp/computer_use/agent-loop.mjs](../mcp/computer_use/agent-loop.mjs) 与 [mcp/shared/trace-engine.mjs](../mcp/shared/trace-engine.mjs)。
- **未验证缺口与残余风险**：上述 DESK-04/05 验收全部为合成离线验证，未在 Windows 真实交互式桌面验证真实 UIA 控件、前台物理输入、真实标注 PNG 绘制、真实 Helper 接管信号、像素级虚拟光标/HUD 与真实引导浮层；DESK-02/03 的 macOS 原生实现与真机验证、DESK-01 的 65 题真实 WinForms 基准仍为阻塞项。合成测试不覆盖 Helper 自身崩溃/重启竞态与跨进程真实输入抢占的细微时序。

### macOS 桌面权限

1. 在实际使用 AAP 的同一客户端运行 `aap_discover({ topic: "windows" })`，独立 Computer Use MCP 使用 `desktop_windows({})`。分别查看 `permissions.accessibilityTrusted` 和 `permissions.screenRecordingGranted`。这一步只做权限预检。
2. 用户明确要开始引导时，在同一调用上加 `promptPermissions: true`。两项都缺时先请求「辅助功能」。辅助功能就绪后再次显式调用，请求「屏幕与系统音频录制」。每次使用 macOS 原生请求，随后按需打开对应设置页。
3. 由用户在「系统设置 → 隐私与安全性」开启 macOS 提示或对应列表中确认的应用。Orca Agents 桌面路径实测两项权限均归属 Orca 的 `com.stablyai.orca`，它与正式安装的 Orca 共用签名身份。其他宿主以各自的系统提示和列表为准。
4. 每次修改后去掉 `promptPermissions`，在同一客户端回验。开关已开但结果仍为 `false` 时，重连原 MCP 客户端再验。macOS 如提示退出并重新打开应用，先按提示操作，再重连并回验。辅助功能可以用 AX-only 检查验证，录屏可以用一次截图验证。

也可从目标启动环境运行 `node mcp/computer_use/setup-macos.mjs --install --wait`：先用预编译二进制或本机 Cargo 构建 helper，封装安装为 `~/Applications/AAP Desktop Helper.app`（`com.aap.desktop-helper`），再等待辅助功能生效后继续引导缺失的录屏权限。终端和 MCP 客户端可能被系统归属为不同应用；`aap update` 与 `aap mcp install` 会自动执行同一安装步骤，`aap doctor` 报告 helper 路径、版本与签名。

## 3. 动态录屏（`recordVideo`）契约

与 `aap_browser_use` 保持同一套用户心智与参数风格：
- `mode`: `"auto"`（默认，覆盖任务全程）或 `"manual"`（由模型按需调用 `recording({ action: "start" | "stop" | "status" })` 分段录制）。
- `speed`: `"auto"`（默认按有效活动时长自动挑选 1x / 1.5x / 2x / 2.5x **整段恒定倍速**）或 `0.25..8` 显式倍率，不出现局部忽快忽慢导致动效失真。
- `trimIdle`（默认 `true`）与 `maxIdleGapMs`（默认 `1500`，允许 `0` 关闭或 `300..15000`）：保留操作前后边界缓冲与显著画面变化，把超长模型思考静帧段保留过程检查点并平滑压缩至 ~1.5s（不粗暴丢弃过程画面，压缩后 `<18s` 保持 1x 原速）；设 `trimIdle: false` 或 `maxIdleGapMs: 0` 可输出原始全时长。
- `showCursor`（默认 `true`）：在录制帧上**同帧绘制**虚拟鼠标箭头与同步点击波纹光圈（左键蓝、右键紫、双击/拖拽琥珀），彻底消除光标与光圈不同步。
- `showActionHud`（默认 `true`）：在底部居中显示当前操作与按键胶囊（如 `Left Click`、`Right Click`、`Key: ctrl+k`、`Type: ...`）。
- `region`（可选）：0..1000 归一化区域裁剪，契合目标窗口或局部区域。
- 编码器：优先调用本机 `ffmpeg`（`windowsHide: true`）输出 `+faststart` H.264 MP4；无 `ffmpeg` 时自动降级输出自包含 HTML 帧回放页。

## 4. 三端适配与验收状态

平台优先级：macOS 为 Computer Use 第一优先平台，优先打磨原生能力；Windows 保持现有稳健可用与无黑框基线；Linux 桌面显式声明未实现。

macOS 的窗口定向 AX 读取和动作覆盖同一遍历深度。显式窗口输入以 AX 焦点和可验证的窗口归属为准，同进程的工具栏或其他窗口不能替代目标窗口。

| 平台 | Helper 实现 | 前置条件 | 当前验收状态 |
| --- | --- | --- | --- |
| Windows（保持稳健可用与无黑框基线） | `helper-win/DesktopHelper.cs`（内置 `.NET 4.x csc.exe` 零依赖编译） | 已解锁的交互式桌面会话；操作提权窗口需匹配权限 | Helper 编译、NDJSON 协议、离线全工具 E2E（含录屏/标注/剪贴板/窗口管理/Trace 索引）与 65 条原生 WinForms 真机基准已实机验收 |
| macOS（第一优先平台） | `helper/` Rust 二进制（CoreGraphics / AXUIElement / Vision OCR） | 系统「辅助功能」与「屏幕录制」授权 | 基础协议、A11y 统一错误码与剪贴板已实现；第 2 批真机验收基线、指标基线与 12 题最小原生题集已实机跑通（见 [macOS 真机验收基线](#macos-真机验收基线)）；窗口管理/标注叠加/AX 语义字段/region+OCR/非文本剪贴板保护待第 3–5 批补齐 |
| Linux（桌面显式声明未实现） | 预留同协议 `DesktopBackend` | X11 / Wayland 桌面会话与 AT-SPI | 未实现；待实现与实机验收 |

## 5. 分层端到端基准套件（`mcp/computer_use/benchmarks/`）

题库包含 [65 条 Windows 原生桌面任务](../mcp/computer_use/benchmarks/tasks.json)，覆盖 9 个大类、17 个小类。每个小类均含低、中、高三档，验证 51/51 个分类槽。低档通常验证一个界面动作或状态，中档连接多个操作或状态，高档验证多阶段恢复、跨窗口交接或多份独立证据。

| 大类 | 小类 | 任务示例 |
| --- | --- | --- |
| 结构化与视觉感知 | 控件与窗口语义、纯视觉与画布读回 | 分别读出两个窗口的动态参照、在绘图画布识别并标注运行时印记 |
| 表单与输入控件 | 字段联动与提交、键鼠与界面交互 | 邮箱校验失败后重新提交、日期与容量、父子控件解锁和复位 |
| 桌面数据操作 | 表格筛选排序与编辑、树形导航与节点维护 | 原生表格排序与非法单元格值恢复、树节点改名并归档 |
| 文档与本地文件 | 富文本查改与格式、原生文件对话框与保存 | 文档查找、撤销、加粗后保存 RTF、拒绝覆盖源文件后另存 |
| 异步与状态恢复 | 后台任务等待取消与重试、模态与编辑状态恢复 | 取消在途同步并重试、继续编辑后再次确认放弃草稿 |
| 窗口、显示与跨窗口协作 | 窗口生命周期与多屏、跨窗口交接与读回 | 最大化、还原与调整边界，跨独立进程交接动态码 |
| 验收证据与产物 | 截图标注与录屏证据、可落盘产物与综合验收 | 导出真实 CSV、画布图像与截图标注双证据 |
| 画布与交互场景 | 绘制变更与撤销、视图和连续输入控制 | 画笔颜色、撤销笔迹、画布缩放、原生键盘输入 |
| 原子操作与安全边界 | 权限取消与只读防护 | 敏感窗口防护、只读文档、审批草稿取消与无文件副作用 |

[原生夹具](../mcp/computer_use/benchmarks/FixtureApp.cs)及[新增工作流窗口](../mcp/computer_use/benchmarks/WorkflowFixture.cs)使用实际 WinForms 控件、Windows 文件对话框、剪贴板和独立窗口。业务输入使用合成数据，每个窗口的文件读写置于自己的临时目录。[运行器](../mcp/computer_use/benchmarks/run.mjs)使用窗口控件事件产生的状态、实际落盘文件、动态读回值、截图格式或窗口边界判定通过。仅模型报告完成无法通过新增用例。

历史 [24 条基线](../mcp/computer_use/benchmarks/baseline.json)保留原始 ID 和评测记录。新增场景当前以 Windows WinForms 为实机入口，macOS 和 Linux 复用任务分类与可观察验收口径，各自的原生场景和实机通过结果需要分别验证。

### 原生窗口与观测契约

Windows Helper 可通过窗口条目的可选字段 `ownerWindowId` 报告实际的窗口所属关系。任务在同一进程的所属模态窗口取得焦点后观察该窗口，关闭后回到原窗口。未报告归属时沿用显式窗口绑定。macOS 的辅助功能及窗口截图由现有原生后端提供，Linux 后端当前仍返回不支持能力，均不借用未经证实的窗口关系。

模型观察的历史控件清单随对应旧截图折叠，同一响应中的最新观察和各动作回执仍保留。动作或观察用尽步骤预算后，只允许根据已有证据调用一次完成确认。

最后一批动作可附带完成答复及精确结果校验。同一窗口的新辅助功能树证实所有条件且至少一项从不满足变为满足时，本地结束任务并省去结束截图。证据不足时仍返回新观察。取证时窗口关闭或切换会重新识别所属窗口并仅重试观察一次，已发出的动作无需重放。Windows 标注截图由原生绘制计数和实际落盘 PNG 共同出具回执。保存标注是最后一项要求时，可用回执直接完成。需要视觉判定或绘制计数缺失时，模型读取同一张落盘图。

常用命令：
```powershell
# 1. 离线回归与协议校验（无需解锁桌面）
pnpm run test:computer-mcp
node mcp/computer_use/benchmarks/run.mjs --validate-only

# 2. 在已解锁的 Windows 交互式桌面运行真机端到端基准并检查已登记用例
node mcp/computer_use/benchmarks/run.mjs --pass-k 1 --check-baseline
```

### macOS 真机验收基线

第 2 批建立 macOS 真机验收基线与最小原生题集，仅使用自建 AppKit 夹具与合成数据，不依赖外部真实应用、账号或用户数据；运行期间通过夹具二进制快照备份并在结束时恢复用户剪贴板，临时窗口/文件全部清理。

产物入口：
- [FixtureApp.swift](../mcp/computer_use/benchmarks/macos/FixtureApp.swift)：自建原生夹具（`workspace` / `visual` / `sensitive` 场景与无 GUI 剪贴板快照工具）。
- [fixtures.mjs](../mcp/computer_use/benchmarks/macos/fixtures.mjs)：`swiftc` 编译缓存、启动/窗口/状态读回、剪贴板备份恢复与 helper 解析。
- [smoke.mjs](../mcp/computer_use/benchmarks/macos/smoke.mjs)：真机 smoke，覆盖 TCC 两权限检测、AX 读取与 `ax_press`/`ax_set_value`、单窗 `-l`/全屏/composite/region/网格截图、Vision OCR 中英文本与坐标、CGEvent `click`/`type_text`/`hotkey`/`scroll`/`wait_for_settle`、敏感窗口与敏感 AX 元素拦截、后台零干扰；`--json <path>` 输出报告。缺 TCC 时显式 `skip` 并给出原因，退出码 2；失败退出码 1；已知缺陷以 `known-gap` 与 findings 记录。
- [metrics.mjs](../mcp/computer_use/benchmarks/macos/metrics.mjs)：可复跑指标采集（JSON + 可读摘要），`--update-baseline` / `--write-summary` / `--check-baseline`。
- [tasks.json](../mcp/computer_use/benchmarks/macos/tasks.json) 与 [run.mjs](../mcp/computer_use/benchmarks/macos/run.mjs)：12 题最小原生真机题集与评分器（`--validate-only` / `--pass-k` / `--update-baseline` / `--check-baseline`），经真实 Computer Use MCP 工具调用执行并由夹具状态与落盘产物独立评分，不依赖模型自报或 VLM 网关。
- 基线记录：[metrics-baseline.json](../mcp/computer_use/benchmarks/macos/metrics-baseline.json)、[metrics-baseline.md](../mcp/computer_use/benchmarks/macos/metrics-baseline.md)、[tasks-baseline.json](../mcp/computer_use/benchmarks/macos/tasks-baseline.json)。Windows 的 [baseline.json](../mcp/computer_use/benchmarks/baseline.json) 保持不变。

复跑命令（需在已授权辅助功能 + 屏幕录制的 macOS 桌面）：
```text
node mcp/computer_use/benchmarks/macos/smoke.mjs --json /tmp/aap-macos-smoke.json
node mcp/computer_use/benchmarks/macos/metrics.mjs --check-baseline
node mcp/computer_use/benchmarks/macos/run.mjs --pass-k 1 --check-baseline
node mcp/computer_use/benchmarks/macos/metrics.mjs --update-baseline --write-summary mcp/computer_use/benchmarks/macos/metrics-baseline.md
```

2027-01-02 本机（darwin/arm64，Node 26.15.1）真实基线：
- Smoke：10 PASS + 1 `known-gap`（`type_text` 后非文本剪贴板未保持），退出码 0。
- 指标：AX 命中率 `1.00`（15/15）；动作成功率 `1.00`（50/50，retries=0）；零干扰前台焦点不变化率 `1.00`（5/5，剪贴板不变 5/5、后台动作生效 5/5、前景副作用 0）；OCR 回退率 `1.00`（3/3）、OCR 文本匹配率 `1.00`、OCR 点击成功率 `1.00`（3/3）；`region+includeOcr` 支持率 `0`；剪贴板一致性 `0.50`（文本 `1.00`，非文本 `0.00`）；隔离安装/首次启动/签名验证/当前宿主授权比例均 `1`（干净 Mac 首次 TCC 授权流程未自动验证）。
- 单步延迟 p50/p95（ms）：`observe_ax` 18.38/30.71；`observe_screenshot` 119.94/136.63；`observe_ocr` 291.36/390.52；`ax_press` 172.82/177.91；`ax_set_value` 58.95/64.56；`click` 66/67.99；`type_text` 184.42/196；`wait_for_settle` 1542.71/1996.96。口径：单次 helper 调用墙钟毫秒，p50/p95 为线性插值百分位；`observe_*` 使用单窗读取；外部焦点干扰尝试回滚重测并计入 `environment.focusDisturbances`。
- 题集：12 题（读取/后台 ax/表单提交/点击/输入/快捷键菜单/滚动/对话框/OCR 回退/敏感拒绝/截图证据/能力门禁）pass@1 与 pass@1Rate 均为 `1`（12/12，`model=deterministic-oracle`）。

CI 分工：macOS job 执行 `cargo test`/`cargo build --release`/App Bundle 签名、`node --test mcp/computer_use/test/background-zero-interference.test.mjs`（darwin installer 用例不再被 ubuntu skip）、`pnpm run test:computer-mcp`（设 `AAP_MACOS_SKIP_UI=1`，含 `macos-helper.test.mjs` 的 Swift 夹具编译、helper 健康/协议、未授权时显式 `ACCESSIBILITY_NOT_TRUSTED`/`CAPTURE_FAILED` 拒绝、题集注册表与指标聚合纯函数；不启动 AppKit UI 夹具）以及 `run.mjs --validate-only`。需要 TCC 的真机 smoke、指标采集与题集执行只在已授权 macOS 桌面手动运行；本地不带 `AAP_MACOS_SKIP_UI=1` 运行 `test:computer-mcp` 时会额外执行 AppKit 夹具 UI 集成用例。

真机发现（本批不修，详见指标基线）：`region+includeOcr` 不返回 OCR 元素（第 4 批）；`type_text` 仅恢复文本剪贴板，非文本被覆盖（第 4 批）；AX 元素缺 `toggleState`/`rangeValue`/`isSelected`/`expandCollapseState`/`automationId`/`windowId`/`generation` 且 `ownerWindowId` 恒缺省（第 3 批）；同可执行多实例的 `focus_pid`/`focus_app` 真机未切换前台（记录待复核）；`scroll deltaY` 正值使内容向下滚动（调用方按平台适配，未改契约）；单显示器主机上 helper 不向 `screencapture` 传 `-D`，多屏选择路径未验证。未验证项：干净 Mac 首次 TCC 授权交互、人工接管 `safetyMonitor`、`desktop_task background:true` 真机 VLM 循环（无网关，策略由离线单测覆盖）、系统级 `CGEventPost` 拦截探针（由零副作用推断）、按应用名匹配的敏感窗口名单（由 Rust 单测覆盖）。
