# KR3.4 本地 verify 逐次记录与聚合工具（L13）

本文说明 `scripts/okr-local-verify-ledger.mjs` 的口径、命令、落盘字段、聚合算法与 fail-closed 校验规则。该工具服务于 KR3.4 本地 `pnpm run verify` ≥30 次 L0 基线（item 117），但**本切片只完成工具与合成验证**：截至 2026-12-21，≥30 次真实 `pnpm run verify` 尚未运行，仍需等待重型槽位（派前 `PhysFree>15GiB` 且 `CommitFree>20GiB`）与安静窗口；本工具不替代 item 117 的真实记录。

## 边界与诚实披露

- 工具仅使用 Node 内置模块（`node:*`），零第三方依赖，不访问网络、真实桌面、真实 Helper、浏览器用户会话、真实账号或真机（HOST-SAFE-01）。
- 当前仓库内验证均为**合成/短命令**：回归测试用 `node -e "process.exit(0)"` / `node -e "process.exit(3)"` 等短命令，仓库外自检证据 `local-verify-ledger-selftest-20261221.json` 使用合成记录与短命令；**没有任何真实 `pnpm run verify` 样本**。
- 不存在“合成即真实”的替代：合成记录只证明记录器、聚合器与 fail-closed 校验逻辑可用；item 117 的真实 ≥30 次基线、失败分类与不稳定率仍待真实运行产出。
- `record` 只原样执行调用方显式传入的 `--command`，透传宿主环境变量，不注入任何跳过门禁、跳过缓存、降并发或禁用必跑任务的参数；本工具也不会自行发起 ≥30 次 verify。

## 命令

子命令与参数：

```text
node scripts/okr-local-verify-ledger.mjs record    --out <仓库外目录> --runs <N> --command <命令> [--resume]
node scripts/okr-local-verify-ledger.mjs validate  --in <记录目录|JSON> [--expected <N>]
node scripts/okr-local-verify-ledger.mjs aggregate --in <记录目录|JSON> [--expected <N>] [--out <仓库外JSON>]
```

- `--out` 必须位于仓库之外（Windows 下以仓库根目录解析后判断），否则以用法错误 rc=2 拒绝。
- `record` 首次运行必须显式提供 `--runs` 与 `--command`；`--command` 经系统 shell 原样执行（例如 `--command "pnpm run verify"`），`windowsHide: true`，`stdio` 继承。
- 断点续跑：`--resume` 读取既有 `plan.json` 与连续编号的 `run-*.json`，从下一个 index 继续；已完成且校验通过时不重复执行。续跑可选省略 `--runs`/`--command`（沿用计划），显式传入时要求命令一致，`--runs` 可增大目标次数但不可缩小，否则 rc=2。未带 `--resume` 命中既有计划目录 rc=2。
- `validate` 只读校验并输出 JSON；`aggregate` 输出聚合 JSON（或写入 `--out` 文件并在 stdout 打印摘要）。
- `--in` 支持记录目录（需要 `plan.json`）或导入 JSON：记录数组，或包含 `runs` 数组与 `expectedRuns` 的对象。

## 每次记录落盘内容

`record` 在 `--out` 目录下原子写入（临时文件 + rename）：

- `plan.json`：`schema=aap.okr.local-verify-plan.v1`、`expectedRuns`、`command`、`createdAt`、`commit`、`branch`、`dirty`（计划建立时的 git 状态）、`nodeVersion`、`platform`、`arch`；续跑扩大目标次数时更新 `expectedRuns` 与 `updatedAt`。
- `run-NNN.json`（每次运行一个文件）：`schema=aap.okr.local-verify-run.v1`、`index`、`command`、`startedAt`、`finishedAt`（ISO 8601 UTC）、`durationMs`（`performance.now()` 单调时钟，毫秒，保留 3 位小数）、`exitCode`（整数；进程异常为 -1）、`signal`、`outcome`（`passed`/`failed`/`signaled`/`spawn_error`）、`failureClass`（`null` 或 `exit_<code>`/`signal_<name>`/`spawn_error`）、`error`、`commit`、`dirty`、`branch`（这三项在**每次运行结束时实时采集**，不复用 `plan.json` 快照）、`nodeVersion`、`platform`、`arch`、`recordedAt`。
- 导入 JSON 的每条记录必须带有 `schema=aap.okr.local-verify-run.v1`，并满足必需字段与字段类型校验（缺失 `schema` 报 `missing_field`，错误 schema 报 `invalid_schema`，字段类型错误报 `invalid_field_type`，如 `dirty` 非布尔、`branch` 非字符串、`signal` 非字符串/null、`outcome` 非允许枚举）；`plan` 对象若带 `schema` 也必须等于 `aap.okr.local-verify-plan.v1`。

## 校验规则与 fail-closed 退出码

退出码约定：`0` 通过；`1` 校验失败/输入不可读/存在失败样本；`2` 用法错误（缺参数、非法参数、`--out` 在仓库内、无期望次数等）。

`validate` 与 `aggregate` 共用校验逻辑，错误码包括：

