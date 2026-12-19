# KR3.1 Agent 首次独立验收率 Q1 离线基线

本文说明 `scripts/okr-agent-acceptance-baseline.mjs` 的固定 20 任务纳入规则、A0 与证据完整率统计口径、Q3/年末盲测防刷分方案、复现命令与已知统计局限。该工具纯离线运行、零外网、不调用付费模型，仅依赖 Node 内置模块。

## KR3.1 目标与基线摘要

> KR3.1 原文：Agent 首次独立验收率（固定 20 个代表性任务；Q3/年末加 20 题盲测）：Q1 冻结 A0、证据完整率须 100%；Q3 固定集 ≥ max(0.80, A0+10pp)、盲测 ≥ 0.75；年末固定集 ≥ max(0.90, A0+15pp)、盲测 ≥ 0.85；返工重试仍按首次未通过计。

基于冻结的 2026-12-19/20 真实派单与复核快照：

- **A0（首次独立验收率）**：`4/20 = 20%`（`0.2`）
- **证据字段完整率**：`59/100 = 59%`（未达 Q1 `100%` 目标，详见缺口说明）
- **全字段（5/5）完整任务数**：`1/20 = 5%`（仅 `AAP-OKR-BENCH-GATE-01`）
- **Q3 目标阈值**：固定集 ≥ `max(0.80, 0.20 + 0.10) = 0.80 (80%)`，盲测 ≥ `0.75 (75%)`
- **年末目标阈值**：固定集 ≥ `max(0.90, 0.20 + 0.15) = 0.90 (90%)`，盲测 ≥ `0.85 (85%)`

## 冻结输入来源（仓库外只读快照）

- `C:\Users\lc5102a\.orca\bots\aap\okr-evidence\agent-acceptance-source-item34.json`（120,921 字节，SHA-256：`9ec7b147dfafb083dcd539c2ce506c7d03c9ac1ffe3523298fbfa7d58718dc7e`）
  - 记录 `GOAL-OKR-01` item 34 的 43 条 dispatch 关联与前 50 条事件（`e247..e868`；`item.lastEventId` 为 `e1307`，`nextCursor` 为 `e868`）。
- `C:\Users\lc5102a\.orca\bots\aap\okr-evidence\agent-acceptance-source-work.json`（20,576 字节，SHA-256：`4860f57232819eca4eaff01eaa05147dd507840c7944ecfb98d8d4ac3b1a5363`）
  - 导出时刻 `orca bot work list --json` 的 42 条 worker 记录（另含未关联到 item 34 的 `ctx_0e507e33f812`）。

## 固定 20 任务纳入规则（可复现、禁按结果挑选）

1. 排除仅处于 `working` 状态的在制派单：`ctx_2ab00fdd7e9e`（`AAP-OKR-PERF-60M-01`），剩余 **42 条已结算 links**。
2. 按逻辑任务家族归并重试链、provider 失败熔断重试、同会话续作与复核返工 dispatch，每个任务锚定其**最早一次尝试的 `dispatchId`**（使用 `events` 中最早 `linked` 时间戳与 `link.startedAt` 的较小值，避免同会话多轮复用覆盖早期时间戳）。
3. 纳入**全部已结算的非复核类逻辑任务**（共 **15 个**，涵盖执行/修复类 5、工具脚本类 6、设计/QA/审计/映射类 4）。
4. 剩余 **5 个名额**按 `(firstStartedAt, firstDispatchId)` 升序从 **15 个独立复核类逻辑任务**中补齐至固定分母 `N = 20`，**绝不依据验收结果好坏挑选**。其余 10 个较晚的复核类任务（`ctx_8a293fa0427d` 起）因超出时间序配额排除。

## 固定 20 任务清单与分类依据

