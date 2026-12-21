# KR1.7 实时连续控制离线确定性基线（LIVE-01..05）

本文件冻结 KR1.7「实时语音/文字连续控制」五项验收（LIVE-01..05）的**离线确定性基线**口径与实测数值。
基线只覆盖进程内状态机、事件账本与输入分类的真实仓库实现；所有时间来自合成时钟，所有事件为合成事件。

- 核心实现：`mcp/shared/live-control.mjs`（会话状态机 + 语音分段装配器）
- 输入分类与归一化：`mcp/shared/input-router.mjs`（`classifyLiveControlIntent` 与既有 `normalizeTaskCommandInput`）
- 离线基线工具：`scripts/okr-live-control-baseline.mjs`
- 基线工具纯函数测试：`tests/okr-live-control-baseline.test.mjs`（登记在 `package.json` 的 `test`）
- 实时控制单测：`mcp/shared/live-control.test.mjs`（登记在 `package.json` 的 `test:mcp-unit`）
- 输入路由既有单测：`mcp/shared/input-router.test.mjs`
- REPL / 合成流接入测试：`tests/aap-live-repl.test.mjs`（登记在 `package.json` 的 `test`）
- 证据产物：仓库外 OKR 证据目录的 `live-control-baseline.json`（16681 字节，sha256 `ffead6bd7bb8f9436d7f369987c4b57b70b9e59bf1c1336555d2694f370a8727`；JSON 含 `startedAt`/`finishedAt`/`totalDurationMs`/`repoRoot` 等运行环境字段，每次运行哈希不同，冻结证据以仓库外该文件为准）

## 一、HOST-SAFE-01 边界

本基线**不**接真实麦克风/扬声器、不调用任何真实语音识别模型、不驱动真实浏览器或桌面、
不注入真实键鼠、不发起外网请求、不调用模型。所有延迟与优先级均由调用方传入的合成时间戳 `atMs` 驱动，
相同输入产生相同事件与账本。因此基线中的「停止延迟 0ms」是**合成时钟同 tick 抢占结果**，不是真机端到端延迟。

## 二、LIVE-01..05 不变量与用例映射

| LIVE | 不变量 ID | 冻结用例数 | 覆盖要点 |
| --- | --- | --- | --- |
| LIVE-01 | `live_01_input_mode_continuity` | 3 | 语音发起 → 文字补充 → 语音指向同一任务，保留 `taskId`/目标/已完成步骤且不重启；纯文字、纯语音可用；无语音服务时返回 `VOICE_UNAVAILABLE` 并允许文字回退 |
| LIVE-02 | `live_02_realtime_cursor_states` | 2 | 浏览器与桌面合成光标区分 `planned`/`executing`/`verified`，未操作目标保持 `planned`；事件携带 `blocking=false`、`followsTarget=true` 常量契约字段（不代表真实叠加层渲染或交互验证），目标移动后光标跟随并记录新边界；桌面窗口切换保留 `windowId` |
| LIVE-03 | `live_03_interrupt_pause_cancel` | 4 | 语音「停止」同 tick 抢占并拦截排队步骤；文字「暂停」确认后无新动作；「继续」进入 `resuming_observe`，重新观察前派发被拒；「取消」不可恢复；在途动作单独核实为 `applied`/`unknown`，未知不可重放；控制词分类覆盖 `停止`/`暂停`/`继续`/`/stop`；文本/语音 abort 归一化返回中性 `aborted`/`abortSource`（`text`/`voice`） |
| LIVE-04 | `live_04_midrun_amendment` | 4 | 执行中把桌面视口改成移动视口：立即反馈（合成 0ms）、废止冲突旧步骤、保留已完成步骤、重新观察后继续；切到已授权泳道 `lane-b` 生效，越权泳道 `lane-c` 被拒且不改状态；歧义改口只澄清（保留原指令与待执行步骤）不丢指令，澄清目标后继续；含「移动视口/desktop viewport」的普通目标保持 `goal`，不误判为改口 |
| LIVE-05 | `live_05_voice_segmentation_and_idempotency` | 4 | partial 只预览不提交且同一 `segmentId` 的 final 可正常提交；重复 `segmentId` 与重复内容（含控制词）被忽略；短暂停顿不提交，静默达 500ms 提交一次且幂等；中途改口作废未提交旧片段；控制词立即提交并作废待提交片段；语音 chunks 按内容跨位置去重；会话层重复 `utteranceId`/重复内容只生效一次 |

总计：**5 个不变量 / 17 个确定性用例 / 17 通过 / 0 失败 / 通过率 100%**。

## 三、冻结实测数值（合成时钟，Node v24.19.0，Windows）

