# AAP CLI-First 命令行手册

[知识库入口](README.md) · [现行架构](architecture.md) · [操作手册](operations.md) · [SDK 接口](../packages/sdk/src/index.ts)

AAP 采用 **SDK 为核心、CLI 为薄接入层** 的清晰分层设计：

- **程序接入（核心）**：[`@aap/sdk`](../packages/sdk/src/index.ts) 封装全部 HTTP 控制面、工作流发现、派单、审批、上下文、Worker 池与 SSE 事件流。
- **命令行接入（CLI-First）**：[`src/cli/index.ts`](../src/cli/index.ts) 作为面向终端、脚本与外部 Agent 的统一命令行入口（`aap`），**所有业务与控制面命令一律通过 `@aap/sdk` 调用**（含 `aap status --watch` 终端实时任务状态），本机进程与不可变发版命令通过 `scripts/windows.pyw` 无控制台隐藏链执行。

任何外部系统既可以直接依赖 `@aap/sdk` 编程接入，也可以直接通过 `aap <命令> --json` 以命令行方式无侵入接入，两者语义完全同源。

## 安装与调用方式

仓库内开发态与已构建态均可通过以下方式调用：

```text
pnpm aap --help
node --env-file-if-exists=.env dist/cli/index.js status
```

不可变发行包（`.local/releases/<sha>/`）同样自带编译后的 `dist/cli/index.js` 与 `bin: { "aap": "./dist/cli/index.js" }`，支持与线上版本严格对齐。

## 全局选项与退出码

| 选项 / 环境变量 | 说明 |
| --- | --- |
| `--api <url>` / `AAP_API_URL` | AAP API 地址，默认 `http://127.0.0.1:${AAP_PORT:-8786}` |
| `--ops-token <token>` / `AAP_OPS_TOKEN` | 高危运维写接口凭据（`x-aap-ops-token`） |
| `--json` | 输出纯 JSON（机器解析与 Agent 自动化推荐） |
| `-h, --help` | 打印帮助信息 |

稳定退出码契约：

| 退出码 | 含义 |
| --- | --- |
| `0` | 执行成功 |
| `2` | 参数或用法错误 |
| `3` | API 4xx 业务/权限/校验/冲突错误 |
| `4` | API 5xx / 503 未装配错误 |
| `5` | 网络错误或本机 AAP 服务不可达 |
| `1` | 其它未归类错误 |

## 全量命令速查

### 1. 平台状态与工作流发现

```text
aap capabilities [--json]
aap run ["<目标描述>"] [--preset <name> | --spec <file.json>] [--workflow <id>] [--paths <a,b>] [--acceptance <标准1;标准2>] [--scale <1..5>] [--scale-strategy best|race] [--auto-accept] [--no-learn] [--dry-run] [--no-wait] [--json]
aap deliver init "<复杂目标>" [--template fullstack|modular] [--out <plan.json>] [--json]
aap deliver --plan <plan.json|-> [--integrate] [--target-branch <branch>] [--no-auto-accept] [--no-learn] [--dry-run] [--concurrency 1..16] [--timeout-ms N] [--retries 0..3] [--report <file.md>] [--resume-from <prev-result.json>] [--json]
aap deliver --preset <name> [同上选项] [--json]
aap batch --from <tasks.json|-> [--concurrency 1..30] [--auto-accept] [--no-wait] [--dry-run] [--json]
aap repo list | register [path] [--name <alias>] | remove <name> [--json]
aap preset list | show <name> | save <name> (--from <file.json> | --spec <json> | --from-plan <plan.json|->) | capture <name> --from-task <taskId> | remove <name> [--json]
aap memory list | add --pattern "<场景>" --guidance "<经验>" [--scope <scope>] [--tags a,b] | learn --from-task <taskId> | search "<目标>" | stats | prune [--max-entries N] [--dry-run] | compact [--scope <scope>] [--threshold <0.5..0.95>] [--dry-run] | remove <id> [--json]
aap status [taskId] [--task <id>] [--workflow <id>] [--status <s1,s2>] [--watch|-w] [--interval <ms>] [--max-ticks <N>] [--limit N] [--all] [--json]
aap health [--json]
aap doctor [--fix] [--json]
aap audit [--max-lines N] [--json]
aap version [--local | --all] [--json]
aap update [status | check | apply | rollback] [options] [--json]
aap trace [list | analyze] [--source workflow|browser|desktop|all] [--days N] [--limit N] [--emit-plan <file.json>] [--plan-workflow <id>] [--json]
aap observability [--json]
aap workbench [--json]
aap workflow list [--local|--all] [--json]
aap workflow show <workflowId> [--local] [--json]
aap workflow recommend "<目标描述>" [--local] [--json]
aap workflow route "<目标描述>" [--workflow <id>] [--json]
aap workflow scaffold <id> [--template quick|general|standard] [--title <标题>] [--out <file.json>] [--install] [--json]
aap workflow validate <file.json> [--json]
```

