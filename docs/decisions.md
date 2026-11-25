# 决策记录

[知识库入口](README.md) · [原方案](history/original-plan.md) · [发布历史](history/releases.md)

| 决策 | 取舍与生效范围 | 依据 |
| --- | --- | --- |
| AAP 采用通用任务内核与独立 SDK | UI、执行后端和领域执行能力可以替换。运行中共享事实进入持久状态 | [原始 v2](history/original-plan.md#对抗式评审通过的-v2-方案) · [当前模块](architecture.md#模块与数据归属) |
| 代码交付 MVP 采用固定四阶段与 T3 执行 | AAP 推进设计、开发、评审、验收，四阶段都可上升。T3 负责阶段执行与语义判断，秘书通过 CLI 或 SDK 选择工作流。 | [首版 MVP 方案](ddd-delivery-v1.md) |
| 工作流组合采用三类独立版本定义 | 下一版设计允许按节点组合阶段 Provider 和 T3 Provider。派单固定工作流快照。单个决策节点最多 3 个直接业务分支，超过上限须先做拆分评审。 | [工作流组合与分支设计](workflow-composition-v1.md) |
| 开发与执行 Agent 的身份分离 | Worker 后端走 Core 契约；RSI T3 走独立执行器与对账账本。T3 使用 DeepSeek V4.1 Flash High，只有同环境且关联的续派复用会话 | [执行器](../src/rsi/executor.ts) · [会话复用证据](evidence/2026-11-21.json) |
| RSI 自动验收与发行分离 | 现行策略为同一 Trace 对照改善且无回归即自动验收。线上切换沿独立发布路径，ACP 的原有人工与付费边界按领域规则处理 | [可信评测](../src/rsi/review.ts) · [发布手册](operations.md#发布与回滚) |
| 项目自身是长期知识入口 | Git 保存原始方案、规范、源码链路和可携带回执。实时状态由服务和数据库维护 | [知识库入口](README.md) · [证据索引](history/releases.md) |
| 普通任务和 RSI 使用通用目标快照 | 工作区版本将目标与版本或工单绑定。执行方式和独立评测按已登记能力决定 | [目标类型](../packages/sdk/src/types.ts) · [目标迁移](../migrations/008_goal_specs.sql) |
