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

## 结论派生与 fail-closed 声明

本基线的**全部任务家族、首轮结果、复核结论与 5 项证据布尔值均由源快照按公开确定性规则派生**，脚本内不含任何按任务 ID 写死的结论表（历史版本的 `TASK_FAMILY_MAP` / `FROZEN_TASK_FACTS` 已整体删除）。规则集合以 `RULES` 导出（标签字典 + 正则），可被独立复算：

- **家族派生**：任务代码取自 `links[].title` / `work[].title`（完整 `AAP-OKR-*` 优先，其次裸代码补前缀并按已知代码集合唯一前缀解析）；标题无代码时按标题中的被复核提交短哈希回溯引用同一提交的复核派单；无法唯一解析即 fail-closed。复核类按「任务代码 + 标题被复核提交哈希」分组，同一 base key 出现多个复核家族时追加短哈希后缀。
- **首轮结果**：取家族最早 dispatch 的 `state` 映射；`state=completed` 但报告标题自述失败/中止/红线，或正文声明基线无效时判 `failed`（不采信 Orca 回填的后期成功报告）。
- **重试 / 返工**：重试 = 家族内 `state ∈ {failed,stopped,timeout,timed_out}` 的 dispatch 数；返工 = 家族内可在 `work` 快照验证且标题非复核类的 `latest` 续作数（无法验证的续作按无返工证据处理）。
- **复核结论**：候选来自「同任务代码且已完工的复核 dispatch 报告」与「事件评论中同时提及该任务代码、含复核标记且可抽取结论的语句」（语句级切分，复核 dispatch id 必须位于复核标记之后，排除 `->` 映射汇总句）；按时间取最早为 `reviewVerdict/reviewDispatchId`，按 dispatch id 去重后取下一个为 `followUpReviewDispatchId`；复核类任务需 meta-review，否则计 `not_independently_reviewed`。
- **证据布尔值**：`modelReceiptConsistent` 取首轮自身报告与指向首轮 dispatch 的评论语句；`evidencePathOrHash` 的哈希正则排除 `worker_`/`task_`/`ctx_`/UUID 片段；无法验证的字段一律取保守值（未通过/缺证），并在 `derivationNotes` / `missingEvidenceNotes` 写明原因。
- **fail-closed 校验**：`ok=true` 信封、`item.uid`/`lastEventId`、事件非空 + id 唯一 + 时间单调 + 末条 id 与 `nextCursor` 一致、link 形态（`^ctx_[0-9a-f]{12}$` / title / agent / settledAt）、`work.result.items` 非空且字段完整、事件引用的 dispatch 必须存在于源快照、每条 link 必须被事件或 `work`（自身或 `latest`）佐证且 `state`/`startedAt` 一致、至少一条 link 有事件覆盖。任何缺失/畸形/空/合成输入均非零退出、stdout 为空且不产出证据文件。**例外（已知缺口）**：仅由 `latest` 续作佐证的 link 不校验 `ref` 本身是否真实存在，详见「统计局限与残余风险」。

## 冻结输入来源（仓库外只读快照）

快照位于仓库外默认证据目录 `~/.orca/bots/aap/okr-evidence/`（由 `os.homedir()` 自动推断）：

- `~/.orca/bots/aap/okr-evidence/agent-acceptance-source-item34.json`（120,921 字节，SHA-256：`9ec7b147dfafb083dcd539c2ce506c7d03c9ac1ffe3523298fbfa7d58718dc7e`）
  - 记录 `GOAL-OKR-01` item 34 的 43 条 dispatch 关联与前 50 条事件（`e247..e868`；`item.lastEventId` 为 `e1307`，`nextCursor` 为 `e868`）。
- `~/.orca/bots/aap/okr-evidence/agent-acceptance-source-work.json`（20,576 字节，SHA-256：`4860f57232819eca4eaff01eaa05147dd507840c7944ecfb98d8d4ac3b1a5363`）
  - 导出时刻 `orca bot work list --json` 的 42 条 worker 记录（另含未关联到 item 34 的 `ctx_0e507e33f812`）。

## 固定 20 任务纳入规则（可复现、禁按结果挑选）