> `aap status` 按 Workflow 分组，每张任务单占一行，横排当前版本的全部步骤（`●` 执行中、`○` 未开始、`✓` 完成、`✗` 失败）。指定任务 ID 可展开委派树、步骤 DAG 和 Trace。终端总览默认最多显示 50 张任务单，`--json` 默认 5 张。两者均可用 `--limit` 指定数量。

#### 智能路由与 Provider 降级链诊断：`aap workflow route`

```text
aap workflow route "<目标描述>" [--workflow <id>] [--json]
```

纯离线命令（不连接服务端、不派单、不写文件），读取本机合并工作流目录（内置共享 + `~/.local/share/aap/workflows/`）与本机 T3 设置，回答「这个目标会落到哪个工作流、它每个节点用哪个实例、换绑前缺什么」：

1. **选工作流**：传目标描述时调用 `recommendWorkflows` 排序；传 `--workflow <id>` 时显式指定并覆盖自动推荐，若同时给了目标，`reasons` 会记下「自动推荐为 X，已按显式指定覆盖」。显式指定只在本机目录中查找，已禁用的工作流也能诊断（`workflowEnabled=false`）。
2. **展开 DAG**：逐个节点解析阶段 Provider，再按与 `compileDeliveryCatalog` 一致的绑定规则取降级链：节点显式 `t3` / `backupT3` 优先，否则回落到 Provider 的 `defaultT3` / `backupT3`；按 `key@revision` 去重并保持主链在前。
3. **核对实例**：读取 `T3CODE_HOME`（默认 `~/.t3`）下 `userdata/settings.json` 的 `providerInstances`，`enabled !== false` 视为就绪（与 `aap doctor` 的 `t3-providers` 检查共用同一份解析层）。

`--json` 回执字段：

| 字段 | 说明 |
| --- | --- |
| `goal` / `workflow` / `workflowTitle` / `workflowSource` / `workflowEnabled` | 目标原文、选中的工作流与来源（`builtin` / `local` / `override`） |
| `reasons` | 推荐或显式指定与覆盖的判定理由 |
| `ready` | 全部节点链上实例均已就绪且无未解析引用；设置文件缺失时恒为 `false` |
| `missingInstances` | 引用了但本机未启用（或不存在）的实例名，按名称排序 |
| `unresolvedRefs` | 目录中找不到对应定义的 `key@revision`（Provider 或 T3 定义缺失） |
| `settingsPath` / `instancesConfigured` | 实际读取的 settings.json 路径，以及是否真的读到 `providerInstances` |
| `nodes[].key` / `stage` / `providerKey` / `chain[]` | 节点标识、阶段、阶段 Provider 参考号与降级链 |
| `chain[].key` / `instance` / `model` / `effort` / `role` / `instanceReady` | T3 参考号、实例名、模型、思考强度、`primary`/`backup` 与实例就绪状态 |

退出码：目标为空且未传 `--workflow`、指定的工作流不存在、或目录中没有可路由的已启用工作流，一律按用法错误退出 `2`；正常诊断（含 `ready=false`）退出 `0`，缺失项从回执读取而不是看退出码。

#### Trace 分析到自改进派单：`aap trace analyze --emit-plan <file.json>`

`aap trace analyze` 只诊断不行动，真正的闭环要有人把结论翻译成 `aap deliver` 的 DAG 计划。`--emit-plan` 把这一步固化下来：

```bash
aap trace analyze --days 7 --emit-plan ./.local/trace-deliver-plan.json --json
aap deliver --plan ./.local/trace-deliver-plan.json --integrate --json
```

