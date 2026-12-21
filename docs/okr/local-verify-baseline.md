# KR3.4 本地 verify 逐次记录与聚合工具（L13）

本文说明 `scripts/okr-local-verify-ledger.mjs` 的口径、命令、落盘字段、聚合算法与 fail-closed 校验规则。该工具服务于 KR3.4 本地 `pnpm run verify` ≥30 次 L0 基线（item 117）：工具交付切片只完成工具与合成验证；2026-12-21 已执行真实 30 次 `pnpm run verify` 基线，实测结果、失败分类与残余风险见文末「真实 30 次基线实测（item 117，2026-12-21）」。

## 边界与诚实披露

- 工具仅使用 Node 内置模块（`node:*`），零第三方依赖，不访问网络、真实桌面、真实 Helper、浏览器用户会话、真实账号或真机（HOST-SAFE-01）。
- 工具交付切片阶段的仓库内验证均为**合成/短命令**：回归测试用 `node -e "process.exit(0)"` / `node -e "process.exit(3)"` 等短命令，仓库外自检证据 `local-verify-ledger-selftest-20261221.json` 使用合成记录与短命令；该阶段**没有任何真实 `pnpm run verify` 样本**。真实 30 次 `pnpm run verify` 基线已由 item 117 于 2026-12-21 补跑，结果见文末「真实 30 次基线实测（item 117，2026-12-21）」。
- 不存在“合成即真实”的替代：合成记录只证明记录器、聚合器与 fail-closed 校验逻辑可用；工具交付切片当时未产出真实 ≥30 次基线，item 117 的真实 30 次样本、失败分类与不稳定率以文末实测章节为准。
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

## 基线执行状态（item 117）

- 工具交付切片阶段：真实 `pnpm run verify` ≥30 次 L0 基线尚未运行；该切片未执行任何真实 verify 或重型任务。
- 2026-12-21 20:34–23:16 CST（UTC 12:34–15:16）：已按 `record`/`--resume`/`validate`/`aggregate` 完成 30 次真实 `pnpm run verify` L0 基线采集，实测结果、失败分类与残余风险见下一节。

## 真实 30 次基线实测（item 117，2026-12-21）

### 环境与口径

- 基线 commit：`00d0189d8b0a54cad3989fcf588bf8abf82cfad7`（分支 `5102a/aap-h1-local-verify-01`），Node `v24.19.0`，平台 `win32` / `x64`。每次运行结束时实测 `git` 状态均为 `dirty=false`、commit `00d0189d8b0a54cad3989fcf588bf8abf82cfad7`。
- 每次命令为原样 `pnpm run verify`（`check:node` → `build` → `check` → `check:docs` → `check:harness` → `test` → `test:mcp-unit`），未注入跳过、缓存绕过、降并发参数，未改动任何测试、verify 管线或门禁。
- 环境修复披露（影响第 1、2 次样本）：新 worktree 初始缺少 `mcp/browser_task/node_modules` 与 `mcp/computer_use/node_modules`（`pnpm run setup:deps` 的离线 `npm ci --offline` 因 ENOTCACHED 无法完成，未联网）；自第 3 次起通过 `node_modules` junction 复用主检出已安装依赖（两包的 `package.json` 与 `package-lock.json` 在 `00d0189d` 与主检出 HEAD `ad4b2069` 间无差异）。第 1、2 次因此失败并保留在分母；另有一次未完成的在途第 3 次调用在环境修复前被中断，未落盘、不计入 30 次样本。
- 逐次记录由 `scripts/okr-local-verify-ledger.mjs record` 写入仓库外目录 `C:/Users/lc5102a/.orca/bots/aap/okr-evidence/local-verify-30-20261221.records/`（`plan.json` + `run-001.json`..`run-030.json`），聚合输出 `C:/Users/lc5102a/.orca/bots/aap/okr-evidence/local-verify-30-20261221.aggregate.json`。

### 结果（n=30，失败保留在分母）

