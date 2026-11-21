# 版本、验收与可追溯记录

[知识库入口](../README.md) · [原始方案](original-plan.md) · [目标中态规划（M1–M3）](../midstate-plan.md) · [结构化回执](../evidence/2026-11-21.json)

初始基线记录时点为 2026-11-21（北京时间），彼时线上 `GET /api/v1/version` 返回 `6fa7ed3d094abd2e25e03d64709bfafa7f623b9a`；下表末尾已补充追记后续 v6–v10 发行、M1 目标中态交付与自主 Harness 进化验收记录（原历史行保持完整）。最新在线状态始终以实际端点为准。

| 交付/发行 | 环境与结果 | 证据摘要 |
| --- | --- | --- |
| 八阶段总验收 `82561360` | 阶段 API 1–8 全通过 | 持久调度、双领域交付、SDK、备份恢复、发行校验。阶段 8 回执记录真实 DeepSeek 在途切换与恢复、一次发出一次结算 |
| 自动验收基础 `e0025b0b` | 已发布，真实 SSE 工单自动通过 | T3 DeepSeek V4.1 Flash High，独立评测基线 3/5、候选 5/5 |
| SSE 心跳 `525f31f5` | 已发布并在同一真实 Trace 上复验 | 约 5.30 秒收到首个心跳，下一次间隔约 5.26 秒。主动断开后按游标只补一条，无新增游标 |
| 多选题调度 `3be81e3e` | 已发布，自动选中预览缓存问题 | 从真实交付 Trace 发现 HEAD / Range 被覆盖为公开缓存。T3 DeepSeek V4.1 Flash High，独评基线 4/6、候选 6/6，已有心跳复验通过 |
| 预览缓存 `6fa7ed3d` | 已发布；HEAD 和四段 Range 均为 `no-store` | 分段字节和 `Content-Range` 正确。版本与范围返回码保持不变。生产完整哈希匹配 Trace，隔离副本篡改返回 409 |
| 通用目标合同 | 工作区已验证，未部署 | 60 项回归、类型检查、隔离浏览器实跑。非 ACP 工作流按目标执行并交付可读产物，目标和约束可经 Trace 回读 |
| v6 安全与执行底座 `f33af373` | 已发布；`aap-release` v2（136 文件）、旧版 v5 v1 回滚兼容通过、100/100 回归 | 含 `RoleModelPolicy`、TCB Local LLM Proxy、Win32 Job Object 进程树强杀、只追加迁移 `009_rsi_experiments.sql`、脱敏分舱 Archive 与双作用域可变层护栏 |
| v7 盲测沙箱与统计门禁 `28f2bc04` | 已发布；`aap-release` v2（148 文件）、136/136 回归 | 仓库外 `epoch-001` 52 题（Dev 6 / Anchor 10 / Holdout 20 / OOD 16，`manifestSha256: a3a52cf0`）健康探针全绿、OOD 沙箱隔离渗透验证通过；线上 PostgreSQL 登记纪元预算（`maxEvals: 20`）并持久化冻结 Task-Agent 的 `1.0x`/`1.5x` 基线缓存 |
| v8 闭环编排与反作弊金丝雀 `7b8f3a9a` | 已发布；`aap-release` v2（160 文件）、155/155 回归 | 含 Dev 只读 Digester、P1 声明式/无凭据 stdio 子进程插件隔离、确定性反作弊与 Mode A/B 物理盲审 Critic、Tier 0/1/2 Meta-Loop 与 STOP 熔断器；4 类红队负样本 100% 拦截，1 类正向 P0 工具优化正常通关 |
| v9 首轮自主 Harness 进化 `c697da5b` | 获准晋级并随 `aap-release` v2 不可变发行 | P0 确定性环境快照工具（`harness/general/tools/env-snapshot.mjs` + `harness/general/README.md`，228 行，仅操作 Mutable Harness Layer）；经 Digester → Tier 0/1/2 → 跨家族异构 Mode B 物理盲审 Critic（`deepseek-v4.1-flash` 审 `gemini-4-neon` 纯 Diff，0 findings）→ `pareto_quality_gain` → `k=4` 无偏基线更新（`runIndex` 2/3/4）与分舱 Archive 落盘 |
| M1（v10）目标中态第一期全板块交付 | 全板块交付收口，按[目标中态规划](../midstate-plan.md)门禁验收并衔接不可变发行上线 | 含只追加迁移 [010_shared_context_and_approvals.sql](../../migrations/010_shared_context_and_approvals.sql)、[PgSharedContext](../../src/postgres/context.ts)（`task`/`project` 两级权限围栏）与 [PgApprovals](../../src/postgres/approvals.ts) 人工审批门禁；[ExternalActionAdapter](../../src/execution/external-action.ts) `PgLedger` 四步状态机与 ACP 安全干跑；[local.llm-brief.v1](../../src/local/llm-workflow.ts) 经 TCB Local LLM Proxy 权威计量与脱敏 Dev Trace 回流；[agent.lead-orchestrate.v1](../../src/orchestration/lead.ts) 树状主 Agent 编排工作流与 API/SDK 任务树、「待我决定」聚合接口；UIG「待我决定」收件箱与任务树视图及 `aap-release` v2 独立 `uig.bundleSha256` 校验（向下兼容 v1/v2 回滚）；Track B `epoch-001` 第 2 轮 P1 声明式插件 `error-summarizer.json` 经跨家族盲审获准晋级 |
| M2（v11）最终合流与双通道不可变上线 `3878e0a4` | 已发布；主发行 189 文件 `pack`/`verify`/`activate`（`previousSha` 为 v10 `c81f0ba5`），UIG 独立通道 6 文件 `uig-pack`/`uig-verify`/`uig-activate`（`bundleSha256: ed7e7278…5224f`、`sourceSha` 锚定本 SHA、`sourceAnchored: true`）；线上 `GET /api/v1/health` 与 `GET /api/v1/version` 均 200 且 `release` 精确等于本 SHA，`GET /` 返回 200 HTML 且与 UIG 发行包逐字节一致 | 五板块全部收口：①+② 动态组队路由 / 精准下游重跑（根未前进 409 护栏）/ 写序仲裁锁 + 编排 API/SDK + `POST /api/v1/approvals/:id/decision` 生产自动续跑真闭环；③ 真实外部权威写入 live 实测（Git 裸仓回执 `ea46ee23` 与 `ls-remote` 一致、重放零重写、撤权 `blocked_ledger`；HMAC Webhook 首次超时 `unknown` 后只读对账收敛、`postCount: 1`；余额 `reservedMinor: 0`、`spentMinor: 120 / 50`）；④ UIG 独立发版通道（`HEAD === sha` + 干净树锚定）加 Iter 1 加固版经跨家族 Mode B 盲审与真实浏览器实测（`uigBaseline`：`approvalDecisionMs: 874`、`reviewDecisionMs: 1199`、`totalDecisionMs: 2073`、`pageErrors: []`）；⑤ `epoch-002` 52 题题库（`manifestSha256: 8f711003…89a8`）落库、`anchor_comparison` 幂等一致，观测来源如实标注为 `deterministic-reference-solution-control`。门禁：30 份回归 `218/218` 通过、`docs-check`/`harness-check` 全绿、隔离 `browser-test` 通过 |

[回执 JSON](../evidence/2026-11-21.json)保留全长提交、发布事件、实际检查和回归数量。原始产物、操作令牌、外部会话标识及本机日志无需进入版本库。

## 回执跟踪

- 发行与候选通过完整 Git SHA 关联。检出仓库后可用 `git show <SHA>` 查看改动，在 Windows 使用[隐藏命令入口](../operations.md)。
- 阶段验收记录和候选建立关联，生产验收另记实际在运行的 SHA。同一候选的已验收与已部署状态分别读取。
- 历史界面设计保留为[三版离线原型](workbench-prototype.html)。它只演示界面，当前生产能力以代码和真实验证为准。
