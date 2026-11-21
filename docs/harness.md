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
| 改动 UIG | [工作台入口](../apps/uig/src/main.tsx) | [SDK 客户端](../packages/sdk/src/index.ts)、[自迭代视图](../apps/uig/src/improvements-view.tsx) | 业务调用只走 SDK；保持派单、查看、预览、验收四个入口 |
| 发布与回滚 | [操作手册](operations.md)、[发布历史](history/releases.md) | [发行脚本](../scripts/aap-release.mjs)、[Windows 启动器](../scripts/windows.pyw) | 先核对目标 SHA 与活动 SHA，再停机、切换、启动；迁移与在途任务另有兼容要求 |

## 二、核心模块边界与依赖红线

| 模块 | 责任 | 权威入口 |
| --- | --- | --- |
| 任务内核 | 步骤计划、Worker 循环与执行接口 | [Core](../packages/core/src/index.ts) |
| 程序接入 | 工作流发现、派单、快照、事件和只读视图 | [SDK](../packages/sdk/src/index.ts) |
| HTTP 边界 | 路由、请求校验、SSE 与静态装配 | [HTTP](../src/server/http.ts) |
| 持久状态 | 任务、版本、依赖、租约、游标与账本 | [PgTasks](../src/postgres/tasks.ts) |
| 执行隔离 | Herdr 等外部协议的适配层 | [Herdr](../src/execution/herdr.ts) |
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
- 迁移一致性：`migrations/*.sql` 的数字序号必须严格递增，且全部在[迁移入口](../src/postgres/migrate.ts)的 `files` 数组中登记，反之亦然。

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
| 发版与回滚 | [release-and-rollback](../.agents/skills/release-and-rollback/SKILL.md) | 已验收候选要打包上线，或需要核对、回滚活动发行 | [发行脚本](../scripts/aap-release.mjs)、[Windows 启动器](../scripts/windows.pyw)、[操作手册](operations.md) |
| 数据库迁移 | [db-migration](../.agents/skills/db-migration/SKILL.md) | 需要新增表、列、索引、约束或回填数据 | [迁移入口](../src/postgres/migrate.ts)、[最新迁移](../migrations/008_goal_specs.sql)、[任务仓储](../src/postgres/tasks.ts) |

使用约定：

- 每个 Skill 与本页第一节的任务路线一一对应；先按任务类型读本页，再进入 Skill 看分步规范。
- Skill 的权威入口一律使用仓库相对链接，只用 Read/Edit/Write/Glob/Grep 即可从入口定位调用方。
- Skill 中的验证命令仍以本页第五节的入口为准，不得用其它命令替代。
- 白名单、禁止事项与边界红线优先于本页正文；两者冲突时按更严格的一侧执行。

## 七、v6 安全与运行能力

本节记录 v6 引入、Wave 1 已合流、Wave 2 收口的能力。它们全部由源码与发行脚本本身实现，不依赖运行状态即可核对。

### 双作用域可变层

自改进只能落在两个可变层，作用域互不重叠，且永远不包含 TCB 路径：

| 作用域 | 允许的仓库相对路径 | 用途 |
| --- | --- | --- |
| `general` | `harness/general/` | 与具体产品无关、可整体挂载到外部微仓的通用脚手架 |
| `repo-aap` | `harness/repo-aap/`、`.agents/skills/` | 只服务于本仓基准的工程资产与 Skills |

作用域判定与依赖红线的代码入口见[可变层与 TCB 策略](../src/rsi/policy.ts)。运行时按 [AAP_RELEASE_ROOT](operations.md#发行根与只读加载)解析只读 Harness 根：发行模式下加载随发行包绑定的 `harness/` 与 `.agents/skills/`，避免回滚时源码层与发行层被撕裂成两代。

### 不可自改 TCB 清单

[TCB 不可变清单](../src/rsi/policy.ts)登记永久不可自改的路径，包括评测脚本、发行脚本、Windows 启动器、RSI 运行器与策略自身、PostgreSQL 账本与迁移入口，以及 `migrations/`、`.claude/` 两个目录前缀。

- `isTcbProtected` 对非法形态（反斜杠、绝对路径、盘符、`.`/`..`/空段、空串）一律按受保护处理，宁可多拦不可漏拦；Windows 与 mac 按小写比较。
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
- v1 发行始终按自己的根集合校验，因此历史 v1 发行可以在 v2 之后继续 `verify`、`activate` 与 `rollback`。回滚只移动本机活动指针，不改写任何发行目录。
- 类型声明见[发行类型](../scripts/aap-release.d.mts)；操作顺序见[操作手册](operations.md#发布与回滚)。

