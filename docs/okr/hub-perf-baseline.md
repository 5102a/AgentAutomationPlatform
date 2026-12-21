# Hub 空闲性能基线（AAP-OKR-PERF-60M-01）

> **当前状态（2026-12-22，pending / 未达标）**：正式 60m Hub 空闲基线未执行、无冻结门禁结论；2026-12-21 与 2026-12-22 两个安静窗口均因 CommitFree 低于 20 GiB 硬门槛按 fail-closed 未启动、未写证据；item 115 保持 Waiting/pending。详见 §6.5。

本文定义 60 分钟 Hub 空闲基线的运行模式、冻结口径与门禁。相关工具：被测基线 `scripts/okr-perf-baseline.mjs`（自身原子落盘结果 JSON）、脱离 worker 生命周期的监督器 `scripts/okr-perf-supervisor.py`、独立冻结闸门 `scripts/okr-perf-freeze-gate.mjs`；回归：`tests/okr-perf-baseline.test.ts`。

## 1. 运行模式（runMode）

| 模式 | 用途 | 启动前置 | 可否冻结 |
| --- | --- | --- | --- |
| `formal` | Q1 正式 60 分钟基线 | 监督器 preflight：PhysFree > 15 GiB 且 CommitFree > 20 GiB（固定门槛，命令行不可覆盖） | 仅当 `freezeEligible=true` 且闸门退出码 0 |
| `diagnostic` | 监督器稳定性、冒烟、复现 | 不阻断 | 永不冻结（`run_mode_diagnostic`） |

默认 `diagnostic`，非法取值直接报错。`result.runMode`、`monitor.runMode` 与 sidecar 的 `runMode` 必须一致，缺一即视为 fail-closed。

## 2. 冻结口径（freezeEligible）

`freezeEligible` / `freezeReasons` 由 producer（基线与监督器）输出，并由 `scripts/okr-perf-freeze-gate.mjs` 独立复算；任一条件不满足即不可冻结：

- runMode 非 formal（`run_mode_diagnostic`）；
- 污染检出（`contamination.detected`）；
- 退出码非 0、状态非 `completed`；
- Job Object 未附加（`job_object_not_attached`）；
- 结果 JSON 缺失（`result_json_missing`）；
- 基线侧残留进程 / 租约文件 / 清理不完整。

闸门额外独立校验（不信任 producer 自述）：

- monitor `thresholds` 必须恰为 PhysFree 硬停 5 GiB、告警 10 GiB（放宽即拒绝）；
- 从 `monitor.samples` 用**固定规则**独立复算 30 s 滚动主机 CPU 均值 ≥ 40% 的污染窗口，必须为空；
- 每个 monitor 样本必须带有限数值 `hostCpuBusyPct ∈ [0, 100]`（缺失 / `null` / 非数值 / NaN / 越界一律 `monitor_cpu_samples_invalid`，fail-closed，理由见 §2.1），有效 CPU 样本跨度必须 ≥ 30 s（`monitor_cpu_coverage_insufficient`）；
- 每个 monitor 样本的 `at` 必须是可解析时间戳（`monitor_sample_at_invalid`）、按样本顺序严格递增（`monitor_sample_at_not_increasing`）、与 `monitor.startedAt + elapsedSeconds*1000` 偏差 ≤ 2 s（`monitor_sample_at_drift_exceeds_tolerance`）、落在 monitor 窗口 ±5 s 内（`monitor_sample_at_outside_window`）、墙上相邻间隔 ≤ `10 s + 2×2 s`（`monitor_sample_at_gap_exceeds_tolerance`），且首末样本覆盖 result 窗口 ±5 s（`monitor_samples_not_covering_result_window`）；
- producer 声明的污染规则必须与固定规则一致且显式 `fixed=true`，否则 `contamination_rule_not_fixed` / `result_contamination_rule_not_fixed`；
- `warningSampleCount=0`、`stopTriggered=false`、`exitCode=0`、`exitCodeSource=child-process`、`jobObjectAttached=true`；
- `monitor.resultJson.bytes` / `sha256` 与磁盘上的结果 JSON 一致；
- 无 fatal、无 `testOverride`、残留与清理全零、进程采样无 error；
- `result.freezeReasons` 必须是数组（缺失即 `result_freeze_reasons_missing`）；
- 旧 monitor（无 `runMode` / `contamination` 字段）一律拒绝；scope 声称 formal 而 runMode 缺失或非 formal 同样拒绝；
- producer 版本必须被闸门理解：`monitor.schemaVersion=4`、`result.scriptVersion=1.3.0`（版本升级必须同步闸门常量，否则 fail-closed 拒绝）；
- 运行形态必须是完整 60 分钟 / 15 次冷启动（见 §2.2）。

