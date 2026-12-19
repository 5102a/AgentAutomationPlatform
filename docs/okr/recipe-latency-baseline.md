# KR2.1 确定性配方回放延迟离线基线

本文定义 `AAP-OKR-RECIPE-01` 的离线延迟基线口径与取证方式。目标是在不调用付费模型、不联网、不启动浏览器或桌面助手的前提下，对 Hub 确定性配方快路径和冷重入恢复路径建立可重复、可审计的耗时基线。

入口脚本：[scripts/okr-recipe-latency-baseline.mjs](../../scripts/okr-recipe-latency-baseline.mjs)

离线纯函数测试：[mcp/shared/okr-recipe-latency-baseline.test.mjs](../../mcp/shared/okr-recipe-latency-baseline.test.mjs)，已登记在 [package.json](../../package.json) 的 `test:mcp-unit` 中。

## 范围与边界

基线只测量本机离线夹具：

- 使用真实的 `state-kernel` 临时 SQLite 状态库、Hub `tryBrowserRecipeFastPath` 确定性配方快路径、`aap_resume` 状态与对账逻辑，以及跨进程租约实现。
- 下游 `browser_batch` 由进程内记录器模拟，不发网络请求，不操作浏览器、桌面或网关，不调用模型。
- 每个场景按顺序串行执行，`concurrency=1`；这反映无障碍的确定性回放核心路径延迟，不等价于并发吞吐或真实网页操作耗时。
- 结果受本机 CPU、磁盘、杀毒扫描和当前负载影响；P50/P95/max 用于同机同版本回归对照，不应作为跨硬件 SLA。
- 不覆盖真实浏览器启动与渲染、网页网络往返、桌面自动化、模型与网关请求、跨机器通信或系统级调度。

## 场景

### `warm_fast_path`

在场景开始时创建临时 `AAP_DATA_DIR` 与 `state-kernel`，保存一份固定 trace 编译得到的 `order-status-lookup` 配方。随后每个样本分别：

1. 用 `acquireCrossProcessLease` 获取并持有真实跨进程租约；
2. 调用 `hub.callTool('browser_task', ...)`，显式指定 `recipe`、`recipeParams` 与 `fallbackToL2: false`；
3. 核验返回 `executionPath === 'recipe_fast_path'`、仅发生一次 `browser_batch` 下游调用、未回退 L2、参数已渲染；
4. 核验配方 `successCount` 精确加一；
5. 释放租约并检查租约目录为空。

该场景衡量已编译且已命中的配方在 Hub 内的回放开销，包含租约获取/释放与样本级核验。

### `cold_reentry_recovery`

每个样本创建全新的临时目录和 SQLite `state-kernel`，按以下流程恢复：

1. 获取真实跨进程租约；
2. 打开新的状态库，保存固定配方；
3. `reserveOperation` 建立 `reserved/not_dispatched` 操作；
4. 将操作转为 `dispatching/unknown`，模拟上次调度结果不明；
5. 通过 Hub `aap_resume` 的 `status` 查询未知状态，再以 `reconcile_confirm(not_dispatched)` 做负向确认；
6. 重新 `reserveOperation`，再通过 Hub 确定性配方快路径回放并核验结果；
7. 确认操作账本不再为 `unknown`；
8. 关闭 Hub 与状态库，释放租约并核验租约目录为空，删除该样本临时目录。

该场景衡量冷启动状态库、重入对账和恢复回放的综合延迟，包含每个样本的初始化与清理。

## 样本与统计口径

- 默认运行次数为 30；`--runs` 必须为 `>= 30` 的整数。每个场景每样本均计入 `attempts`。
- 两场景均启用了首样本计入，不单独预热；因此前几次样本可能受冷缓存、磁盘或模块初始化影响。
- 失败和超时不会被丢弃：`attempts = success + fail + timeout`，其中 `success = attempts - fail - timeout`。
- `wallMs` 为样本墙钟耗时。样本级耗时覆盖租约获取/释放、夹具执行与核验、逐样本清理；不包含场景结束后的租约清扫和最终临时根目录删除。
- P50、P95 与 max 均基于全部样本的 wall-clock 毫秒值，采用 nearest-rank（`ceil(p/100 * N)`），保留两位小数，不做插值。
- 任一失败、超时、非有限耗时、计数不守恒、样本状态不为 `ok=true && timedOut=false`、场景命令退出码非零、租约或临时目录残留、清扫报错、清理失败、残留子进程资源、无效 commit 或必需场景缺失，都会使总校验失败并以非零码退出。

