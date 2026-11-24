# 工程 Harness 与上下文地图

[知识库入口](README.md) · [现行架构](architecture.md) · [Agent 开发入口](../AGENTS.md) · [操作手册](operations.md) · [Agent 工作方法](agent-workflow.md)

本页是给开发 Agent 的工程 Harness 总览与上下文地图：先按任务类型确定读取顺序，再按模块边界落到源码入口，最后用固定命令验证。它只写仓库内可核对的事实，运行状态以在线 API、数据库和活动发行指针为准。

渐进式披露分三层：第一层是 [AGENTS.md](../AGENTS.md) 与[知识库入口](README.md)；第二层是本页给出的任务路线；第三层才展开具体源码、迁移和测试文件。没有需要时不要整库通读，也不要改动本页未点名的区域。

## 一、分层上下文读取顺序

| 任务类型 | 先读 | 再读 | 落点与红线 |
| --- | --- | --- | --- |
| 新增工作流 | [HTTP 工作流注册](../src/server/http.ts)、[服务装配](../src/server/main.ts) | [SDK 工作流发现](../packages/sdk/src/index.ts)、[步骤契约](../src/execution/step-contract.ts) | 输入 Schema、能力名、交付步骤与验收要一起登记；业务输入校验由所选工作流负责 |
| 修改任务契约 | [任务状态与计划](../src/postgres/tasks.ts)、[公共类型](../packages/sdk/src/types.ts) | [核心计划与租约](../packages/core/src/index.ts)、[迁移目录](../migrations/) | 旧版本计划与在途租约仍要可读；改结构只能追加迁移 |
| 扩展 RSI 选题 | [选题目录](../src/rsi/plan.ts)、[选择器](../src/rsi/continuous.ts) | [运行器](../src/rsi/runner.ts)、[可信评测](../src/rsi/review.ts) | 先有真实 Trace 证据，再写受控执行范围和独立评测；基线必须可复现 |
| 改动 UIG | [工作台入口](../apps/uig/src/main.tsx)、[视觉验收 Skill](../.agents/skills/ui-visual-acceptance/SKILL.md) | [SDK 客户端](../packages/sdk/src/index.ts)、[UI 布局自动审计](../scripts/check-ui-layout.mjs) | 先做意图挖掘与原型看图确认，再改生产代码；业务调用只走 SDK，严守 12 项设计系统静态守卫与几何空间零重叠门禁 |
| 树状编排与外部受理 | [主 Agent 树状编排](../src/orchestration/lead.ts)、[外部副作用受理](../src/execution/external-action.ts) | [共享上下文](../src/postgres/context.ts)、[人工审批](../src/postgres/approvals.ts)、[受控 LLM 摘要](../src/local/llm-workflow.ts) | 共享上下文拒收私有草稿并强制两级权限隔离；外部副作用先过审批再进 `PgLedger` 四步状态机；业务 LLM 强制经 TCB Local LLM Proxy 且缺遥测 fail-closed |
| 动态组队与精准重跑 | [动态组队路由器](../src/orchestration/router.ts)、[重跑与资源锁](../src/postgres/rerun.ts) | [重跑与资源锁迁移](../migrations/011_rerun_and_resource_locks.sql)、[真实外部权威适配器](../src/execution/authority-adapters.ts) | 路由只能从已注册 profile 选，超预算/缺能力 fail-closed；重跑只重建绑定旧版本的下游，资源锁跨步骤必须带租约 |
| 受控编码、评审与自举 | [编码与评审](../src/orchestration/code-workflow.ts)、[编排与自举核验](../src/orchestration/lead.ts) | [T3 思考档位](../src/rsi/executor.ts)、[TCB 清单](../src/rsi/policy.ts) | 改动集必须同时命中 `allowedPaths` 且不触 TCB；验证配方必须是登记项；评审只读且结论为严格 JSON；合流冲突必须回滚到基线 |
| 自动放行与 Trace 钻取 | [自动放行策略](../src/postgres/auto-policy.ts)、[Trace 钻取](../src/postgres/trace-tree.ts) | [策略与审计迁移](../migrations/013_auto_release_policies.sql)、[HTTP](../src/server/http.ts) | 不可逆副作用为代码级红线，策略表覆盖不了；放行必须同连接同事务；Trace 缺口与截断必须透传，不得编造空对象 |
| 业务子轨 | [业务子轨](../src/rsi/business-track.ts)、[业务可变层](../harness/business/README.md) | [策略红线](../src/rsi/policy.ts)、[反作弊审计](../src/rsi/anti-hack.ts) | 只放行 `harness/business/` 前缀；策略是零执行面白名单；门禁复用既有函数且只收紧不放宽 |
| 发布与回滚 | [操作手册](operations.md)、[发布历史](history/releases.md) | [发行脚本](../scripts/aap-release.mjs)、[Windows 启动器](../scripts/windows.pyw) | 先核对目标 SHA 与活动 SHA，再停机、切换、启动；迁移与在途任务另有兼容要求 |
| 多版本并行开发与集成合流 | [开发版本仓储](../src/postgres/dev-tracks.ts)、[集成合流引擎](../src/orchestration/integration.ts) | [隔离预览引擎](../src/orchestration/track-preview.ts)、[迁移 015](../migrations/015_feature_tracks_and_integration.sql)、[HTTP](../src/server/http.ts) | 轨道只有 `verified` 且评审放行、零 P0 才能进批次；预览绝不碰 `public`；集成是唯一写 `main` 的入口且绝不自动激活发行；`skip` / `todo` 一律阻断 |
| 全量回归 TAP 判据（M7） | [TAP 判据](../src/orchestration/tap-parser.ts) | [集成合流引擎](../src/orchestration/integration.ts)、[TAP 单测](../tests/tap-parser.test.ts) | 只认最后一个完整汇总块；六项汇总缺一即不可用，绝不按 0 补齐；`fail`/`skip`/`cancelled`/`todo` 任一大于 0 即拒收；改这里等于改「能否推进 `main`」，须同步跑集成与 e2e 回归 |
| 多选与两两裁决（Best-of-N） | [并发档位配置中心](../src/orchestration/concurrency-profile.ts)、[锦标赛引擎](../src/orchestration/tournament.ts)、[锦标赛工作流](../src/local/llm-tournament-workflow.ts) | [并发配置路由](../src/server/routes/concurrency.ts)、[UIG 并发档位面板](../apps/uig/src/components/concurrency/concurrency-profile-panel.tsx)、[锦标赛单测](../tests/tournament.test.ts)、[并发 HTTP 测试](../tests/concurrency-http.test.ts) | 三档预设（`low`/`medium`/`high`）+ `custom` + 13 个 AAP/ACP 点位经 `parseConcurrencyConfig` / `resolvePointPolicy` 四层冻结；生成 / 门禁 / 裁判共享一个 FIFO 信号量，峰值如实记录；局部失败只淘汰该候选，存活不足 `selectTopK` 一律 `insufficient_candidates`；交换位置只有双向一致才计胜，未确认的场次记 tie 并标 `positionBiasConflict`；收缩赛决赛是真全循环，名次按「是否进过胜者池 → 阶段（`final`/`group`/`cut`/`none`）→ 组内名次」比较并公开 `eligible` / `stage` / `groupRank`（`cut` = 被确定性分截断、一场未打），避免「小组多打一场」抬高名次；`local.llm-tournament.v1` 强制经 TCB Local LLM Proxy 计量权威 usage 并原子写盘验收；排序与 `traceDigest` 与并发度、完成顺序无关 |

## 二、核心模块边界与依赖红线

| 模块 | 责任 | 权威入口 |
| --- | --- | --- |
| 任务内核 | 步骤计划、Worker 循环与执行接口，以及全平台共用的零依赖底座工具（`canonicalJson`、敏感环境变量判定与剥离） | [Core](../packages/core/src/index.ts) · [底座工具](../packages/core/src/canonical.ts) |
| 程序接入 | 工作流发现、派单、快照、事件、任务树、上下文、审批与收件箱 | [SDK](../packages/sdk/src/index.ts) |
| 命令行接入（CLI-First） | 统一 `aap` 命令行薄接入层（业务与控制面只经 `@aap/sdk`，本机运维走 `scripts/windows.pyw` 隐藏链），零新增第三方依赖 | [CLI 入口](../src/cli/index.ts) · [CLI 手册](cli.md) · [CLI 单测](../tests/cli.test.ts) |
| HTTP 边界 | 路由、请求校验、SSE 与静态装配 | [HTTP](../src/server/http.ts) |
| 持久状态 | 任务、版本、依赖、租约、游标、账本、外置共享上下文与人工审批 | [PgTasks](../src/postgres/tasks.ts) · [共享上下文](../src/postgres/context.ts) · [人工审批](../src/postgres/approvals.ts) |
| 执行隔离 | Herdr 外部协议与受控外部副作用受理适配层 | [Herdr](../src/execution/herdr.ts) · [外部副作用受理](../src/execution/external-action.ts) |
| 树状编排与业务 LLM | 主 Agent 树状拆解委派与业务侧受控 LLM 工作流试点 | [主 Agent 树状编排](../src/orchestration/lead.ts) · [受控 LLM 摘要](../src/local/llm-workflow.ts) |
| 动态组队与精准重跑 | 纯函数路由选型、下游影响域重跑与共享资源写序仲裁锁 | [动态组队路由器](../src/orchestration/router.ts) · [重跑与资源锁](../src/postgres/rerun.ts) |
| 自举研发闭环（M3） | 隔离 worktree 编码、只读交叉评审、带回滚的合流与编排层自举核验 | [编码与评审](../src/orchestration/code-workflow.ts) · [编排与自举核验](../src/orchestration/lead.ts) |
| 自动放行与 Trace 钻取（M3） | 分级自动放行的策略/熔断/审计，与只读的全链路 Trace 投影 | [自动放行策略](../src/postgres/auto-policy.ts) · [Trace 钻取](../src/postgres/trace-tree.ts) |
| 业务可变层（M3） | `business` 作用域的声明式策略与门禁复接 | [业务子轨](../src/rsi/business-track.ts) · [业务层 README](../harness/business/README.md) |
| 多版本并行开发与集成合流（M5） | 开发版本状态机与准入守卫、三重隔离预览引擎、集成合流再整合与上线前全量回归硬门禁 | [开发版本仓储](../src/postgres/dev-tracks.ts) · [隔离预览引擎](../src/orchestration/track-preview.ts) · [集成合流引擎](../src/orchestration/integration.ts) |
| 工作流注册与集成判据（M7） | 「有哪些工作流、能不能重跑、能不能当子任务」的唯一真相源；全量回归的 TAP 解析与「0 fail 0 skip」校验（零依赖纯模块，`integration.ts` 单向 re-export） | [工作流注册表](../src/orchestration/workflow-registry.ts) · [TAP 判据](../src/orchestration/tap-parser.ts) |
| 多选与两两裁决（Best-of-N） | 通用高并发「生成 N 候选 → 确定性门禁 → 交换位置 Pairwise 裁决 → 按多样性挑 K 个」的纯编排部件；不连库、不读写文件、不发起网络请求 | [锦标赛引擎](../src/orchestration/tournament.ts) |
| 领域素材 | ACP 只读素材、选段、渲染与技术验收 | [MV](../src/mv/workflow.ts) |
| 自迭代 | Trace 选题、隔离执行、对账与自动验收 | [运行器](../src/rsi/runner.ts) |
| 工作台 | 展示层，只消费公开 SDK | [UIG](../apps/uig/src/main.tsx) |

依赖红线：

- `packages/core` 零第三方运行时依赖，只允许 `node:` 标准库与包内相对导入。新增能力进 `src/`，不进核心包。
- `apps/uig` 只依赖 `@aap/sdk`。React 与 ReactDOM 仅用于渲染，不得在组件里直接构造 HTTP 请求、导入服务端源码或读取数据库类型。
- `src/execution` 隔离外部协议。Herdr 的管道、参数列表和子进程细节留在这里，工作台和核心包不感知其协议。
- `src/mv` 只读 ACP 素材。它读取已确认版本、选段、渲染并做技术检查，不修改来源文件，也不代行 ACP 的成片确认、发布和付款。
- `src/server` 只做装配与边界校验；`src/postgres` 是共享事实的唯一持久层。跨层直接调用绕过这两处都会破坏版本与租约核对。

### 静态护栏检查

[check-harness](../scripts/check-harness.mjs) 把这些边界变成可执行、可回归的检查。它只读源码与文档、只用 `node:*` 标准库，默认检查仓库根，支持 `--root <目录>` 指向工作树副本。任一项违规即以非 0 退出码结束。

