# AAP 项目知识库

[项目首页](../README.md) · [Agent 开发入口](../AGENTS.md) · [工程 Harness 与上下文地图](harness.md)

这里保存 AAP 的原始设计、现行契约、操作方法和验收证据。新 Agent 只需检出仓库即可理解项目。使用模型、数据库或 ACP 能力时，再按运行手册连接相应环境。

先看 [工程 Harness 与上下文地图](harness.md)：它按新增工作流、修改任务契约、扩展 RSI 选题、改动 UIG、发布与回滚等任务类型给出读取顺序、模块边界红线、Windows 无控制台执行契约、迁移不可变契约和验证命令速查。需要更深的系统全貌时再展开[现行架构](architecture.md)。当前进度：M5（v14）已验收上线（`c556dfb644dee3be9ff6ecf48345705fa82875c7`）——四个板块（高并发本地底座、多版本并行开发与三重隔离试跑、集成合流与上线前全量回归硬门禁、HTTP/SDK 与 UIG）随主发行 229 文件与 UIG 独立通道 `3637012a…caa58` 双通道不可变发布，回滚目标为 v13 `868f8cbbf1817631ddb1c6ba6ac8b53faf647126`；迁移 `015` 已对生产库只追加落地（`schema_migrations` 共 15 条），生产 PG 实测 `max_connections=200` / `shared_buffers=256MB`，2 个 `maxConcurrency=16` 的 v14 Worker 在线，线上 10 项只读探测全部通过；Wave 2C 的 4 个 P0 + 8 个 P1 已全部根治并摘除临时状态机桥接。接收人须知：M4（v13）四项能力（多 Worker 池、零停机迁移门禁、开放领域插件、多轨受控优化器）随 v13 主发行 219 文件与 UIG 独立通道 `e443cf6e…13ebb4` 发布，现作为回滚目标保留。**M6（前端重设计）Phase 0–4 已全部实施完毕**：Phase 0 两处只读遥测（`/observability` 的 `databasePool`、`/version` 的 `uig` 通道）、Phase 1 Obsidian Cyber 设计系统与壳层、Phase 2 拟人投影引擎与右侧抽屉、Phase 3 `@xyflow/react` v12 精准拓扑、Phase 4 Three.js/R3F 2.5D 切面体素办公工厂均已在 `main` 落地，`browser.e2e.ts` 零改动全绿；独立 UIG 不可变发版与线上激活仍是人工单，本次未执行。逐阶段证据、`build` 实测体积与 Rolldown 懒加载边界结论见[M6（前端重设计）详细设计第十节](m6-uig-plan.md#十实施状态phase-04-已全部落地回填)。逐项状态与真实差异见[路线与差距](roadmap.md)与[现行架构 v14 章节](architecture.md#v14m5高并发底座多版本并行开发与集成合流门禁)，上线探测回执见[版本与验收](history/releases.md)。

| 想做什么 | 从哪里开始 | 接着核对 |
| --- | --- | --- |
| 按任务类型定位入口与边界 | [工程 Harness 与上下文地图](harness.md) | [Agent 工作方法](agent-workflow.md)、[现行架构](architecture.md) |
| 理解系统和边界 | [现行架构](architecture.md) | [最初的方案](history/original-plan.md)、[路线与差距](roadmap.md)、[目标中态规划](midstate-plan.md)、[M2 详细设计](m2-plan.md)、[M3 详细设计](m3-plan.md)、[M4（v13）详细设计](m4-plan.md)、[M5（v14）详细设计](m5-plan.md)、[M6（前端重设计）详细设计](m6-uig-plan.md) |
| 派单、接入 SDK、CLI、运行或恢复 | [操作手册](operations.md) | [CLI 命令行手册](cli.md)、[SDK 接口](../packages/sdk/src/index.ts)、[工作台原型](history/workbench-prototype.html) |
| 开发、委派、评测或自迭代 | [Agent 工作方法](agent-workflow.md) | [源代码入口](../AGENTS.md)、[版本与验收](history/releases.md) |
| 受控编码、评审与自举（M3） | [M3 详细设计](m3-plan.md) | [编码与评审批次](../src/orchestration/code-workflow.ts)、[编排与自举核验](../src/orchestration/lead.ts)、[工程 Harness 的 v12 能力](harness.md#十三m3v12自举研发闭环自动放行与-trace-钻取) |
| 自动放行策略与一键熔断（M3） | [操作手册的 M3 运维章节](operations.md#m3-受控编码trace-钻取与自动放行运维) | [自动放行策略](../src/postgres/auto-policy.ts)、[策略与审计迁移](../migrations/013_auto_release_policies.sql) |
| 全链路 Trace 钻取（M3） | [工程 Harness 的 v12 能力](harness.md#十三m3v12自举研发闭环自动放行与-trace-钻取) | [Trace 钻取仓储](../src/postgres/trace-tree.ts)、[操作手册的排查命令](operations.md#m3-受控编码trace-钻取与自动放行运维) |
| 多 Worker 池、零停机迁移、域插件与优化器（M4） | [M4 详细设计](m4-plan.md) | [多 Worker 池](../src/postgres/workers.ts)、[迁移静态门禁](../scripts/check-migration-safety.mjs)、[领域插件注册中心](../src/plugins/registry.ts)、[多轨优化器](../src/rsi/optimizer-policy.ts)、[工程 Harness 的 v13 能力](harness.md#十四m4v13多-worker零停机迁移护栏领域插件与受控优化器) |
| 运行 Worker 池、排水与迁移门禁（M4 运维） | [操作手册的 M4 运维章节](operations.md#m4-多-worker-池零停机迁移门禁与领域插件运维) | [Worker 池 HTTP 路由](../src/server/http.ts)、[启动器](../scripts/windows.pyw) |
| 高并发底座、多版本并行开发与集成合流门禁（M5） | [M5 详细设计](m5-plan.md) | [开发版本仓储](../src/postgres/dev-tracks.ts)、[隔离预览引擎](../src/orchestration/track-preview.ts)、[集成合流引擎](../src/orchestration/integration.ts)、[工程 Harness 的 v14 能力](harness.md#十五m5v14高并发底座多版本并行开发与集成合流门禁) |
| 前端重设计：切面体素办公工厂大盘与双视图（M6） | [M6（前端重设计）详细设计](m6-uig-plan.md) | [现有工作台入口](../apps/uig/src/main.tsx)、[e2e 冻结契约](../tests/browser.e2e.ts)、[UIG 依赖红线](../scripts/check-harness.mjs) |
| 前端设计系统：颜色 / 字号 / 间距 / 层级令牌 | [设计系统](design-system.md) | [tokens.css](../apps/uig/src/styles/tokens.css)、[静态守卫](../tests/uig-design-system.test.ts)、[工程 Harness 的设计系统章节](harness.md#十七uig-设计系统护栏wave-b对标-acp-2--4--8) |
| 查线上版本与历史证据 | [版本与验收](history/releases.md) | [结构化回执](evidence/2026-11-21.json)、在线 `GET /api/v1/version` |
| 按作业类型直接加载 Skill | [仓库级 Skills 索引](harness.md#六仓库级-skills-索引) | 新增工作流、新增 RSI 选题、发版回滚、数据库迁移 |

## 从理解到使用，再到迭代

理解时从目标和架构到实际接口。使用时从工作流发现到任务快照、Trace 和产物。迭代时从真实 Trace 到最小修改、独立评测和发布回执，再把新结论更新回架构与路线。页面之间互相链接，Agent 可以从问题、代码或回执任一侧找到另外两侧。

## 各类事实的维护位置

| 事实 | 权威来源 |
| --- | --- |
| 目标的来历、早期方案、评审推翻过什么 | [历史方案](history/original-plan.md)。保留当时的结论和背景 |
| 今天源码支持什么 | 实际代码、迁移、类型和回归测试。[现行架构](architecture.md)是阅读入口 |
| 当前运行什么、任务做到哪 | 在线 API、数据库与发布指针。发布历史只记录对应时点 |
| 哪些验收实际做过 | [结构化回执](evidence/2026-11-21.json)和[对应发布记录](history/releases.md) |
| 待实现和待验证 | [路线与差距](roadmap.md) |

## 如何维护

- 修改接口、迁移、执行权限、评测或发布时，在同一变更更新对应文档及代码入口。
- 每次发版或完成关键验收，记录基线、候选、环境、实际检查、结果、仍待验证的范围。回执最少要能关联代码和复现方法。
- 设计变化写入[决策记录](decisions.md)并说明生效范围。历史原始方案留作档案。
- 可重现的输入放在测试或脱敏回执，运行状态留在 PostgreSQL，原始日志和临时文件留在 `.local/`。仓库中的长期知识不依赖个人聊天、绝对本机路径或私有原始日志。
