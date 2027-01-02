# AAP macOS Computer Use 真机指标基线

生成时间：2027-01-02T17:08:03.523Z · 平台：darwin/arm64 · Node v26.15.1

| 指标 | 本次真机值 | 口径 |
| --- | --- | --- |
| AX 命中率 | 1 (15/15) | 首轮 accessibility_tree 观察到的 e# 目标在无二次观察下 ax_set_value/ax_press 成功并经夹具状态读回验证的占比 |
| 动作成功率 | 1 (50/50) | 已测 perform_action 步骤（ax_press/ax_set_value/click/type_text/wait_for_settle）中 helper 成功且独立状态/结果验证通过的比例；本次不自动重试，外部焦点干扰尝试已回滚 |
| 延迟 observe_ax p50/p95 (ms) | 18.38 / 30.71 (n=5) | 单次 helper 调用墙钟毫秒 |
| 延迟 observe_screenshot p50/p95 (ms) | 119.94 / 136.63 (n=5) | 单次 helper 调用墙钟毫秒 |
| 延迟 observe_ocr p50/p95 (ms) | 291.36 / 390.52 (n=5) | 单次 helper 调用墙钟毫秒 |
| 延迟 ax_press p50/p95 (ms) | 172.82 / 177.91 (n=20) | 单次 helper 调用墙钟毫秒 |
| 延迟 ax_set_value p50/p95 (ms) | 58.95 / 64.56 (n=10) | 单次 helper 调用墙钟毫秒 |
| 延迟 click p50/p95 (ms) | 66 / 67.99 (n=8) | 单次 helper 调用墙钟毫秒 |
| 延迟 type_text p50/p95 (ms) | 184.42 / 196 (n=9) | 单次 helper 调用墙钟毫秒 |
| 延迟 wait_for_settle p50/p95 (ms) | 1542.71 / 1996.96 (n=3) | 单次 helper 调用墙钟毫秒 |
| 零干扰前台焦点不变化率 | 1 (5/5, disturbed=0) | 后台 AX 动作（ax_set_value/ax_press）执行期间前台 focusedWindowId 保持不变（等于前景干扰夹具）、剪贴板不变、目标窗口状态生效且前景夹具无点击副作用；外部焦点干扰尝试回滚重测并记入 disturbedAttempts |
| 零干扰剪贴板不变 / 后台动作生效 | 1 / 1 | 同批后台 AX 动作 |
| OCR 回退率 | 1 (3/3) | a11y 元素 <5 的场景计入稀疏回退分母；触发 OCR 且返回文本计入回退率；OCR t# 中心点击经夹具状态读回计入成功率 |
| OCR 点击成功率 / 文本匹配率 | 1 (3/3) / 1 | OCR t# 中心点击经夹具读回验证 |
| region + OCR 支持率 | 0 | region 裁剪 + includeOcr 是否返回 OCR 元素 |
| 剪贴板一致性（总/文本/非文本） | 0.5 / 1 / 0 | type_text 前后用原生 NSPasteboard 快照对比 types 与各类型原始字节；文本=2 次、非文本（合成 TIFF 图像）=2 次，恢复率=完整一致/总数 |
| 安装/启动/签名/授权 | 1 / 1 / 1 / 1 | 安装成功率=隔离 temp HOME 下 bundle+签名+二进制可启动；授权成功率=当前宿主 AX/录屏两权限为真比例（干净机器首次授权流程标记未验证） |

## 真机发现（本批不修）
- `region_ocr_unsupported`：region 裁剪 + includeOcr 不返回 ocrElements（macos.rs 仅在 region 为空时执行 Vision OCR）。
- `macos_focus_pid_no_switch`：真机实测从前台干扰窗口（21893）调用 focus_pid(target=7669) 后前台仍为 21893/AapMacFixture，未切换到目标夹具窗口 21885（同进程多实例前台切换待复核，本批不修）。
- `clipboard_notext_lost`：type_text 仅用 pbpaste/pbcopy 备份纯文本：非文本剪贴板（public.tiff,NeXT TIFF v4.0 pasteboard type）在 type_text 后被覆盖为空白文本剪贴板（public.utf8-plain-text,NSStringPboardType）；已知第 4 批修复范围。

## 未验证 / 受限项
- `tcc_prompt_flow`：干净 Mac 首次授权流程需要真实用户在系统设置中操作，脚本无法自动验证；仅记录当前宿主两权限预检结果。
- `macos_human_takeover`：macOS helper 未实现 task_begin/safetyMonitor；人工接管检测未验证（第 3 批范围）。
- `desktop_task_background_vlm`：未配置 L2 VLM 网关；零干扰指标测的是 helper 级后台 AX 动作，desktop_task background:true 策略离线单测覆盖。
- `background_cgevent_interception`：未安装系统级 CGEventPost 拦截探针；零 CGEventPost 由焦点/剪贴板/前景夹具状态无副作用推断。
