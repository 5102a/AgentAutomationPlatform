# Agent 工作方法与信息维护

[知识库入口](README.md) · [工程 Harness 与上下文地图](harness.md) · [现行架构](architecture.md) · [操作手册](operations.md)

先按[工程 Harness 与上下文地图](harness.md)的任务类型读取顺序定位入口，再回到本页核对改动位置与沉淀方式。

## 接手一项任务

1. 从[原始意图](history/original-plan.md)、[当前路线](roadmap.md)和用户本轮要求确认目标、范围、验收条件与约束。
2. 按 [AGENTS.md](../AGENTS.md) 找入口、调用方、测试和版本边界。观察生产时读取 API 和活动 SHA。工作区的源码可能领先于生产。
3. 执行前明确输入、依赖版本、交付物和可复现验证。通用任务通过 SDK 的 `goal` 传目标、验收条件和约束，具体输入由注册的工作流校验。跨 Agent 交接写持久记录。
4. 选择最小完整变更，保持现有工作流和输入版本兼容。开发测试用隔离数据库或文件副本。外部动作由实际受理方记录授权，回执未知时先对账。
5. 用正常入口验收。最终记录改动、证据、版本和未覆盖的范围。完成状态以实际执行结果为准。

## 修改内容定位

| 事项 | 首查 | 同步核对 |
| --- | --- | --- |
| 新增普通工作流 | [HTTP 工作流注册](../src/server/http.ts)和[服务装配](../src/server/main.ts) | 输入 Schema、步骤能力、Worker、SDK 工作流发现、产物与验收 |
| 改任务或目标契约 | [任务状态与计划](../src/postgres/tasks.ts) | [公共类型](../packages/sdk/src/types.ts)、旧版本计划、请求幂等、Worker lease、[迁移](../migrations/) |
| 改执行适配 | [Core 执行接口](../packages/core/src/execution.ts)或[RSI 执行器](../src/rsi/executor.ts) | 跨机/Windows 无窗口、T3 模型、高强度、会话和运行 ID、重启和对账 |
| 新增 RSI 选题 | [选题目录](../src/rsi/plan.ts) · [选择器](../src/rsi/continuous.ts) | 真实 Trace 信号、候选改动范围、同输入基线、[可信评测](../src/rsi/review.ts)与[实际测试](../scripts/rsi-eval.mjs) |
| 改 UIG | [工作台](../apps/uig/src/main.tsx) · [流程总览](../apps/uig/src/improvements-view.tsx) | SDK 版本契约、真实浏览器交互、可访问字段和旧任务展示 |
| 改发布或持久层 | [移植手册](operations.md) · [发布测试](../tests/release.test.ts) | 健康、目标 SHA、数据兼容、回滚、在途恢复、生产只读实测 |

## 如何沉淀

- **长期契约**放在现行架构、操作手册或靠近代码的测试中。尽量引用稳定入口与函数名，不重复抄录实现。
- **决策**记录背景、取舍、影响和生效范围，补到[决策记录](decisions.md)。原始需求和被取代的方案保留在历史区。
- **验收**追加到[证据索引](history/releases.md)，并用 JSON 记录可查的 SHA、阶段、检查结论。生产证据、隔离实测和测试夹具须有明确标记。
- **动态状态和临时探针**由运行环境拥有。单机日志可用于排错，长期回执提炼到 `docs/evidence/`。聊天只用于协作和溯源。以后需要复用的结论写回仓库。
- **受保护内容**由运行环境的授权主体持有。归档时只保留复现必要的字段，移除 API Key、完整连接串、私人轨迹和业务原件。

新验收记录最少包含这几项：

```text
目标和验收范围 · 对应工作流 / Trace / 版本
环境 · 生产 / 隔离 / 夹具
基线、候选、线上实际版本
实际命令或测试入口 · 关键检查结果 · 证据文件
失败、回滚或未验项目 · 后续是否涉及发布
```

检查文档入口和库内链接可运行 `pythonw.exe scripts/windows.pyw docs-check`。再运行 `pythonw.exe scripts/windows.pyw harness-check` 核对 Skills frontmatter、依赖红线与迁移登记；脚本见[工程护栏](../scripts/check-harness.mjs)，回归见[harness 测试](../tests/harness.test.ts)。