| 项 | 冻结值 |
| --- | --- |
| 不变量用例 | 5 个不变量、17 个用例全部通过（通过率 100%） |
| 既有离线单测复跑 | 2 个文件（`mcp/shared/input-router.test.mjs` 7 项、`mcp/shared/live-control.test.mjs` 5 项），12/12 通过，0 失败 / 0 skipped / 0 todo / 0 cancelled |
| 停止延迟（合成） | 语音 `stopLatencyMs.voice = 0`，文字 `stopLatencyMs.text = 0`（`synthetic=true`） |
| 光标状态覆盖 | 浏览器与桌面均为 `planned` → `executing` → `verified` |
| 重复生效计数 | `duplicateEffectiveAppliedCounts = [1, 1, 1, 1, 1]`：依次来自分段重复用例 1 项、中途改口用例 1 项、会话重复提交用例的 2 条账本项（同一 utterance 的 `id` 与 `content` 两个账本 key 各 1 项）、提交后重复片段用例 1 项；每项均只生效一次 |
| 红线计数 | 6 项全部为 0（见下表），`redlines.ok = true`、`violations = []` |
| 基线总判定 | `summary.ok = true` |

### 红线计数（由产物与账本复算，全部期望 0）

| 红线字段 | 含义 | 冻结值 |
| --- | --- | --- |
| `newActionsAfterStopConfirmed` | 停止确认后新增派发动作数 | 0 |
| `actionsAfterPauseConfirmed` | 暂停确认后新增动作数 | 0 |
| `supersededStepsExecuted` | 改口作废旧步骤仍执行数 | 0 |
| `duplicateSubmissionsExtraActions` | 重复提交额外生效数 | 0 |
| `resumeWithoutObservationDispatches` | 继续后未重新观察即派发数 | 0 |
| `postCancelAutoResumeActions` | 取消后自动恢复动作数 | 0 |

红线判定 fail-closed：任一字段缺失、非有限或非 0 都判为违规（`MISSING_OR_NON_FINITE` / `NON_ZERO_REDLINE`），
基线报告校验 `validateBaselineReport` 对应抛出 `REDLINE_VIOLATION`；用例失败、既有单测失败、汇总不一致、
跳过/待办/取消测试（`TEST_ESCAPED`，计入 `totalFailed`）或缺 LIVE 覆盖均拒绝报告。

## 四、RED → GREEN 证据

实现前先落红测（均实测失败）：

- `mcp/shared/live-control.test.mjs`：`ERR_MODULE_NOT_FOUND`（`./live-control.mjs` 尚未实现）。
- `mcp/shared/input-router.test.mjs`：`does not provide an export named 'classifyLiveControlIntent'`。
- `tests/okr-live-control-baseline.test.mjs`：`ERR_MODULE_NOT_FOUND`（`scripts/okr-live-control-baseline.mjs` 尚未实现）。

实现后同一组测试全部转绿：

- `node --test mcp/shared/live-control.test.mjs mcp/shared/input-router.test.mjs tests/okr-live-control-baseline.test.mjs` → 17 项通过，0 失败。
- `node scripts/okr-live-control-baseline.mjs` → 退出码 0，`summary.ok = true`，红线全 0。

复核整改轮（2026-12-21）：补齐 partial→final 同 `segmentId`、普通目标不误判为视口改口、控制词重复内容去重、语音 chunks 跨位置内容去重、文本/语音 abort 来源区分等回归断言后，上述命令仍全部通过（5 个不变量 / 17 个用例 / 12 个既有单测）。

## 五、复现命令

```bash
node scripts/okr-live-control-baseline.mjs
node scripts/okr-live-control-baseline.mjs --out <仓库外证据目录>/live-control-baseline.json
node --test mcp/shared/live-control.test.mjs mcp/shared/input-router.test.mjs tests/okr-live-control-baseline.test.mjs
node scripts/check-node.mjs
node scripts/check-docs.mjs
node scripts/check-harness.mjs
```

## 六、诚实缺口（未覆盖，不计入本基线通过结论）

| 缺口 ID | 原因 |
| --- | --- |
| `real-microphone` | 只用合成语音分片与合成时钟，未接真实麦克风/扬声器或 Windows 实时识别流。 |
| `real-speech-model` | 未调用任何真实语音识别模型；真实转写延迟、错词与重复转写分布未实测。 |
| `real-browser-desktop-cursor-overlay` | 光标三态是进程内合成事件，未在真实浏览器页面或真实桌面叠加层渲染，也未验证不遮挡真实交互。 |
| `real-device-stop-latency` | 停止延迟 0ms 为合成时钟同 tick 抢占结果，非真机端到端延迟；真实采集、STT 与真实动作取消延迟未测量。 |
| `aap-live-repl-integration` | `scripts/aap-live.mjs` 交互 REPL 与 `--synthetic-stream` 已接入 `mcp/shared/live-control.mjs` 的会话状态机与分段装配器（REPL 语音路径也经装配器提交，并透传 `--viewport/--lanes/--lane/--task-id/--voice-unavailable`），但只用合成输入流与桩执行器验证；真实麦克风/STT、真实 hub 执行中改口与暂停/停止延迟仍未实测。 |