| # | 任务 | 类别 | 首试 Dispatch | 首轮结果 | 独立复核结论 | 返工 | 重试 | A0 | 证据 | 主要依据 / 锚点 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | `AAP-OKR-DS-01` | 设计/QA/审计 | `ctx_1020263f2cc3` | `succeeded` | `conditional_pass` | 1 | 0 | 0 | 4/5 | `e263/e293/e411/e428/e443`；首轮 `78417b6` 有条件通过含 5 项整改，返工 `c6b99b8` |
| 2 | `AAP-OKR-RECIPE-01` | 工具脚本 | `ctx_87015dd8b2cd` | `failed` | `conditional_pass` | 1 | 3 | 0 | 2/5 | `e269/e340/e352/e381/e790/e805/e806`；3 次 `providerResponseFailed` + 口径返工 `76ad5ab` |
| 3 | `REV-DS-01` | 独立复核 | `ctx_32994ef9f7cc` | `failed` | `not_independently_reviewed` | 0 | 3 | 0 | 0/5 | `e294/e316/e360/e381`；Codex 复核 3 次 `providerResponseFailed` |
| 4 | `AAP-OKR-PERF-01` | 工具脚本 | `ctx_8646cd365a82` | `failed` | `conditional_pass` | 1 | 3 | 0 | 2/5 | `e295/e329/e391/e444/e446/e812/e849/e859`；3 次失败熔断 + 口径返工 `46c1486` |
| 5 | `REV-DS-QA-01-9660e52` | 独立复核 | `ctx_fe1231dd60ff` | `stopped` | `not_independently_reviewed` | 0 | 1 | 0 | 1/5 | `e383/e613/e620/e654`；`ctx_58d442a5094e` usage limit 停止后改派 Codex |
| 6 | `AAP-OKR-DS-QA-01` | 设计/QA/审计 | `ctx_e3b9b7d264d0` | `stopped` | `passed` | 0 | 1 | 0 | 2/5 | `e450/e505/e515/e606/e654`；首试 usage limit / restartFailed 中断，续作 `9660e52` |
| 7 | `AAP-OKR-BENCH-AUDIT-01` | 设计/QA/审计 | `ctx_27ec11694a13` | `succeeded` | `not_reviewed` | 0 | 0 | 0 | 3/5 | `e506/e606`；首试完工但无独立复核回执 |
| 8 | `AAP-OKR-BENCH-GATE-01` | 执行/修复 | `ctx_eebbe0d2b344` | `succeeded` | `passed` | 0 | 0 | **1** | **5/5** | `e657/e868`；`6b8f668` 经 `ctx_8a293fa0427d` 无阻塞通过且 `admitted` 回执完整 |
| 9 | `REV-RECIPE-01` | 独立复核 | `ctx_0c17b862e281` | `succeeded` | `not_independently_reviewed` | 0 | 0 | 0 | 3/5 | `e779/e790/e806`；复核任务无二次独立复核回执 |
| 10 | `REV-PERF-01-40ee476` | 独立复核 | `ctx_e24e73dd67e7` | `succeeded` | `not_independently_reviewed` | 0 | 0 | 0 | 3/5 | `e789/e812`；复核任务无二次独立复核回执 |
| 11 | `REV-PERF-01-46c1486` | 独立复核 | `ctx_a32b43b101a2` | `succeeded` | `not_independently_reviewed` | 0 | 0 | 0 | 4/5 | `e850/e859`；有 `admitted` 回执，但无二次独立复核回执 |
| 12 | `AAP-OKR-PERF-120M-01` | 执行/修复 | `ctx_db7ed91b04ec` | `failed` | `not_reviewed` | 0 | 0 | 0 | 3/5 | `e860`；运行 77.27 分钟内存不足退出码 `1`，非有效基线 |
| 13 | `AAP-OKR-PANEL-PERF-01` | 工具脚本 | `ctx_83793949ad13` | `succeeded` | `passed` | 0 | 0 | **1** | 4/5 | `3e55640` 经 `ctx_fa3bf874d52a` 通过；缺独立模型回执文件 |
| 14 | `AAP-OKR-CI-BASELINE-01` | 工具脚本 | `ctx_f96ffa7ef8ea` | `succeeded` | `passed` | 0 | 0 | **1** | 4/5 | `b615bf2` 经 `ctx_d573cdcf0c50` 通过（非阻塞 `timed_out` 口径瑕疵）；缺模型回执 |
| 15 | `AAP-OKR-RECIPE-LATENCY-01` | 工具脚本 | `ctx_9033ab2d389d` | `failed` | `passed` | 0 | 1 | 0 | 2/5 | 首试 `providerResponseFailed`；重试 `ctx_766c60ed535b` 交付 `bca7199` |
| 16 | `AAP-OKR-LEDGER-TRACE-01` | 工具脚本 | `ctx_9d773adb4ed1` | `succeeded` | `passed` | 0 | 0 | **1** | 4/5 | `bc192ee` 经 `ctx_1ab87650dc1b` 通过；缺模型回执 |
| 17 | `AAP-OKR-BENCH-DEPS-01` | 执行/修复 | `ctx_27a04f89ec5c` | `succeeded` | `rejected` | 1 | 0 | 0 | 4/5 | 首轮 `f261a66` 被 `ctx_e76b942b1074` 判定不通过（fail-closed 缺陷），返工 `5225c18` |
| 18 | `AAP-OKR-PERF-CPU-FIX-01` | 执行/修复 | `ctx_c4449178b318` | `failed` | `passed` | 0 | 1 | 0 | 2/5 | 首试 `providerResponseFailed`；重试 `ctx_69b294ab5174` 交付 `e8122bf` |
| 19 | `AAP-OKR-CU-MAP-01` | 设计/QA/审计 | `ctx_09b119bb4114` | `succeeded` | `rejected` | 1 | 0 | 0 | 4/5 | 首轮 `da7f324` 被 `ctx_8bc685af50c1` 判定不通过（硬编码 64），返工 `37869bb` |
| 20 | `AAP-OKR-PERF-120M-02` | 执行/修复 | `ctx_2a9ce458cb3d` | `failed` | `not_reviewed` | 0 | 0 | 0 | 3/5 | `4716.188s` 内存红线中止，退出码 `124`，stdout JSON 为 0 字节 |

