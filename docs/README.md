# AAP 项目知识库

[项目首页](../README.md) · [Agent 开发入口](../AGENTS.md) · [工程 Harness 与上下文地图](harness.md)

这里保存 AAP 的原始设计、现行契约、操作方法和验收证据。新 Agent 只需检出仓库即可理解项目。使用模型、数据库或 ACP 能力时，再按运行手册连接相应环境。

先看 [工程 Harness 与上下文地图](harness.md)：它按新增工作流、修改任务契约、扩展 RSI 选题、改动 CLI 观测面、发布与回滚等任务类型给出读取顺序、模块边界红线、Windows 无控制台执行契约、迁移不可变契约和验证命令速查。需要更深的系统全貌时再展开[现行架构](architecture.md)。

**当前形态（必读）**：AAP 现在是 **CLI-First 后端平台**——`@aap/sdk` 是唯一程序接入核心，`aap` CLI 是薄接入层，前端工作台（UIG）已移除，观测面由 `aap status` 的终端 DAG 承担。内置工作流 6 个（`mv.excerpt.v1` / `local.jsonl-summary.v1` / `local.llm-brief.v1` / `agent.lead-orchestrate.v1` / `agent.code-worktree.v1` / `agent.code-review.v1`）。迁移共 17 份，全部只追加；其中 `013` / `015` / `016` 对应的子系统已移除，表结构按契约保留但无读写方，完整清单见[现行架构的「已移除子系统与保留的迁移」](architecture.md#已移除子系统与保留的迁移)。M1–M7 的双通道不可变上线与 UIG 独立发版是**当时**的事实，回执保留在[版本与验收](history/releases.md)；本仓库当前不存在那些子系统代码。

| 想做什么 | 从哪里开始 | 接着核对 |
| --- | --- | --- |
| 快速部署、CLI 闭环与外部 Agent 接入 | [使用指南](usage-guide.md) | [CLI 命令行手册](cli.md)、[操作手册](operations.md) |
| 浏览器与桌面 MCP 能力规格与评测 | [Browser Use 能力规格](browser-use-spec.md) | [Computer Use 能力规格](computer-use-spec.md)、[MCP 目录](../mcp/README.md) |
| 评审首版任务交付 MVP | [AAP 首版任务交付领域设计](ddd-delivery-v1.md) | 领域模型、四阶段协议、T3 角色、建设顺序和验收用例 |
| 设计和组合工作流 | [AAP 工作流组合与分支设计 V1](workflow-composition-v1.md) | 三类定义、版本快照、DAG 分支规则和两个代码交付例子 |
| 按任务类型定位入口与边界 | [工程 Harness 与上下文地图](harness.md) | [Agent 工作方法](agent-workflow.md)、[现行架构](architecture.md) |
| 理解系统和边界 | [现行架构](architecture.md) | [最初的方案](history/original-plan.md)、[路线与差距](roadmap.md)、[已移除子系统与保留的迁移](architecture.md#已移除子系统与保留的迁移) |
| 派单、接入 SDK、CLI、运行或恢复 | [操作手册](operations.md) | [CLI 命令行手册](cli.md)、[SDK 接口](../packages/sdk/src/index.ts) |
| 开发、委派、评测或自迭代 | [Agent 工作方法](agent-workflow.md) | [源代码入口](../AGENTS.md)、[版本与验收](history/releases.md) |
| 受控编码、评审与自举（M3） | [工程 Harness 的 v12 能力](harness.md#十三m3v12自举研发闭环与-trace-钻取) | [编码与评审](../src/orchestration/code-workflow.ts)、编排与自举核验（已移除）、[操作手册](operations.md#m3-受控编码与-trace-钻取运维) |
| 全链路 Trace 钻取（M3） | [工程 Harness 的 v12 能力](harness.md#十三m3v12自举研发闭环与-trace-钻取) | [Trace 钻取仓储](../src/postgres/trace-tree.ts)、[操作手册的排查命令](operations.md#m3-受控编码与-trace-钻取运维) |
| 多 Worker 池、零停机迁移护栏与受控优化器（M4） | [工程 Harness 的 v13 能力](harness.md#十四m4v13多-worker零停机迁移护栏与受控优化器) | [多 Worker 池](../src/postgres/workers.ts)、[迁移静态门禁](../scripts/check-migration-safety.mjs)、多轨优化器（已移除） |
| 高并发本地底座（M5 余留能力） | [工程 Harness 的 v14 能力](harness.md#十五m5v14高并发本地底座) | [服务装配](../src/server/main.ts)、盲测并发类型（已移除） |
| 底座收敛与 RSI v8 治理（M7） | [工程 Harness 的 v17 能力](harness.md#十六v17m7底座收敛rsi-治理闭环与路由分域) | [canonical 底座](../packages/core/src/canonical.ts)、[工作流注册表](../src/orchestration/workflow-registry.ts)、[RSI 治理迁移](../migrations/017_rsi_governance_and_ledgers.sql) |
| 已移除子系统（UIG / 多版本开发 / 集成合流 / 自动放行 / 插件 / 锦标赛） | [已移除子系统与归档口径](harness.md#十七已移除子系统与归档口径) | [现行架构的对照表](architecture.md#已移除子系统与保留的迁移) |
| 查线上版本与历史证据 | [版本与验收](history/releases.md) | [结构化回执](evidence/2026-11-21.json)、在线 `GET /api/v1/version` |
| 复盘十一天里改了什么、每笔为什么改 | [全量改动审计](history/change-audit-2026-12.md) | 355 个提交的规模、动机与留存率，含被推翻的 43.6% |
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
- 移除子系统时，同一变更里同步：代码、`TCB_IMMUTABLE_PATHS`、本页与[现行架构](architecture.md)的模块表、[Harness 的归档口径](harness.md#十七已移除子系统与归档口径)。`check-docs` 会校验正文路径，引用已删除对象必须同行写明「已移除 / 已归档」。
- 可重现的输入放在测试或脱敏回执，运行状态留在 PostgreSQL，原始日志和临时文件留在 `.local/`。仓库中的长期知识不依赖个人聊天、绝对本机路径或私有原始日志。
