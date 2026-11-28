# 工程 Harness 与上下文地图

[知识库入口](README.md) · [现行架构](architecture.md) · [Agent 开发入口](../AGENTS.md) · [操作手册](operations.md) · [Agent 工作方法](agent-workflow.md)

本页是给开发 Agent 的工程 Harness 总览与上下文地图：先按任务类型确定读取顺序，再按模块边界落到源码入口，最后用固定命令验证。它只写仓库内可核对的事实，运行状态以在线 API、数据库和活动发行指针为准。

渐进式披露分三层：第一层是 [AGENTS.md](../AGENTS.md) 与[知识库入口](README.md)；第二层是本页给出的任务路线；第三层才展开具体源码、迁移和测试文件。没有需要时不要整库通读，也不要改动本页未点名的区域。

## 一、分层上下文读取顺序

| 任务类型 | 先读 | 再读 | 落点与红线 |
| --- | --- | --- | --- |
| 浏览器 MCP 策略、并发与恢复 | [MCP 手册](../mcp/README.md#浏览器-mcp-端到端回归) | [端到端测试](../mcp/browser_task/test/browser-task.e2e.test.mjs) | 使用匿名本地页面通过真实 MCP 执行，断言业务结果、请求顺序与轨迹 |
| 新增工作流 | [HTTP 工作流注册](../src/server/http.ts)、[服务装配](../src/server/main.ts) | [SDK 工作流发现](../packages/sdk/src/index.ts)、[步骤契约](../src/execution/step-contract.ts) | 输入 Schema、能力名、交付步骤与验收要一起登记；业务输入校验由所选工作流负责 |
| 修改任务契约 | [任务状态与计划](../src/postgres/tasks.ts)、[公共类型](../packages/sdk/src/types.ts) | [核心计划与租约](../packages/core/src/index.ts)、[迁移目录](../migrations/) | 旧版本计划与在途租约仍要可读；改结构只能追加迁移 |
| 扩展 RSI 选题 | [选题目录](../src/rsi/plan.ts)、[选择器](../src/rsi/continuous.ts) | [运行器](../src/rsi/runner.ts)、[可信评测](../src/rsi/review.ts) | 先有真实 Trace 证据，再写受控执行范围和独立评测；基线必须可复现 |
| 改动 CLI 观测面 | [终端 DAG 渲染器](../src/cli/dag.ts)、[CLI 入口](../src/cli/index.ts) | [任务 ID 解析](../src/cli/task-id.ts)、[CLI 手册](cli.md) | 表格里展示的短 ID 必须能回填到操作命令；渲染器保持纯函数、零第三方依赖 |
| 改动 `aap deliver` DAG 编排 | [引擎](../src/cli/deliver-engine.ts)、[共享类型](../src/cli/deliver-types.ts) | [节点执行体](../src/cli/deliver-execute.ts)、[报告渲染](../src/cli/deliver-report.ts)、[集成合流](../src/cli/deliver-integrate.ts) | 依赖方向固定为 `types ← execute/report/integrate ← engine`，禁止反向导入形成环；四个既有公开面必须继续从 `deliver-engine.ts` re-export，`tests/deliver-and-repo.test.ts` 只从这里 import |
| 树状编排与外部受理 | [主 Agent 树状编排](../src/orchestration/lead.ts)、[外部副作用受理](../src/execution/external-action.ts) | [共享上下文](../src/postgres/context.ts)、[人工审批](../src/postgres/approvals.ts)、[受控 LLM 摘要](../src/local/llm-workflow.ts) | 共享上下文拒收私有草稿并强制两级权限隔离；外部副作用先过审批再进 `PgLedger` 四步状态机；业务 LLM 强制经 TCB Local LLM Proxy 且缺遥测 fail-closed |
| 动态组队与精准重跑 | [动态组队路由器](../src/orchestration/router.ts)、[重跑与资源锁](../src/postgres/rerun.ts) | [重跑与资源锁迁移](../migrations/011_rerun_and_resource_locks.sql)、[真实外部权威适配器](../src/execution/authority-adapters.ts) | 路由只能从已注册 profile 选，超预算/缺能力 fail-closed；重跑只重建绑定旧版本的下游，资源锁跨步骤必须带租约 |
| 受控编码、评审与自举 | [编码与评审](../src/orchestration/code-workflow.ts)、[编排与自举核验](../src/orchestration/lead.ts) | [T3 思考档位](../src/rsi/executor.ts)、[TCB 清单](../src/rsi/policy.ts) | 改动集必须同时命中 `allowedPaths` 且不触 TCB；验证配方必须是登记项；评审只读且结论为严格 JSON；合流冲突必须回滚到基线 |
| Trace 钻取 | [Trace 钻取](../src/postgres/trace-tree.ts) | [HTTP 任务路由](../src/server/routes/tasks.ts)、[SDK 类型](../packages/sdk/src/types.ts) | Trace 缺口与截断必须透传，不得编造空对象；分级自动放行已移除，不可逆副作用仍由人工审批 + `PgLedger` 拦截 |
| 业务子轨 | [业务子轨](../src/rsi/business-track.ts)、[业务可变层](../harness/business/README.md) | [策略红线](../src/rsi/policy.ts)、[反作弊审计](../src/rsi/anti-hack.ts) | 只放行 `harness/business/` 前缀；策略是零执行面白名单；门禁复用既有函数且只收紧不放宽 |
| 发布与回滚 | [操作手册](operations.md)、[发布历史](history/releases.md) | [发行脚本](../scripts/aap-release.mjs)、[Windows 启动器](../scripts/windows.pyw) | 先核对目标 SHA 与活动 SHA，再停机、切换、启动；迁移与在途任务另有兼容要求 |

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
| Trace 钻取（M3） | 只读的全链路 Trace 投影（分级自动放行已移除） | [Trace 钻取](../src/postgres/trace-tree.ts) |
| 业务可变层（M3） | `business` 作用域的声明式策略与门禁复接 | [业务子轨](../src/rsi/business-track.ts) · [业务层 README](../harness/business/README.md) |
| 高并发本地底座（M5） | 连接池按模式计算、多 Worker 进程、盲测并发上限（多版本开发 / 预览 / 集成合流已移除） | [服务装配](../src/server/main.ts) · [盲测类型](../src/rsi/bench-types.ts) |
| 工作流注册（M7） | 「有哪些工作流、能不能重跑、能不能当子任务」的唯一真相源 | [工作流注册表](../src/orchestration/workflow-registry.ts) |
| 领域素材 | ACP 只读素材、选段、渲染与技术验收 | [MV](../src/mv/workflow.ts) |
| 自迭代 | Trace 选题、隔离执行、对账与自动验收 | [运行器](../src/rsi/runner.ts) |

依赖红线：

- `packages/core` 零第三方运行时依赖，只允许 `node:` 标准库与包内相对导入。新增能力进 `src/`，不进核心包。
- `src/execution` 隔离外部协议。Herdr 的管道、参数列表和子进程细节留在这里，工作台和核心包不感知其协议。
- `src/mv` 只读 ACP 素材。它读取已确认版本、选段、渲染并做技术检查，不修改来源文件，也不代行 ACP 的成片确认、发布和付款。
- `src/server` 只做装配与边界校验；`src/postgres` 是共享事实的唯一持久层。跨层直接调用绕过这两处都会破坏版本与租约核对。

### 静态护栏检查

[check-harness](../scripts/check-harness.mjs) 把这些边界变成可执行、可回归的检查。它只读源码与文档、只用 `node:*` 标准库，默认检查仓库根，支持 `--root <目录>` 指向工作树副本。任一项违规即以非 0 退出码结束。

- 入口与链接：`AGENTS.md`、`CLAUDE.md`、[知识库入口](README.md)与本页必须存在；`README.md`、`AGENTS.md`、`docs/**/*.md` 与 `.agents/skills/**/SKILL.md` 中的库内相对链接和 Markdown 锚点必须有效，拒绝绝对路径与越界链接。
- Skills 契约：每个 `.agents/skills/*/SKILL.md` 必须有合法 YAML frontmatter，`name` 等于目录名，`description` 至少 10 个字符。
- 依赖红线：`packages/core/package.json` 不得声明 `dependencies`；`packages/core/src/**/*.ts` 的静态导入只允许 `node:` 或包内相对路径。
- 可变层作用域：`harness/general/` 不得出现 AAP 专属路径前缀（`checkGeneralHarnessScope`）；`harness/business/` 不得出现平台实现路径 `src/`、`packages/`、`.agents/skills/`（`checkBusinessHarnessScope`），两层都跳过 `.gitkeep`，摘要汇总各自的文件数。
- 迁移一致性：`migrations/*.sql` 的数字序号必须严格递增，且全部在[迁移入口](../src/postgres/migrate.ts)的 `files` 数组中登记，反之亦然。当前共 **17 份**：`001_tasks` / `002_generic_plans` / `003_rsi` / `004_aap_roadmap` / `005_task_graph` / `006_operation_ledger` / `007_rsi_review` / `008_goal_specs` / `009_rsi_experiments` / `010_shared_context_and_approvals` / `011_rerun_and_resource_locks` / `012_rsi_scope_layers` / `013_auto_release_policies` / `014_worker_registry_and_fairness` / `015_feature_tracks_and_integration` / `016_dev_tracks_sort_indexes` / `017_rsi_governance_and_ledgers`；摘要或登记任一侧不一致都非 0 退出。
- **零停机迁移静态门禁已接入**：`check-harness.mjs` 在迁移一致性之后直接 `import` [check-migration-safety.mjs](../scripts/check-migration-safety.mjs) 的 `checkMigrationsDirectory`，逐条按 `migrations/<file>:<line>:<col> [code] message` 登记违规；也就是说 `harness-check` 与 `pnpm run migration-check`（同一脚本的独立 CLI）是**同一套判据**，没有任何一边能单独放宽。
- **TCB 只登记真实存在的路径**：`TCB_IMMUTABLE_PATHS` 的每一项都必须能在仓库里找到；移除子系统时必须同步删掉对应条目，否则守卫会引用不存在的目录，看起来受保护而实际什么都没保护。目录前缀用于成组保护（如 `src/server/routes/`、`migrations/`），文件项用于「唯一入口」类模块（如 `src/orchestration/code-workflow.ts`、`src/rsi/optimizer-policy.ts`）。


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
pythonw.exe scripts/windows.pyw build          # 编译核心包、SDK、服务端与 CLI
pythonw.exe scripts/windows.pyw test           # 核心与真实 PostgreSQL 回归
pythonw.exe scripts/windows.pyw docs-check     # 校验文档入口、库内链接与正文路径
pythonw.exe scripts/windows.pyw harness-check  # 校验文档、Skills、依赖红线与迁移登记
pythonw.exe scripts/windows.pyw start|stop     # 本机服务生命周期
pythonw.exe scripts/windows.pyw release pack|verify|activate|rollback|status --sha <40位提交SHA>
pythonw.exe scripts/windows.pyw backup --out <新备份目录>
pythonw.exe scripts/windows.pyw restore --from <备份目录> --artifacts <隔离产物目录>
pnpm test                                      # 与 launcher 的 test 同一份用例清单
pnpm check                                     # tsc -p tsconfig.json
pnpm check:docs                                # node scripts/check-docs.mjs
pnpm check:harness                             # node scripts/check-harness.mjs
pnpm check:node                                # 先核对 Node 版本区间，再跑任何门禁
```

- 测试前置：Node 落在 `package.json` 的 `engines.node` 区间（`pnpm test` / `pnpm build` 会先用 `scripts/check-node.mjs` 核对）；`AAP_TEST_DATABASE_URL` 指向独立测试库。`test:service-lifecycle` 另需 `AAP_SERVICE_TEST_PG_BIN` 指向本机 PostgreSQL bin 的绝对路径。
- 文档校验脚本见[check-docs](../scripts/check-docs.mjs)；工程护栏脚本见[check-harness](../scripts/check-harness.mjs)，它只读源码与文档、零外部依赖，支持 `--root <目录>` 指向工作树副本；回归见[harness 测试](../tests/harness.test.ts)。RSI 独立评测由监督进程运行[评测脚本](../scripts/rsi-eval.mjs)，开发 Agent 只提交候选、不自行执行或提交。
- 发布只从已验收候选打包：[操作手册](operations.md)记录停机、激活、启动与回滚顺序，证据追加到[发布历史](history/releases.md)。
- 范围外的既有契约保持不动：任务版本、租约、幂等键、产物 SHA 验收与 ACP 权威边界以[现行架构](architecture.md)和[决策记录](decisions.md)为准。

## 六、仓库级 Skills 索引

高频工程作业已固化为可被 AI 直接加载的 Skill。第一层与本页第二节确认「做什么、边界在哪」，第三层展开具体源码前，先读对应 Skill 的触发条件、权威入口、操作规范、验证命令与红线。

| 作业 | Skill | 触发条件 | 主要权威入口 |
| --- | --- | --- | --- |
| 新增工作流 | [add-workflow](../.agents/skills/add-workflow/SKILL.md) | 新领域交付、新步骤链或新执行能力要出现在工作流发现中 | [HTTP 工作流注册](../src/server/http.ts)、[服务装配](../src/server/main.ts)、[JSONL 工作流](../src/local/workflow.ts) |
| 新增 RSI 选题 | [add-rsi-topic](../.agents/skills/add-rsi-topic/SKILL.md) | 从一条真实 Trace 登记选题、调整受控范围或评测配方 | [选题目录](../src/rsi/plan.ts)、[选题器](../src/rsi/continuous.ts)、[可信评测](../src/rsi/review.ts) |
| 发版与回滚 | [release-and-rollback](../.agents/skills/release-and-rollback/SKILL.md) | 已验收候选要打包上线，或需要核对、回滚活动发行 | [发行脚本](../scripts/aap-release.mjs)、[Windows 启动器](../scripts/windows.pyw)、[操作手册](operations.md) |
| 数据库迁移 | [db-migration](../.agents/skills/db-migration/SKILL.md) | 需要新增表、列、索引、约束或回填数据 | [迁移入口](../src/postgres/migrate.ts)、[最新迁移](../migrations/017_rsi_governance_and_ledgers.sql)、[任务仓储](../src/postgres/tasks.ts) |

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

本节记录 M1（v10）合流的中态骨架能力，全部遵循 `packages/core` 零第三方依赖与数据库只追加迁移红线。运维步骤见[操作手册](operations.md#v10-中态协同与外部受理运维)，系统归属见[现行架构](architecture.md#v10-中态骨架与协同能力)。

### 模块入口

| 模块 | 责任 | 权威入口 | 回归测试 |
| --- | --- | --- | --- |
| 共享上下文与人工审批 | `shared_contexts` 两级权限隔离、禁私有草稿与 `approval_requests` 幂等终态审批门禁 | [010_shared_context_and_approvals.sql](../migrations/010_shared_context_and_approvals.sql) · [context.ts](../src/postgres/context.ts) · [approvals.ts](../src/postgres/approvals.ts) | [上下文与审批测试](../tests/context-approvals.test.ts) |
| 外部副作用受理层 | 前置人工审批门禁 + `PgLedger` 四步状态机与受控 ACP 权威动作适配器（默认 `dry-run`） | [external-action.ts](../src/execution/external-action.ts) | [外部副作用测试](../tests/external-action.test.ts) |
| 业务侧 LLM 试点 | `local.llm-brief.v1` 经 TCB Local LLM Proxy 转发、权威遥测 fail-closed 与 Dev Trace 脱敏回流 | [llm-workflow.ts](../src/local/llm-workflow.ts) | [LLM 工作流测试](../tests/llm-workflow.test.ts) |
| 树状主 Agent 编排 | `agent.lead-orchestrate.v1` 拆解/审批门禁/委派/验收，及任务树、上下文、审批与收件箱 API/SDK | [lead.ts](../src/orchestration/lead.ts) · [HTTP](../src/server/http.ts) · [SDK](../packages/sdk/src/index.ts) | [树状编排测试](../tests/orchestration.test.ts) |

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

### 树状主 Agent 编排与协同 API/SDK

- [lead.ts](../src/orchestration/lead.ts) 定义 `agent.lead-orchestrate.v1`（`decompose → delegate → verify`）：校验项目标识、子任务上限与 DAG 无环、核对递归委派深度上限并将拆解计划写入共享上下文；启用 `requireApproval` 时在 `delegate` 签发 `direction` 审批后立即抛 `LeadApprovalPendingError` 释放 Worker 租约，人工批准后经 `advanceLeadApprovalStep` 安全重规划续跑，最终在 `verify` 独立核对委派记录、跨任务依赖、共享上下文与 JSON 回执 SHA-256。
- [HTTP](../src/server/routes/tasks.ts) 与 [SDK](../packages/sdk/src/index.ts) 暴露任务树（`/api/v1/tasks/:id/tree`）、共享上下文（`/api/v1/tasks/:id/contexts`、`/api/v1/contexts`）、审批（`/api/v1/approvals`、`/api/v1/approvals/:id/decision`）与「待我决定」聚合收件箱（`/api/v1/inbox`）；CLI 的 `aap inbox` 与 `aap approval` 是这些端点的薄封装。
- [发行脚本](../scripts/aap-release.mjs) 仍能校验历史清单里的 `uig` 字段（`entry`、`fileCount`、`bundleSha256`）以便回滚旧发行；本仓库已不再产出前端静态产物，新发行不含该字段。

## 十一、v11（M2）动态协作与精准重跑能力

本节记录 v11 合流的动态组队路由、精准下游重跑、真实外部权威适配器与 RSI 四作用域扩展，全部遵循现有依赖红线，结构变更只追加迁移 `011`、`012`。系统归属见[现行架构](architecture.md#v11-动态协作与精准重跑)，落地设计与波次见[M2 详细设计](m2-plan.md)。

### 模块入口

| 模块 | 责任 | 权威入口 | 回归测试 |
| --- | --- | --- | --- |
| 动态组队路由器 | `ROUTING_PROFILES` 三档 profile、预算/深度包络、失败替换至多一次、确定性 `decisionDigest` | [router.ts](../src/orchestration/router.ts) | [路由测试](../tests/router.test.ts) |
| 精准重跑与资源锁 | `planDownstream` / `recomputeDownstream` 只重建绑定旧版本的下游；`acquireResource` / `releaseResource` / `withResource` 带租约的写序锁（锁域 `92614011`） | [011_rerun_and_resource_locks.sql](../migrations/011_rerun_and_resource_locks.sql) · [rerun.ts](../src/postgres/rerun.ts) | [重跑与锁测试](../tests/rerun-locks.test.ts) |
| 真实外部权威适配器 | `createGitAuthorityAdapter`（本机裸仓受限 ref）与 `createWebhookAuthorityAdapter`（HTTPS/回环 + HMAC-SHA256 + `Idempotency-Key`），复用 `PgLedger` 四步状态机与 `unknown` 只读对账 | [authority-adapters.ts](../src/execution/authority-adapters.ts) | [权威适配器测试](../tests/authority-adapters.test.ts) |
| 编排 API / SDK | `GET /api/v1/tasks/:id/rerun-plan`、`POST /api/v1/tasks/:id/rerun`、`GET /api/v1/tasks/:id/routing`，以 `rootTaskId` / `decisionDigest` 关联路由决策 | [HTTP 任务路由](../src/server/routes/tasks.ts) · [SDK](../packages/sdk/src/index.ts) · [SDK 类型](../packages/sdk/src/types.ts) | [v11 编排测试](../tests/orchestration-v11.test.ts) |
| RSI 四作用域 | `general` / `repo-aap` / `uig` / `business` 作用域判定与纵深 TCB 清单 | [012_rsi_scope_layers.sql](../migrations/012_rsi_scope_layers.sql) · [policy.ts](../src/rsi/policy.ts) | [策略红线测试](../tests/rsi-hardening.test.ts) |

### 关键红线

- **路由 fail-closed**：只能从已注册 profile 选，超预算或能力缺失显式抛 `RoutingBudgetError`，禁止静默降档、禁止隐式回退最贵档；同输入必须同 `decisionDigest`。编排层把决策写入共享上下文 `routing_decision`，`verify` 阶段回读比对摘要。
- **重跑不越界**：`planDownstream` 深度上限 10（超限显式 `TaskConflict`），中段节点被跳过时更深下游标 `upstream-skipped` 不产生幽灵版本，所有候选工作流前置校验避免半截重跑；资源锁跨 Worker 步骤必须带租约，失租自动失效，与既有 `92614009`（共享上下文）/`92614010`（审批）咨询锁域分离。
- **外部写入零重发**：两个适配器默认 `dry-run`；live 下 Git 只写绝对路径本机裸仓的受限 ref、Webhook 只接受 `https:` 或回环端点；超时/未知回执一律 `unknown`，只走只读 `reconcile`，撤权后 `reserve` 在触碰外部系统前被拒。
- **裸仓路径守卫与系统别名**：`resolveBareRepoPath` 逐段 lstat，只跟随由 root 持有的系统别名（macOS `/var` → `/private/var`、Linux `/var/run` → `/run`），其它符号链接一律拒绝；随后仍与 `realpath` 结果比对，大小写重定向与 bind mount 继续 fail-closed。**不要退回「一律拒绝符号链接」**：那会让 `os.tmpdir()` 落在 `/var/folders/` 的 macOS 永远无法通过校验。

### 进程树与无控制台验收

- [进程树测试](../tests/windows-tree.test.ts) 与所有 Node 子进程调用在 Windows 下都要求隐藏启动链：`windows.pyw` 启动时注入 `AAP_RSI_PYTHONW`，Node 侧 `spawn` / `execFile` 必须 `windowsHide: true`，原生命令用绝对程序路径 + 参数列表。
- 浏览器端到端验收（`tests/browser.e2e.ts`）已随前端工作台移除，不再有 `browser-test` 入口；观测面验收改用 `aap status` 的终端 DAG 回归（[CLI DAG 测试](../tests/cli-dag.test.ts)）。

## 十二、M3（v12）收口：锁域分配与 Trace 缺口透传

本节记录 v12 收口时把分头实现的语义对齐到同一套事实的约束，全部可静态核对。完整能力入口见[第十三节](#十三m3v12自举研发闭环与-trace-钻取)。

### Advisory lock 键分配

- **键空间**：单参 `bigint` 锁与双参 `(int, int)` 锁**属于不同键空间**，混用不会报错，只会让两个子系统互不阻塞——功能测试全绿，红线却已失效。因此所有锁域集中登记，新模块只能从空闲号里取。
- **已分配**：`92614001` 迁移、`92614002` RSI 主进程、`92614003` 委派、`92614004` 图编辑、`92614005..92614008` 账本、`92614009` 共享上下文、`92614010` 审批、`92614011` 共享资源锁、`92614013` Worker 池、`92614015` 独立评测尝试、`92614016` 优化器轮转。`92614012`（分级自动放行）与 `92614014`（开发轨道）随对应子系统移除而**退役，不得重新分配**，否则历史部署上会与残留的锁持有者互相阻塞。
- **键不重叠断言**：[rsi-hardening 测试](../tests/rsi-hardening.test.ts) 对全部在用的键两两不重叠做静态断言。

### Trace 钻取的截断与缺口必须透传

- `TraceTreeSnapshot` 的 `truncated: boolean` 与 `gaps: TraceTreeGap[]` 是契约的一部分：`*_truncated` 类缺口（`depth_truncated` / `nodes_truncated` / `contexts_truncated` / `events_truncated` / `operation_keys_truncated`）把 `truncated` 置为 `true`，其余缺口（`unattributed_context`、`invalid_routing_payload`、`missing_ledger_operation`）只记 `gaps`。服务端绝不静默截断，也不为缺口编造空对象。
- `GET /api/v1/tasks/:id/trace-tree` 原样透传两个字段；SDK 侧对应 `TraceTreeSnapshotView.truncated` 与 `TraceTreeGapView`，调用方必须把受控子集当成不完整链路呈现。回归见 [API/SDK 测试](../tests/m3-api-sdk.test.ts) 与 [Trace 钻取测试](../tests/trace-tree.test.ts)。

### 业务层守卫

- `harness/business/` 的策略是**零执行面**的声明式白名单（`loadBusinessBriefPolicy` 先做作用域校验再 `realpath` 复核），`parseBusinessBriefPolicy` 只接受五个白名单字段；`auditBusinessCandidate` 复用 `auditCandidateDiff`，`evaluateBusinessCandidateGate` 在统计门禁之上只收紧不放宽。静态守卫 `checkBusinessHarnessScope` 已并入 `harness-check`。

## 十三、M3（v12）自举研发闭环与 Trace 钻取

### 编码与评审

- [code-workflow.ts](../src/orchestration/code-workflow.ts) 同模块提供两条工作流。`agent.code-worktree.v1`（`prepare → execute → verify`）在 `artifactDir` 同级的 `.code-worktrees/` 建隔离工作树与 `aap/code/<label>-<baseSha 前 12 位>` 分支；输入 `allowedPaths`（1–50 条）与 `verifyChecks`（`check` / `docs-check` / `harness-check` / `build`）；改动集用 `git status --porcelain --untracked-files=all` 与 `git diff --name-only` 合并去重后逐条比对白名单与 `isTcbProtected`，越界即 fail-closed 且清理现场；配方全绿才提交，`commitSha` 必须从 `baseSha` 派生且工作区干净。
- `agent.code-review.v1`（`prepare → review → verify`）按 `baseSha..targetCommitSha` 自算 diff，以 `--permission-mode plan` 只读调评审器，结论必须是 `code-review-v1` 严格 JSON（`readyToMerge` / `p0Findings` / `p1Findings` / `summary`），区间绑定与「有 P0 必须不放行」由 `assertCodeReviewOutcome` 查死。
- 合流由独立导出的 `mergeVerifiedCommits` 完成：按拓扑序 `cherry-pick`，任一步冲突即回滚到 `expectedBaseSha` 并抛 `CodeMergeConflictError`。
- **外部命令只走 `runHiddenCommand`**：只接受绝对程序路径 + 参数数组 + `windowsHide`，错误信息只暴露截断后的 stderr/stdout，绝不把整份 env 带进错误。测试里给裸名（如 `'git'`）会直接「要求配置绝对执行路径」失败——测试必须用 `defaultGitBinary()` 之类的解析器取绝对路径。
- 回归：[编码与评审测试](../tests/code-workflow.test.ts)。

### 编排层自举核验

- [lead.ts](../src/orchestration/lead.ts) 的 `agent.lead-orchestrate.v1` 把 `subtasks[].workflow` 放开为 `LEAD_SUBTASK_WORKFLOWS`（`local.jsonl-summary.v1` / `local.llm-brief.v1` / `agent.code-worktree.v1` / `agent.code-review.v1`），每项都有独立校验器与计划工厂。
- `verify` 阶段由 `collectSelfHostingCommits` 只读汇总 `code_worktree_delivery` 与 `code_review_delivery` 共享上下文，按子任务拓扑序核对「每个提交都有放行评审且 P0 为 0」，通过后写 `lead_self_hosting_summary`，阻断时写 `self_hosting_review_gate` 并让主任务失败。评审证据先按 `targetCommitSha` 归组，再逐条做身份核验（任务真实存在、工作流为 `agent.code-review.v1`、不在执行中、冻结输入的目标提交一致），编码子任务给自己「写通过」或其他工作流伪造的记录一律记 `review_forged` 并阻断。
- 返工上限 `MAX_SELF_HOSTING_FIX_ROUNDS = 2`，由 `stepDeferral` 自动补派复审、限次定向返工后经 `mergeVerifiedCommits` 顺序合流；合流冲突抛 `self_hosting_merge_conflict` 停机而非半截落地。
- 回归：[自举测试](../tests/self-hosting.test.ts)。该文件依赖真实 `git` 与绝对程序路径，跑之前确认 `defaultGitBinary()` 能解析出绝对路径。

### Trace 钻取与 API/SDK

- [trace-tree.ts](../src/postgres/trace-tree.ts) 的 `PgTraceTree.readTraceTree` 在 `REPEATABLE READ READ ONLY` 事务里只发 `SELECT`，以 `rootTaskId` 为根沿依赖与委派边展开，逐节点给出 `routing`（`profile` / `rule` / `decisionDigest` / 成本 / 步数）、`codeArtifacts`（`commitSha` / `branch` / `reviewReadyToMerge` / `p0Count`）、`approvals`、`operationKeys` 与 `delivery` SHA，顶层汇总 `externalReceipts` 与 `costSummary`。
- 入参超硬顶（深度 16 / 节点 200）报错，树撞上限截断并记 `*_truncated`；评审结论按 `targetCommitSha` 从独立上下文人回填，并做「任务存在 + 工作流匹配 + 已验收 + `author_task_id = scope_id`」身份核验。
- `agent.code-worktree.v1` 与 `agent.code-review.v1` 只有在 `AAP_CODE_WORKFLOW_ENABLED=1` 时才出现在发现列表并由 Worker 挂载能力；`AAP_CODE_EXECUTOR_MODE=local-cli` 时直接调用本机 `claude` / `codex`（需 `AAP_CODE_CLAUDE_BIN` / `AAP_CODE_CODEX_BIN` 绝对路径与 `AAP_CODE_ALLOWED_REPOS` 白名单）。
- **已移除**：v12 引入的分级自动放行（auto-policy）模块与 UIG 面板已随子系统移除，迁移 `013` 按只追加契约保留。

详细契约与排障步骤见[操作手册的 M3 章节](operations.md#m3-受控编码与-trace-钻取运维)。

## 十四、M4（v13）多 Worker、零停机迁移护栏与受控优化器

### 多 Worker 池

- [014_worker_registry_and_fairness.sql](../migrations/014_worker_registry_and_fairness.sql) 的 `worker_heartbeats` / `worker_step_leases` 两表 + [workers.ts](../src/postgres/workers.ts) 的 `PgWorkerRegistry`：幂等注册、只刷心跳的保活、能力亲和的确定性公平领取、`SKIP LOCKED` 零重复、失联租约回收、粘性 `draining`。
- `listWorkers({ staleAfterMs })` 的 `alive = status !== 'stopped' && now - last_heartbeat_at <= staleAfterMs`；`reapDeadWorkerLeases` 只回收同一阈值下已失联的 Worker 的租约，并对同一阈值幂等（第二次返回空）。**失联判定依赖心跳写入停止**——压测必须真的杀进程（POSIX 用 `process.kill(pid, 0)` 探测存活，Windows 用 `taskkill /T /F` + `tasklist`），伪造“崩溃”在跨进程语义下不成立。
- 回归：[Worker 池测试](../tests/worker-pool.test.ts)、[多进程压测](../tests/multiprocess-worker-stress.test.ts)。

### 零停机迁移静态门禁

- [check-migration-safety.mjs](../scripts/check-migration-safety.mjs) 覆盖七类破坏性 DDL，对 PL/pgSQL 美元引号块体递归扫描，对动态 `EXECUTE` 直接拒绝；历史 `002` / `012` 按「文件名 + LF SHA-256 + 违例码白名单」双锁放行。
- 该门禁已并入 `harness-check`，也是 `pnpm run migration-check` 的同一套判据，没有任何一边能单独放宽。回归：[迁移安全测试](../tests/migration-safety.test.ts)。

### 多轨受控优化器

- [optimizer-policy.ts](../src/rsi/optimizer-policy.ts) 的 `readMultiTrackSnapshot` + `planNextTrackAllocation`（单轨 STOP 不连坐，确定性 `digest`）+ `auditOptimizerProposal`（七类零放宽拒绝码，阈值放宽强制人工审批）。**不新增表**，只读既有 `rsi_experiments` / `rsi_epoch_budgets`。
- 每轨带 `evaluationSupported` 诚实标注：`uig` / `business` 没有自动盲测沙箱，就不声称支持。回归：[优化器策略测试](../tests/rsi-optimizer-policy.test.ts)。

### 已移除

- 开放领域插件注册中心（`src/plugins/registry.ts` 与仓库根 `plugins/`）已移除，`TCB_IMMUTABLE_PATHS` 里的 `plugins/` 前缀同步删掉。

## 十五、M5（v14）高并发本地底座

- 便携 PG 参数化：`AAP_PG_MAX_CONNECTIONS`（默认 `200`，范围 `24..1000`）与 `AAP_PG_SHARED_BUFFERS`（默认 `256MB`，上限 `4096MB`，非法值 fail-closed）；`AAP_WORKER_COUNT`（默认 `1`，范围 `1..16`）拉起多 Worker 进程、各写 `.local/worker-<n>.log`、注入唯一 `AAP_WORKER_ID`。
- [main.ts](../src/server/main.ts) 的 `resolvePoolMax` 按模式计算池上限（`api=32` / `worker=max(32, min(100, 并发+12))` / `rsi=8` / `migrate=2`，显式 `AAP_PG_POOL_MAX` 优先，范围 `1..128`，超界 fail-closed）；`DEFAULT_WORKER_CONCURRENCY` 为 `8`，整机建议告警线 `WORKER_RECOMMENDED_CONCURRENCY = 80`（可用 `AAP_VENDOR_CONCURRENCY_LIMIT` 在 `1..1024` 内覆盖），领单空转抖动 `claimIdleDelayMs()` 落在 `[400,600)` 防惊群。
- [bench-types.ts](../src/rsi/bench-types.ts) 把盲测并发上限设为 `MAX_PG_CONCURRENCY = 16`、`MAX_NON_PG_CONCURRENCY = 90`，默认仍保守；PG 车道有物理余量正是因为便携 PG 的 `max_connections` 默认提到 `200`。
- **已移除**：多版本并行开发、隔离预览、集成合流与 UIG 独立通道已随子系统移除；`dev_tracks` / `integration_batches` 表（迁移 `015`、`016`）保留但无读写方，见[第十七节](#十七已移除子系统与归档口径)。

## 十六、v17（M7）底座收敛、RSI 治理闭环与路由分域

- **底座工具收敛**：[canonical.ts](../packages/core/src/canonical.ts) 的 `canonicalJson` 与 `SECRET_ENV_NAME_PATTERN` / `isSensitiveEnvKey` / `stripSensitiveEnv` 是唯一实现；合并后的敏感名单只多剥不少剥，历史摘要逐字节不变。
- **工作流单一真相源**：[workflow-registry.ts](../src/orchestration/workflow-registry.ts) 的 `BUILTIN_WORKFLOW_CAPABILITIES` 是唯一声明点，`builtinWorkflowEntry` 对未登记工作流直接抛错（宁可启动失败也不留半接线）；`resolveForRerun` / `resolveForSubtask` 是存储层与编排层唯一该问的两个问题。回归：[工作流注册表测试](../tests/m7-workflow-registry.test.ts)。
- **依赖方向**：[rerun.ts](../src/postgres/rerun.ts) / [trace-tree.ts](../src/postgres/trace-tree.ts) 不再 import `src/orchestration`，改为领域侧自注册与注入。
- **RSI v8 治理闭环**：[017_rsi_governance_and_ledgers.sql](../migrations/017_rsi_governance_and_ledgers.sql) 只追加 `rsi_stage_transitions`（不可变账本，触发器拒 `UPDATE` / `DELETE` / `TRUNCATE`）、`optimizer_proposals`（元提案审计与人工审批）、`optimizer_schedule_state`（全局单调轮次）。[runner.ts](../src/rsi/runner.ts) 把状态与账本写在同一事务并导出 `runRsiTickOnce`；[roadmap.ts](../src/rsi/roadmap.ts) 的 `completeRoadmapPhase` 在单事务内完成绑定候选与完成评测。回归：[v8 接线测试](../tests/rsi-v8-wiring.test.ts)、[金丝雀测试](../tests/rsi-v8-canary.test.ts)。
- **路由分域**：[http.ts](../src/server/http.ts) 只留装配、来源护栏、错误处理、静态首页与任务 SSE；其余路由在 [routes/ 目录](../src/server/routes/shared.ts) 按域注册。**新增路由必须落到对应域模块**，且 `src/server/routes/` 整个前缀在 TCB 内。回归：[M7 安全与摘要测试](../tests/m7-security-and-summary.test.ts)。
- **高危运维写接口凭据**：`createOpsGuard` 在无 `Origin` 的 CLI/SDK 路径上要求 `x-aap-ops-token`，先 SHA-256 再 `timingSafeEqual`；未配置 `AAP_OPS_TOKEN` 的部署保持既有语义。
- **已移除**：集成合流 TAP 判据、通用多选裁决（锦标赛）、并发档位配置中心与前端工程均已移除，见下节。

## 十七、已移除子系统与归档口径

`975bc96` 一次性移除了前端工作台 UIG、多版本并行开发与集成合流、分级自动放行、领域插件注册中心与并发档位/锦标赛。**代码层面它们不存在**；迁移按只追加契约保留，历史设计文档按当时的验收事实保留。

权威清单（含保留的迁移与替代入口）见[现行架构的「已移除子系统与保留的迁移」](architecture.md#已移除子系统与保留的迁移)。

维护要求，供后续改动与文档评审逐条核对：

- **正文路径可校验**：`check-docs` 会校验反引号里以仓库顶级目录开头的路径是否存在。引用已删除对象时，同一行必须显式写出「已移除 / 已归档」，否则门禁失败。
- **归档设计文档**：`docs/m2-plan.md`–`docs/m6-uig-plan.md`、`docs/midstate-plan.md`、`docs/design-system.md` 头部有 `<!-- docs:archived-design -->`，正文路径按当时状态保留、不再随代码更新；链接与锚点仍然全部校验。
- **迁移不可删改**：已应用的迁移文件不因代码移除而删除或重写，只在文档里标注「无读写方」。
- **锁域与作用域取值**：退役的 advisory lock 号不得重新分配；`scope_layer` 的 `uig` 取值保留在策略与迁移里，用于把已移除的上游诚实标注为「无自动评测」。
- **新增能力要双向登记**：新增模块时同步更新本页、[现行架构](architecture.md) 的模块表与 `TCB_IMMUTABLE_PATHS`；移除模块时同样删干净，避免守卫与文档指向不存在的路径。
