# KR3.4 CI/CD 速度与 Harness 可信效率只读基线

本文说明 `scripts/okr-ci-baseline.mjs` 的采集口径、输出字段、离线验证与复现方式。该脚本用于 KR3.4 的 Q1 基线，只读调用 GitHub Actions 元数据 API，不写 GitHub、不调用付费服务、不打印或落盘任何 token。

## 只读边界与数据来源

- 目标仓库：`5102a/AgentAutomationPlatform`，可用 `--repo <owner/name>` 覆盖。
- 传输：Node 内置模块调用系统 `gh api --method GET`，子进程设置 `windowsHide: true`，只设置 `GH_PROMPT_DISABLED=1`、`GH_PAGER=cat`、`NO_COLOR=1` 和 `GIT_TERMINAL_PROMPT=0`。
- API 端点：仓库元数据、默认分支 commit、`/actions/workflows`、`/actions/runs?status=completed`、每个 run 的 `/jobs?filter=latest`、重跑 run 的 `/attempts/{n}/jobs` 以及 `/rate_limit`。
- 静态定义：读取 `.github/workflows/*.yml` 与 `.github/workflows/*.yaml`，不执行工作流，也不修改 CI 配置。
- 代理行为：默认继承环境；`--no-proxy` 只在 `gh` 子进程环境中移除代理变量，不修改系统代理。若本机代理不可用，可使用该参数直连 GitHub。

## 样本口径

默认采集最近 100 次 `status=completed` 的 workflow runs，可通过 `--limit` 指定 1 到 1000；分页按 API `Link` 头推进，默认 `per_page=100`。`samples.workflowRuns` 保存每个 run 的 ID、工作流路径、attempt、结论、起止时间、耗时与排队时间，`samples.jobs` 保存每个最新 attempt job 的起止时间、耗时、runner 名称和重跑分析。

按 workflow 汇总时，以 workflow 路径分组；路径缺失时退回 `workflow_id` 或 run 名称。按 job 汇总时，以 workflow 路径加 job 名称分组，因此 matrix 展开的每个 job 名称分别统计；静态 workflow/job 定义在 `definitions` 中单独列出并通过 `staticJobId` 对应。GitHub 对条件表达式 job 在 skipped 时可能返回原始表达式名称，脚本会依据静态定义将已知条件 job 规范为稳定名称（例如 `CI Complete`、`PR Review Gate`），同时用 `apiJobNamesObserved` 保留实际观测到的原始 API job 名，便于复核归并结果。

### 百分位与时长

- 时长单位均为毫秒。
- workflow 时长：`updated_at - run_started_at`，仅统计非 skipped 且时间戳有效的已完成 run。
- job 时长：`completed_at - started_at`，仅统计非 skipped 且时间戳有效的 job。
- 排队时间：`run_started_at - created_at`，仅统计非 skipped 的 workflow run。
- 百分位使用 nearest-rank：升序排序后 `rank = ceil(percentile / 100 * n)`，索引为 `rank - 1`；样本为空时返回 `null`。
- 缺失、无效或负时长不进入时长样本，但该条记录仍计入其 workflow/job 的结论样本。

### 结论计数与分母

- `sampleCount` 是该 workflow 或 job 的全部样本数。
- `failureCount` 只统计 `conclusion == failure`，`cancelledCount` 只统计 `conclusion == cancelled`，`timedOutCount` 单独统计 `timed_out`。
- `outcomeDenominator = sampleCount - skippedCount`；失败和取消均计入分母，因此失败率和取消率不会被稀释。
- `skipped` 不进入分母，仍通过 `skippedCount` 和 `skippedRate` 如实列出；`successRate`、`failureRate`、`cancelledRate` 使用非跳过分母，`skippedRate` 使用全部样本。

### 重跑与 flaky 候选

- 重跑检测条件：workflow run 的 `run_attempt > 1` 或存在 `previous_attempt_url`。
- 对重跑 run，脚本读取较早 attempt 的 jobs，并与最新 attempt 的同名 job 对比。
- `flakyCandidate` 仅是推断：同一 job 在较早 attempt 为失败类结论（failure、cancelled、timed_out 等非 success/skipped/neutral），之后某次 attempt 为 success。
- `recoveredOnRerun` 表示最后一次 attempt 已成功；`failedAgain` 表示至少两次失败类结论；`changed` 表示历次结论发生变化。
- 该推断不能证明测试本身不确定，也不能定位根因；日志与测试级证据不在本基线采集范围内。

## 输出结构与不可得指标

JSON 顶层包含：

- `collectedAt`、`collectionFinishedAt`、`collectionDurationMs`：采集起止时间与耗时。
- `repository`、`commit`：仓库、默认分支及远端 commit；`commit.localWorktree` 额外记录本地 git HEAD 供核对。
- `definitions`：`.github/workflows` 中的 workflow 与 job 静态定义，以及 API 返回的 workflow 元数据。
- `sampleDefinition`：完整样本口径与计算规则。
- `summary`、`workflows`、`jobs`：总体与分组指标，包括样本数、P50/P95/max、结论计数、runner 信息与重跑统计。
- `reruns`：重跑 run 的 attempt 历史、恢复/再次失败/结论变化 job 与错误。
- `samples`：逐 run 与逐 job 原始观测，便于复核。
- `api`：只读请求清单、分页进度、限速快照与网络模式。
- `dataQuality`：采集完整性、告警、重跑补全状态与限速接口错误。
- `unavailableMetrics` 与 `unavailableMetricReasons`：明确标注不可从 Actions runs/jobs API 获得的指标。

明确为 `unknown` 的指标：

- `cacheHitRate`、`cacheSavingsMs`：Actions runs/jobs 元数据不含缓存命中、恢复字节或节省时间；本基线不下载日志或 artifact。
- `runnerCostUsd`：不调用计费接口，也不推断费用。
- `testCount`、`testPassRate`：API 只有 job 级结论，没有测试级用例数与通过率。
- `flakyRootCause`：重跑结论变化只能标记候选，根因需要日志和测试证据。

## 复现命令

在本机代理不可用时，使用 `--no-proxy` 仅让 `gh` 子进程直连；该参数不修改系统代理配置。

```powershell
node scripts/okr-ci-baseline.mjs --help
node --test tests/okr-ci-baseline.test.mjs
node scripts/okr-ci-baseline.mjs --no-proxy --output "$env:USERPROFILE\.orca\bots\aap\okr-evidence\ci-baseline.json"
```

离线测试固定 fixture 验证 nearest-rank 百分位、失败/取消计入分母、skipped 单列、分页与 Link 解析、YAML 静态定义解析、重跑/flaky 候选推断、错误信息脱敏，以及完整 JSON 的关键字段与 unknown 指标。

完整验证命令：

```powershell
pnpm install --frozen-lockfile --ignore-scripts
pnpm run check:node
pnpm run build
pnpm run check
pnpm run check:docs
pnpm run check:harness
pnpm test
```

## 已知限制与残余风险

- 样本只覆盖最近 `limit` 个已完成 run；`summary.sampleTruncated` 与 `api.pagination.workflowRuns` 明确说明截断范围。
- GitHub API 的限速、网络代理状态与运行中数据会变化；复现结果应以当次 JSON 中的 `collectedAt`、commit 与 `api.rateLimit` 为准。
- flaky 候选只反映重跑结论变化，可能包含环境故障、基础设施重试或人工重跑，不等于测试随机性证明。
- 缓存命中率、费用、测试级通过率与 flaky 根因当前均为 `unknown`，不得在后续报告中补造。