计划基于与分析完全相同的记录集合（同样受 `--source` / `--days` / `--workflow` / `--status` 过滤）；MCP 轨迹的失败聚类以工具名作为 `stepKey`。生成过程不连接服务端、不派单。

| 维度 | 规则 |
| --- | --- |
| 节点来源 | 依次取**高频失败根因**（`topFailureReasons`，按次数降序）→ **慢工作流**（`slowSteps`，P95 ≥ 300s）→ **backup 降级热点**（同一 Provider/模型降级 ≥ 2 次） |
| 节点数量 | 最多 3 个，`id` 依次为 `fix-1..fix-N`，节点间无依赖（可并行），每个高频问题单独成节点 |
| 节点内容 | `title` 指出问题；`goal` 写明问题证据（次数、步骤、样本任务短 ID、最近错误）与最小可行修复方向；`acceptance` 给出可核对判据 |
| 工作流 | 缺省 `agent.code-quick-fix.v1`，可用 `--plan-workflow <id>` 覆盖 |
| 空分析兜底 | 无失败聚类、无慢工作流、无降级热点时生成**一个**「基线巡检与性能基线巩固」节点，保证产物始终是合法计划 |
| 合法性 | 生成结果经 `validateDeliverPlan` 校验后才落盘；`--emit-plan` 自动递归创建父目录 |
| 回执 | `--json` 额外带 `emittedPlanFile`（绝对路径）与 `emittedPlan`（完整计划对象），其余分析字段不变 |
| 退出码 | `--emit-plan` 为空（含只写标志不带值）按用法错误退出 `2`，且不会先跑分析 |

`src/cli/trace-plan.ts` 同时导出 `topFailureReasons` / `slowSteps` / `providerBackupFailures`，供脚本直接消费分析结论而不解析终端文本。

#### 经验记忆库：自动注入与收口提炼

`aap run` 默认检索本机经验库并注入 `originalRequest`（`--no-memory` 关闭）。记忆库路径由 `AAP_MEMORY_FILE` 覆盖，默认 `~/.local/share/aap/memory/entries.json`。

两种沉淀入口，写入同一条 `scope + pattern` 去重路径（命中既有条目即覆盖 `guidance` 并刷新 `updatedAt`，回执 `created=false`）：

| 入口 | 适用场景 |
| --- | --- |
| `aap memory add --pattern "<场景>" --guidance "<经验>"` | 手工记录不来自具体任务的通用经验 |
| `aap memory learn --from-task <taskId>` / `aap run` / `aap deliver`（默认开启） | 从已收口任务自动提炼 |

提炼规则：仅接受 `review` / `delivered` / `rejected` / `failed` 任务（未收口返回退出码 `2`）。成功任务记目标、工作流、改动范围与验收标准；失败任务额外取失败步骤的 `error` 作为根因，并给出复发规避建议。`scope` 取 `input.repository` 的目录名（缺省 `global`），`pattern` 为「目标（工作流：<id>）」。提炼结果不含任务 UUID 与绝对路径。

`aap run` 与 `aap deliver` **默认**在任务收口后自动提炼经验（`aap run` 单任务收口或 `--scale` 胜出候选收口后提炼一条，`aap deliver` 提炼各节点与整单编排经验并回写正负反馈）。`--no-learn` 显式关闭；`--learn` 保留向后兼容，语义仍是开启。`--no-wait` 与 `--dry-run` 下任务尚未收口，自动跳过并在 JSON 里标注 `learn.skipped=true`。提炼失败不阻断交付，错误写入 `learn.error`。

`--scale-strategy race` 在胜出候选出现后，会尽力对仍未收口的落败候选调用 `aap task cancel` 同一条服务端路径：回执 `cancelledLosers` 列出成功取消的任务 ID，`cancelledLoserErrors` 逐项记录取消失败的原因（不阻断胜出结果）；已进入 `review`/`failed`/`rejected` 的候选不会被取消。

#### DAG 交付报告：`aap deliver --report <file.md>`

`aap deliver --plan <plan.json> --report <file.md>` 在交付收口后把整单结果渲染成结构化 Markdown 报告并落盘（自动创建父目录），`--json` 回执额外带 `reportFile`（绝对路径）；不带 `--report` 时回执结构不变。