### 2.1 污染规则（固定、不可协商）

以 30 s trailing 主机 CPU 忙均值 ≥ 40% 判定污染窗口，窗口必须覆盖 ≥ 窗口长度，避免短运行被单个热样本误判。出现任意污染窗口、<10 GiB 告警样本或 5 GiB 硬停，该运行即不可冻结。**运行不会被自动中止**：只标记，由闸门拒绝。

CPU 样本有效性是硬门槛（C1）：监督器在主机 CPU 计数增量 `total_delta <= 0` 时无法测量，写 `hostCpuBusyPct=null`（不伪造 0）并计入 `summary.cpuUnavailableSampleCount`，formal 模式的 `freezeReasons` 追加 `host_cpu_sample_unavailable`；闸门对任意无效（缺失 / `null` / 非数值 / NaN / Infinity / 不在 `[0, 100]`）样本一律拒绝（`monitor_cpu_samples_invalid`）。**零容忍理由**：污染判定依赖连续样本形成的 30 s 窗口，若允许缺失样本被跳过，稀疏样本（如每 10 个仅 1 个有效且为热值）就能让有效样本间距超过 30 s 而不构成任何窗口，从而绕过污染检出；与其设定可被稀疏化的缺失容忍上限，不如要求每个样本可用——遇到不可测量样本的运行须在干净窗口重跑。

规则本身固定为 30 s / 40%，两个层面都不可放宽：

- **监督器**：`--run-mode formal` 下传入 `--contamination-window-seconds` / `--contamination-cpu-mean-pct` 且不等于 30.0 / 40.0 时，在 preflight、pid 文件与子进程之前**硬失败**（退出码 `4`，经 `--detach` 启动时调用方同样收到退出码 `4`），stderr 说明原因，并写 `<前缀>.monitor.json`（`status=formal-contamination-rule-refused`、`freezeEligible=false`、`freezeReasons=['formal_contamination_rule_override_refused']`、`refusal.requested*` / `refusal.fixed*`、`samples=[]`、`childPid=null`）与 `<前缀>.exitcode.txt`（`4`）。诊断模式仍可用其他取值并把实际取值与 `rule.fixed=false` 标注进 monitor。
- **非有限参数**：`--contamination-window-seconds` / `--contamination-cpu-mean-pct` 解析后若非有限（`nan` / `inf`）直接按参数错误退出（退出码 `2`），不写任何证据文件；监督器所有 JSON 落盘使用 `json.dump(..., allow_nan=False)`，杜绝裸 `NaN`。
- **闸门**：monitor（及 result 若声明）的 `contamination.rule` 必须 `fixed === true` 且数值恰为 30 / 40，同数值但 `fixed !== true` 仍按 `contamination_rule_not_fixed` 拒绝。
- **闸门**：污染复算只用固定常量 `FIXED_CONTAMINATION_RULE`，**从不读取 producer 声明的阈值**；声明缺失记 `monitor_contamination_rule_missing`，声明与固定规则不一致记 `contamination_rule_not_fixed`（result 侧为 `result_contamination_rule_not_fixed`）。因此即使监督器被放宽、声明“干净”，29/29 热样本的 formal 证据也会被 `independent_cpu_contamination` 拒绝。

### 2.2 运行形态（闸门强制）

冻结只接受完整 60 分钟 / 15 次冷启动的正式运行，缺一即不可冻结：