| 错误码 | 触发条件 |
| --- | --- |
| `missing_runs` | `1..expectedRuns` 中存在未落盘的 index（缺次） |
| `duplicate_index` | 多条记录具有相同 `index`（重复次） |
| `unexpected_index` | `index > expectedRuns` |
| `index_filename_mismatch` | 目录中 `run-N.json` 文件名与记录内 `index` 不一致 |
| `nonzero_exit` | 任一次 `exitCode != 0`（失败保留在分母，按口径判非 0 退出） |
| `malformed_timestamp` | `startedAt`/`finishedAt`（以及存在时的 `recordedAt`）缺失、不符合严格 ISO 8601（含时区）、**日历日期不存在**（如 2 月 30 日、非闰年 2 月 29 日、4 月 31 日）、时钟字段越界（时 ≥24、分/秒 ≥60）或时区偏移越界，或 `Date.parse` 非有限 |
| `invalid_time_order` | `finishedAt` 早于 `startedAt` |
| `invalid_schema` | 记录或 plan 的 `schema` 值非法 |
| `invalid_field_type` | 可选字段类型/枚举非法（`signal`/`error`/`failureClass`/`outcome`/`dirty`/`branch`/`arch`） |
| `missing_field` | `schema`/`command`/`commit`/`nodeVersion`/`platform` 为空或缺失，或时间字段缺失 |
| `invalid_duration` | `durationMs` 非有限数或为负 |
| `invalid_exit_code` | `exitCode` 非整数 |
| `invalid_index` | `index` 非正整数 |
| `invalid_json` | `run-*.json` 或输入 JSON 不是合法 JSON/对象 |
| `missing_plan` / `invalid_plan` | 记录目录缺少 `plan.json`、JSON 无法解析、schema 非 `aap.okr.local-verify-plan.v1` 或缺少/非法 `expectedRuns` |
| `expected_mismatch` | 显式 `--expected` 与 `plan.json` 的 `expectedRuns` 不一致 |
| `input_unreadable` / `invalid_input` | 输入路径不可读或 JSON 结构不合法 |

只要存在任一错误，`validate` 退出码为 1；`aggregate` 仍会写出/打印聚合 JSON（含 `ok: false` 与错误清单），但退出码为 1，除非校验全通过且所有样本退出码均为 0。`missing_plan`/`invalid_plan` 属于校验失败（rc=1）而不是用法错误（rc=2）；仅参数缺失/非法、`--out` 位于仓库内等调用方用法问题返回 rc=2。

## 聚合算法

- **P50/P95（最近秩 nearest-rank）**：对样本升序排序，`rank = ceil(p / 100 * n)`，取下标 `rank - 1`；`n = 0` 时为 `null`。`p` 必须在 `[0, 100]`。
- **时长分组**：`durations.all` 统计全部有限且非负的 `durationMs`；`durations.passed` 仅 `exitCode == 0`；`durations.failed` 仅失败样本。每组输出 `sampleCount`、`minMs`、`p50Ms`、`p95Ms`、`maxMs`、`meanMs`（均值保留 3 位小数）。
- **失败分类**：`failureClasses` 按 `passed`、`exit_<code>`、`signal_<name>`、`spawn_error` 计数；`exitCodeHistogram` 按退出码字符串计数。
- **不稳定率**：`instabilityRate = nonzeroExitCount / sampleCount`（保留 6 位小数；样本为空时为 `null`），失败样本保留在分母；同时给出 `mixedOutcomes`（同时存在通过与失败样本）与 `allPassed`（校验通过且样本数等于期望次数且无失败）。该指标是**运行级**失败比例，不是测试级 flake 归因；无法区分确定性失败与环境抖动。
- **聚合输出**：顶层字段 `schema`（`aap.okr.local-verify-aggregate.v1`）、`generatedAt`、`ok`、`validation`、`plan`、`summary`、`durations`、`runs`（逐次精简字段，便于复核）。

## 离线验证与红→绿

- 定向回归：`node --test tests/okr-local-verify-ledger.test.mjs`。覆盖最近秩百分位与时长摘要、失败分类、校验器负向（缺次、重复、非 0 退出、畸形与不存在日历时间戳、闰年校验、字段缺失、字段类型/schema 非法、时间倒序、越界 index）、CLI `record` 全字段落盘与 `validate`/`aggregate` rc=0、`--resume` 断点续跑与幂等、每次运行实时采集 git commit/branch/dirty、非 0 退出/缺失/重复/畸形/非法 JSON 的 rc=1、缺/坏 `plan.json` 的 rc=1、导入 JSON schema/类型校验、仓库内 `--out` 拒绝与用法错误 rc=2。
- 首轮红阶段（实现前先跑测试）：`node --test tests/okr-local-verify-ledger.test.mjs` 因脚本不存在返回 rc=1（fail 1 / pass 0）。
- 首轮绿阶段（实现后）：同一命令 rc=0（8/8 通过）。
- 复核整改红→绿：新增 4 项负向/行为用例（不存在日历时间戳、导入 schema/字段类型、缺/坏 plan 报错级别、逐次 git 状态）在旧实现上失败（rc=1，4 项失败）；修复后同一命令 rc=0（12/12 通过）。
- 工具自检（合成记录聚合）：使用 `record` 写入短命令合成记录后 `validate`/`aggregate`，正向 rc=0、负向（篡改时间戳/非 0 退出）rc=1；自检结果落仓库外证据 `C:/Users/lc5102a/.orca/bots/aap/okr-evidence/local-verify-ledger-selftest-20261221.json`。
- 静态门禁：`pnpm run check`、`pnpm run check:docs`、`pnpm run check:harness` 均要求 rc=0。

## 尚未完成（item 117）

- 真实 `pnpm run verify` ≥30 次 L0 基线尚未运行；本切片未执行任何真实 verify 或重型任务。
- 待重型槽位与安静窗口满足后，按 `record --runs 30 --command "pnpm run verify" --resume` 采集、`validate` 复核、`aggregate` 产出仓库外聚合 JSON，并据真实结果更新本文与 item 117。
