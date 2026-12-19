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
- 从 `monitor.samples` 独立复算 30 s 滚动主机 CPU 均值 ≥ 40% 的污染窗口，必须为空；
- `warningSampleCount=0`、`stopTriggered=false`、`exitCode=0`、`exitCodeSource=child-process`、`jobObjectAttached=true`；
- `monitor.resultJson.bytes` / `sha256` 与磁盘上的结果 JSON 一致；
- 无 fatal、无 `testOverride`、残留与清理全零、进程采样无 error；
- 旧 monitor（无 `runMode` / `contamination` 字段）一律拒绝；scope 声称 formal 而 runMode 缺失或非 formal 同样拒绝。

### 2.1 污染规则

以 30 s trailing 主机 CPU 忙均值 ≥ 40% 判定污染窗口（`--contamination-window-seconds`、`--contamination-cpu-mean-pct`，默认 30 / 40），窗口必须覆盖 ≥ 窗口长度，避免短运行被单个热样本误判。出现任意污染窗口、<10 GiB 告警样本或 5 GiB 硬停，该运行即不可冻结。**运行不会被自动中止**：只标记，由闸门拒绝。

## 3. 阈值与退出码

| 项 | 口径 |
| --- | --- |
| PhysFree 硬停 | < 5 GiB → 终止 Job Object 进程树，退出码 124，monitor `status=stopped-memory-threshold` |
| PhysFree 告警 | < 10 GiB → 记 warning 样本并进入污染原因 |

监督器退出码：`0` 成功；`124` 阈值硬停；`125` 监督器异常；`126` 子进程成功但缺结果 JSON；`3` formal preflight 失败或 detach 未就绪；`2` 拒绝覆盖既有证据前缀。被测子进程的退出码原样传播（`exitCodeSource=child-process`），同一码写入 `<prefix>.exitcode.txt`。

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

## 7. 验证命令

- `node --check scripts/okr-perf-baseline.mjs`
- `node --check scripts/okr-perf-freeze-gate.mjs`
- `python -B -c "import ast,pathlib;ast.parse(pathlib.Path('scripts/okr-perf-supervisor.py').read_text(encoding='utf-8'))"`
- `node scripts/run-node-test.mjs --test-name-pattern "computeFreezeEligibility|freeze gate accepts only|supervisor" tests/okr-perf-baseline.test.ts`（仅纯函数与隔离监督器用例，不触发基线子进程）
- `node scripts/check-docs.mjs` 与 `node scripts/check-harness.mjs`