- 样本数 30：通过 6（第 5、11、15、18、22、28 次），失败 24（退出码均为 1，`failureClass=exit_1`），缺失 0，重复 0。运行级不稳定率 `instabilityRate = 0.8`（24/30）。
- 时长（最近秩 nearest-rank）：全部样本 min 237.5s / P50 287.3s / P95 350.8s / max 353.5s / mean 290.8s；通过样本（n=6）P50 276.7s / P95 288.4s；失败样本（n=24）P50 288.7s / P95 350.8s。
- 失败分类（`failureClasses` 均为 `exit_1`，按根因细分）：
  - 环境装配缺依赖 2 次（第 1、2 次）：`test:mcp-unit` 阶段导入失败（`Cannot find package 'zod'` / `'@modelcontextprotocol/sdk'`）；`test`（251 项）已通过。属新 worktree 未安装 MCP 子包依赖，保留在分母并在此披露。
  - `test:mcp-unit` 单测 `mcp/shared/exoskeleton.test.mjs:868` `HelperClient poisons hung child on timeout: retries readonly once, fails mutating with effect=unknown` 失败 22 次（第 3、4、6、7、8、9、10、12、13、14、16、17、19、20、21、23、24、25、26、27、29、30 次）：错误均为 `Desktop helper call 'list_windows' timed out after 450ms.`（只读超时重启后重试的 fake helper 子进程在 450ms 预算内未完成启动或回包，属计时敏感用例）。逐轮计数：其中 20 轮（上述名单除第 14、29 次）为 `786` 项中 785 通过 / 1 失败；第 14、29 次为 `786` 项中 784 通过 / 2 失败（该单测加下列叠加失败各 1 项）。
  - 叠加失败：第 14 次同时 `mcp/browser_task/browser-recipe-drift-reentry.test.mjs:1246` `form submit loopback fixture: lost receipts do not duplicate submits, drift fails closed, ledger matches readback` 失败（786 项中 784 通过 / 2 失败）；第 29 次同时 `mcp/browser_task/stagehand-native.test.mjs:106` `isolated lane relay forwards a paused Service Worker to Stagehand before Network replies` 失败（786 项中 784 通过 / 2 失败）。
  - `test`（251 项）在全部 30 次中均通过；24 次失败的根因均落在 `test:mcp-unit`。
  - 证据字段限制披露：`run-*.json` 逐次记录仅保存 `exitCode`/`failureClass`（失败样本为 `exit_1`、`error=null`），**不含失败测试名称或断言输出**；上文按根因的失败细分来自对仓库外 `local-verify-30-20261221.ledger.log` 文本的逐轮解析，不是 `run-*.json` 的机器可读字段，复核根因需以该日志为准。
- 资源守卫与安静窗口：每次之间采样宿主内存（监控记录 `C:/Users/lc5102a/.orca/bots/aap/okr-evidence/local-verify-30-20261221.monitor.jsonl`），PhysFree 采样范围 45.06–49.08 GiB（最低值高于 10 GiB 暂停线与 5 GiB 硬底线），未触发暂停或硬停；CommitFree 采样范围 12.41–20.59 GiB。30 次全部在 2026-12-22 01:00–02:45 CST 安静窗口之前完成，未跨窗口。
- monitor.jsonl 行数披露：该文件共 61 行 = 30 条 `round_post` + 31 条 `round_pre`；多出的 1 条 `round_pre` 来自被中断的首次第 3 次尝试（round 3 有两条 pre：12:43:31Z 46.80GiB 与 12:48:28Z 45.11GiB，后者为环境修复后的续跑），30 条 `round_post` 与实际记录的 30 个轮次一一对应。
- 工具校验退出码：`validate` rc=1（30/30 结构完整、仅 24 条 `nonzero_exit`，符合失败保留在分母的 fail-closed 口径）；`aggregate` rc=1、`ok=false`，聚合 JSON 已落盘。
- 证据文件与 SHA-256：
  - `C:/Users/lc5102a/.orca/bots/aap/okr-evidence/local-verify-30-20261221.aggregate.json`：`5a8225217cfba7707cfd7c2a9375c550d6359fe46e9e73e65055202fbc697b6d`
  - `C:/Users/lc5102a/.orca/bots/aap/okr-evidence/local-verify-30-20261221.records.jsonl`（30 行逐次记录）：`2309f4634960e206ed01effd86261d1f1bd98edf5f4a66b28bf0e08b9795bbe0`
  - `C:/Users/lc5102a/.orca/bots/aap/okr-evidence/local-verify-30-20261221.validate.json`：`94d77f23fb2e5cf189f5f15323f61b7af64933c495be81f5af34ec44b3cb0dec`
  - `C:/Users/lc5102a/.orca/bots/aap/okr-evidence/local-verify-30-20261221.monitor.jsonl`：`d3e43fe989fdad1bf4eff0aaacb7342de539d9fbde1d0d8bfd1f25938de3867a`
  - `C:/Users/lc5102a/.orca/bots/aap/okr-evidence/local-verify-30-20261221.ledger.log`：`facc360fb1b8576bab5505c5dba4033aa9291e6d74edd5a9949ae07fffaf7361`
  - `C:/Users/lc5102a/.orca/bots/aap/okr-evidence/local-verify-30-20261221.records/plan.json`：`f319fcda9ddc3a38c6391a6dd1c3fc48684063613e42a0acf1ae6113d83bb5d7`；其余 `run-*.json` 与上述文件的完整哈希清单见 `C:/Users/lc5102a/.orca/bots/aap/okr-evidence/local-verify-30-20261221.sha256`（自身 sha256 `528dd1a4b8874ff1332a6f741e06edbb3f1109726117d16afd7faf61e8bb6709`）。

### 残余风险

- 本基线反映的是当前主机、新 worktree 复用主检出 MCP 子包依赖（junction）且其他轻量 Worker 并行时的环境，不是干净单租户机器上刚执行 `pnpm run setup:deps` 的基线。
- 450ms 计时敏感用例失败占 22/30（占 24 次失败的 22 次），本次任务禁止改动测试/管线，未修复；需另立切片放宽超时或隔离该用例后重测。
- 第 1、2 次失败是环境装配问题，不是代码缺陷或资源竞争；若需纯稳态基线，应在依赖就绪后重新采集一份 ≥30 次样本。
- 不稳定率是运行级（整条 `verify`）比例，不能区分单测级 flake 与确定性失败；本次 6/30 通过，P50/P95 含全部 30 个样本。