- `monitor.idleSeconds=3600`、`monitor.runs=15`；`result.config.idleSeconds=3600`、`result.config.runs=15`、`result.coldStart.attempts=15`；
- `result.idle.completed=true`、`result.idle.durationSeconds=3600`、`actualSamplingDurationMs ≥ 3,600,000`，`sampleCount` 与 `samples.length` 一致，末样本 `elapsedMs ≥ 3,600,000`；
- result 内部一致性（C3）：`result.durationMs` 必须有限且 ≥ 3,600,000（`result_duration_too_short`）、≥ `result.idle.actualSamplingDurationMs`（`result_duration_shorter_than_idle`）；`result.idle.samples` 的 `elapsedMs` 必须有限（`result_idle_sample_times_invalid`）、严格递增（`result_idle_sample_times_not_increasing`）、首样本 ≤ 10,000 ms（`result_idle_first_sample_too_late`）、末样本 ≥ 3,600,000 ms（`result_idle_samples_not_covering_window`）、相邻间隔 ≤ 5,000 ms（`result_idle_sample_gap_exceeds_tolerance`，真实 60m 诊断最大间隔 1,128 ms）；
- monitor 主机样本覆盖整个窗口：首样本 ≤ 10 s、末样本 ≥ 3600 s、相邻间隔 ≤ 10 s（`monitor_first_sample_too_late` / `monitor_samples_not_covering_window` / `monitor_sample_gap_exceeds_tolerance`）；
- monitor 时间轴绑定（C2，`at` 是真实墙上时间，`elapsedSeconds` 是监督器单调时钟）：`|Date.parse(at) − (Date.parse(startedAt) + elapsedSeconds×1000)| ≤ 2000 ms`（`monitor_sample_at_drift_exceeds_tolerance`，真实 60m 诊断最大偏差 10 ms）；`at` 严格递增且墙间隔 ≤ `10 s + 2×2 s`；全部 `at` 落在 `[startedAt − 5 s, finishedAt + 5 s]`；首样本 `at ≤ collectedAt + 5 s` 且末样本 `at ≥ result 结束 − 5 s`（`monitor_samples_not_covering_result_window`；真实 60m 诊断首样本 −39 ms、末样本 −802 ms，末样本早于 result 结束是因为监督器在子进程退出前写最后一个样本）；
- 窗口时钟自洽：monitor `startedAt`→`finishedAt` 跨度 ≥ 3600 s，且 result `[collectedAt, collectedAt+durationMs]` 落在 monitor 窗口内（容差 5 s）。result 窗口定义为 Node 测量窗口 `[collectedAt, collectedAt+durationMs]`（基线启动时刻 + 实测时长）。

形态由闸门强制，监督器不重复强制，以保持 producer 与闸门职责分离。

## 3. 阈值与退出码

| 项 | 口径 |
| --- | --- |
| PhysFree 硬停 | < 5 GiB → 终止 Job Object 进程树，退出码 124，monitor `status=stopped-memory-threshold` |
| PhysFree 告警 | < 10 GiB → 记 warning 样本并进入污染原因 |

监督器退出码：`0` 成功；`124` 阈值硬停；`125` 监督器异常；`126` 子进程成功但缺结果 JSON；`4` formal 污染规则放宽被拒（测量前硬失败，`--detach` 调用方同样得到 `4`）；`3` formal preflight 失败或 detach 未就绪；`2` 拒绝覆盖既有证据前缀或 `--contamination-*` 参数非有限（用法错误，不写证据）。被测子进程的退出码原样传播（`exitCodeSource=child-process`），同一码写入 `<prefix>.exitcode.txt`。

## 4. detach 就绪确认

`--detach` 经 WMI 启动 windowless pythonw 监督器后，调用方必须拿到就绪证明才返回 0：pid 文件写明 supervisor pid、monitor 的 `supervisorPid` 一致、`jobObjectAttached=true` 且已有 `childPid`。未就绪（进程提前退出、preflight 失败、超时）时向 stderr 输出 JSON 原因并返回 3，不会静默返回 0。若脱离的监督器因 formal 污染规则放宽拒绝（`status=formal-contamination-rule-refused` / `exitcode=4`），调用方返回 `4` 并在 stderr JSON 标注 `refused=true`，不再折叠为通用的 3。