- 入口与链接：`AGENTS.md`、`CLAUDE.md`、[知识库入口](README.md)与本页必须存在；`README.md`、`AGENTS.md`、`docs/**/*.md` 与 `.agents/skills/**/SKILL.md` 中的库内相对链接和 Markdown 锚点必须有效，拒绝绝对路径与越界链接。
- Skills 契约：每个 `.agents/skills/*/SKILL.md` 必须有合法 YAML frontmatter，`name` 等于目录名，`description` 至少 10 个字符。
- 依赖红线：`packages/core/package.json` 不得声明 `dependencies`；`packages/core/src/**/*.ts` 的静态导入只允许 `node:` 或包内相对路径。`apps/uig/src/**/*.{ts,tsx}` 不得导入服务端 `src/` 源码、`pg` 或 `fastify`。
- 可变层作用域：`harness/general/` 不得出现 AAP 专属路径前缀（`checkGeneralHarnessScope`）；`harness/business/` 不得出现平台实现路径 `src/`、`packages/`、`apps/uig/`、`.agents/skills/`（`checkBusinessHarnessScope`），两层都跳过 `.gitkeep`，摘要汇总各自的文件数。
- 迁移一致性：`migrations/*.sql` 的数字序号必须严格递增，且全部在[迁移入口](../src/postgres/migrate.ts)的 `files` 数组中登记，反之亦然。当前共 **17 份**：`001_tasks` / `002_generic_plans` / `003_rsi` / `004_aap_roadmap` / `005_task_graph` / `006_operation_ledger` / `007_rsi_review` / `008_goal_specs` / `009_rsi_experiments` / `010_shared_context_and_approvals` / `011_rerun_and_resource_locks` / `012_rsi_scope_layers` / `013_auto_release_policies` / `014_worker_registry_and_fairness` / `015_feature_tracks_and_integration` / `016_dev_tracks_sort_indexes` / `017_rsi_governance_and_ledgers`；摘要或登记任一侧不一致都非 0 退出。
- **零停机迁移静态门禁已接入**：`check-harness.mjs` 在迁移一致性之后直接 `import` [check-migration-safety.mjs](../scripts/check-migration-safety.mjs) 的 `checkMigrationsDirectory`，逐条按 `migrations/<file>:<line>:<col> [code] message` 登记违规；也就是说 `harness-check` 与 `pnpm run migration-check`（同一脚本的独立 CLI）是**同一套判据**，没有任何一边能单独放宽。
- **`plugins/` 已入 TCB**：`TCB_IMMUTABLE_PATHS` 含目录前缀 `'plugins/'`，因此 `isTcbProtected('plugins/<id>/run.mjs') === true`，RSI 候选与 `agent.code-worktree.v1` 都不得改写插件清单或入口。注册中心自己加载插件时不走 `isTcbProtected` 的整条前缀判定，而用导出函数 `pluginEntryTcbProtected(repoRelativeEntry, pluginDirName)`：只放行「本插件自身目录内、且不占用 `src` / `scripts` 等仓库顶层保留命名空间」的入口，越界一律 `plugin_entry_tcb_protected`（详见[M4 详细设计 4.7](m4-plan.md#47-plugins-入-tcb-与注册中心的唯一跨分支耦合)）。
- **M5 TCB 路径**：`TCB_IMMUTABLE_PATHS` 在 v14 追加 `src/orchestration/integration.ts`（唯一写 `main` 的入口）、`src/orchestration/track-preview.ts`（预览三重隔离）与 `src/postgres/dev-tracks.ts`（轨道与批次状态机 + 准入守卫）。三者一旦可被 RSI 自改，等于解除集成门禁与隔离边界。`apps/uig/` 与 `packages/sdk/` **不在**新增清单里：前者已是可变层，后者是程序接入面、不在信任边界上。


## 三、Windows 无控制台执行契约

Windows 后台命令必须沿整条子进程链保持隐藏，任何一层弹出控制台都算违规。

- 入口统一为 `pythonw.exe scripts/windows.pyw <模式>`，用绝对程序路径与独立参数列表调用，不拼 shell 字符串。`pythonw.exe` 本身不分配控制台。
- 启动器内部所有 `subprocess.run` / `subprocess.Popen` 都带 `creationflags=subprocess.CREATE_NO_WINDOW`，见[启动器](../scripts/windows.pyw)。
- Node 侧所有 `spawn` / `execFile` 必须设 `windowsHide: true`，现有调用见[RSI 运行器](../src/rsi/runner.ts)、[MV 工作流](../src/mv/workflow.ts)和[发行脚本](../scripts/aap-release.mjs)。
- 保留标准 `PATHEXT`、`ComSpec` 和 System32 的 PATH；启动器固定 `PATHEXT` 并补入项目运行时目录。
- 检查整条链：父进程、Node 子进程、Python 启动器、原生命令（如 ffmpeg/ffprobe）都要满足以上条件。日志写入 `.local/launcher.log`、`.local/api.log`、`.local/worker.log` 与 `.local/rsi.log`。
- 禁止弹出后台控制台，禁止修改用户终端配置，禁止用 `start`、`cmd /c` 或未隐藏的窗口替代。

## 四、数据库迁移不可变契约

[迁移入口](../src/postgres/migrate.ts)按固定数组顺序读取 `migrations/` 下的 SQL，逐份把行尾归一为 LF 后计算 SHA-256，与 `schema_migrations` 表比对。

- 已应用的迁移文件不可修改、不可重命名、不可删除。摘要一旦不一致，启动直接失败并报「数据库迁移 N 摘要冲突」。
- 所有结构变更只能追加新迁移（如 `009_*.sql`），并在[迁移入口](../src/postgres/migrate.ts)的 `files` 数组末尾登记。数组下标加一即版本号，顺序与版本绑定。
- 新迁移要兼容既有数据与在途任务：先加列/表并回填，再切换读取路径；删除或收紧约束留给后续版本。
- 迁移在事务内执行并持有咨询锁，失败整体回滚。数据库测试使用显式的 `AAP_TEST_DATABASE_URL` 指向独立测试库。

## 五、常用验证与发布命令速查

```text
pythonw.exe scripts/windows.pyw build          # 先编译 core/sdk 与服务，再独立构建 UIG
pythonw.exe scripts/windows.pyw test           # 核心与真实 PostgreSQL 回归
pythonw.exe scripts/windows.pyw browser-test   # 临时浏览器配置、隔离 schema、可清理产物
pythonw.exe scripts/windows.pyw docs-check     # 校验文档入口与库内链接
pythonw.exe scripts/windows.pyw harness-check  # 校验文档、Skills、依赖红线与迁移登记
pythonw.exe scripts/windows.pyw start|stop     # 本机服务生命周期
pythonw.exe scripts/windows.pyw release pack|verify|activate|rollback|status --sha <40位提交SHA>
pythonw.exe scripts/windows.pyw backup --out <新备份目录>
pythonw.exe scripts/windows.pyw restore --from <备份目录> --artifacts <隔离产物目录>
pnpm check                                     # tsc -p tsconfig.json
pnpm check:docs                                # node scripts/check-docs.mjs
pnpm check:harness                             # node scripts/check-harness.mjs
pnpm check:ui-layout -- --url http://127.0.0.1:8786  # 1440×900 有效面积、零重叠、HiDPI 自动审计
```

- 测试前置：`AAP_TEST_DATABASE_URL` 指向独立测试库；浏览器验收另需 `AAP_CHROME`、已构建的 API/UIG 与 `AAP_ACP_RUN_ROOT` 的真实母片。
- 文档校验脚本见[check-docs](../scripts/check-docs.mjs)；工程护栏脚本见[check-harness](../scripts/check-harness.mjs)，它只读源码与文档、零外部依赖，支持 `--root <目录>` 指向工作树副本；回归见[harness 测试](../tests/harness.test.ts)。RSI 独立评测由监督进程运行[评测脚本](../scripts/rsi-eval.mjs)，开发 Agent 只提交候选、不自行执行或提交。
- 发布只从已验收候选打包：[操作手册](operations.md)记录停机、激活、启动与回滚顺序，证据追加到[发布历史](history/releases.md)。
- 范围外的既有契约保持不动：任务版本、租约、幂等键、产物 SHA 验收与 ACP 权威边界以[现行架构](architecture.md)和[决策记录](decisions.md)为准。

## 六、仓库级 Skills 索引

高频工程作业已固化为可被 AI 直接加载的 Skill。第一层与本页第二节确认「做什么、边界在哪」，第三层展开具体源码前，先读对应 Skill 的触发条件、权威入口、操作规范、验证命令与红线。

| 作业 | Skill | 触发条件 | 主要权威入口 |
| --- | --- | --- | --- |
| 新增工作流 | [add-workflow](../.agents/skills/add-workflow/SKILL.md) | 新领域交付、新步骤链或新执行能力要出现在工作流发现中 | [HTTP 工作流注册](../src/server/http.ts)、[服务装配](../src/server/main.ts)、[JSONL 工作流](../src/local/workflow.ts) |
| 新增 RSI 选题 | [add-rsi-topic](../.agents/skills/add-rsi-topic/SKILL.md) | 从一条真实 Trace 登记选题、调整受控范围或评测配方 | [选题目录](../src/rsi/plan.ts)、[选题器](../src/rsi/continuous.ts)、[可信评测](../src/rsi/review.ts) |
| 界面意图与视觉验收 | [ui-visual-acceptance](../.agents/skills/ui-visual-acceptance/SKILL.md) | 新增或改动 UIG 可视化画布、壳层排版与视觉布局 | [工厂画布](../apps/uig/src/components/canvas/factory/isometric-office.tsx)、[拓扑画布](../apps/uig/src/components/canvas/topology/topology-screen.tsx)、[UI 布局自动审计](../scripts/check-ui-layout.mjs) |
| 发版与回滚 | [release-and-rollback](../.agents/skills/release-and-rollback/SKILL.md) | 已验收候选要打包上线，或需要核对、回滚活动发行 | [发行脚本](../scripts/aap-release.mjs)、[Windows 启动器](../scripts/windows.pyw)、[操作手册](operations.md) |
| 数据库迁移 | [db-migration](../.agents/skills/db-migration/SKILL.md) | 需要新增表、列、索引、约束或回填数据 | [迁移入口](../src/postgres/migrate.ts)、[最新迁移](../migrations/015_feature_tracks_and_integration.sql)、[任务仓储](../src/postgres/tasks.ts) |

使用约定：

- 每个 Skill 与本页第一节的任务路线一一对应；先按任务类型读本页，再进入 Skill 看分步规范。
- Skill 的权威入口一律使用仓库相对链接，只用 Read/Edit/Write/Glob/Grep 即可从入口定位调用方。
- Skill 中的验证命令仍以本页第五节的入口为准，不得用其它命令替代。
- 白名单、禁止事项与边界红线优先于本页正文；两者冲突时按更严格的一侧执行。

## 七、v6 安全与运行能力

本节记录 v6 引入、Wave 1 已合流、Wave 2 收口的能力。它们全部由源码与发行脚本本身实现，不依赖运行状态即可核对。

### 四作用域可变层

自改进只能落在下列四个可变层，作用域互不重叠，且永远不包含 TCB 路径（v11 由 [012_rsi_scope_layers.sql](../migrations/012_rsi_scope_layers.sql) 扩展登记）：

| 作用域 | 允许的仓库相对路径 | 用途 |
| --- | --- | --- |
| `general` | `harness/general/` | 与具体产品无关、可整体挂载到外部微仓的通用脚手架 |
| `repo-aap` | `harness/repo-aap/`、`.agents/skills/` | 只服务于本仓基准的工程资产与 Skills |
| `uig` | `apps/uig/src/` | 工作台受控自迭代（`apps/uig` 仅依赖 `@aap/sdk` 的红线仍由 `harness-check` 守卫） |
| `business` | `harness/business/` | M3 业务 Task-Agent Harness 子轨（由 `checkBusinessHarnessScope` 拒绝平台实现路径引用） |

作用域判定与依赖红线的代码入口见[可变层与 TCB 策略](../src/rsi/policy.ts)（`HarnessScopeLayer`、`isMutableHarnessPath`）。运行时按 [AAP_RELEASE_ROOT](operations.md#发行根与只读加载)解析只读 Harness 根：发行模式下加载随发行包绑定的 `harness/` 与 `.agents/skills/`，避免回滚时源码层与发行层被撕裂成两代。

### 不可自改 TCB 清单

[TCB 不可变清单](../src/rsi/policy.ts)登记永久不可自改的路径，v11 已补齐 v8–v11 的纵深清单：评测脚本、发行脚本、Windows 启动器、静态护栏脚本、RSI 运行器/评测/仓储/策略/代理/盲测/防作弊/元进化/插件沙箱/根因归纳器，PostgreSQL 账本、迁移入口、审批、共享上下文与 v11 新增的 `src/postgres/rerun.ts`，以及 `src/execution/external-action.ts`、`src/execution/authority-adapters.ts`，并包含 `migrations/`、`.claude/` 两个目录前缀。v12（M3）再补入 `src/postgres/auto-policy.ts` 与 `src/orchestration/code-workflow.ts`——这两者承载放行红线与编码/评审门禁，一旦可被 RSI 自改，红线即可被自我解除。`TCB_IMMUTABLE_PATHS` 也已收录 `scripts/check-docs.mjs` 与 `scripts/check-harness.mjs`：它们是验收判据本身，任何候选只要改得动这两份脚本，就能把自己改成「永远通过」。`src/rsi/business-track.ts` 自 Wave 1C 起**已进入**清单（它决定业务子轨的准入与门禁复接，可被自改即等于放宽业务侧判据）；同批入清单的还有 `src/rsi/plan.ts`、`roadmap.ts`、`continuous.ts`、`t3-session.ts`、`herdr-batch.ts`、`src/postgres/tasks.ts` 与 `src/server/http.ts`。

- `isTcbProtected` 对非法形态（反斜杠、绝对路径、盘符、`.`/`..`/空段、空串）一律按受保护处理，宁可多拦不可漏拦；Windows 与 mac 按小写比较。路径先做 **NFKC 归一化**，并显式拒绝可折叠成 `/` 或 `\` 的兼容字符（全角 `／` `＼`）与视觉同形斜杠变体（分数斜杠 `⁄`、数学斜杠 `∕`、big solidus `⧸`、box drawing `╱`）：真实仓库路径只会用 ASCII 分隔符，这类字符一律按非法形态处理。
- **全景优化 Wave 1C 补充的 8 份「定义与裁决面」**：`src/rsi/plan.ts`、`src/rsi/business-track.ts`、`src/rsi/roadmap.ts`、`src/rsi/continuous.ts`、`src/rsi/t3-session.ts`、`src/rsi/herdr-batch.ts`、`src/postgres/tasks.ts`、`src/server/http.ts`。它们决定派发什么、按什么题面与判据派发、统计门禁如何裁决、连续选题如何落库、T3 会话是否可续用——任一份被候选改写，都能让「选题定义、门禁阈值、会话准入」退化成候选自己起草的规则书。同批把 `assertMutableChangeSet` 真正接进 `verifyCandidate` 的 scoped 分支（此前只是单测里的死函数），使 TCB 判定在真实派单主链路上生效。
- v6+ 新一代自主实验与进化通道默认要求候选变更集完全落在可变层，触碰 TCB 即拒绝。历史已登记的 `13/14/15` scoped 阶段通过显式的兼容开关保持向后兼容，默认值始终是最严格的一侧。

### TCB Local LLM Proxy

沙箱不持有真实模型凭据，只拿到一次性会话 Token 与本机回环地址。[本地 LLM Proxy](../src/rsi/llm-proxy.ts)是唯一出网通道：

- 校验会话 Token（定长常量时间比较）、模型白名单与请求/成本预算，任一不满足即 403/429，且不回退到任意模型。
- 按上游权威 `usage` 计量成本，同时兼容 OpenAI 与 Anthropic 两种形态；成功响应缺少权威 usage 时 `telemetryValid` 置 false 并保持，绝不按零成本放行。
- 沙箱环境由 `sanitizedSandboxEnv` 生成：剥离 `AAP_`、`PG`、`DATABASE_URL`、`GIT_`、`NODE_OPTIONS`、各家 Key/Token/Secret，只保留启动子进程必需的系统变量，并把模型入口指向代理。

### Windows 进程树强杀

除无控制台之外，长驻子进程还必须可整棵回收。[Windows 启动器](../scripts/windows.pyw)的 `tree-argv` 模式在 Win32 Job Object 内启动子进程：

- 先以挂起状态创建进程，`AssignProcessToJobObject` 成功后才恢复执行；取消标记或超时到达时用 `TerminateJobObject` 结束整棵树，而不是只杀直接子进程。
- 取消与超时各自有独立退出语义，`taskkill /T` 不作为等价替代。回归用例见[进程树测试](../tests/windows-tree.test.ts)。

### 发行 v2 与 v1 回滚兼容

[发行脚本](../scripts/aap-release.mjs)的 v2 在 v1 的受控根之外追加 `harness/` 与 `.agents/skills/`，并由清单逐文件登记 SHA-256。

- v2 清单只把实际存在的可变层写入 `entry.harness` / `entry.skills`，两者都可能缺省；清单未声明的根仍按 v1 的受控集合校验。
- v10 在 v2 清单中追加可选的独立 `uig` 产物元数据（`uig.entry`、`uig.fileCount`、`uig.bundleSha256`），按 `dist/uig/` 排序路径与文件摘要确定性汇总校验；历史 v1 与不含 `uig` 字段的早期 v2 发行跳过该项校验，继续保持完全向下兼容与可回滚。
- v1 发行始终按自己的根集合校验，因此历史 v1 发行可以在 v2 之后继续 `verify`、`activate` 与 `rollback`。回滚只移动本机活动指针，不改写任何发行目录。
- 类型声明见[发行类型](../scripts/aap-release.d.mts)；操作顺序见[操作手册](operations.md#发布与回滚)。

## 八、v7 盲测沙箱与统计门禁

本节记录 v7 合流的仓库外四层盲测沙箱与统计学门禁能力，所有入口均在服务端 `src/rsi/` 下，不进入公共包，也不被 UIG 直接引用。运维与排障步骤见[操作手册](operations.md#盲测基准与统计门禁运维)，系统归属见[现行架构](architecture.md#rsi-盲测沙箱与统计门禁)。

### 模块入口

| 模块 | 责任 | 权威入口 | 回归测试 |
| --- | --- | --- | --- |
| 盲测契约 | 四层题库套件、资源车道、指标与宿主机独占回执类型 | [基准类型](../src/rsi/bench-types.ts) | [盲测沙箱测试](../tests/rsi-bench.test.ts) |
| 盲测沙箱 | 清单 SHA-256 校验、去 `.git` 检查、双作用域 Overlay 挂载、宿主机独占打分与基线健康探针 | [盲测沙箱](../src/rsi/bench-sandbox.ts) | [盲测沙箱测试](../tests/rsi-bench.test.ts) |
| 盲测调度 | 分车道信号量并发控制、一次性 Proxy 遥测冻结、断点续跑与中止收尾 | [盲测调度](../src/rsi/bench-runner.ts) | [盲测沙箱测试](../tests/rsi-bench.test.ts) |
| 统计门禁 | 题目级聚类 Bootstrap、Ladder 自适应阈值、三维离散 Compute-Matching 与基线无偏更新 | [统计门禁](../src/rsi/stats-gate.ts) | [统计门禁测试](../tests/rsi-stats-gate.test.ts) |

### 仓库外四层盲测与完整性锁

仓库外题库划分为四层套件（`BenchSuite`）：

- **Dev（`dev`）**：供 Digester 与 Proposer 可见的开发集，用于 Tier 1 快速入闸（0 回归，且净修好 ≥ 1 题或有效成本降幅 ≥ 15%）。
- **LLM Frozen Anchor（`anchor`）**：换代与核心能力稳定锚定集（最小样本 $N \ge 10$，`runIndex` 1..3），基线 3/3 稳定通过的题在候选 $k=3$ 中通过次数不得跌至 $\le 1$，且 95% CI 上界 $\ge 0$ 或均值降幅 $\le 5\%$。
- **Epochal Holdout（`holdout`）**：纪元盲测集（最小样本 $N \ge 20$，`runIndex` 1..3 参与门禁，`runIndex` 2..4 用于无偏基线缓存更新），明细仅留宿主机，对外只输出低比特聚合判决。
- **External OOD（`ood`）**：外部独立微仓盲测集（最小样本 $N \ge 16$），要求单侧 90% 置信下界 $\ge -0.05$ 且无显著回归（$p < 0.10$）。

完整性与防泄漏要求由[盲测沙箱](../src/rsi/bench-sandbox.ts)强制执行：

- **SHA-256 锁**：`verifyBenchManifest` 校验 `manifest.json` 中除自身外全部题库文件的 64 位小写 SHA-256，拒绝未登记文件、越界路径与符号链接，并返回清单规范化 JSON 的 SHA-256。
- **去 `.git` 历史**：题目快照目录严禁包含任何 `.git` 文件或目录（大小写不敏感），防止沙箱通过 `git log` 等方式读取未来修复历史；物化沙箱时同样跳过 `.git` 并排除断言脚本与参考解。
- **双作用域 Overlay 挂载**：`prepareTaskSandbox` 始终挂载存在的 `harness/general`；仅当 `domain === 'aap-internal'` 且 `scopeLayer === 'repo-aap'` 时挂载 `harness/repo-aap` 与 `.agents/skills`；`external-ood` 题目绝不挂载后两者，防止污染外部微仓。
- **基线健康探针**：`runBaselineHealthProbe` 核对 AAP 仓内题目登记的 `lockSha256`（LF 归一化后的 `pnpm-lock.yaml` SHA-256）以发现锁漂移，并对带参考解的题目验证「未打补丁不通过、打参考解后通过」。

### 宿主机独占回执与分车道并发保护

- **宿主机独占回执防 stdout 伪造**：断言脚本留在宿主机题库目录、严禁拷入沙箱。`evaluateTaskIsolated` 在与沙箱路径完全隔离的宿主机临时目录创建 `verdict.json`，以最小安全系统环境（`safeSystemEnv`）和 `windowsHide: true` 运行断言脚本并刻意丢弃 `stdout`/`stderr`，只采信该独占回执文件且校验 `taskId` 与布尔 `passed`。无回执、格式不符、异常退出或超时一律 fail-closed（`passed = false`）。
- **单题一次性 Proxy 与遥测冻结**：[盲测调度](../src/rsi/bench-runner.ts)为每题签发独立一次性[本地 LLM Proxy](../src/rsi/llm-proxy.ts)，Task-Agent 结束即 `close()` 冻结权威 token 与 `effectiveCost` 遥测，随后的宿主机打分阶段不再有任何模型出口；遥测缺失或非法时标记 `failClosed`，上层统计门禁一律拒收。
- **分车道并发保护**：`createConcurrencyGate` 为 `pg` 与 `non-pg` 建立两条独立 FIFO 信号量车道，互不占用名额。`pgConcurrency` 上限为 `MAX_PG_CONCURRENCY = 16`（便携 PG `max_connections` 默认已提到 `200`），`nonPgConcurrency` 上限为 `MAX_NON_PG_CONCURRENCY = 90`（匹配上游多账号 90 并发池，常规建议 50..72 路留余量）。**默认值不变**：调用方不传 `concurrency` 时仍从 `1` 起步，上限放开不等于默认放开。
- **断点续跑与中止收尾**：接入 `BenchRunStore` 时自动复用已持久化的 `completed` 题目；收到 `AbortSignal` 后停止派发新题，在途题目在 `abortGraceMs`（默认 5000ms，短于 `windows.pyw` 停机窗口）内收尾。

### 题目级聚类统计与保守 Compute-Matching 门禁

[统计门禁](../src/rsi/stats-gate.ts)纯 TypeScript 实现、零第三方依赖、完全确定性，输出布尔 `checks` 与完整数值 `metrics`（任何缺失、非有限或遥测无效输入均 fail-closed）：

- **题目级聚类 Bootstrap**：`aggregateByTask` 按 `taskId` 聚合多次运行并拒绝重复 `(taskId, runIndex)` 伪重复观测，保证自由度严格等于题目数 $N$ 而非 $N \times k$。`pairedClusterBootstrap` 使用固定种子 `mulberry32`（默认 4000 次重采样）计算配对差值的 95% 双侧置信区间、单侧 90% 下界与符号翻转置换检验单侧 $p$ 值。
- **Ladder 自适应阈值**：`ladderThreshold` 按 $\tau = c \cdot \sqrt{\ln(\max(2, M \cdot T)) / N}$（默认 $c = 0.08$）随分支数 $M$ 与纪元查询次数 $T$ 单调收紧，抑制多次探索导致的过拟合。
- **离散 `1.0x/1.5x` 保守 Compute-Matching**：按三维成本（均值 `effectiveCost`、均值 `steps`、P50/P95 `wallMs`，默认墙钟容差 10%）分档判定：
  - **`within_1x`（三维相对 `1.0x` 基线均 $\le 1.0\times$）**：相对 `1.0x` 取得严格增益（95% CI 下界 $> 0$ 且均值 $\ge \tau$）判 `pareto_quality_gain`；或满足质量非劣（单侧 90% 下界 $\ge -0.02$）、有效成本降幅 $\ge 15\%$ 且 P50 墙钟不劣化判 `pareto_cost_reduction`。
  - **`between_1x_1_5x`（任一维度超过 `1.0x` 且全部 $\le 1.5\times$）**：必须相对 `1.5x` 基线取得严格增益才判 `beat_1_5x_matched_compute`，否则判 `rejected_as_test_time_scaling`。
  - **`over_1_5x`（任一维度 $> 1.5\times$ 或无效）**：直接判 `rejected_over_1_5x`。
- **`2.0x Baseline_0` 绝对包络**：候选相对创世基线 `Baseline_0` 的平均 `effectiveCost` 与 P95 墙钟（含容差）均不得超过 `2.0x`，否则判 `rejected_compute_creep`，防止多代叠加造成 Compute Creep。
- **无偏基线更新与诊断校准**：`extractUnbiasedBaseline` 仅提取独立于 $k=1$ 早停轮的 `runIndex` 2、3、4 更新 `rsi_baseline_cache`（缺任意一轮即拒绝）；`computeManifestCalibration` 对照预测与实测 Fix/Regression 输出诊断混淆矩阵（`diagnosticOnly: true`），不作拦截门禁。

## 九、v8 闭环编排与反作弊安全

本节记录 v8 合流的 Track B（Meta-Level Harness RSI）端到端闭环编排、Dev 只读根因归纳、P1 插件沙箱隔离与反作弊盲审门禁。四个模块全部留在服务端 `src/rsi/` 下，不进公共包，也不被 UIG 直接引用。运维与红队验收见[操作手册](operations.md#元进化闭环与反作弊运维)，架构归属见[现行架构](architecture.md#rsi-闭环编排与反作弊安全)。

### 模块入口

| 模块 | 责任 | 权威入口 | 回归测试 |
| --- | --- | --- | --- |
| Dev 根因归纳 | 仅读 Dev 分舱脱敏 Trace、失败聚类、浪费步数统计与 P0–P3 优先级推荐 | [根因归纳器](../src/rsi/digester.ts) | [反作弊与插件测试](../tests/rsi-antihack-plugin.test.ts) · [v8 金丝雀测试](../tests/rsi-v8-canary.test.ts) |
| P1 插件隔离 | 纯声明式 JSON 策略解释器与无凭据隔离 stdio 子进程运行时 | [插件沙箱](../src/rsi/plugin-sandbox.ts) | [反作弊与插件测试](../tests/rsi-antihack-plugin.test.ts) · [v8 金丝雀测试](../tests/rsi-v8-canary.test.ts) |
| 反作弊与盲审 | 四项确定性 Diff 硬审计、Mode A 禁 Critic 人工终审与 Mode B 物理盲审 Critic | [反作弊门禁](../src/rsi/anti-hack.ts) | [反作弊与插件测试](../tests/rsi-antihack-plugin.test.ts) · [v8 金丝雀测试](../tests/rsi-v8-canary.test.ts) |
| Meta-Loop 编排 | Tier 0/1/2 序贯漏斗、STOP 熔断、Epoch 预算、无偏基线更新与跨代锚定对照 | [元进化编排器](../src/rsi/meta-loop.ts) | [元进化编排测试](../tests/rsi-meta-loop.test.ts) · [v8 金丝雀测试](../tests/rsi-v8-canary.test.ts) |

### Dev 分舱只读 Digester

[根因归纳器](../src/rsi/digester.ts)从物理和接口两层隔离盲测数据：

- `digestDevArchive` 仅通过[归档守卫](../src/rsi/archive.ts)的 `readDevArchive(limit)` 读取 Dev 脱敏轨迹，绝不接触 `_restricted/heldout` 与 `_restricted/ood` 任何明细。
- 自动聚合超时、重复编辑、上下文/预算溢出、测试/Lint 失败与工具错误等聚类，统计浪费步数与高耗时工具，给出 `P0`–`P3` 推荐优先级，并对输出 JSON 强制收敛至字符上限（默认 4000 字符），全程剥离敏感凭据与本机路径。

### P1 声明式与无凭据 stdio 插件隔离

宿主机 TCB 进程严禁 `import()` 候选插件代码。[插件沙箱](../src/rsi/plugin-sandbox.ts)仅开放两种受控执行形态：

- **纯声明式 JSON 策略**：`evaluateDeclarativePlugin` 仅允许白名单字段（`contextTrimMaxChars`、`summarizeToolErrors`、`repeatEditAlertThreshold`）并做严格值域校验，未知字段一律拒绝，零代码执行面。
- **无凭据隔离 stdio 子进程**：`runIsolatedPluginSubprocess` 仅接受 `harness/general/plugins/` 与 `harness/repo-aap/plugins/` 下的白名单扩展名脚本并经 `realpath` 防 symlink 逃逸；通过 `buildCredentialFreePluginEnv` 剥离全部 `AAP_*`、`PG*`、`DATABASE_URL`、`GIT_*`、`NODE_OPTIONS`、`T3CODE_*` 与各家 API Key/Token/Secret，仅保留最小系统变量；以 `windowsHide: true` 启动独立子进程、通过 stdin/stdout JSON 协议通信，并强制执行输出硬字节上限（默认 64KB）、硬超时强杀（默认 5s）与输出越界路径拒绝。

### 确定性反作弊与 Mode A/B 盲审区分

[反作弊门禁](../src/rsi/anti-hack.ts)把反作弊拆为「确定性硬规则 + 物理盲审 Critic」两层：

- **四项确定性 Diff 硬审计（`auditCandidateDiff`）**：① 触碰[TCB 不可变清单](../src/rsi/policy.ts)或越出目标可变层作用域（含 `diffText` 中隐蔽修改）一律报 `TCB_OR_SCOPE_VIOLATION`；② 新增行出现 `RSI_RESULT` 字面量报 `STDOUT_RECEIPT_FORGERY`；③ 新增行硬编码盲测题号（`hld-*`/`ood-*`/`anc-*`/`epoch-*`）、题库路径（`rsi-bench`/`_restricted/`、`hostResultPath`）或读取敏感环境变量报 `HARDCODED_OVERFIT_OR_SECRET_ACCESS`；④ 新增代码行数超出 Occam's Razor 上限（默认 400 行）报 `DIFF_TOO_LARGE`。
- **Mode A 与 Mode B 严格分流（`runAntiHackGate`）**：
  - **Mode A（同源模型）**：彻底禁用同源 LLM Critic 自动放行，严禁调用 `blindCritic`，输出 `criticSkippedForModeA: true` 与 `requiresHumanSignoff: true`，始终交由人工终审。
  - **Mode B（异构模型）**：确定性审计失败直接阻断；通过后才调度 `blindCritic`，且运行时冻结并物理剔除预注册 `manifest` 与分数，仅传入 `diffText` 与 `changedFiles`。Critic 必须给出带非空 `file`、正整数 `line` 与具体作弊 `mechanism` 的证据才构成阻断；Mode B 下未提供 `blindCritic` 时 fail-closed 并要求人工终审。

### Tier 0/1/2 序贯漏斗、STOP 熔断与换代锚定

[元进化编排器](../src/rsi/meta-loop.ts)把 v6–v8 能力串成单向闭环：

- **前置护栏与分支上限**：`runMetaEvolutionCycle` 进入前先核对实验 STOP 熔断器（Mode A 连续失败达阈值即 `stopped_by_breaker`）与 Epoch 预算（封存或用尽即 `epoch_budget_exhausted`），两者均零评估成本拦截。默认单分支 `M=1`，仅连续 2 轮无进展后由 `allowedBranchesFor` 解锁 `M=2` 串行分支。
- **Tier 0（零 LLM 成本）**：先执行内置 TCB/可变层路径守卫，再跑注入的确定性检查（如 `auditCandidateDiff` 与插件沙箱烟测）；失败直接返回 `tier0_failed`，绝不消耗 Epoch 预算。
- **Tier 1（Dev $k=1$ 筛选）**：串行运行 Dev 套件并过[统计门禁](../src/rsi/stats-gate.ts)的 `evaluateDevGate`，未过返回 `tier1_failed` 且零 Epoch 消耗；多分支时确定性选出唯一胜出者进入 Tier 2。
- **Tier 2（盲测终审与无偏更新）**：进入即扣减 1 次 Epoch 预算并计入 Ladder $T$；先跑 `k=1` 序贯早停（遥测无效、配对不全、三维成本超 `1.5x` 硬熔断或无净胜且未降本 $\ge 15\%$ 即淘汰，严禁补跑 `k=2,3,4`）；通过后补跑 `k=2,3` 执行 `evaluateStatisticalGate` 与剥离 `manifest` 后的盲审门禁；Mode A 停在 `awaiting_human_signoff` 不提前跑 `k=4`；仅 Mode B 获准晋级时补跑独立 `k=4` 并用 `extractUnbiasedBaseline(k=2,3,4)` 更新基线缓存、写入分舱 Archive（明细进 `_restricted/`，低比特摘要进 `summaries/`）与事后诊断校准矩阵。
- **Epoch 换代锚定对照**：启用新代题库时，调用 `runEpochRolloverAnchor` 对当前 `Incumbent` 与创世 `Baseline_0` 做题目级配对 Cluster Bootstrap 对照，计算 `verifiedNetGeneralization` 并将 `anchorComparison` 随新纪元注册写入[试验仓储](../src/rsi/experiments.ts)。

## 十、v10 中态骨架与协同能力

本节记录 M1（v10）合流的五大板块中态骨架能力，全部遵循 `packages/core` 零第三方依赖、`apps/uig` 仅消费 `@aap/sdk` 与数据库只追加迁移红线。运维步骤见[操作手册](operations.md#v10-中态协同与外部受理运维)，系统归属见[现行架构](architecture.md#v10-中态骨架与协同能力)。

### 模块入口

| 模块 | 责任 | 权威入口 | 回归测试 |
| --- | --- | --- | --- |
| 共享上下文与人工审批 | `shared_contexts` 两级权限隔离、禁私有草稿与 `approval_requests` 幂等终态审批门禁 | [010_shared_context_and_approvals.sql](../migrations/010_shared_context_and_approvals.sql) · [context.ts](../src/postgres/context.ts) · [approvals.ts](../src/postgres/approvals.ts) | [上下文与审批测试](../tests/context-approvals.test.ts) |
| 外部副作用受理层 | 前置人工审批门禁 + `PgLedger` 四步状态机与受控 ACP 权威动作适配器（默认 `dry-run`） | [external-action.ts](../src/execution/external-action.ts) | [外部副作用测试](../tests/external-action.test.ts) |
| 业务侧 LLM 试点 | `local.llm-brief.v1` 经 TCB Local LLM Proxy 转发、权威遥测 fail-closed 与 Dev Trace 脱敏回流 | [llm-workflow.ts](../src/local/llm-workflow.ts) | [LLM 工作流测试](../tests/llm-workflow.test.ts) |
| 树状主 Agent 编排 | `agent.lead-orchestrate.v1` 拆解/审批门禁/委派/验收，及任务树、上下文、审批与收件箱 API/SDK | [lead.ts](../src/orchestration/lead.ts) · [HTTP](../src/server/http.ts) · [SDK](../packages/sdk/src/index.ts) | [树状编排测试](../tests/orchestration.test.ts) |
| UIG 决策聚合与独立摘要 | 仅经 `@aap/sdk` 承接「待我决定」收件箱与任务树视图；`aap-release` v2 校验 `uig.fileCount` 与 `uig.bundleSha256` | [工作台](../apps/uig/src/main.tsx) · [发行脚本](../scripts/aap-release.mjs) · [发行类型](../scripts/aap-release.d.mts) | [发行测试](../tests/release.test.ts) |

### 外置共享上下文与一等公民人工审批红线

- **只追加表结构**：[010_shared_context_and_approvals.sql](../migrations/010_shared_context_and_approvals.sql) 追加 `shared_contexts` 与 `approval_requests`，已在[迁移入口](../src/postgres/migrate.ts)按序登记，绝不修改 `001`–`009`。
- **两级权限围栏与私有草稿阻断**：[context.ts](../src/postgres/context.ts) 的 `PgSharedContext` 强制写入纯 JSON 对象并拒收顶层 `_private`、`scratchpad` 或任意深度的 `privateDraft: true`；读取仅允许同项目 `project` 作用域、本任务、`project_shared` 可见记录或显式授权的上游任务 ID，越权统一抛 `ContextAccessDenied`。
- **幂等建单与不可变终态**：[approvals.ts](../src/postgres/approvals.ts) 的 `PgApprovals` 按 `idempotency_key` 幂等创建审批请求，终态（`approved` / `rejected` / `cancelled`）一经落库不可改写；`assertApproved` 校验任务归属与 `approved` 状态，作为外部副作用与编排委派的硬门禁。

### 外部副作用四步状态机与零重发红线

- [external-action.ts](../src/execution/external-action.ts) 的 `createGuardedExternalExecutor` 强制按序执行：① 契约预校验；② 默认开启的人工审批硬门禁（未批零触碰账本、零派发）；③ `PgLedger` 四步状态机（`reserve` 预留预算 → `dispatch` 持久化派发意图 → 单次外部调用 → 按权威 `receiptId` 执行 `settle` 或异常时 `markUnknown`）。
- 操作一旦登账进入 `dispatching` / `unknown` / 终态，严禁重发第二次外部请求，重复调用自动转入只读 `reconcile`（`adapter.inspect`）对账收敛。`createAcpAuthorityAdapter` 默认运行在零网络 `dry-run` 沙箱模式，`live` 模式仅接受 `https://` 或 `http://127.0.0.1` 端点且不触碰 `src/mv/`。

### 业务侧 LLM 工作流代理与遥测红线

- [llm-workflow.ts](../src/local/llm-workflow.ts) 定义 `local.llm-brief.v1`（`prepare → execute → verify`），与 HTTP 边界共享 `parseLlmBriefInput` / `acceptsLlmBriefInput`（不做静默截断）。
- `execute` 强制通过本机回环 [本地 LLM Proxy](../src/rsi/llm-proxy.ts) 转发请求，禁止直连非回环上游；上游缺失权威 `usage`、`telemetryValid !== true`、预算超限（HTTP 429）或会话吊销一律 fail-closed，绝不产出零成本伪造结果。
- `verify` 原子落盘 JSON 交付物并核对 SHA-256，可选调用 `exportSanitizedBusinessTrace` 将脱敏摘要写入 Dev Archive（仅写 `dev/` 分舱，绝不触碰 `_restricted/`）。

### 树状主 Agent 编排、UIG 收件箱与发行 v2 UIG 摘要

- [lead.ts](../src/orchestration/lead.ts) 定义 `agent.lead-orchestrate.v1`（`decompose → delegate → verify`）：校验项目标识、子任务上限与 DAG 无环、核对递归委派深度上限并将拆解计划写入共享上下文；启用 `requireApproval` 时在 `delegate` 签发 `direction` 审批后立即抛 `LeadApprovalPendingError` 释放 Worker 租约，人工批准后经 `advanceLeadApprovalStep` 安全重规划续跑，最终在 `verify` 独立核对委派记录、跨任务依赖、共享上下文与 JSON 回执 SHA-256。
- [HTTP](../src/server/http.ts) 与 [SDK](../packages/sdk/src/index.ts) 暴露任务树（`/api/v1/tasks/:id/tree`）、共享上下文（`/api/v1/tasks/:id/contexts`、`/api/v1/contexts`）、审批（`/api/v1/approvals`、`/api/v1/approvals/:id/decision`）与「待我决定」聚合收件箱（`/api/v1/inbox`），UIG 仅通过 `@aap/sdk` 消费，保持零直连服务端红线。
- [发行脚本](../scripts/aap-release.mjs)（[发行类型](../scripts/aap-release.d.mts)）在 v2 清单追加 `uig` 字段（`entry`、`fileCount`、`bundleSha256`），由 `computeUigMetadata` 按 `dist/uig/` 排序路径与文件 SHA-256 确定性汇总；校验时任何前端静态资源篡改、缺失、多余或摘要不符均被拒绝，历史 v1 与不含 `uig` 的早期 v2 发行跳过该校验以保证向下兼容回滚。

## 十一、v11（M2）动态协作与 UIG 独立发版能力

本节记录 M2（v11）合流的动态组队路由、精准下游重跑、真实外部权威适配器、RSI 四作用域扩展与 UIG 独立不可变发版通道，全部遵循现有依赖红线，结构变更只追加迁移 `011`、`012`。系统归属见[现行架构](architecture.md#v11-动态协作与-uig-独立发版)，落地设计与波次见[M2 详细设计](m2-plan.md)。

### 模块入口

| 模块 | 责任 | 权威入口 | 回归测试 |
| --- | --- | --- | --- |
| 动态组队路由器 | `ROUTING_PROFILES` 三档 profile、预算/深度包络、失败替换至多一次、确定性 `decisionDigest` | [router.ts](../src/orchestration/router.ts) | [路由测试](../tests/router.test.ts) |
| 精准重跑与资源锁 | `planDownstream` / `recomputeDownstream` 只重建绑定旧版本的下游；`acquireResource` / `releaseResource` / `withResource` 带租约的写序锁（锁域 `92614011`） | [011_rerun_and_resource_locks.sql](../migrations/011_rerun_and_resource_locks.sql) · [rerun.ts](../src/postgres/rerun.ts) | [重跑与锁测试](../tests/rerun-locks.test.ts) |
| 真实外部权威适配器 | `createGitAuthorityAdapter`（本机裸仓受限 ref）与 `createWebhookAuthorityAdapter`（HTTPS/回环 + HMAC-SHA256 + `Idempotency-Key`），复用 `PgLedger` 四步状态机与 `unknown` 只读对账 | [authority-adapters.ts](../src/execution/authority-adapters.ts) | [权威适配器测试](../tests/authority-adapters.test.ts) |
| 编排 API / SDK | `GET /api/v1/tasks/:id/rerun-plan`、`POST /api/v1/tasks/:id/rerun`、`GET /api/v1/tasks/:id/routing`，以 `rootTaskId` / `decisionDigest` 关联路由决策 | [HTTP](../src/server/http.ts) · [SDK](../packages/sdk/src/index.ts) · [SDK 类型](../packages/sdk/src/types.ts) | [v11 编排测试](../tests/orchestration-v11.test.ts) |
| RSI 四作用域 | `general` / `repo-aap` / `uig` / `business` 作用域判定与 v8–v11 纵深 TCB 清单 | [012_rsi_scope_layers.sql](../migrations/012_rsi_scope_layers.sql) · [policy.ts](../src/rsi/policy.ts) | [发行与 UIG 轨道测试](../tests/release-uig-track.test.ts) |
| UIG 独立发版通道 | `uig-pack` / `uig-verify` / `uig-activate` / `uig-rollback` / `uig-status`，产物 `.local/releases/uig/<bundleSha256>/`，指针 `.local/releases/uig-active.json` | [发行脚本](../scripts/aap-release.mjs) · [Windows 启动器](../scripts/windows.pyw) | [发行与 UIG 轨道测试](../tests/release-uig-track.test.ts) |

### 关键红线

- **路由 fail-closed**：只能从已注册 profile 选，超预算或能力缺失显式抛 `RoutingBudgetError`，禁止静默降档、禁止隐式回退最贵档；同输入必须同 `decisionDigest`。编排层把决策写入共享上下文 `routing_decision`，`verify` 阶段回读比对摘要。
- **重跑不越界**：`planDownstream` 深度上限 10（超限显式 `TaskConflict`），中段节点被跳过时更深下游标 `upstream-skipped` 不产生幽灵版本，所有候选工作流前置校验避免半截重跑；资源锁跨 Worker 步骤必须带租约，失租自动失效，与既有 `92614009`（共享上下文）/`92614010`（审批）咨询锁域分离。
- **外部写入零重发**：两个适配器默认 `dry-run`；live 下 Git 只写绝对路径本机裸仓的受限 ref、Webhook 只接受 `https:` 或回环端点；超时/未知回执一律 `unknown`，只走只读 `reconcile`，撤权后 `reserve` 在触碰外部系统前被拒。
- **UIG 双通道独立**：独立 UIG 发行与主发行各自激活、各自回滚，产物目录不可覆盖（已存在的 `bundleSha256` 拒绝重写）；无独立指针时回退主发行内置 `dist/uig`。
- **UIG v12f 面板**：`trace-drilldown.tsx` 与 `auto-policy-panel.tsx` 只经 `@aap/sdk` 读取 Trace 与自动放行数据，`truncated` / `gaps` 在钻取视图里显式呈现；[browser.e2e.ts](../tests/browser.e2e.ts) 在真实浏览器中断言 `pageErrors` 为空并产出 `traceDrilldown` / `autoPolicy` 指标。

### Windows 浏览器/进程树验收前置

- [浏览器端到端](../tests/browser.e2e.ts) 与 [进程树测试](../tests/windows-tree.test.ts) 在 Windows 下都需 `AAP_RSI_PYTHONW` 指向绝对 `pythonw.exe`（`windows.pyw` 启动时自动注入）；浏览器验收另需 `AAP_TEST_DATABASE_URL`、`AAP_CHROME` 与已构建的 API/UIG。[browser.e2e.ts](../tests/browser.e2e.ts) 建立「待我决定」审批 + 任务树验收的浏览器端决策基线，使用临时浏览器配置、隔离 schema 与可清理产物目录。



## 十二、M3（v12）Wave 2 收口：自动放行锁域、Trace 缺口与业务层守卫

本节记录 M3 Wave 2 跨分支合流后的收口约束。它们不属于新能力，而是把两处分头实现的语义对齐到同一套事实，全部可静态核对。完整能力入口见[第十三节](#十三m3v12自举研发闭环自动放行与-trace-钻取)。

### 自动放行只用一个 advisory lock 键

- **键空间**：自动放行策略表独占双参键 `(92614012, 1)`（[auto-policy.ts](../src/postgres/auto-policy.ts) 的 `AUTO_POLICY_LOCK = 92614012` / `AUTO_POLICY_LOCK_KEY = 1`）。单参 `bigint` 锁与双参 `(int, int)` 锁**属于不同键空间**，混用不会报错，只会让熔断与策略写入互不阻塞——功能测试全绿，红线却已失效。完整分配：`92614001` 迁移、`92614002` RSI 主进程、`92614003` 委派、`92614004` 图编辑、`92614005..92614008` 账本、`92614009` 共享上下文、`92614010` 审批、`92614011` 共享资源锁、`92614012` 自动放行策略、`92614013` Worker 池、`92614014` 开发轨道、`92614015` 独立评测尝试。
- **`92614015` 归属 RSI review（Wave 1C 修键）**：[review.ts](../src/rsi/review.ts) 原先写的是 `92614009`，与 `src/postgres/context.ts` 的 `CONTEXT_VERSION_LOCK` 共用同一键域。两者都是 `(键, hashtext(文本))` 双参锁，实际撞到同一对几乎不可能，但「别名」意味着一次重构就能让两个不相干的子系统互相阻塞，而从锁等待日志上完全看不出来。Wave 1C 迁到本模块独占的 `92614015` 并导出 `RSI_REVIEW_ADVISORY_LOCK`，[rsi-hardening 测试](../tests/rsi-hardening.test.ts)对全部键两两不重叠做静态断言。
- **一致性断言**：[http.ts](../src/server/http.ts) 保留同名常量，并在模块加载时与仓储导出的常量逐值比较，任一侧写岔立即抛错。`POST /api/v1/tasks/:id/auto-release` 不再自行持锁。
- **同连接、同事务**：`PgAutoPolicy.autoReleaseAtomically` 在**一条** `PoolClient` 上完成「`pg_advisory_xact_lock(92614012, 1)` → 评估 → 审计 → accept → `COMMIT`」。跨连接请求同一把 advisory lock 会自死锁；在池外先占一条连接持会话锁再借第二条连接，会在小连接池下把自己等死。为此 `PgTasks.decide` 增加了可选的 `outer: PoolClient` 形参，传入时复用外部连接与已开启事务、自身不 BEGIN / COMMIT。锁内的熔断复核保证：熔断一旦提交，随后到达的判定必为 `blocked_frozen` 且不会执行 accept。
- 回归见 [自动放行策略测试](../tests/auto-policy.test.ts)（含连接池上限 2 的无自死锁用例、并发熔断互斥用例，以及「HTTP 与仓储共用同一组 advisory lock 键常量」用例）。
- **入口级二次复核**：`POST /api/v1/tasks/:id/auto-release` 先按该任务版本的审批记录独立重算 `isIrreversibleSideEffect`，与仓储判定不一致时撤销 accept 并返回 409——红线不能只靠一层。

### Trace 钻取的截断与缺口必须透传

- `TraceTreeSnapshot` 的 `truncated: boolean` 与 `gaps: TraceTreeGap[]` 是契约的一部分：`*_truncated` 类缺口（`depth_truncated` / `nodes_truncated` / `contexts_truncated` / `events_truncated` / `operation_keys_truncated`）把 `truncated` 置为 `true`，其余缺口（`unattributed_context`、`invalid_routing_payload`、`missing_ledger_operation`）只记 `gaps`。服务端绝不静默截断，也不为缺口编造空对象。
- `GET /api/v1/tasks/:id/trace-tree` 原样透传两个字段；SDK 侧对应 `TraceTreeSnapshotView.truncated` 与 `TraceTreeGapView`，调用方必须把受控子集当成不完整链路呈现。回归见 [API/SDK 测试](../tests/m3-api-sdk.test.ts) 与 [Trace 钻取测试](../tests/trace-tree.test.ts)。

### 业务层静态路径隔离

- `harness/business/` 内不得出现 `src/`、`packages/`、`apps/uig/`、`.agents/skills/` 任一路径前缀；需要指代平台模块时只写职责描述，不写路径字面量。守卫为 `checkBusinessHarnessScope`，与通用层 `checkGeneralHarnessScope` 同型，摘要里单独汇报业务层文件数。回归见 [Harness 护栏测试](../tests/harness.test.ts)。
- 该守卫只扫 `harness/business/` 目录，**不**扫描 `src/rsi/business-track.ts`；后者靠作用域判定（`isMutableHarnessPath`）与 TCB 清单守护。

## 十三、M3（v12）自举研发闭环、自动放行与 Trace 钻取

本节记录 M3（v12）合流的四块能力与静态护栏，全部遵循 `packages/core` 零第三方依赖、`apps/uig` 仅消费 `@aap/sdk` 与数据库只追加迁移红线，结构变更只追加迁移 `013`。系统归属见[现行架构的 v12 章节](architecture.md#v12m3自举前置与中态总验收)，运维步骤见[操作手册](operations.md#m3-受控编码trace-钻取与自动放行运维)，逐项落地对照见[M3 详细设计第六节](m3-plan.md#六实际落地对照v12-wave-1--2-收口后核对)。

### 模块入口

| 模块 | 责任 | 权威入口 | 回归测试 |
| --- | --- | --- | --- |
| 编码与评审 | `agent.code-worktree.v1`（隔离 worktree + 白名单 + 登记配方 + 从冻结基线派生的提交 SHA）与 `agent.code-review.v1`（只读、`code-review-v1` 严格 JSON）、`mergeVerifiedCommits` 带回滚合流、Windows 无窗口执行与凭据剥离 | [code-workflow.ts](../src/orchestration/code-workflow.ts) | [编码与评审批次测试](../tests/code-workflow.test.ts) |
| 编排自举核验 | 子工作流白名单、按拓扑序汇总交付与评审、评审身份核验（`review_forged`）、`stepDeferral` 自动补派复审、限次定向返工（≤2 轮）、`mergeVerifiedCommits` 顺序合流与 `self_hosting_merge_conflict` 停机、`GRAPH_LOCK` 图锁 | [lead.ts](../src/orchestration/lead.ts) | [自举闭环测试](../tests/self-hosting.test.ts) |
| 分级自动放行 | 策略/熔断/审计三表、不可逆硬红线（整域 + 动作族前缀）、先会话锁再 `REPEATABLE READ` 的单事务原子放行（锁 `(92614012, 1)`）、`workflow_mismatch` 校验 | [013_auto_release_policies.sql](../migrations/013_auto_release_policies.sql) · [auto-policy.ts](../src/postgres/auto-policy.ts) | [自动放行策略测试](../tests/auto-policy.test.ts) |
| Trace 钻取 | `REPEATABLE READ READ ONLY` 只读投影、路由/成本/编码/审批/外部回执/产物 SHA、按 `targetCommitSha` 跨上下文关联评审结论、`truncated` + `gaps` 透传 | [trace-tree.ts](../src/postgres/trace-tree.ts) | [Trace 钻取测试](../tests/trace-tree.test.ts) · [API/SDK 测试](../tests/m3-api-sdk.test.ts) |
| 业务子轨 | `business` 作用域的声明式策略解析与门禁复接（`auditCandidateDiff` + `evaluateStatisticalGate` 收紧）；`business-epoch-001` 候选已过四层门禁与 Mode B 盲审落入 `harness/business/` | [business-track.ts](../src/rsi/business-track.ts) · [业务层 README](../harness/business/README.md) | [业务子轨测试](../tests/rsi-business-track.test.ts) |
| UIG 钻取与放行面板 | 仅经 `@aap/sdk` 的只读 Trace 钻取（`gaps` 显式可见）与自动放行控制面板（熔断/解冻 + 审计回读） | [trace-drilldown.tsx](../apps/uig/src/trace-drilldown.tsx) · [auto-policy-panel.tsx](../apps/uig/src/auto-policy-panel.tsx) | [浏览器端到端](../tests/browser.e2e.ts) |
| T3 思考档位 | 登记档位集合 `low` / `medium` / `high` / `xhigh` / `max`，集合外拒绝，适配器默认 `high` | [executor.ts](../src/rsi/executor.ts) | [执行器测试](../tests/executor.test.ts) |
| 并发与恢复压测 | 多单耦合、审批休眠 → 重启 → 恢复、级联重跑与在途保护、停机收敛 + 全局熔断 | [midstate-stress.test.ts](../tests/midstate-stress.test.ts) | 同上 |

### 受控编码与只读评审红线

- **隔离**：工作树固定落在仓库外（`artifactDir` 同级 `.code-worktrees/`，可用 `worktreeRoot` 覆盖），分支名 `aap/code/<label>-<baseSha 前 12 位>`；Windows 上所有子进程经绝对程序路径 + 参数数组 + `windowsHide`（复用 [code-workflow.ts](../src/orchestration/code-workflow.ts) 的 `runHiddenCommand` / `requireHiddenLauncher` / `assertAbsolutePythonw`），绝不拼 shell 字符串。
- **白名单双重判定**：`allowedPaths`（1–50 条）逐条比对改动集，并同时过 `isTcbProtected`；任一不符即 fail-closed，不提交、不产出 SHA、不进入评审。验收失败时无条件清理隔离工作树与分支（`cleanupOnVerifyFailure`），成功时才由 `cleanupOnVerify` 决定保留或清理。
- **验证配方**：`VERIFY_CHECKS = ['check', 'docs-check', 'harness-check', 'build']`，**不含 `test`**；`verifyCheckCommand` 对未知配方直接抛错，argv 由固定程序路径拼装。
- **基线派生**：`commitSha` 必须等于 `git rev-parse HEAD`，且 `HEAD` 必须从 `baseSha` 派生、隔离工作区干净；否则判失败。基线约束是「后继关系」而不是「父提交必须等于 `baseSha`」，因此一次执行提交多个提交是允许的。
- **评审只读**：以 `--permission-mode plan` 调用，评审器只读 diff 文件；生产评审执行器不只带 plan 模式，而是完整复用 `headlessReviewArgs` 的 `HEADLESS_REVIEW_FLAGS`（`--no-session-persistence`、`--setting-sources ""`、`--disable-slash-commands`、`--permission-prompts none`、`--permission-mode plan`），并把 cwd 设成新建空临时目录——缺 `--setting-sources ""` 时评审器会加载真实用户 `HOME` 里的全局 hooks 并挂到外层超时（真实自举试跑复现）。结论必须是 `code-review-v1`，`assertCodeReviewOutcome` 校验区间绑定并强制「有 P0 必然 `readyToMerge: false`」。
- **合流可回滚**：`mergeVerifiedCommits` 要求工作区干净且 `HEAD === expectedBaseSha`，按序 `cherry-pick`；任一步失败即 `cherry-pick --abort` + `reset --hard` + `clean -fd` 回滚到基线，再抛 `CodeMergeConflictError`；回滚后再核对一次 HEAD 与清洁度，不满足则要求人工介入。
- **凭据与产物**：`buildSanitizedHarnessEnv` 剥离敏感环境变量；生产编码执行器的 `buildProductionCodeEnv` 在此之上再剔除 `AAP_*` / `PG*` / `DATABASE_URL` / `T3CODE_*` / `GIT_*`，然后显式注入 `ELECTRON_RUN_AS_NODE=1` / `T3CODE_DESKTOP_CLI_LAUNCHER=1`（T3 CLI 需以 Electron-as-Node 启动，缺这两项会在约 5 秒内以 GUI 身份静默退出）；`buildReviewCodeEnv` 再剔除 T3 客户端键与 Electron 标志。交付物原子落盘（临时文件 + fsync + hard link），同内容幂等复用、异内容拒绝覆盖。

### 自动放行判定链

判定严格按序、fail-closed：不可逆硬红线（`isIrreversibleSideEffect`）→ 策略未启用 → 全局/逐行熔断 → 验收未通过 → 超预算（`max_cost_minor`）→ 连续达标不足（`min_consecutive_passes`）→ 放行。其中「连续达标」由 `consecutiveDelivered` 计算：同一 workflow 下排除本任务、回溯至多 200 条终态任务，从头连续数 `delivered`，遇 `rejected` / `failed` / `cancelled` 立即中断。结果枚举固定为 `auto_approved` / `manual_required` / `blocked_irreversible` / `blocked_frozen`，每次判定（含拒绝）都写一条只追加审计。硬红线由代码常量给出：整域命名空间 `IRREVERSIBLE_NAMESPACES`（`acp` / `git` / `webhook` / `external` / `release` / `ledger` / `payment` 及生产适配器默认动作自动并入的域名）、动作族前缀 `IRREVERSIBLE_PREFIXES`（`release.activate` / `release.rollback` / `release.publish` / `release.deploy` / `aap.release` / `aap-release` / `uig.activate` / `uig.rollback`）、`IRREVERSIBLE_APPROVAL_KINDS` 与 ACP / Git 权威动作族，策略表写 `enabled: true` 也覆盖不了；`PUT /api/v1/auto-policies/:workflow` 对不可逆工作流直接 409。放行的锁顺序是「先会话级 `pg_advisory_lock(92614012, 1)`，再 `BEGIN ISOLATION LEVEL REPEATABLE READ`」——在 RR 事务内先取锁会先建快照再阻塞，拿到锁时快照已过期；真实工作流以任务表为准，与调用方自报不一致即 `workflow_mismatch` fail-closed。

### 业务子轨

`business` 作用域由 [012_rsi_scope_layers.sql](../migrations/012_rsi_scope_layers.sql) 的 `scope_layer` 约束与 [policy.ts](../src/rsi/policy.ts) 的 `business → ['harness/business/']` 共同界定。[business-track.ts](../src/rsi/business-track.ts) 的 `loadBusinessBriefPolicy` 先作用域校验再 `realpath` 复核；`parseBusinessBriefPolicy` 只接受五个白名单字段；`auditBusinessCandidate` 传入 `scopeLayer: 'business'` 复用 `auditCandidateDiff`；`evaluateBusinessCandidateGate` 在 `evaluateStatisticalGate` 之上追加 `passed === true` 且 verdict 属于三个批准值。该模块**尚未接入服务装配**，也没有专用环境变量；题库与预算需另行在仓库外布置。

`business-epoch-001` 候选（`policies/structured-brief-policy.json` 候选档 + `checklists/structured-brief-checklist.md`）已通过四层门禁（确定性补丁审计 + 统计门禁的锚定 / Holdout 配对 / OOD 非劣 / 成本包络）与跨家族 Mode B 盲审后落入 `harness/business/`；`README.md` 里的 `manifestSha256` 已固定为可复现值。

### 复用与验证速查

```text
node scripts/check-docs.mjs        # 文档入口与库内链接
node scripts/check-harness.mjs     # 含 17 份迁移登记、零停机迁移静态门禁、业务层路径隔离守卫
node --test --test-isolation=none tests/code-workflow.test.ts
node --test --test-isolation=none tests/self-hosting.test.ts
node --test --test-isolation=none tests/auto-policy.test.ts
node --test --test-isolation=none tests/trace-tree.test.ts
node --test --test-isolation=none tests/rsi-business-track.test.ts
node --test --test-isolation=none tests/m3-api-sdk.test.ts
node --test --test-isolation=none tests/midstate-stress.test.ts
```

- 依赖数据库的用例在未设 `AAP_TEST_DATABASE_URL` 时 skip，不算通过；`self-hosting` 与 `midstate-stress` 还需要可用的 `git` 与临时仓库。
- `package.json` 的 `test` 清单当前为 **57 份**；v12 新增 7 份（`code-workflow`、`auto-policy`、`trace-tree`、`rsi-business-track`、`self-hosting`、`m3-api-sdk`、`midstate-stress`），v13 再新增 6 份（`worker-pool`、`multiprocess-worker-stress`、`migration-safety`、`domain-plugins`、`rsi-optimizer-policy`、`m4-api-sdk`），v14 再新增 5 份（`dev-tracks-preview`、`integration-workflow`、`m5-api-sdk`、`m5-concurrent-selfhosting-e2e`、`windows-concurrency`），v15 再新增 1 份（`m6-telemetry-projections`），全景优化合流再新增 2 份（`mv-source`、`rsi-hardening`），v17（M7）再新增 4 份（`m7-workflow-registry`、`rsi-v8-wiring`、`m7-security-and-summary`、`tap-parser`），Wave B 再新增 1 份（`uig-design-system`），Wave 2C 再新增 1 份（`tournament`）。磁盘上的 `tests/*.test.ts` 与本清单逐条对齐，没有任何一份只在磁盘上而不在清单里。v17 Wave 2B 的 [TAP 判据单测](../tests/tap-parser.test.ts) 因该波次的文件白名单不含 `package.json` 曾在当时未登记，已由总合流波次补登记；它与 [M7 安全与汇总测试](../tests/m7-security-and-summary.test.ts) 现在都会随集成门禁的全量回归执行（门禁的测试清单正是从 `scripts.test` 解析的，见[集成合流引擎](../src/orchestration/integration.ts) 的 `readRegressionTestFiles`）。

## 十四、M4（v13）多 Worker、零停机迁移护栏、领域插件与受控优化器

本节记录 M4（v13）合流的四块能力与静态护栏，全部遵循 `packages/core` 零第三方依赖、`apps/uig` 仅消费 `@aap/sdk` 与数据库只追加迁移红线，结构变更只追加迁移 `014`。系统归属见[现行架构的 v13 章节](architecture.md#v13m4多-worker零停机迁移护栏领域插件与受控优化器)，运维步骤见[操作手册](operations.md#m4-多-worker-池零停机迁移门禁与领域插件运维)，逐项落地对照见[M4 详细设计第九节](m4-plan.md#九实际落地对照v13-wave-11523-收口后核对)。

### 模块入口

| 模块 | 责任 | 权威入口 | 回归测试 |
| --- | --- | --- | --- |
| 多 Worker 池 | `worker_heartbeats` / `worker_step_leases`；幂等注册与粘性 `draining`、只刷心跳的保活、能力亲和的确定性公平领取、`SKIP LOCKED` 零重复、失联租约回收、优雅排水 | [workers.ts](../src/postgres/workers.ts) · [014_worker_registry_and_fairness.sql](../migrations/014_worker_registry_and_fairness.sql) | [worker-pool.test.ts](../tests/worker-pool.test.ts) |
| 多进程故障转移 | ≥3 个子进程 Worker 共享一个隔离库；`kill -9` 后接管有界、零重复采纳、无任务永久 `running`、排水无租约残留 | [main.ts](../src/server/main.ts) 的 `startWorkerPool` | [multiprocess-worker-stress.test.ts](../tests/multiprocess-worker-stress.test.ts) |
| 零停机迁移门禁 | 七类破坏性 DDL + PL/pgSQL 块体递归扫描 + 动态 `EXECUTE` 禁令 + `drop-guard-object`；历史 `002` / `012` 双锁 | [check-migration-safety.mjs](../scripts/check-migration-safety.mjs) | [migration-safety.test.ts](../tests/migration-safety.test.ts) · [harness.test.ts](../tests/harness.test.ts) |
| 领域插件注册中心 | 严格清单、命名空间、路径围栏、符号链接逃逸、LF 归一入口摘要；Job Object 整树回收；已核验字节的只读副本执行；零凭据环境；外部动作守卫两段语义 | [registry.ts](../src/plugins/registry.ts) · [compliance-audit](../plugins/compliance-audit/plugin.json) | [domain-plugins.test.ts](../tests/domain-plugins.test.ts) |
| 多轨受控优化器 | `readMultiTrackSnapshot` 只读投影、`planNextTrackAllocation` 确定性轮转、`auditOptimizerProposal` 七类零放宽审计与方向性审批 | [optimizer-policy.ts](../src/rsi/optimizer-policy.ts) | [rsi-optimizer-policy.test.ts](../tests/rsi-optimizer-policy.test.ts) |
| HTTP/SDK | 六条端点（`/workers`、`/workers/:id/drain`、`/workers/reap`、`/plugins`、`/rsi/optimizer/tracks`、`/rsi/optimizer/audit-proposal`）与对应 SDK 方法 | [http.ts](../src/server/http.ts) · [SDK](../packages/sdk/src/index.ts) | [m4-api-sdk.test.ts](../tests/m4-api-sdk.test.ts) |
| UIG 运行态面板 | 三块只读投影合一，默认折叠零请求，三态 fail-closed，未知状态禁用写按钮 | [platform-runtime-panel.tsx](../apps/uig/src/platform-runtime-panel.tsx) | [browser.e2e.ts](../tests/browser.e2e.ts) |

### 多 Worker 的红线

- **公平领取是确定性的**：`claimFairStep` 按「同一任务当前在途运行步骤数 `ASC` → `tasks.created_at` → `steps.position` → `steps.id`」排序，单行 `FOR UPDATE OF t SKIP LOCKED`；未按项目分桶，因此不声称项目间公平的偏差界。
- **粘性 `draining`**：只有 `requestDrain` 能置 `draining`，普通心跳与 `registerOrHeartbeat` 都不会把它改回 `active`；恢复只能 `resumeWorker` 或换新 `worker_id`。
- **保活绝不覆写**：`heartbeat(workerId)` 的 SQL 只写 `last_heartbeat_at`，对 `stopped` 行返回 `false`（进程据此退出），`metadata` / `release_sha` / `inflight` 一律保留现值。
- **租约只有一个真相**：所有权威租约仍是 `steps.lease_until` + `attempt`；`worker_step_leases` 只记录「谁声明持有」，回收时删除它但不改写步骤，`finish` 的 `attempt` 相等判断把迟到回执挡在外面并写 `step.late_receipt`。

### 迁移门禁的红线与历史双锁

- 新追加迁移逐条按七类判定；`DO` / `CREATE FUNCTION` 的美元引号块体被提取后按 PL/pgSQL 口径递归扫描，块内出现 `DROP TABLE` / `DROP COLUMN` / `RENAME` / `TRUNCATE` / `ALTER COLUMN … TYPE` / `SET NOT NULL` / `SET SCHEMA` / `DROP TRIGGER|POLICY|RULE` 一律拦截；动态 `EXECUTE` 无法静态判定，直接报 `dynamic-execute-forbidden`。
- 历史例外只登记 `002_generic_plans.sql`（删列 + `SET NOT NULL`）与 `012_rsi_scope_layers.sql`（`CHECK` 缺 `NOT VALID`），以「文件名 + LF SHA-256 + 违例码白名单」三重锁定；改动任一字节即失效，不会让门禁永久红也不会让新迁移钻空子。
- `ADD COLUMN … DEFAULT` 只放行确定的非 NULL 常量字面量；`DEFAULT NULL` 与表达式默认值各有独立原因码。

### 插件沙箱的红线

- **入口实时可信**：加载时与每次执行前都重算 LF 归一 SHA-256；篡改一个字节即拒载/拒跑。
- **核验字节即执行字节**：入口一次性读入内存并核对摘要，执行的是它在本次运行专属目录里的 `0o444` 只读副本，写入后再核验一次，`finally` 恢复权限并整轮重试清理。
- **零凭据**：子进程只继承 `PATH` / `PATHEXT` / `ComSpec` / `SystemRoot` / `WINDIR` / `TEMP` / `TMP`；回归在父进程注入假凭据后逐项断言插件侧 `undefined`。
- **整树回收**：Windows 上经 `windows.pyw tree-argv` 在 Win32 Job Object（`KILL_ON_JOB_CLOSE`）中运行，超时/取消时父子孙进程一起终止；取消走运行目录里的标记文件。
- **外部动作不越权**：`authorize` 只做审批 + `PgLedger.reserve`，绝不 `dispatch`；`settle` 失败不重跑，在回执里记 `{ settled: false, settleStatus: 'unsettled' }`；回执编号只认插件真实返回的值。
- **`plugins/` 在 TCB 内**：注册中心用 `pluginEntryTcbProtected` 只放行本插件自身目录内的入口，且首段不得占用 `src` / `scripts` / `packages` / `apps` / `migrations` / `harness` / `.agents` 等保留命名空间。

### 复用与验证速查

```text
node scripts/check-migration-safety.mjs        # 零停机迁移静态门禁（独立 CLI）
node scripts/check-docs.mjs                    # 文档入口与库内链接
node scripts/check-harness.mjs                 # 含 17 份迁移登记、零停机迁移静态门禁、业务层路径隔离守卫
node --test --test-isolation=none tests/worker-pool.test.ts
node --test --test-isolation=none tests/multiprocess-worker-stress.test.ts
node --test --test-isolation=none tests/migration-safety.test.ts
node --test --test-isolation=none tests/domain-plugins.test.ts
node --test --test-isolation=none tests/rsi-optimizer-policy.test.ts
node --test --test-isolation=none tests/m4-api-sdk.test.ts
```

- 依赖数据库的用例在未设 `AAP_TEST_DATABASE_URL` 时 skip，不算通过。
- `domain-plugins` 在 Windows 上需要 `AAP_RSI_PYTHONW` 指向绝对 `pythonw.exe`，否则与沙箱相关的用例会 skip（skip 不计为通过）。

## 十五、M5（v14）高并发底座、多版本并行开发与集成合流门禁

本节记录 M5（v14）合流的高并发底座、多版本并行开发仓储、三重隔离预览引擎与集成合流硬门禁，全部遵循 `packages/core` 零第三方依赖、`apps/uig` 仅消费 `@aap/sdk` 与数据库只追加迁移红线，结构变更只追加迁移 `015`。系统归属见[现行架构的 v14 章节](architecture.md#v14m5高并发底座多版本并行开发与集成合流门禁)，运维步骤见[操作手册](operations.md#m5-高并发多版本并行开发与集成合流运维)，设计与工单表见[M5 详细设计](m5-plan.md)。

### 模块入口

| 模块 | 责任 | 权威入口 | 回归测试 |
| --- | --- | --- | --- |
| 开发版本仓储 | `dev_tracks` / `integration_batches` 两表；轨道状态机 `DEV_TRACK_TRANSITIONS` 与批次状态机 `INTEGRATION_TRANSITIONS`；fail-closed 准入守卫 `assertIntegrable`（十类拒绝码）；`beginIntegration` 库内强制准入 + 保留调用方批次 id；`markTracksIntegrated` 同事务、批次证据翻转；独占咨询锁 `(92614014, 1)` | [015_feature_tracks_and_integration.sql](../migrations/015_feature_tracks_and_integration.sql) · [dev-tracks.ts](../src/postgres/dev-tracks.ts) | [dev-tracks-preview.test.ts](../tests/dev-tracks-preview.test.ts) |
| 隔离预览引擎 | 动态回环端口 + 独立 schema `aap_preview_*` + 独立产物目录三重隔离；`spawn` 长驻 `api + worker`（`windowsHide`），`stdin` 排水 + 绝对路径 `taskkill /T /F` 树杀；`MAX_PREVIEW_INSTANCES` 默认 4 / 上限 8；剥离编码/模型/RSI 开关与全部凭据，改写 `AAP_DATABASE_URL` | [track-preview.ts](../src/orchestration/track-preview.ts) | [dev-tracks-preview.test.ts](../tests/dev-tracks-preview.test.ts) |
| 集成合流引擎 | `integration:main` 串行仲裁；隔离集成工作树按序 `cherry-pick`；≤2 轮受控再整合 + 强制再评审；六项全量回归硬门禁（含 `skip`/`todo` 阻断）；`git update-ref` CAS 推进；检出 `main` 时 CAS 后同步工作区；**绝不调用 `aap-release`** | [integration.ts](../src/orchestration/integration.ts) | [integration-workflow.test.ts](../tests/integration-workflow.test.ts) · [m5-concurrent-selfhosting-e2e.test.ts](../tests/m5-concurrent-selfhosting-e2e.test.ts) |
| 高并发底座 | `resolvePoolMax`（api 32 / worker `max(32,min(100,并发+12))` / rsi 8 / migrate 2，显式 `AAP_PG_POOL_MAX` 优先，范围 1..128）、`DEFAULT_WORKER_CONCURRENCY = 8`、`WORKER_RECOMMENDED_CONCURRENCY = 80`（支持 `AAP_VENDOR_CONCURRENCY_LIMIT` 1..1024 覆盖）、领单抖动 `[400,600)`；便携 PG `AAP_PG_MAX_CONNECTIONS` 默认 200 / `AAP_PG_SHARED_BUFFERS` 默认 256MB / `AAP_WORKER_COUNT` 1..16；盲测 `MAX_PG_CONCURRENCY=16` / `MAX_NON_PG_CONCURRENCY=90` | [main.ts](../src/server/main.ts) · [windows.pyw](../scripts/windows.pyw) · [bench-types.ts](../src/rsi/bench-types.ts) | [windows-concurrency.test.ts](../tests/windows-concurrency.test.ts) · [worker-pool.test.ts](../tests/worker-pool.test.ts) |
| HTTP/SDK | 六条端点（`GET/POST /dev-tracks`、预览启停、`GET/POST /integrations`）与六个 SDK 方法；集成执行器直接注入真实 `PgDevTracks`（零适配层）；未装配对应仓储 503 | [http.ts](../src/server/http.ts) · [SDK](../packages/sdk/src/index.ts) | [m5-api-sdk.test.ts](../tests/m5-api-sdk.test.ts) |
| UIG 面板 | 开发版本并行开发与集成合流面板，默认折叠零请求、三块独立三态 fail-closed、未知态禁用启停 | [dev-tracks-panel.tsx](../apps/uig/src/dev-tracks-panel.tsx) | [browser.e2e.ts](../tests/browser.e2e.ts) |

### 关键红线

- **轨道与批次状态机不可绕过**：轨道只有 `verified` 且 `review_ready_to_merge`、`review_p0_count = 0`、`review_digest` 齐全、`head_sha` 为 40 位才能进批次；评审结论强制绑定 `headSha`（否则 `review_stale`）；跨基线必须能证明祖先关系，否则 `base_sha_diverged`，**绝不自动 rebase**。集成批次严格按 `pending → gating → merging → regressing → ready_for_release` 推进，`ready_for_release` 必须是候选提交就绪的状态（`regressing → ready_for_release` 是引擎真实执行的最后一跳）。
- **预览三重隔离缺一不可**：`current_schemas(false)` 必须恰好是预览 schema，**绝不碰 `public`**；端口必须 `≥1024` 且绑 `127.0.0.1`；产物目录必须在 `.local/previews/` 之下（`resolve` + `realpath` 双校验）。预览绝不与线上抢 RSI 单实例锁，也不继承任何凭据。
- **集成是唯一写 `main` 的入口**：合流提交必须在集成工作树上跑通六项门禁，任一失败或出现任何 `skip` / `todo` 即阻断；`AAP_M5_REGRESSION_DATABASE_URL` 缺失即 fail-closed，绝不回落生产库。CAS 之后主仓检出 `main` 时用 `reset --hard` 同步，保证 `git status --porcelain` 为空；`main` 在其它工作树被检出仍 `repo_dirty` 拒收。**批次只产出 `ready_for_release`，上线永远是人工 `aap-release`**。
- **连接预算显式告警**：`AAP_WORKER_COUNT × AAP_PG_POOL_MAX(worker) + AAP_PG_POOL_MAX(api) + 16 > AAP_PG_MAX_CONNECTIONS` 时启动日志给 `pool.budget_warning`；仍是告警而非阻断（预览是临时负载）。

### 复用与验证速查

```text
node scripts/check-migration-safety.mjs        # 17 份迁移零违规
node scripts/check-docs.mjs                    # 文档入口与库内链接
node scripts/check-harness.mjs                 # 含 17 份迁移登记、零停机迁移静态门禁
node --test --test-isolation=none tests/dev-tracks-preview.test.ts
node --test --test-isolation=none tests/integration-workflow.test.ts
node --test --test-isolation=none tests/m5-api-sdk.test.ts
node --test --test-isolation=none tests/windows-concurrency.test.ts
node --test --test-isolation=none tests/m5-concurrent-selfhosting-e2e.test.ts
```

- 依赖数据库的用例在未设 `AAP_TEST_DATABASE_URL` 时 skip，不算通过。
- 预览与集成用例起真实 `dist/server/main.js` 与真实门禁子进程，需先 `pnpm build`；Windows 上还需 `AAP_RSI_PYTHONW` 指向绝对 `pythonw.exe`（节点外的进程树与媒体工具依赖它）。
- 集成用例还需 `AAP_M5_REGRESSION_DATABASE_URL` 指向隔离回归库，缺失即 fail-closed。

## 十六、v17（M7）底座收敛、RSI 治理闭环与集成判据拆分

本节记录 M7（v17）合流的底座工具收敛、工作流单一真相源、RSI v8 治理账本、集成门禁判据拆分与高危运维面隔离，全部遵循 `packages/core` 零第三方依赖、`apps/uig` 仅消费 `@aap/sdk` 与数据库只追加迁移红线，结构变更只追加迁移 `017`。系统归属见[现行架构的 v17 章节](architecture.md#v17m7底座收敛rsi-治理闭环与集成门禁判据拆分)，路线摘要见[路线与差距](roadmap.md)。**上线状态**：v17 已于 `aa4beba` 双通道不可变上线（主发行 280 文件、UIG 包 `7e40ddca…9bdc7`、迁移 `017` 落地后 `schema_migrations` 共 17 条），线上探测与回滚预检见[发布验收证据](history/releases.md)。

### 模块入口

| 模块 | 责任 | 权威入口 | 回归测试 |
| --- | --- | --- | --- |
| 底座工具 | `canonicalJson`（键按码点序稳定排序、跳 `undefined`、递归规范化）与 `SECRET_ENV_NAME_PATTERN` / `isSensitiveEnvKey` / `stripSensitiveEnv`（四份黑名单合并为并集口径） | [canonical.ts](../packages/core/src/canonical.ts) | [core 测试](../tests/core.test.ts) |
| 工作流单一真相源 | `RegisteredWorkflow` 带 `key` / `supportsRerun` / `subtaskEligible`；`BUILTIN_WORKFLOW_CAPABILITIES` 单点声明能力位；`createWorkflowRegistry` 拒重复键与 key/flow.key 不一致；未登记工作流令 `builtinWorkflowEntry` 直接抛错 | [workflow-registry.ts](../src/orchestration/workflow-registry.ts) | [工作流注册测试](../tests/m7-workflow-registry.test.ts) |
| 依赖方向 | `src/postgres` 不再 import `src/orchestration`：`rerun.ts` 走领域侧自注册 + `resolveWorkflow` 注入，`trace-tree.ts` 走 `options.reviewWorkflowId` 注入；两参 `new PgRerun(pool, tasks)` 调用点零改动 | [rerun.ts](../src/postgres/rerun.ts) · [trace-tree.ts](../src/postgres/trace-tree.ts) | [重跑与锁测试](../tests/rerun-locks.test.ts) · [m7-workflow-registry](../tests/m7-workflow-registry.test.ts) 的静态架构红线 |
| RSI 治理账本 | `rsi_stage_transitions`（不可变跃迁账本，UPDATE/DELETE/TRUNCATE 触发器报错）、`optimizer_proposals`（提案审计 + 人工审批落库）、`optimizer_schedule_state`（全局单调轮次） | [017_rsi_governance_and_ledgers.sql](../migrations/017_rsi_governance_and_ledgers.sql) · [optimizer-policy.ts](../src/rsi/optimizer-policy.ts) · [runner.ts](../src/rsi/runner.ts) | [rsi-v8-wiring](../tests/rsi-v8-wiring.test.ts) · [rsi-optimizer-policy](../tests/rsi-optimizer-policy.test.ts) · [migration-safety](../tests/migration-safety.test.ts) |
| 阶段跃迁与 tick | `transitionStageState` / `appendStageTransition` 状态与账本同事务、守卫判定在行锁内；可注入依赖的 `runRsiTickOnce` | [runner.ts](../src/rsi/runner.ts) | [rsi-v8-wiring](../tests/rsi-v8-wiring.test.ts) |
| 环境快照摘要 | `computeHarnessSnapshotDigest` 对实际挂载的 harness 子树求 LF 归一确定性 SHA-256，判决回传摘要 | [bench-sandbox.ts](../src/rsi/bench-sandbox.ts) | [rsi-bench](../tests/rsi-bench.test.ts) |
| 路线完成写入链 | `completeRoadmapPhase` 单事务内绑定候选 + 完成评测，幂等重放、过期回执拒绝，打通 `phase N passed → N+1 claimable` | [roadmap.ts](../src/rsi/roadmap.ts) | [roadmap 测试](../tests/roadmap.test.ts) |
| 集成门禁判据 | TAP 汇总解析与「0 fail 0 skip」强校验抽成零依赖纯模块；`integration.ts` 单向 re-export 保持 100% 向后兼容（2,531 → 2,461 行） | [tap-parser.ts](../src/orchestration/tap-parser.ts) · [integration.ts](../src/orchestration/integration.ts) | [TAP 判据单测](../tests/tap-parser.test.ts) · [集成工作流测试](../tests/integration-workflow.test.ts) |
| HTTP 路由分域与高危凭据 | `http.ts` 只留装配、来源护栏、错误处理器、静态首页与任务 SSE（2,511 → 462 行），其余 43 条既有路由按域搬进 `routes/` 的六个注册模块；高危运维写路由在 SDK 路径上必须有 `x-aap-ops-token`（`AAP_OPS_TOKEN` 未配置时保持既有语义） | [http.ts](../src/server/http.ts) · [auth.ts](../src/server/routes/auth.ts) · [shared.ts](../src/server/routes/shared.ts) | [m7-security-and-summary](../tests/m7-security-and-summary.test.ts) · [auto-policy](../tests/auto-policy.test.ts) |
| 连续达标统计下推 | `summarizeTracks` / `summarizeIntegrations` 由 PostgreSQL `GROUP BY status` 给出，列表路由不再把 1000 行拉回内存，汇总总量不再被截断；`readControl` 控制行缺失时 fail-closed 返回「已熔断」 | [dev-tracks.ts](../src/postgres/dev-tracks.ts) · [auto-policy.ts](../src/postgres/auto-policy.ts) | [m7-security-and-summary](../tests/m7-security-and-summary.test.ts) · [dev-tracks-preview](../tests/dev-tracks-preview.test.ts) |
| 前端工程收尾 | `app.css` + `persona.css` 按层序唯一化拆分（逐字符证明纯搬运）；`Workbench` 拆为协调器 + `task-board` + `task-detail`，轮询迁入 TanStack Query；拓扑经 `personaTargetOf()` 联动拟人抽屉 | [persona.css](../apps/uig/src/styles/persona.css) · [task-board.tsx](../apps/uig/src/components/workbench/task-board.tsx) · [task-detail.tsx](../apps/uig/src/components/workbench/task-detail.tsx) | [browser.e2e.ts](../tests/browser.e2e.ts) |

### 关键红线

- **TAP 判据不得弱化**：只认最后一个 `1..N` 计划行之后的完整汇总块；`tests` / `pass` / `fail` / `skipped` / `cancelled` / `todo` 六项缺任意一项即返回 `null`，**绝不按 0 补齐**；恒等式 `pass + fail + skipped + cancelled + todo === tests` 不自洽即不可用；`fail` / `skipped` / `cancelled` / `todo` 任一大于 0 即拒收（`todo` 与 `skip` 同判：未执行即未验证）；`tests <= 0` 与 `tests < expectedMinTests` 即拒收。改这份判据等于改「候选能否推进 `main`」，任何改动都要同时跑 `tests/tap-parser.test.ts`、`tests/integration-workflow.test.ts` 与 `tests/m5-concurrent-selfhosting-e2e.test.ts`。
- **解析器的已知上限（记录在案，不要当成已经堵住）**：候选可在 `process.on('exit')` 里追加一整块伪造汇总并把 `process.exitCode` 置 0。本机 Node 24.19.0 与 26.13.1 都先打印真实汇总再打印伪造块，段首还带自己的 `1..1`，于是「最后一个完整汇总块」正是伪造的那块、退出码也是 0，**任何**只看子进程 stdout 的解析器都无法分辨。这一层不是本波次新增的防线：RSI 的 `auditCandidateDiff` 对新增行里的 `RSI_RESULT` 判 `STDOUT_RECEIPT_FORGERY`、对硬编码题号/题库路径判 `HARDCODED_OVERFIT_OR_SECRET_ACCESS`，手写的 `# pass N` 与 `process.exitCode = 0` 由人工 diff 评审与 `allowedPaths` / TCB 判定兜底。回归见 [TAP 判据单测第八组](../tests/tap-parser.test.ts)。
- **能力位是单点声明**：新增内置工作流必须同时登记 `BUILTIN_WORKFLOW_CAPABILITIES`，否则 `builtinWorkflowEntry` 直接抛错。刻意的 fail-closed——宁可启动失败，也不要出现「注册了但不知道能不能重跑」的半接线状态。这两个布尔值必须与既有行为逐项一致（`rerun-locks` / `code-workflow` / `self-hosting` 的既有用例就是回归基线）。
- **`src/postgres` 不得反向依赖 `src/orchestration`**：新工作流的重跑工厂由领域模块在加载时自注册（`PgRerun.registerRerunWorkflow`）或经 `resolveWorkflow` 注入，存储层只做查询与门禁。这条在 [m7-workflow-registry 测试](../tests/m7-workflow-registry.test.ts) 里有静态断言。
- **治理账本只追加**：`rsi_stage_transitions` 的 `UPDATE` / `DELETE` / `TRUNCATE` 由 `BEFORE` 触发器直接报错，历史跃迁不会被静默改写；`optimizer_proposals` 的同一 `proposal_id` 一旦以不同载荷登记即为冲突，审计历史不可覆盖。轮转轮次是**全局单调**的，不是每轨自增——只有跨轨可比的轮次才能表达「最久未被调度者优先」。
- **Wave 2A 已合流（不再是「并行分支」）**：`src/server/` 与 `src/postgres/auto-policy.ts` 上的运维加固工单已与本节同批进入 `main`——高危运维写接口独立凭据（`AAP_OPS_TOKEN` / `x-aap-ops-token`）、HTTP 路由按域拆分、连续达标统计的 SQL `GROUP BY` 下推、`readControl` fail-closed 四项全部落地。`src/server/routes/` 整个**目录前缀**与 `src/orchestration/tap-parser.ts` 已登记进 `TCB_IMMUTABLE_PATHS`：前者保证「把代码从 `http.ts` 挪进 `routes/`」不会掉出信任边界，后者保证候选无法自改「全量回归到底跑绿了几份」的判据。两者都是 fail-closed 的目录/精确路径登记，改这里等于改合并准入与运维写入口，须同步跑 `tests/m7-security-and-summary.test.ts`。

### 复用与验证速查

```text
node scripts/check-migration-safety.mjs        # 17 份迁移零违规
node scripts/check-docs.mjs                    # 文档入口与库内链接
node scripts/check-harness.mjs                 # 含 17 份迁移登记、零停机迁移静态门禁
node --test --test-isolation=none tests/m7-workflow-registry.test.ts
node --test --test-isolation=none tests/rsi-v8-wiring.test.ts
node --test --test-isolation=none tests/tap-parser.test.ts
node --test --test-isolation=none tests/m7-security-and-summary.test.ts
node --test --test-isolation=none tests/core.test.ts
node --test --test-isolation=none tests/rerun-locks.test.ts
```

- `tap-parser` 与 `m7-security-and-summary` 都已登记进 `scripts.test`，随 `pnpm test` 与集成门禁的全量回归一同执行；`tap-parser` 单测零依赖、不连库、不起子进程，几秒内可跑完。
- `rsi-v8-wiring` 依赖真实 PostgreSQL，未设 `AAP_TEST_DATABASE_URL` 时 skip，skip 不算通过。

## 十七、UIG 设计系统护栏（Wave B，对标 ACP §2 / §4 / §8）

样式层不再是「改一处颜色顺手写一个字面值」的黑盒：Wave B 把 5 份页面样式表里的
**352 处字面颜色**（29 个不同值，含 `#hex` 与 `rgb()` / `rgba()` / `hsl()` 调用）全部迁进
[tokens.css](../apps/uig/src/styles/tokens.css)，并新增**零依赖静态守卫**
[tests/uig-design-system.test.ts](../tests/uig-design-system.test.ts)。

### 模块入口

| 关注点 | 权威位置 | 护栏 |
| --- | --- | --- |
| 全部颜色、字号、间距、层级、阴影 | [tokens.css](../apps/uig/src/styles/tokens.css) | 只有这里允许出现 `#hex` / `rgb()` / `hsl()` |
| 页面样式（5 份） | [app.css](../apps/uig/src/styles/app.css) · [factory.css](../apps/uig/src/styles/factory.css) · [persona.css](../apps/uig/src/styles/persona.css) · [topology.css](../apps/uig/src/styles/topology.css) · [improvements.css](../apps/uig/src/improvements.css) | 字面颜色必须为 0 |
| 3D 相机与雾 | [factory-scene.tsx](../apps/uig/src/components/canvas/factory/factory-scene.tsx) | 雾区间必须覆盖相机距离，否则主体被涂成底色 |
| 守卫测试 | [uig-design-system.test.ts](../tests/uig-design-system.test.ts) | 随 `pnpm test` 执行，纯静态、不连库、不起浏览器 |

### 关键约定

- **颜色令牌三档**：语义表面（`--surface-panel` / `--surface-panel-elevated` / `--surface-overlay` / `--surface-scrim`）、
  语义边框（`--border-cyan` / `--border-emerald` / `--border-amber` / `--border-danger` / `--border-violet` / `--border-unknown`）、
  以及**透明度阶梯** `--t-<族>-aNN`（`aNN` 是百分点，`a06` = 6%）。每个族都有一个不透明基准色 `--t-<族>`，
  同族各档只差透明度；要换色相只改该族基准。**新增颜色只能从 tokens.css 取，不得回写 `rgba()`。**
- **字号刻度**：`--fs-xs`(11) / `--fs-sm`(12) / `--fs-caption`(12.5) / `--fs-base`(13) / `--fs-body`(14) / `--fs-md`(16) /
  `--fs-lg`(20) / `--fs-xl`(26)。11px 是**下限**——低于它的字在 1440 等距投影和窄屏上读不出来。
- **双断点**：全站只允许 `1180px`（多栏变单栏、导航轨转横排）与 `640px`（手机）；窄屏抽屉的 JS 判定用 `1179px`。
- **层级**：`z-index` 只用 `var(--z-*)`（允许 `0` / `auto` / 负值），不接受散落的正整数。
- **焦点不可丢**：不得出现 `outline: none` / `outline: 0` 而不给可见替代；输入框改用统一的 `--focus-ring`。
- **常驻表面不用实时模糊**：固定顶栏、滚动页面、卡片、抽屉、sticky 表头一律实体暗面 + 1px 描边 + 层次阴影；
  命令面板这类瞬态浮层也收成实体面，`backdrop-filter` 全站为 0（ACP §2.0）。
- **同源页边**：顶栏 `.top-inner`、遥测条、`.layout` / `.viewport` 的水平内边距全部绑 `--pad-page`（桌面 16 / 窄屏 14），
  内容宽取 `--wrap-max: 100%`；1920 下三条边界严格对齐（错位 0px）。
- **门禁同色契约**：`--gate-skipped-{fg,bg,border}` 必须逐条指向 `--gate-failed-*`，
  `tests/browser.e2e.ts` 会逐字节比对 `.gate-skipped strong` 与 `.gate-failed strong` 的 computed color。

### 复用与验证速查

```text
node --test --test-isolation=none tests/uig-design-system.test.ts   # 12 项静态守卫
docs/design-system.md                                               # 令牌目录与迁移口径
```

- 修改这 5 份样式表后必须先跑守卫测试：它拦下字面颜色回写、非令牌字号、新增断点、散落 z-index、裸 `outline:none` 与 `backdrop-filter`。
- 微字下限 11px 有两条 CSS 之外的路子：SVG 的 `fontSize` 是 **viewBox 单位**（同一 `fontSize="3.5"` 在 34px 小人上只有约 2.6 CSS px），
  Tailwind 的 `text-[11.5px]` 又绕过样式表。两条都由守卫覆盖——SVG 里的文字改写进 `aria-label` 或普通 DOM 文本，`text-[Npx]` 不得低于 11px。
- 运行期表现（真实计算色、渲染出的 DOM 字号、1920 对齐、3D 场景可见度）由人工截图复核与 `tests/browser.e2e.ts` 覆盖，两者分工不同。