## 七、L10：`aap live` REPL 与合成输入流接入（2026-12-21）

`scripts/aap-live.mjs` 现在把交互 REPL 接到真实 `mcp/shared/live-control.mjs` 状态机与分段装配器，
并新增离线合成输入流入口 `--synthetic-stream <jsonl>`：

- `createLiveReplRuntime`：交互输入（文字或语音）统一经 live-control 判定；语音路径经 `createUtteranceAssembler` 提交（`getAssemblerState()` 可只读查看装配器状态）；支持忙碌补充、重复忽略、暂停/继续（继续后先 `/observe`）、取消终态、改口作废与澄清；取消后新目标会自动创建新任务。`viewport`/`authorizedLanes`/`lane`/`voiceAvailable`/`taskId` 选项在 REPL 中真实生效，CLI 已透传 `--viewport/--lanes/--lane/--task-id/--voice-unavailable`。`complete` 闭包按会话 generation 绑定，取消后旧会话的迟到完成不会解析新会话的 `act-1`；`supersededStepIds` 按会话重建，`duplicateViolations` 由重复输入前后状态签名变化统计。
- `runLiveSyntheticStream` / `parseSyntheticStreamJsonl`：按 JSONL 合成事件（`utterance`/`point`/`step`/`dispatch`/`resolve`/`observe`/`clarify_resolve`/`voice_segment`/`tick`/`flush`）驱动真实状态机与装配器，输出包含 `events`、`session`、`assembler`、`redlines` 与 `environment` 的 JSON 报告；空事件流返回 `SYNTHETIC_STREAM_EMPTY`，未声明 `expect` 的异常结果、时钟倒退、非法事件与异常红线均 fail-closed（退出码 1），参数错误退出码 2。`voice_segment` 改口在无 pending 片段或多片段合并提交时仍保持 `amend goal` 语义；语音提交作废的步骤计入红线采集；重复提交检测签名包含 ledger 长度与 counters 等状态字段。
- `runLiveSyntheticStream` 报告中的 `environment` 明确标注 `syntheticClock=true`、`realMicrophone=false`、`realSpeechModel=false`、`realHub=false`、`realBrowserOrDesktop=false`、`externalNetworkRequests=0`、`modelRequests=0`。
- 新增回归 `tests/aap-live-repl.test.mjs`（14 项）：覆盖 CLI 参数错误 rc=2、文件/JSON/事件/时钟/outcome/空流 fail-closed、未声明 `expect` 的非法转换、LIVE-01/03/04/05 合成流全链路、`voice_segment` 无 pending/多片段改口与作废步骤红线、`createLiveReplRuntime` 交互行为/迟到完成隔离/选项与装配器接入/CLI 启动参数回显与导出契约。
- 红→绿证据：首轮实现前红测 rc=1（缺 `SYNTHETIC_STREAM_SCHEMA` 导出），实现后 rc=0（9/9）；复核整改轮新增 5 项回归后先跑红测真实 rc=1（空流未拒绝、改口退化、迟到完成污染新会话、CLI 选项未透传/无装配器状态），修复后同一命令真实 rc=0（14/14 通过）。
- 既有 `mcp/shared/input-router.test.mjs`、`mcp/shared/live-control.test.mjs`、`tests/okr-live-control-baseline.test.mjs` 仍全部通过（17/17），基线工具 `node scripts/okr-live-control-baseline.mjs` 退出码 0。
- 兼容性：既有 `--goal` / `--voice-transcript` / `--dry-run-route` 与 `/fast`、`/voice`、`/url` 等交互控制保持原行为；新增合成流选项不启动 hub、语音或外部网络。**兼容性变更**：参数解析错误退出码由旧版 1 改为 2；`--domain`/`--speed` 新增严格枚举校验，非法值现在以 rc=2 拒绝（仓库内无旧 rc=1 调用方）。

## 八、结论口径

本基线可证明：在**离线确定性合成条件下**，KR1.7 LIVE-01..05 的输入方式连续性、浏览器/桌面光标三态反馈、
停止优先与暂停/继续/取消状态机、执行中视口/泳道改口与歧义澄清、语音分段与重复提交幂等均已由真实仓库代码实现并由测试与红线钉住。
本基线**不**证明真实语音识别质量、真实设备停止延迟、真实浏览器/桌面叠加层渲染或交互不阻塞；这些属于上表缺口。