1. 排除仅处于 `working` 状态的在制派单：`ctx_2ab00fdd7e9e`（`AAP-OKR-PERF-60M-01`），剩余 **42 条已结算 links**。
2. 按源快照派生的逻辑任务家族归并重试链、provider 失败熔断重试、同会话续作与复核返工 dispatch，每个任务锚定其**最早一次尝试的 `dispatchId`**（使用 `events` 中最早 `linked` 时间戳与 `link.startedAt` 的较小值，避免同会话多轮复用覆盖早期时间戳）。
3. 纳入**全部已结算的非复核类逻辑任务**（共 **15 个**，涵盖执行/修复类 5、工具脚本类 6、设计/QA/审计/映射类 4）。
4. 剩余 **5 个名额**按 `(firstStartedAt, firstDispatchId)` 升序从 **15 个独立复核类逻辑任务**中补齐至固定分母 `N = 20`，**绝不依据验收结果好坏挑选**。其余 10 个较晚的复核类任务（`ctx_8a293fa0427d` 起）因超出时间序配额排除。

## 固定 20 任务清单与分类依据

| # | 任务 | 类别 | 首试 Dispatch | 首轮结果 | 独立复核结论 | 返工 | 重试 | A0 | 证据 | 主要依据 / 锚点（派生自源快照） |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | `AAP-OKR-DS-01` | 设计/QA/审计 | `ctx_1020263f2cc3` | `succeeded` | `conditional_pass` | 1 | 0 | 0 | 4/5 | 事件 `e411`（`ctx_fe1231dd60ff` 有条件通过）与 `e443`（`ctx_2f0096d5e795` 整改复核通过）；最早可见 dispatch 本身即整改派单 |
| 2 | `AAP-OKR-RECIPE-01` | 工具脚本 | `ctx_87015dd8b2cd` | `failed` | `conditional_pass` | 1 | 3 | 0 | 2/5 | 事件 `e790`（`ctx_0c17b862e281` 通过但有非阻塞口径遗留）与 `e806`（`ctx_dc715cfccda1` 增量复核通过） |
| 3 | `REV-DS-01` | 独立复核 | `ctx_32994ef9f7cc` | `failed` | `not_independently_reviewed` | 0 | 3 | 0 | 0/5 | 无 meta-review 锚点；3 次 Codex 复核尝试均失败且报告为通用失败模板 |
| 4 | `AAP-OKR-PERF-01` | 工具脚本 | `ctx_8646cd365a82` | `failed` | `conditional_pass` | 1 | 3 | 0 | 2/5 | 复核派单报告 `ctx_e24e73dd67e7`（有条件通过）与 `ctx_a32b43b101a2`（46c1486 增量复核通过） |
| 5 | `REV-DS-QA-01` | 独立复核 | `ctx_fe1231dd60ff` | `stopped` | `not_independently_reviewed` | 0 | 1 | 0 | 1/5 | 无 meta-review 锚点；续作 `ctx_58d442a5094e` 不在 work 快照，按无返工证据处理 |
| 6 | `AAP-OKR-DS-QA-01` | 设计/QA/审计 | `ctx_e3b9b7d264d0` | `stopped` | `passed` | 0 | 1 | 0 | 2/5 | 复核派单报告 `ctx_3019204b4d65`（9660e52 独立只读复核通过） |
| 7 | `AAP-OKR-BENCH-AUDIT-01` | 设计/QA/审计 | `ctx_27ec11694a13` | `succeeded` | `not_reviewed` | 0 | 0 | 0 | 3/5 | 源快照中无该任务的独立复核结论（fail-closed） |
| 8 | `AAP-OKR-BENCH-GATE-01` | 执行/修复 | `ctx_eebbe0d2b344` | `succeeded` | `passed` | 0 | 0 | **1** | **5/5** | 复核派单报告 `ctx_8a293fa0427d`（6b8f668 只读复核通过）；`e868` 完工语句含 `回执 admitted` |
| 9 | `REV-RECIPE-01` | 独立复核 | `ctx_0c17b862e281` | `succeeded` | `not_independently_reviewed` | 0 | 0 | 0 | 3/5 | 无 meta-review 锚点；复核类续作 `ctx_dc715cfccda1` 不计返工 |
| 10 | `REV-PERF-01-40ee476` | 独立复核 | `ctx_e24e73dd67e7` | `succeeded` | `not_independently_reviewed` | 0 | 0 | 0 | 3/5 | 无 meta-review 锚点；自身报告结论为「有条件通过」 |
| 11 | `REV-PERF-01-46c1486` | 独立复核 | `ctx_a32b43b101a2` | `succeeded` | `not_independently_reviewed` | 0 | 0 | 0 | 4/5 | 无 meta-review 锚点；`e859` 含 `回执 admitted` |
| 12 | `AAP-OKR-PERF-120M-01` | 执行/修复 | `ctx_db7ed91b04ec` | `failed` | `not_reviewed` | 0 | 0 | 0 | 3/5 | 首轮报告标题自述「77 分钟失败，退出码 1（非有效基线）」→ `failed`；无复核锚点 |
| 13 | `AAP-OKR-PANEL-PERF-01` | 工具脚本 | `ctx_83793949ad13` | `succeeded` | `passed` | 0 | 0 | **1** | 4/5 | 复核派单报告 `ctx_fa3bf874d52a`（3e55640 复核通过） |
| 14 | `AAP-OKR-CI-BASELINE-01` | 工具脚本 | `ctx_f96ffa7ef8ea` | `succeeded` | `passed` | 0 | 0 | **1** | 4/5 | 复核派单报告 `ctx_d573cdcf0c50`（b615bf2 只读复核通过） |
| 15 | `AAP-OKR-RECIPE-LATENCY-01` | 工具脚本 | `ctx_9033ab2d389d` | `failed` | `passed` | 0 | 1 | 0 | 2/5 | 复核派单报告 `ctx_ea3ee0e02ae6`（bca7199 只读复核通过） |
| 16 | `AAP-OKR-LEDGER-TRACE-01` | 工具脚本 | `ctx_9d773adb4ed1` | `succeeded` | `passed` | 0 | 0 | **1** | 4/5 | 复核派单报告 `ctx_1ab87650dc1b`（bc192ee 独立复核通过） |
| 17 | `AAP-OKR-BENCH-DEPS-01` | 执行/修复 | `ctx_27a04f89ec5c` | `succeeded` | `rejected` | 1 | 0 | 0 | 4/5 | 复核派单报告 `ctx_e76b942b1074`（f261a66 不通过）与 `ctx_2ef4e1c5e110`（5225c18 通过） |
| 18 | `AAP-OKR-PERF-CPU-FIX-01` | 执行/修复 | `ctx_c4449178b318` | `failed` | `passed` | 0 | 1 | 0 | 2/5 | 复核派单报告 `ctx_297ae3b4cb55`（e8122bf 复核通过） |
| 19 | `AAP-OKR-CU-MAP-01` | 设计/QA/审计 | `ctx_09b119bb4114` | `succeeded` | `rejected` | 1 | 0 | 0 | 4/5 | 复核派单报告 `ctx_8bc685af50c1`（da7f324 不通过）与 `ctx_8b0f5b114470`（37869bb 通过） |
| 20 | `AAP-OKR-PERF-120M-02` | 执行/修复 | `ctx_2a9ce458cb3d` | `failed` | `not_reviewed` | 0 | 0 | 0 | 3/5 | 首轮报告标题自述「物理内存红线提前终止」→ `failed`；无复核锚点 |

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
node scripts/okr-agent-acceptance-baseline.mjs --json --out "$env:USERPROFILE\.orca\bots\aap\okr-evidence\agent-acceptance-baseline.json"
node --test tests/okr-agent-acceptance-baseline.test.ts
node scripts/check-node.mjs
node scripts/check-docs.mjs
node scripts/check-harness.mjs
```

产出证据（仓库外）：`agent-acceptance-baseline.json`，`schemaVersion: 2`，69,699 字节，SHA-256：`213fd1df591258ba4de37b19c729f32fa79ebbe6f7940d576aefff639834cb3a`（由提交 `111b9b5` 在干净工作区生成）。`schemaVersion 2` 相对 1 增加了 `derivationPolicy`、每任务的 `outcomeRule` / `derivationNotes` / `classificationReason` / `eventCoverage` 与 `sources` 哈希，指标口径与数值不变。

负向回归（`tests/okr-agent-acceptance-baseline.test.ts`）：`events=[]`、`work.result.items=[]`、`links=[]`、合成未知 links、缺失文件、畸形 JSON 六类输入均断言 CLI 非零退出、stdout 为空、stderr 给出诊断且不产出证据文件。

## 统计局限与残余风险

- 本基线属于基于 2026-12-19/20 历史 dispatch 与复核记录的**回溯基线**，不等同于前瞻性盲测；Q3/年末盲测尚未执行。
- `agent-acceptance-source-item34.json` 仅导出了前 50 条事件（`e247..e868`），`e869..e1307` 未导出，导致后段任务（索引 12–20）无法从该快照直接核验评论锚点与 `admitted` 模型回执。
- 独立复核类任务在当前工作流中无二次复核（meta-review），严格口径将其计为 `not_independently_reviewed`，已通过敏感性参考显式说明影响范围。
- `ctx_e3b9b7d264d0` 与 `ctx_fe1231dd60ff` 未出现在 `agent-acceptance-source-work.json` 中；`ctx_0e507e33f812` 未关联到 item 34。
- 复核类任务 ID 由「任务代码 + 标题被复核提交哈希」派生：仅当同一 base key 存在多个复核家族时才追加短哈希后缀，因此 `REV-DS-QA-01` 不带 `-9660e52` 后缀（历史版本的命名不可由源快照唯一派生，按 `firstDispatchId` 对齐比较）；任务集合、顺序与全部指标与历史基线一致。
- 相对历史基线（schemaVersion 1）的**非指标差异如实说明**：除上述 1 个 taskId 外，另有 **7 个任务的 `label` 变化**（label 现取自家族最早可见 dispatch 的标题，例如 `ctx_1020263f2cc3` 由 `AAP-OKR-DS-01 设计系统 token 统一与面板迁移` 变为 `AAP-OKR-DS-01 复核整改与补证`），且 schemaVersion 2 新增任务字段 `taskCode` / `continuationDispatchIds`（旧版无此字段）。**指标、判定与 5 项证据布尔值零差异**。
- **latest 佐证链残余风险（已知缺口，本次未修代码）**：`validateSourceSnapshots` 只要 `work` 快照中存在 `link.latest` 对应记录即视为该 link 已被佐证，**不校验 `link.ref` 本身是否真实存在**。触发条件：必须篡改仓库外的冻结只读快照（`agent-acceptance-source-item34.json` / `agent-acceptance-source-work.json`，脚本与仓库内流程无法写入），伪造一条 `ref` 不存在、但 `latest` 指向真实 work 记录的 link。实测影响（独立复核 dispatch `ctx_6a89fc74b6d2` 复现，报告 `okr-evidence/accept-recheck-review-report.md`）：CLI **exit 0 并产出证据文件**，伪造任务 `AAP-OKR-SYNTH-01` 进入 20 任务分母，挤掉真实任务 `REV-PERF-01-46c1486`（`ctx_a32b43b101a2`），`metrics.evidenceCompleteness.fieldsComplete` 由 `59` 降为 `56`；无 `latest` 佐证的伪造 link 仍 fail-closed（exit 1、stdout 0 字节、不产出 `--out`）。当前不修代码的理由：真实快照中 `ctx_27a04f89ec5c` 与 `ctx_09b119bb4114` 没有自身 work 记录、只能由 `latest` 续作佐证，若收紧为「必须有自身 work 记录或事件引用」，这两条真实 link 会被判为未佐证而导致真实快照无法通过校验；且仅凭这两个快照无法区分真实 link 与复用真实 `latest` 的伪造 link。闭合该缺口需引入可交叉验证的第三方来源（如实时 `orca bot work list` 复核或事件全量导出），而非调整现有判定。
- **事件截断期间的佐证退化**：事件导出截断（`eventsTruncated=true`，`e869..e1307` 未导出）期间，未被事件覆盖的 link 佐证退化为仅 `work` 自身记录或 `latest` 续作，此类任务的 `eventCoverage` 标注为 `uncovered_truncated_export`；其评论锚点与模型回执无法从该快照直接核验，相关证据字段按 fail-closed 保守取值。
- **本环境未运行 `pnpm run verify` 全量门禁**：根目录缺 `node_modules`、离线依赖不可用，未执行全量 `verify`；已用 `node scripts/run-node-test.mjs tests/okr-agent-acceptance-baseline.test.ts` 覆盖 `package.json` 的 `test` 路径（6/6 通过，exit 0），并单独运行 `check-node` / `check-docs` / `check-harness`（均 exit 0）。
- `AAP-OKR-BENCH-DEPS-01`、`AAP-OKR-CU-MAP-01`、`AAP-OKR-DS-01`、`AAP-OKR-BENCH-GATE-01`、`AAP-OKR-PERF-CPU-FIX-01` 在快照中最早可见的 dispatch 本身即整改/修复派单，原始首轮交付 dispatch 不在 `item34.links` 内；首轮结论按可见最早 dispatch 派生，并已在各任务 `derivationNotes` 标注。
