# AAP macOS Computer Use 真机指标基线

生成时间：2027-01-02T18:21:34.927Z · 平台：darwin/arm64 · Node v26.15.1

| 指标 | 本次真机值 | 口径 |
| --- | --- | --- |
| AX 命中率 | 1 (15/15) | 首轮 accessibility_tree 观察到的 e# 目标在无二次观察下 ax_set_value/ax_press 成功并经夹具状态读回验证的占比 |
| AX 角色归一化 / 语义字段 | 1 (10 种角色) / 缺失 0 | 首轮 observe 中契约角色名归一化率（role 为 snake_case 且保留 nativeRole）与 6 个语义字段是否可获取；不伪造缺失值 |
| AX 语义采样 | checkbox=off, slider={"max":100,"min":0,"value":25}, row={"isSelected":false,"expandCollapseState":"collapsed"} | 真机夹具实测值 |
| AX 缓存命中率 | 1 (hit=30, fresh=0) | 带 windowId/generation 的 AX 动作经 (pid, windowId, generation) 快照缓存命中（动作前重校验元素身份/边界/标签）的比例；fresh 表示缓存缺失或失效后重新整树扫描 |
| sheet ownerWindowId / strictAppScope 跟随 | true / true (same_pid_window) | AppKit 附属 sheet 在 list_windows 中解析 ownerWindowId=父窗口，且 safety-guard checkFocusScope(targetWindowId=父窗口) 以 windowTransition 允许跟随 sheet |
| 输入前焦点复查中止 / 零副作用 | true (FOREGROUND_FOCUS_MISMATCH) / true | 物理 click 携带 expectedWindowId 但前台为另一窗口时，helper 在 CGEvent 前复查焦点并中止（FOREGROUND_FOCUS_MISMATCH），目标/前景夹具状态与前台焦点均不变 |
| 动作成功率 | 1 (50/50) | 已测 perform_action 步骤（ax_press/ax_set_value/click/type_text/wait_for_settle）中 helper 成功且独立状态/结果验证通过的比例；本次不自动重试，外部焦点干扰尝试已回滚 |
| 延迟 observe_ax p50/p95 (ms) | 24.24 / 26.99 (n=5) | 单次 helper 调用墙钟毫秒 |
| 延迟 observe_screenshot p50/p95 (ms) | 104.93 / 153.2 (n=5) | 单次 helper 调用墙钟毫秒 |
| 延迟 observe_ocr p50/p95 (ms) | 276.19 / 437.53 (n=5) | 单次 helper 调用墙钟毫秒 |
| 延迟 ax_press p50/p95 (ms) | 128.08 / 130.7 (n=20) | 单次 helper 调用墙钟毫秒 |
| 延迟 ax_set_value p50/p95 (ms) | 26.93 / 30.16 (n=10) | 单次 helper 调用墙钟毫秒 |
| 延迟 click p50/p95 (ms) | 67.81 / 70.05 (n=8) | 单次 helper 调用墙钟毫秒 |
| 延迟 type_text p50/p95 (ms) | 189.16 / 200.42 (n=9) | 单次 helper 调用墙钟毫秒 |
| 延迟 wait_for_settle p50/p95 (ms) | 1554.22 / 1567.64 (n=3) | 单次 helper 调用墙钟毫秒 |
| 零干扰前台焦点不变化率 | 1 (5/5, disturbed=0) | 后台 AX 动作（ax_set_value/ax_press）执行期间前台 focusedWindowId 保持不变（等于前景干扰夹具）、剪贴板不变、目标窗口状态生效且前景夹具无点击副作用；外部焦点干扰尝试回滚重测并记入 disturbedAttempts |
| 零干扰剪贴板不变 / 后台动作生效 | 1 / 1 | 同批后台 AX 动作 |
| OCR 回退率 | 1 (3/3) | a11y 元素 <5 的场景计入稀疏回退分母；触发 OCR 且返回文本计入回退率；OCR t# 中心点击经夹具状态读回计入成功率 |
| OCR 点击成功率 / 文本匹配率 | 1 (3/3) / 1 | OCR t# 中心点击经夹具读回验证 |
| region + OCR 支持率 | 0 | region 裁剪 + includeOcr 是否返回 OCR 元素 |
| 剪贴板一致性（总/文本/非文本） | 0.5 / 1 / 0 | type_text 前后用原生 NSPasteboard 快照对比 types 与各类型原始字节；文本=2 次、非文本（合成 TIFF 图像）=2 次，恢复率=完整一致/总数 |
| 安装/启动/签名/授权 | 1 / 1 / 1 / 1 | 安装成功率=隔离 temp HOME 下 bundle+签名+二进制可启动；授权成功率=当前宿主 AX/录屏两权限为真比例（干净机器首次授权流程标记未验证） |

## 真机发现（本批不修）
- `region_ocr_unsupported`：region 裁剪 + includeOcr 不返回 ocrElements（macos.rs 仅在 region 为空时执行 Vision OCR）。
- `clipboard_notext_lost`：type_text 仅用 pbpaste/pbcopy 备份纯文本：非文本剪贴板（public.tiff,NeXT TIFF v4.0 pasteboard type）在 type_text 后被覆盖为空白文本剪贴板（public.utf8-plain-text,NSStringPboardType）；已知第 4 批修复范围。

## 未验证 / 受限项
- `tcc_prompt_flow`：干净 Mac 首次授权流程需要真实用户在系统设置中操作，脚本无法自动验证；仅记录当前宿主两权限预检结果。
- `macos_human_takeover`：macOS helper 未实现 task_begin/safetyMonitor；人工接管检测未验证，属后续批次专项，本批仅覆盖前台焦点复查与敏感窗口拦截。
- `desktop_task_background_vlm`：未配置 L2 VLM 网关；零干扰指标测的是 helper 级后台 AX 动作，desktop_task background:true 策略离线单测覆盖。
- `background_cgevent_interception`：未安装系统级 CGEventPost 拦截探针；零 CGEventPost 由焦点/剪贴板/前景夹具状态无副作用推断。
