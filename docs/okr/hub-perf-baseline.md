# Hub 空闲性能基线（AAP-OKR-PERF-60M-01）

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
- producer 声明的污染规则必须与固定规则一致，否则 `contamination_rule_not_fixed` / `result_contamination_rule_not_fixed`；
- `warningSampleCount=0`、`stopTriggered=false`、`exitCode=0`、`exitCodeSource=child-process`、`jobObjectAttached=true`；
- `monitor.resultJson.bytes` / `sha256` 与磁盘上的结果 JSON 一致；
- 无 fatal、无 `testOverride`、残留与清理全零、进程采样无 error；
- `result.freezeReasons` 必须是数组（缺失即 `result_freeze_reasons_missing`）；
- 旧 monitor（无 `runMode` / `contamination` 字段）一律拒绝；scope 声称 formal 而 runMode 缺失或非 formal 同样拒绝；
- producer 版本必须被闸门理解：`monitor.schemaVersion=4`、`result.scriptVersion=1.3.0`（版本升级必须同步闸门常量，否则 fail-closed 拒绝）；
- 运行形态必须是完整 60 分钟 / 15 次冷启动（见 §2.2）。

### 2.1 污染规则（固定、不可协商）

以 30 s trailing 主机 CPU 忙均值 ≥ 40% 判定污染窗口，窗口必须覆盖 ≥ 窗口长度，避免短运行被单个热样本误判。出现任意污染窗口、<10 GiB 告警样本或 5 GiB 硬停，该运行即不可冻结。**运行不会被自动中止**：只标记，由闸门拒绝。

规则本身固定为 30 s / 40%，两个层面都不可放宽：

- **监督器**：`--run-mode formal` 下传入 `--contamination-window-seconds` / `--contamination-cpu-mean-pct` 且不等于 30.0 / 40.0 时，在 preflight、pid 文件与子进程之前**硬失败**（退出码 `4`），stderr 说明原因，并写 `<前缀>.monitor.json`（`status=formal-contamination-rule-refused`、`freezeEligible=false`、`freezeReasons=['formal_contamination_rule_override_refused']`、`refusal.requested*` / `refusal.fixed*`、`samples=[]`、`childPid=null`）与 `<前缀>.exitcode.txt`（`4`）。诊断模式仍可用其他取值并把实际取值与 `rule.fixed=false` 标注进 monitor。
- **闸门**：污染复算只用固定常量 `FIXED_CONTAMINATION_RULE`，**从不读取 producer 声明的阈值**；声明缺失记 `monitor_contamination_rule_missing`，声明与固定规则不一致记 `contamination_rule_not_fixed`（result 侧为 `result_contamination_rule_not_fixed`）。因此即使监督器被放宽、声明“干净”，29/29 热样本的 formal 证据也会被 `independent_cpu_contamination` 拒绝。

### 2.2 运行形态（闸门强制）

冻结只接受完整 60 分钟 / 15 次冷启动的正式运行，缺一即不可冻结：

- `monitor.idleSeconds=3600`、`monitor.runs=15`；`result.config.idleSeconds=3600`、`result.config.runs=15`、`result.coldStart.attempts=15`；
- `result.idle.completed=true`、`result.idle.durationSeconds=3600`、`actualSamplingDurationMs ≥ 3,600,000`，`sampleCount` 与 `samples.length` 一致，末样本 `elapsedMs ≥ 3,600,000`；
- monitor 主机样本覆盖整个窗口：首样本 ≤ 10 s、末样本 ≥ 3600 s、相邻间隔 ≤ 10 s（`monitor_first_sample_too_late` / `monitor_samples_not_covering_window` / `monitor_sample_gap_exceeds_tolerance`）；
- 窗口时钟自洽：monitor `startedAt`→`finishedAt` 跨度 ≥ 3600 s，且 result `[collectedAt, collectedAt+durationMs]` 落在 monitor 窗口内（容差 5 s）。

形态由闸门强制，监督器不重复强制，以保持 producer 与闸门职责分离。

## 3. 阈值与退出码

| 项 | 口径 |
| --- | --- |
| PhysFree 硬停 | < 5 GiB → 终止 Job Object 进程树，退出码 124，monitor `status=stopped-memory-threshold` |
| PhysFree 告警 | < 10 GiB → 记 warning 样本并进入污染原因 |

监督器退出码：`0` 成功；`124` 阈值硬停；`125` 监督器异常；`126` 子进程成功但缺结果 JSON；`4` formal 污染规则放宽被拒（测量前硬失败）；`3` formal preflight 失败或 detach 未就绪；`2` 拒绝覆盖既有证据前缀。被测子进程的退出码原样传播（`exitCodeSource=child-process`），同一码写入 `<prefix>.exitcode.txt`。

## 4. detach 就绪确认

`--detach` 经 WMI 启动 windowless pythonw 监督器后，调用方必须拿到就绪证明才返回 0：pid 文件写明 supervisor pid、monitor 的 `supervisorPid` 一致、`jobObjectAttached=true` 且已有 `childPid`。未就绪（进程提前退出、preflight 失败、超时）时向 stderr 输出 JSON 原因并返回 3，不会静默返回 0。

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
- 重跑后闸门必须 rc=0（形态、版本、固定污染规则、哈希全部通过）才可冻结。

### 6.2 第二轮复核 Minor 处置

| 项 | 内容 | 处置 |
| --- | --- | --- |
| m1 | result 缺 `freezeReasons` 仍可冻结 | 闸门新增 `result_freeze_reasons_missing`，已闭环 |
| m2 | 单样本 monitor 仍可冻结 | 闸门形态校验（首/末样本与缺口）覆盖，已闭环 |
| m3 | crosscheck 脚本输出含 `generatedAt` 与绝对路径，不可复现 | 脚本改为确定性输出（去时间戳、路径取 basename），重跑点集与汇总逐点一致，已闭环 |
| m4 | docs 用例计数与命令不准确 | 本节 §7 已按实跑口径更新，已闭环 |
| m5 | producer 版本未被校验 | 闸门新增 `monitor_schema_version_not_4` / `result_script_version_missing` / `result_script_version_mismatch`，已闭环 |

## 7. 验证命令

- `node --check scripts/okr-perf-baseline.mjs`
- `node --check scripts/okr-perf-freeze-gate.mjs`
- `python -B -c "import ast,pathlib;ast.parse(pathlib.Path('scripts/okr-perf-supervisor.py').read_text(encoding='utf-8'))"`
- `node scripts/run-node-test.mjs --test-skip-pattern "self-test exits zero|baseline writes its final result JSON atomically" tests/okr-perf-baseline.test.ts`
  - 该文件共 23 个用例；`self-test exits zero with explicit failure paths preserved` 与 `baseline writes its final result JSON atomically to --output-path` 会真实运行基线，按当前禁令用 `--test-skip-pattern` 排除，其余 21 个用例全绿。
- `node scripts/check-docs.mjs` 与 `node scripts/check-harness.mjs`
- `pnpm run check`（tsc）与 `pnpm run build`