## 5. 闸门用法

```
node scripts/okr-perf-freeze-gate.mjs --prefix <证据前缀>
```

读取 `<前缀>.json`、`<前缀>.monitor.json` 与可选 `<前缀>.runmeta.json`；退出码 0 可冻结、1 不可冻结（JSON 输出 `reasons`）、2 用法错误。已降级的诊断运行用 sidecar 标注（`runMode=diagnostic`、`freezeEligible=false`、降级原因、文件→字节→SHA-256 对应表），闸门读取 sidecar 后按 fail-closed 拒绝。

## 6. 已知残余风险

- 5 GiB PhysFree 硬停在主机 Commit 耗尽剖面下不会触发（旧 60m 失败最后样本 PhysFree 6.784 GiB / CommitFree 1.633 GiB）；本切片未新增 Commit 硬停线，需另行授权与口径。
- 阈值路径的长时实时证据仍缺：隔离单测用合成内存快照覆盖告警、硬停、退出码 124 与进程树终止，但不替代长时实时证据。
- 正式 60 分钟基线必须在干净窗口重跑，满足 formal preflight 且通过闸门后方可冻结。

### 6.1 正式 60m 重跑前置

- 必须用当前代码重跑：基线 `scriptVersion=1.3.0`、监督器 monitor `schemaVersion=4`，否则闸门按版本 fail-closed 拒绝；
- 必须走 `--run-mode formal` 且**不得**传 `--contamination-window-seconds` / `--contamination-cpu-mean-pct`（传了即退出码 4）；
- 必须满足 formal preflight（PhysFree > 15 GiB 且 CommitFree > 20 GiB）并在干净窗口运行；
- 重跑产物必须全部样本带有效 `hostCpuBusyPct`（任一 `null` 样本即不可冻结，需重跑）、时间戳与 `startedAt + elapsedSeconds` 偏差 ≤ 2 s 且覆盖 result 窗口；
- 监督器必须包含首样本 CPU 预热与零增量重试（见 §6.4），否则首个样本 `hostCpuBusyPct: null` 会独立触发 `monitor_cpu_samples_invalid`；
- 启动前必须实测主机 30 s 滚动 CPU 均值并确认无其它重型会话：声明的安静窗口不足以保证无负载（§6.4 的正式尝试在声明窗口内仍出现 20 个热窗口）；
- 重跑后闸门必须 rc=0（形态、版本、固定污染规则、CPU 有效性、时间轴、哈希全部通过）才可冻结。

### 6.2 第二轮复核 Minor 处置

| 项 | 内容 | 处置 |
| --- | --- | --- |
| m1 | result 缺 `freezeReasons` 仍可冻结 | 闸门新增 `result_freeze_reasons_missing`，已闭环 |
| m2 | 单样本 monitor 仍可冻结 | 闸门形态校验（首/末样本与缺口）覆盖，已闭环 |
| m3 | crosscheck 脚本输出含 `generatedAt` 与绝对路径，不可复现 | 脚本改为确定性输出（去时间戳、路径取 basename），重跑点集与汇总逐点一致，已闭环 |
| m4 | docs 用例计数与命令不准确 | 本节 §7 已按实跑口径更新，已闭环 |
| m5 | producer 版本未被校验 | 闸门新增 `monitor_schema_version_not_4` / `result_script_version_missing` / `result_script_version_mismatch`，已闭环 |

### 6.3 第三轮复核 Major / Minor 处置