| 报告章节 | 内容 |
| --- | --- |
| 概要 | 标题、总体结果、执行模式（实跑 / dry-run）、仓库与仓库根目录、基线提交、总耗时、节点成功数、复用节点（`--resume-from`）、沉淀经验条数 |
| 拓扑顺序 | 实际调度的节点顺序（`a → b → c`） |
| 节点明细 | 每个节点的 ID、状态（`delivered` / `review` / `failed` / `rejected` / `skipped` / `error` / `dry-run`，含是否复用上一轮、是否自动验收、重试次数标注）、`taskId`、`candidateSha`、耗时、改动文件、摘要或错误 |
| 全部改动文件 | 跨节点去重后的完整文件列表 |
| 集成合流与 finalVerify | 合流结果、基线、目标分支、合流后 HEAD、合流节点，以及每条验收命令的 `exitCode` 汇总表与逐条输出摘要（代码围栏） |
| 沉淀经验 | 本次沉淀的经验条数，或 `--no-learn` 关闭说明 |

报告文本不含时间戳与随机数，同一份执行结果始终渲染成同一份 Markdown，便于比对与 CI 快照回归；表格单元格内的 `|` 与换行会被转义，`finalVerify` 输出以代码围栏（检测到 ``` 时自动加长围栏）逐条附在命令汇总表之后，避免撑破表格。`--dry-run --report <file.md>` 同样生成「交付计划预览」报告（含各节点预览状态，标注未执行合流）。实现见 [deliver-report.ts](../src/cli/deliver-report.ts) 的 `formatDeliverReportMarkdown` / `writeDeliverReportFile`；`deliver-engine.ts` 仍原样 re-export 这两个函数，既有调用方无需改动。

#### DAG 断点续跑：`aap deliver --resume-from <prev-result.json>`

```bash
aap deliver --plan .aap-plan.json --json > deliver-result.json   # 第一轮（可能有节点失败）
aap deliver --plan .aap-plan.json --resume-from deliver-result.json --integrate --json
```

`--resume-from` 读取上一轮 `aap deliver --json` 的**完整回执**，把其中 `ok === true` 且终态为 `delivered` / `review` 的节点直接复用，不再派单：

| 判据 | 行为 |
| --- | --- |
| 节点命中，且**全部上游本轮也命中复用** | 跳过派单，保留原 `taskId` / `candidateSha` / `changedFiles` / `summary`，结果标注 `resumed: true` |
| 节点命中，但任一上游本轮被重跑（上游失败后重跑、上游未命中或已从计划移除） | 必须重跑，保证下游读到的是本轮真实契约 |
| 节点未命中（`failed` / `rejected` / `skipped` / `error` / `dry-run`，或 `ok !== true`） | 正常派单重跑 |
| `--dry-run` 同时给 `--resume-from` | 不派单也不复用，仍只输出计划预览 |

JSON 回执新增 `resumedNodes`（拓扑序的复用节点 ID 列表，无复用时不出现）；Markdown 报告在概要表给出复用节点，节点明细的状态列标注「（复用上一轮）」。复用节点的本次耗时记为 0，`--integrate` 仍按拓扑序 cherry-pick 复用节点的 `candidateSha`，合流与 `finalVerify` 语义不变。文件不可读或结构不合法（非 JSON 对象、缺 `nodes` 数组）按用法错误退出 `2`，不会静默降级成整单重跑。实现见 [deliver-engine.ts](../src/cli/deliver-engine.ts) 的 `loadResumeNodes` / `executeDeliverPlan`。

#### DAG 节点级自动重试：`retries` / `defaultRetries` / `--retries <0..3>`

节点失败后无需人工重跑整单：交付引擎会带失败根因自动重新派单同一节点。

| 配置项 | 位置 | 说明 |
| --- | --- | --- |
| `defaultRetries` | 计划顶层（可选，`0..3`，缺省 `0`） | 所有节点的默认自动重试次数 |
| `retries` | 单个节点（可选，`0..3`，缺省沿用 `defaultRetries`） | 覆盖该节点的重试次数 |
| `--retries <0..3>` | 命令行 | 统一覆盖上述两者；非整数或越界按用法错误退出 `2` |

判定与行为：

| 情形 | 行为 |
| --- | --- |
| 节点终态为 `failed` / `rejected` / `error`，且 `attempts <= retries` | 立即重新派单，**每次重试使用新的幂等键**（同键会被服务端当成重复提交返回上一轮失败任务） |
| 重试时注入的根因 | 取失败步骤的 `error`（`rejected` 额外给出「收敛到 allowedPaths / 补充证据」提示），以 `[上次尝试失败根因与规避提示]` 段落拼在 goal 末尾；无更细原因时给出通用自检提示 |
| 成功（`delivered` / `review`），或重试次数耗尽 | 落终态；失败时 `error` 追加「（已尝试 N 次）」 |
| `delivered` 以外的终态如 `skipped`（上游失败） | 不重试，由上游节点自身的重试决定是否恢复 |
| `--dry-run` | 不派单，因此永远只尝试 1 次，回执不含 `attempts` |

回执每个节点新增 `attempts`（实际尝试次数，`1` 表示首次成功，`--resume-from` 复用的节点原样保留上一轮数字）；Markdown 报告与终端表格仅在 `attempts > 1` 时标注「（N次尝试）」。中间失败尝试不写入自动学习输入，只有终态进入经验沉淀。实现见 [deliver-execute.ts](../src/cli/deliver-execute.ts) 的 `buildDeliverRetryHint` 与 [deliver-engine.ts](../src/cli/deliver-engine.ts) 的 `executeDeliverPlan`（两者均从 `deliver-engine.ts` re-export，既有调用方无需改动）。

#### DAG 交付计划固化与复用：`aap preset save --from-plan` / `aap deliver --preset <name>`

复杂 DAG 计划可以先沉淀成预设，重复派单时不必再带一份 JSON 文件：

```bash
aap preset save fullstack-board --from-plan ./.local/plans/board.json --json   # 校验后固化为 DAG 计划预设
aap preset list --json                                                         # 该预设类型显示为「DAG计划」
aap deliver --preset fullstack-board --dry-run --json                          # 预览
aap deliver --preset fullstack-board --integrate --json                        # 实跑
```

| 维度 | 规则 |
| --- | --- |
| 存入内容 | `--from-plan` 读取计划后先经 `validateDeliverPlan` 校验，存入 `TaskRunSpec.deliverPlan`（已归一化的合法 `DeliverPlan`）；`-` 表示从 stdin 读取 |
| 预设类型 | 带 `deliverPlan` 的预设标为「DAG计划」，其余仍为「单任务」；`aap preset list` 表格与 `--json` 回执的 `kind`（`single` / `dag`）标注类型，`aap preset show` 回执同样带 `kind` |
| 规格校验 | `normalizeRunSpec` 要求至少提供 `goal`、`workflow` 或 `deliverPlan` 之一；`deliverPlan` 必须是 JSON 对象。既有全部单任务预设不受影响 |
| 互斥 | `--from-plan` 与 `--from` / `--spec` / `--spec-file` 同时传按用法错误退出 `2`；文件不可读、非 JSON 或 DAG 不合法同样退出 `2`（计划必须在保存时就合法，不等到派单才炸） |
| 执行 | `aap deliver --preset <name>` 取出 `deliverPlan` 后**再次** `validateDeliverPlan`，其余选项与 `--plan` 完全一致；`--json` 回执额外带 `planPreset` |
| 错误 | `--preset` 与 `--plan` 同时传、预设不存在、或预设不含 `deliverPlan`（单任务配方误用）一律用法错误退出 `2` |

`aap run --preset` 只接受单任务配方：指向 DAG 计划预设时会直接提示改用 `aap deliver --preset <name>`。实现见 [presets.ts](../src/cli/presets.ts) 的 `normalizeRunSpec` / `presetKind` 与 [deliver.ts](../src/cli/commands/deliver.ts)。

#### 记忆库噪声淘汰：`aap memory prune`

记忆库会被反复失败的低质经验污染，容量也有硬上限（写入时按 200 条截断）。`aap memory prune` 做一轮确定性治理，回执 `removedCount` / `removedIds` / `removedEntries` / `remaining`：

| 判据 | 行为 |
| --- | --- |
| 噪声经验：`failureHits >= 2` 且 `successHits === 0` | 无论库容量多大都淘汰 |
| 超出容量：给出 `--max-entries N` 且剩余条目多于 N | 其余条目按成功率与命中数从低到高淘汰至 N 条（同分先淘汰更旧的） |

`--dry-run` 只计算并返回 `removedIds` / `remaining`，不写盘。`aap memory prune --max-entries 50 --dry-run --json` 可用于先复核再执行。

#### 记忆库语义归并：`aap memory compact`

`prune` 按失败计数与容量做「减法」，但长时间自学习会写进大量意思相同、措辞略有差异的经验（同一目标换个说法再来一次），它们各自都没到淘汰线，却会把 200 条容量挤满。`aap memory compact` 在**不丢信息**的前提下把这些近似条目压成一条：

```bash
aap memory compact --dry-run --json     # 先看归并分组
aap memory compact --scope AgentAutomationPlatform --threshold 0.75 --json
```

| 维度 | 规则 |
| --- | --- |
| 比较范围 | 只在**同一 `scope`** 且**同状态维度**内比较；`[成功]` / `[失败]` / 通用三种维度互不跨状态合并（成功配方与失败教训信息价值相反） |
| 相似度 | `pattern + tags` 词元集合的 Jaccard 相似度。中文按**二元组（bigram）**切分，英文/数字按词切分，因此中文长句无空格也能正确比对 |
| 归并判据 | 相似度 `>= --threshold`（默认 `0.65`，允许 `0.5..0.95`；越界或非数值按用法错误退出 `2`） |
| 代表条目 | 优先保留 `successHits` 高 → `hitCount` 高 → `updatedAt` 新 → `id` 字典序靠前者；`pattern` / `guidance` 取代表条目的正文 |
| 计数合并 | 同簇累加 `hitCount` / `successHits` / `failureHits`，`updatedAt` 取簇内最新 |
| 标签合并 | `tags` 按小写去重合并，保留首次出现的原始大小写 |

回执字段：`mergedGroups`（归并组数）、`removedCount`（被吸收条目数）、`remaining`（归并后条数）、`threshold`、`dryRun`，以及 `groups[]`（每项 `keptId` / `mergedIds` / `similarity`，`similarity` 是该组内被吸收条目与代表条目的**最低** Jaccard 相似度，取 3 位小数）。

`--dry-run` 只返回分组与计数，不写盘，回执内容与真实执行完全一致；`--scope` 只压缩指定作用域，缺省逐 scope 分桶处理。

典型的周期性治理顺序是先 `prune` 清噪声，再 `compact` 合并近似条目。`compact` 不使用大模型、不联网，同一库快照多次执行结果一致（幂等：已归并的库再跑一次 `mergedGroups = 0`）。
>
> `--watch`（或 `-w`）按 `--interval` 清屏刷新，默认 1500ms。`--watch --json` 每次输出一行 NDJSON 快照。首次采集失败返回对应错误码。已有快照时保留最近一次成功的内容，在终端提示错误，在 JSON 中附 `error` 并等待下轮刷新。脚本和测试可用 `--max-ticks` 限制刷新次数。

#### `aap doctor` 的 t3-providers 一致性检查

`aap doctor` 额外输出 `t3-providers` 检查项：读取 T3 Code 设置（`T3CODE_HOME`，默认 `~/.t3`）下 `userdata/settings.json` 的 `providerInstances`，比对**当前已启用工作流**引用的全部 `t3Providers.instance`（含节点显式 `t3`/`backupT3` 与 Provider 的 `defaultT3`/`backupT3` 间接引用，按 `key@revision` 覆盖后解析）。

| 情形 | 状态 | 输出 |
| --- | --- | --- |
| 引用实例均存在且 `enabled !== false` | OK | 列出生效实例名 |
| 实例缺失或 `enabled: false` | WARN | 缺失实例名、本机可用实例名、引用位置（`workflow:instance`）与映射建议 `缺失实例 → 本机可用实例` |
| `settings.json` 或 `providerInstances` 缺失 | WARN | 如实提示设置文件路径 |
| 已启用工作流未引用任何 `t3Providers` | OK | 提示未引用及本机可用实例数 |

该项只产出 OK/WARN：不进入 `report.ok` 判定，也不改变 doctor 退出码。要换绑实例，用 `aap workflow add` 覆盖对应 `t3Providers`（同 `key@revision` 覆盖），或直接在 T3 Code 中启用缺失实例。

#### 架构漂移与收敛性审计：`aap audit`

```text
aap audit [--max-lines N] [--json]
```

纯离线读取目标仓库源码（默认 AAP 仓库根，可用 `AAP_REPO_ROOT` 覆盖）与本机记忆库，把「架构是否漂移、是否还在收敛」变成一条可脚本化的量化结论。不连接 AAP 服务，不自动修复。

JSON 回执结构：

```json
{
  "ok": false,
  "score": 90,
  "status": "warning",
  "repoRoot": "<绝对路径>",
  "maxLines": 800,
  "checks": [{ "name": "core-purity", "status": "ok", "summary": "...", "metrics": {} }],
  "oversizedFiles": [{ "path": "src/cli/update-engine.ts", "lines": 1264 }]
}
```

五项检查与判定口径：

| 检查项 | 范围 | 规则 | 违规级别 |
| --- | --- | --- | --- |
| `core-purity` | `packages/core/src/**/*.ts` | 只允许 `node:` 标准库与相对导入 | 红线 fail |
| `sdk-purity` | `packages/sdk/src/**/*.ts` | 不得导入任何 `node:` 内置模块 | 红线 fail |
| `cli-layering` | `src/cli/**/*.ts` | 不得直接导入 `pg`、`src/postgres/`、`src/server/` | 红线 fail |
| `file-complexity` | `src/cli/**/*.ts` + `packages/*/src/*.ts` | 统计文件数、平均/最大行数与超 `--max-lines` 清单 | warn |
| `memory-health` | 本机记忆库 | 总条数 ≤ 150 且噪声（`failureHits >= 2 && successHits === 0`）为 0 | warn |

评分：100 分起扣，任一红线 fail 扣 35 分并使 `status=drifted`、`ok=false`；每项 warn 扣 10 分（有 warn 无 fail 时 `status=warning`、`ok=true`）；全 ok 为 `convergent`、100 分、`ok=true`。`--max-lines` 默认 800，非正数或非整数按用法错误退出 2。

退出码 `0` 只表示审计执行成功；是否漂移请读 `status` / `ok`（与 `aap doctor` 同型），便于 CI 按结论分流而不是把审计结果当成进程故障。

### 2. 任务全生命周期

```text
aap task list [--status queued|running|review|delivered|failed|rejected] [--workflow <id>] [--search <关键词>] [--limit N] [--json]
aap task get <taskId> [--json]
aap task submit --workflow <id> --title <标题> (--input <json> | --input-file <path|->) [--goal <json>] [--idempotency-key <uuid>] [--wait] [--json]
aap task tree <taskId> [--json]
aap task trace <taskId> [--max-depth N] [--max-nodes N] [--json]
aap task routing <taskId> --project <projectId> [--json]
aap task rerun-plan <taskId> [--from-version N] [--json]
aap task rerun <taskId> [--from-version N] [--json]
aap task retry <taskId> [--input <json>] [--goal <json>] [--wait] [--auto-accept] [--json]
aap task replan <taskId> [--version N] [--input <json> | --input-file <path>] [--goal <json>] [--json]
aap task decide <taskId> --decision accept|reject [--version N] [--sha256 <hex>] [--json]
aap task cancel <taskId> [--reason <文本>] [--json]
aap task archive <taskId> | --status delivered,failed,rejected [--workflow <id>] [--dry-run] [--json]
aap task preview <taskId> [--version N] [--out <filePath>] [--json]
aap task report <taskId> [--out <report.md>] [--json]
aap task wait <taskId> [--timeout-ms N] [--auto-accept] [--json]
aap task watch <taskId> [--after N] [--no-reconnect] [--until-terminal] [--json]
```

> **任务 ID 写法**：所有收 `<taskId>` 的命令（`task get|tree|trace|routing|rerun-plan|rerun|replan|decide|cancel|preview|watch` 与 `aap status <taskId>`）都接受两种形态——完整 UUID，或 **`aap status` / `aap task list` 表格里展示的 4 位以上十六进制前缀**（如 `10f7a2b5-cc50`）。CLI 通过 SDK 在服务端查全部历史任务。前缀唯一时解析为完整 UUID，零命中或多命中返回退出码 `2`，多命中时列出候选。对尚未支持前缀查询的旧服务使用完整 UUID。`--json` 输出使用完整 UUID。解析逻辑见 [task-id.ts](../src/cli/task-id.ts)。
>
> **取消任务**：`aap task cancel <taskId> [--reason <文本>]` 只接受 `queued` / `running` / `review`。取消把本版本未完成步骤翻成 `superseded`、清空租约、任务转 `rejected` 并追加 `task.cancelled` 事件；同时解除等它的跨任务编排等待边，避免主任务卡在 `running`。`--json` 回执含 `cancelled` / `alreadyCancelled` / `supersededStepIds`。已 `rejected` 的任务幂等返回（`alreadyCancelled=true`，退出码 `0`），`delivered` / `failed` 返回退出码 `3`（HTTP 409）。取消是终态操作，不产生数据库迁移；与 `aap task archive` 配合可先取消再归档。
>
> 说明：`aap task watch --json` 采用 **NDJSON**（每行一个 `TaskEvent` JSON）实时流式输出，`Ctrl-C` 优雅退出返回 `0`；`aap task preview --json` 对 JSON 产物直接输出解析后的 JSON 本体，非 JSON 文本输出 `{ contentType, text }`，二进制产物输出元数据并配合 `--out` 落盘；`aap task submit --wait` 支持 `--timeout-ms N`。

### 3. 决策收件箱、审批与共享上下文

```text
aap inbox [--json]
aap approval list [--status pending|all] [--task <taskId>] [--json]
aap approval decide <approvalId> --decision approved|rejected|cancelled [--by <actor>] [--note <text>] [--json]
aap context list <taskId> --project <projectId> [--scope task|project] [--scope-id <id>] [--key <key>] [--latest-only] [--json]
aap context get <taskId> <contextId> --project <projectId> [--json]
aap context write --scope task|project --scope-id <id> --project <projectId> --key <key> (--payload <json> | --payload-file <path>) [--visibility scoped|project_shared] [--json]
```

### 4. 运行态治理（Worker 池）

```text
aap worker list [--stale-ms N] [--json]
aap worker drain <workerId> [--json]
aap worker reap [--stale-ms N] [--json]
```

### 5. RSI 治理

```text
aap rsi status | improvements | roadmap | tracks [--json]
aap rsi audit-proposal (--proposal <json> | --proposal-file <path>) [--json]
aap rsi proposals [--limit N] [--json]
aap rsi record-proposal (--proposal <json> | --proposal-file <path>) [--json]
aap rsi approve-proposal <proposalId> --by <approver> [--ops-token <token>] [--json]
```

### 6. 本机服务生命周期、发版与备份

本机服务命令使用宿主配置。启动器按本次实例的端口与 Worker 身份确认就绪。Windows 从 CLI 到原生子进程沿用隐藏启动链。

```text
aap service start [--no-wait] [--wait-ms N] [--json]
aap service stop [--no-wait] [--wait-ms N] [--json]
aap service restart [--no-wait] [--wait-ms N] [--json]
aap service build | test | docs-check | harness-check | check-config | migrate [--json]
aap release status | pack | verify | activate | rollback [options] [--json]
aap update status [--json]
aap update check [--source github|local|git] [--version <tag>] [--repo <owner/repo>] [--only <list>] [--json]
aap update [apply] [--source github|local|git] [--version <tag>] [--manifest <path>] [--only <cli,mcp,extension,native-host,skill>] [--client <Agent|all>] [--dry-run] [--force] [--json]
aap update rollback [--to <release>] [--json]
aap backup --out <dir> [--json]
aap restore --from <dir> --artifacts <dir> [--json]
```

`start --no-wait` 在启动请求获确认后返回。`stop` 默认等排水完成、受管进程退出、实例锁释放，才报告停止成功。`stop --no-wait` 在目标实例确认停止请求后返回。超时、强停或进程残留会在 JSON 回执中区分。Windows 的 `pythonw.exe scripts/windows.pyw stop` 保留提交停止请求后立即返回的行为。

## 本机 MCP 目录

用 `aap mcp list` 查询、`aap mcp install <名称> --client <Agent>` 注册到选定的 CLI，或用 `aap mcp serve <名称>` 直接启动 stdio 服务。命令和新增服务入口见 [AAP MCP 目录](../mcp/README.md)。