## 命令

```sh
node scripts/okr-recipe-latency-baseline.mjs --self-test
node scripts/okr-recipe-latency-baseline.mjs --runs 30 --json
node scripts/okr-recipe-latency-baseline.mjs --runs 30 --scenario warm_fast_path --json
```

参数：

- `--json`：输出完整单行 JSON；未指定时输出便于人阅读的摘要。
- `--runs N`：覆盖采样次数，必须为整数且不少于 30。
- `--scenario NAME`：仅运行一个场景，名称来自 `warm_fast_path`、`cold_reentry_recovery`；用于定向调试，正式基线应运行两个场景。
- `--self-test`：运行内置纯离线自检，不执行 30 次正式采样。
- `--help` / `-h`：打印用法。

## JSON 输出

顶层字段包括：

- `taskId`、`title`、`startedAt`、`finishedAt`、`totalDurationMs`。
- `commit`：`git rev-parse HEAD` 的真实执行结果，包含 `commit`、命令、退出码、stdout/stderr。
- `environment`：Node 版本与二进制、OS 类型/平台/架构/版本、工作目录、仓库根、临时根目录、临时目录是否已删除、活动资源、`modelRequests=0`、`externalNetworkRequests=0` 等边界声明。
- `params`：运行次数、最低次数、超时毫秒、并发、场景列表、原始参数、样本口径与 wall-clock 口径。
- `command`：当前实际进程的命令行、原始 argv、cwd 与真实退出码。
- `scenarios[]`：每个场景的 `samples[]`、`metrics`、`leaseCleanup`、`cleanup`、参数口径与场景命令元数据。
- `summary`：总计的 `attempts/success/fail/timeout`、清理状态、残留进程、commit 有效性与最终 `exitCode`。
- `gate`：失败原因列表 `failures`、期望场景数量与最终通过状态。

注意：顶层 `command` 是真实进程执行信息与退出码。每个场景中的 `command` 是“在进程内调用离线夹具”的元数据描述；场景并未被单独启动为另一个命令行进程。

## 证据归档与退出要求

正式基线把完整 JSON 写入仓库外的证据目录，避免工作树出现运行产物，例如：

```sh
node scripts/okr-recipe-latency-baseline.mjs --runs 30 --json > "$AAP_OKR_EVIDENCE/recipe-latency-<shortsha>.json"
```

PowerShell 下建议显式使用 UTF-8 写文件，或由 Node 调用子进程捕获 stdout 后以 UTF-8 写入，避免 Windows PowerShell 5.1 的默认 UTF-16 重定向编码。保存后核对 JSON 可解析、两个场景均 `attempts=30/success=30/fail=0/timeout=0`、`summary.ok=true`、临时目录与租约目录均已清理、残留进程为 0，并确认证据文件的 commit 指向基线提交。

运行命令只有在完整校验通过时退出码为 `0`；任何失败状态均返回非零。证据文件应保留在仓库外，不提交到 Git。

## 已验证与残余风险

- 该基线验证的是离线确定性配方回放核心路径与重入恢复路径，不能替代真实浏览器、桌面、网络或模型端到端性能评估。
- 本机负载会拉长单次 wall-clock 并抬高 P95，对比不同提交时应在相同硬件与相近负载下运行，并同时查看原始 `samples[]`。
- 超时保护使门禁失败并阻止假通过；`Promise.race` 不强制取消底层异步操作，因此一旦出现超时，门禁会保持非零退出，运行器也会报告残留目录或子进程资源供排查。