### 敏感性参考（不替代正式 A0）

- 仅看 15 个非复核类任务：`4/15 = 26.67%`。
- 若将 3 个首试完成的复核任务（`REV-RECIPE-01`、`REV-PERF-01-40ee476`、`REV-PERF-01-46c1486`）视为无需二次复核，上界参考为 `7/20 = 35%`。正式 A0 严格按 `4/20 = 20%` 冻结。

## A0 与证据完整率统计口径

### A0（严格首次独立验收）

任务仅在**同时满足**以下全部条件时计入分子 `1`，否则计 `0`：

1. 首轮执行结果 `firstRoundExecutionOutcome === 'succeeded'`（`failed`、`stopped`、`timed_out` 或非零退出均计 `0`）；
2. `hadTimeout !== true`；
3. `retryAttempts === 0`（重试不洗首试）；
4. `reworkRounds === 0`（返工/fix 轮仍按首次未通过计）；
5. `reviewVerdict` 为 `'passed'` 或 `'unconditional_pass'`（`conditional_pass`、`rejected`、`not_reviewed`、`not_independently_reviewed` 均计 `0`）。

**分母固定为 `20`**：失败、超时、中断、未复核与缺失证据的任务一律不得剔除；输入为空、畸形或任务数不等于固定分母时脚本直接 fail-closed 非零退出。

### 证据完整率（5 项必需字段）

每任务检查 5 项字段（必须严格为 `true`），总分母为 `20 × 5 = 100`：

| 字段 | 完整数 / 20 | 缺失数 / 20 | 主要缺口原因 |
| --- | --- | --- | --- |
| `modelReceiptConsistent` | 2 | 18 | Antigravity 不暴露 `runtime`；部分 Codex 回执未记录 `admitted/runtime`；`e869..e1307` 未导出 |
| `executionReport` | 13 | 7 | 首试失败/停止的 7 个任务无独立有效首试 `worker_done`（Orca `links[]` 回填了后期重试文本） |
| `commandAndExitCode` | 13 | 7 | 同上：首试失败/停止无独立退出码 |
| `independentReviewReceipt` | 12 | 8 | 5 个复核任务无二次独立复核；2 个长跑失败任务与 1 个只读审计任务未复核 |
| `evidencePathOrHash` | 19 | 1 | `REV-DS-01` 三次 Codex 尝试均失败且无任何产物或哈希 |

## Q3 / 年末盲测计划与防刷分要求

- **盲测设计**：Q3 与年末除固定 20 任务回归集外，各自新增 **20 题独立盲测集**（任务说明在派单前冻结哈希，执行 Agent 不可预见题面或复用既有修复 commit）。
- **防刷分红线**：
  1. 分母不可收缩：超时、provider 失败、额度中断、缺失证据与人工取消均保留在固定分母中计未通过。
  2. 重试不洗首试：同 `task_id` 或同会话 `retry-of` / `fix` 轮必须挂回首次 `dispatchId`，严禁用最终通过状态覆盖首次失败。
  3. 报告回填隔离：针对 Orca 在 `links[].report` 回填后期成功报告的行为，必须同时比对事件时间线与首试 `state`。
  4. 证据完整门禁：后续派单须强制落盘结构化 `configured/runtime` 模型回执、真实命令与退出码、独立复核回执及证据 SHA-256；Q1 当前 `59%` 必须如实记录，不得补造达标。

## 复现与验证命令

```powershell
node --check scripts/okr-agent-acceptance-baseline.mjs
node scripts/okr-agent-acceptance-baseline.mjs --self-test
node scripts/okr-agent-acceptance-baseline.mjs --json
node scripts/okr-agent-acceptance-baseline.mjs --out C:\Users\lc5102a\.orca\bots\aap\okr-evidence\agent-acceptance-baseline.json
node scripts/run-node-test.mjs tests/okr-agent-acceptance-baseline.test.ts
node scripts/check-node.mjs
node scripts/check-docs.mjs
node scripts/check-harness.mjs
```

## 统计局限与残余风险

- 本基线属于基于 2026-12-19/20 历史 dispatch 与复核记录的**回溯基线**，不等同于前瞻性盲测；Q3/年末盲测尚未执行。
- `agent-acceptance-source-item34.json` 仅导出了前 50 条事件（`e247..e868`），`e869..e1307` 未导出，导致后段任务（索引 12–20）无法从该快照直接核验评论锚点与 `admitted` 模型回执。
- 独立复核类任务在当前工作流中无二次复核（meta-review），严格口径将其计为 `not_independently_reviewed`，已通过敏感性参考显式说明影响范围。
- `ctx_e3b9b7d264d0` 与 `ctx_fe1231dd60ff` 未出现在 `agent-acceptance-source-work.json` 中；`ctx_0e507e33f812` 未关联到 item 34。
