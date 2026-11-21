---
name: add-rsi-topic
description: 新增或调整受控自迭代选题时加载，覆盖真实 Trace 取证、执行范围、可信评测配方与验证。
---

# 新增 RSI 选题（add-rsi-topic）

## 触发条件

- 要从一条真实 Trace 登记新的自迭代选题，或调整既有选题的取证信号、可改范围与验收口径。
- 要让选题进入持续派单序列、被 `AAP_RSI_GOAL_FILE` 选中，或新增一条独立评测配方。

没有真实 Trace 证据、只想改代码时，不要走本 Skill。

## 权威源码入口

| 事项 | 权威入口 |
| --- | --- |
| 选题目录、阶段 id、白名单与工单说明 | [选题目录](../../../src/rsi/plan.ts)：`continuousTopics`、`isScopedStage`、`scopedTopic`、`isPathAllowed`、`edits` |
| 真实 Trace 选择与目标配置 | [选题器](../../../src/rsi/continuous.ts)：`selectImprovementTrace`、`loadImprovementGoal` |
| 评测配方与回执校验 | [可信评测](../../../src/rsi/review.ts)：`reviewRecipes`、`recipeForStage`、`workOrderKey`、`claimReview` |
| 派单、隔离工作树、候选冻结与晋级 | [运行器](../../../src/rsi/runner.ts) |
| 阶段持久状态与自动验收 | [状态仓储](../../../src/rsi/store.ts)：`seedRsi`、`promoteRsi` |
| 监督进程的独立评测脚本 | [评测脚本](../../../scripts/rsi-eval.mjs) |
| 评测与阶段表结构 | [评测迁移](../../../migrations/007_rsi_review.sql)、[阶段迁移](../../../migrations/003_rsi.sql) |
| 发布与回滚边界 | [操作手册](../../../docs/operations.md) |

## 分步操作规范

1. 先取证：从 PostgreSQL 或只读 API 取得真实 `task.review` Trace，记录任务 ID、任务版本、事件游标与事件类型，确认问题可复现。`workOrderKey` 用这三项生成去重键，重启不会重复派单。
2. 在 [选题目录](../../../src/rsi/plan.ts) 增加阶段 id 与 `continuousTopics` 条目，写明 `title`、`evidence`、`mode`。id 一旦落库不可复用。
3. 选择模式：
   - `scoped`：允许在登记的允许路径内开放式编辑。需要同时补 `ScopedStage` 类型、`isScopedStage`、`scopedSpecs[stage]` 的 `allowedPaths` 与 `brief`。`isPathAllowed` 会拒绝绝对路径、盘符、反斜杠、`.`/`..` 段与 `.claude/`。
   - `patch`：只能做固定字节替换。需要补 `edits(stage)` 的 `before`/`after` 与 `isPatchStage`；锚点漂移时候选会被拒绝。
4. 在 [可信评测](../../../src/rsi/review.ts) 的 `reviewRecipes` 注册配方：`id`、`stages`、`evaluator`、`checks`；需要基线对照时写 `improvements`，只有该集合内确有检查从失败变为通过才允许自动验收。
5. 在 [评测脚本](../../../scripts/rsi-eval.mjs) 实现同名布尔检查。缺文件或读取失败必须返回 `false`，不能抛错，否则基线无法稳定回放。
6. 验证基线可复现：基线缺少新产物时检查应稳定为 `false`；候选齐备时应全为 `true`。配方由监督进程固定，候选不能选择脚本、argv 或回执字段。
7. 目标与约束通过 `AAP_RSI_GOAL_FILE` 提供（`objective`、可选 `constraints`、`topics`），`topics` 必须是已登记 id；`AAP_RSI_CONTINUOUS=0` 可暂停新派单而不影响在途工单。
8. 补回归测试（选题、评测、晋级），由监督进程运行独立评测；开发 Agent 只提交候选，不自行执行或提交。

## 验证命令

```text
pnpm check
pythonw.exe scripts/windows.pyw test
pythonw.exe scripts/windows.pyw docs-check
```

- `test` 需要独立的 `AAP_TEST_DATABASE_URL`，且不得与 `AAP_DATABASE_URL` 指向同一库。
- 只读核对：`GET /api/v1/aap/improvements`、`GET /api/v1/aap/roadmap`、`pythonw.exe scripts/windows.pyw release status`。

## 禁止事项与边界红线

- 不得让候选决定或篡改评测脚本、argv、检查项，也不得伪造工作单、基线、候选或尝试绑定字段。
- 不得跳过基线对照或补足检查直接晋级；未通过或被阻断的阶段必须保留失败尝试与证据。
- 不得改写已通过或已阻断阶段的历史证据，也不得复用已有阶段 id。
- 不得新增会触发真实外部副作用、付费、发布或访问用户数据的检查。
- 不得在候选工作树读取 `.env`、凭据、其他工作树或生产数据库。
- 自动验收只决定候选，不等于上线；发行仍走独立的打包、校验与激活流程。