| 项 | 内容 | 处置 |
| --- | --- | --- |
| C1（Major） | CPU 样本缺失/非数值/稀疏 fail-open | 闸门要求每个样本 `hostCpuBusyPct` 为 `[0,100]` 有限数值（`monitor_cpu_samples_invalid`）且有效样本跨度 ≥ 30 s（`monitor_cpu_coverage_insufficient`）；监督器计数 `cpuUnavailableSampleCount` 并在 formal 加 `host_cpu_sample_unavailable`；已闭环 |
| C2（Major） | 样本时间轴未绑定 | 闸门校验 `at` 有效、严格递增、与 `startedAt + elapsedSeconds×1000` 偏差 ≤ 2 s、落在 monitor 窗口、墙间隔上限、首末样本覆盖 result 窗口 ±5 s；已闭环 |
| C3（Minor） | result `durationMs` 与 idle 样本连续性未校验 | 闸门新增 `result_duration_too_short` / `result_duration_shorter_than_idle` 与 idle 样本时间严格递增、首样本/末样本/间隔容差校验；已闭环 |
| C4（Minor） | 规则声明只看数值不看 `fixed` | `ruleMatchesFixed` 同时要求 `fixed === true`（monitor 与 result 两侧）；已闭环 |
| C5（Minor） | 非有限 `--contamination-*` 写出裸 `NaN` | 非有限参数按用法错误退出 2 且不写证据；`write_json_atomic` 加 `allow_nan=False`；拒绝载荷请求值经 `finite_or_none` 序列化为 `null`；已闭环 |
| C6（Minor） | detach 把 formal 拒绝折叠为退出码 3 | `wait_for_detach_ready` 识别拒绝状态，`--detach` 调用方返回 4 并标注 `refused=true`；已闭环 |
| C7（Minor） | 热 CPU 监督器用例为 diagnostic 形态 | 保持该用例（1 s 级合成运行无法自然形成 30 s 窗口）；formal 热路径由 helper 用例（`contamination_windows` + `evaluate_freeze_reasons` 固定 30/40）与闸门热样本用例覆盖，属可接受测试形态，非阻塞 |
| C8（Minor） | sidecar `formalFreezeRequires` 未同步新规则 | 已同步固定规则拒绝、60m/15 次形态、版本、CPU 有效性、时间轴与 result 一致性要求，并重算文件哈希表 |

### 6.4 2026-12-20 正式 60m 尝试（受污染，**不得作为正式基线**）

- 证据前缀：`formal-60m-hub-idle-baseline-20261220-0815`（位于仓库外默认证据目录 `~/.orca/bots/aap/okr-evidence/`，含 result、monitor、sidecar `*.runmeta.json` 与运行回执 `*.run-report.md`）。
- 运行形态：detached `origin/main b0bd01b9abe920bd579f44ce0117d5026a64966a`，`--run-mode formal --idle-seconds 3600 --runs 15 --detach`，未传 `--contamination-*`；窗口 08:12:32 → 09:12:41 CST（result `collectedAt 2026-12-20T00:12:32.286Z`、`durationMs 3,608,264.773`）；formal preflight PhysFree 46.492 GiB / CommitFree 25.354 GiB（来源：本次受污染尝试的 `formal-60m-hub-idle-baseline-20261220-0815.monitor.json` 的 `preflight` 字段，`checkedAt 2026-12-20T08:12:32.236+08:00`，`passed=true`，门槛 15 / 20 GiB）。
- 运行结果：exitcode `0`、冷启动 15/15、idle 3574 样本（首 130.019 ms、末 3,600,023.172 ms、最大间隔 1,034.487 ms）、监督器 1805 样本（最大间隔 2.125 s、`at` 偏差最大 15 ms）、进程快照 61、PhysFree min 39.394 GiB、CommitFree min 17.405 GiB、告警 0、硬停未触发、临时目录已删除、residual 进程 0 / 租约文件 0。
- 主机 CPU：`hostCpuBusyPct` min 5.984 / mean 25.395 / max 99.373；固定 30 s / 40 % 规则下共 **20 个热窗口**，最高窗口均值 **77.039 %**，时段 08:27、08:51–08:53、09:00–09:01、09:11–09:12 CST。
- 闸门：rc=1、`eligible=false`，reasons 为 `monitor_not_freeze_eligible`、`monitor_freeze_reasons`、`monitor_contamination_detected`、`independent_cpu_contamination`、`monitor_cpu_samples_invalid`（sidecar 存在时另加 `run_meta_freeze_ineligible`）；**未冻结、未重跑、未修改任何历史证据**。
- 干扰来源：61 次进程快照的 `topCommitConsumers` 显示主机同时存在非 AAP 负载——`rustc.exe`（峰值 2.750 GiB commit）、`java.exe`（1.940 GiB）、`ffmpeg.exe`（1.674 GiB，22 次快照）、`node.exe`（1.635 GiB）、`chrome.exe`（1.538 GiB）、`omp.exe`（1.163 GiB）；被测 AAP 进程树 commit 峰值约 160 MiB（`167813120` 字节）。
- 缺陷与修复：首个样本 `hostCpuBusyPct=null`（`sequence=1`，08:12:32.247 CST）单独即可让任何正式运行不可冻结。监督器已在 main `e3c33dd`（PR #57，原分支 `fix/okr-perf-first-sample-cpu`）修复——记录首样本前先预热 CPU 计数器（上限 3 × 0.05 s），采样读数为零增量时重试（上限 20 × 0.05 s），仍不可测才记 `null` 并保留 `cpuUnavailableSampleCount` 与 formal 的 `host_cpu_sample_unavailable`；闸门 fail-closed 判定未放宽。
- **本次运行不得作为正式基线**；正式基线必须在满足 §6.1 的新干净窗口重跑并通过闸门后才可冻结。

### 6.5 2026-12-21/22 正式 60m 启动预检（均未启动，状态 pending / 未达标）

依据协调者 2026-12-22 转达的首席裁决，如实登记：

- **状态**：KR2.3 正式 60m Hub 空闲基线 pending / 未达标；正式基线未执行、无冻结门禁结论；item 115 保持 Waiting/pending。不得宣称 KR2.3 通过。
- **2026-12-21 01:30 窗口**：01:31 实测 PhysFree 47.63 GB / CommitFree 13.86 GB；01:38:40 formal preflight `passed=false`（PhysFree 50.224 GiB 通过，CommitFree 18.753 GiB < 20 GiB），按 fail-closed 未启动监督器、未写证据文件、未改门槛。
- **2026-12-22 01:30–02:45 备用窗口**：`origin/main` `90ff520` 已含 `warm_up_cpu_counters` 修复；01:18 采样 PhysFree 45.83 GiB / CommitFree 15.08 GiB / CPU 30s 均值 20.17%；01:27:46 复采 PhysFree 46.65 GiB / CommitFree 14.92 GiB / CPU 30s 均值 14.14%；01:30 启动预检实测 PhysFree 47.27 GiB（> 15 GiB 达标）/ CommitFree 15.02 GiB（< 20 GiB 不达标）。三次采样 CommitFree 均低于硬门槛，按 fail-closed 未启动监督器、未写证据文件、未改门槛、未手动结束进程凑门槛。
- **后续启动条件**：新的安静窗口且 PhysFree > 15 GiB、CommitFree > 21 GiB（预留 1 GiB 余量），由下一阶段统一安排；不在本阶段继续安排重跑。

## 7. 验证命令

- `node --check scripts/okr-perf-baseline.mjs`
- `node --check scripts/okr-perf-freeze-gate.mjs`
- `python -B -c "import ast,pathlib;ast.parse(pathlib.Path('scripts/okr-perf-supervisor.py').read_text(encoding='utf-8'))"`
- `node scripts/run-node-test.mjs --test-skip-pattern "self-test exits zero|baseline writes its final result JSON atomically" tests/okr-perf-baseline.test.ts`
  - 该文件共 32 个用例；`self-test exits zero with explicit failure paths preserved` 与 `baseline writes its final result JSON atomically to --output-path` 会真实运行基线，按当前禁令用 `--test-skip-pattern` 排除，其余 30 个用例全绿（含首样本 CPU 有限值、零增量重试、以及计数器卡死超过重试上限的端到端用例）。
- `node scripts/check-docs.mjs` 与 `node scripts/check-harness.mjs`
- `pnpm run check`（tsc）与 `pnpm run build`
