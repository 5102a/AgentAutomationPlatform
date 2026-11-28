---
name: aap
description: AAP（Agent Automation Platform）产品使用指南：当需要使用 AAP Browser MCP（aap_browser_use：browser_profiles/extract/inspect/task/guide/trace）、AAP Computer Use MCP（aap_computer_use：desktop_windows/inspect/act/task/guide/trace）、通过 aap CLI 派发/观测/验收工作流任务、执行 aap doctor 体检、aap trace 跨端分析，或执行 aap update 版本检查、热更新与回滚时加载。
---

# AAP 产品使用指南

本 Skill 面向**跨项目使用 AAP 产品**（CLI + 多项目 DAG 交付编排 + Browser MCP + Computer Use MCP + 自学习记忆 + 热更新体系），不涉及修改 AAP 平台源码。

## 零、外部 Agent 端到端交付复杂需求（如前后端全栈）标准 SOP

当你需要作为单个外部 Agent，在任意本地 Git 项目中完成包含前后端或多模块的复杂需求交付时，按以下 5 步执行：

```bash
# 1. 能力发现与环境自检（离线可用）
aap capabilities --json
aap repo register . --json   # 登记当前外部项目仓库（aap run / aap deliver 也会自动登记）

# 2. 生成或编写复杂任务 DAG 交付计划（按 dependsOn 编排后端契约 -> 前端消费 / 多模块并行）
aap deliver init "<复杂需求目标>" --template fullstack --out .aap-plan.json --json

# 3. 一键执行 DAG 并发交付 + 契约接力 + 自动 cherry-pick 合流 + 端到端测试验收 + 自动沉淀经验（默认开启，--no-learn 关闭）
aap deliver --plan .aap-plan.json --integrate --json

# 3b. 导出结构化 Markdown 端到端交付报告（--dry-run 下同样生成计划预览报告）
aap deliver --plan .aap-plan.json --integrate --report ./deliver-report.md --json

# 3c. 断点续跑：上一轮有节点失败时，复用已完成节点只重跑失败节点及其下游
aap deliver --plan .aap-plan.json --json > deliver-result.json
aap deliver --plan .aap-plan.json --resume-from deliver-result.json --integrate --json

# 3d. 节点级自动重试：失败节点带根因自动重新派单（0..3 次；计划 defaultRetries / 节点 retries / --retries 覆盖）
aap deliver --plan .aap-plan.json --retries 2 --integrate --json

# 4. 若含前端 UI，拉起本地服务后用 aap_browser_use（browser_inspect / browser_task）做真实页面视觉与交互验收
# 5. 查看本仓库经验沉淀统计，后续同类需求将自动命中并按正负反馈加权排序；定期淘汰噪声经验
aap memory stats --json
aap memory prune --max-entries 100 --dry-run --json
aap memory compact --dry-run --json                      # 语义归并：同 scope 同状态维度下近似经验合并成一条
```

---

## 一、Browser Use vs Computer Use 精准选型

| 任务场景 | 优先选择 | 原因 |
| --- | --- | --- |
| 网页读取、表单填写、前端 UI 验收、登录态后台交互、网页录屏 | **`aap_browser_use`** | 直接走 Chrome 扩展 + CDP + DOM/无障碍快照，后台标签页执行不抢键鼠、更快更稳 |
| 原生桌面应用（WinForms/WPF/Electron/微信/Excel/IDE/系统弹窗）、多显示器操作、Canvas 绘图、游戏按键长按、非浏览器区域截屏/OCR | **`aap_computer_use`** | 基于原生无障碍树（UIA/AX）+ WinRT OCR + 物理键鼠与实时录屏 |
| 混合流程（如先在浏览器下载文件，再用桌面软件打开处理） | **组合调用** | 网页段用 `aap_browser_use`，桌面段用 `aap_computer_use`，轨迹均可用 `aap trace --source all` 聚合 |

---

## 二、Browser MCP（`aap_browser_use`）精准路由

优先按任务复杂度选择最小工具，避免用重型 Agent 跑简单只读任务：

| 场景 | 工具 | 典型耗时 | 关键边界 |
| --- | --- | --- | --- |
| 查询已配对 Chrome Profile 与在线状态 | `browser_profiles` | `< 50ms` | 纯只读，不打开标签页；不确定 `provider` 时先调它 |
| 单页只读提取文本、标题、链接或 CSS 选择器 | `browser_extract` | `~0.6s` | 严格只读，无内部 LLM，不交互不截图；可复用登录态 |
| 确定性 UI 视觉验收、按选择器/坐标画编号标注并输出无损 PNG | `browser_inspect` | `~0.7s` | 单页检查，无内部 LLM；`severity` 支持 `bug`/`warning`/`ok`/`info` |
| 多步交互（填表、点击、筛选、翻页、跨页）或自主 UI 巡检 | `browser_task` | `~6–20s` | 内置子模型循环；在已配对 Chrome 蓝色 `AAP` 分组后台执行（传 `keepOpen: true` 保留）；支持 `recordVideo` 录屏回放 |
| 实时带教导览与人机协同（页面高亮气泡 + 步骤讲解 / 接管） | `browser_guide` | 按步骤 | 支持 `narrate`（边做边讲）与 `copilot`（人机协同不锁写操作）两种模式 |
| 排障或写操作对账 | `browser_trace` | 本地秒读 | 用返回的 `traceId` 查最近 100 条脱敏轨迹，跨 MCP 重启可查 |

### 1. 只读模式 vs 交互读取（`mode` 参数）
- `mode: "readonly"`：拦截点击/输入/表单提交等变更动作（放行 `scroll`、`hover` 与导航按键如 `PageDown`/`Arrow*`/`Escape`/`Tab`），适合纯阅读页面。
- `mode: "auto"`（默认）：SPA 页面需要先点击标签页/展开筛选面板才能看到数据时使用 `auto`；有真实业务写副作用时务必配 `operation: { id, statusUrl }`。

### 2. 多副本并发（`browser_task` 的 `parallel` 参数）
仅用于可安全读取的页面（独立匿名无头会话，拦截非 GET/HEAD，不复用登录态）：
- `strategy: "race"`（`instances: 2..3`）：多路竞速，首个完成即取消其余副本。
- `strategy: "verify"`：严格多数一致交叉验证，建议在 `goal` 中约定稳定 JSON 输出格式。
- `strategy: "auto"`：先起 1 路，首屏 3.5s 无证据、后续 6.5s 无进展或遇到 502/503/504 时自动补路。
- **混合读写**：把只读预查放进 `parallel.readOnlyGoal`，多数一致后再由唯一实例执行主 `goal`（主写阶段可复用登录态）。

### 3. 写操作防重放与恢复纪律
- 有业务副作用的写操作必须传稳定 `operation: { id, statusUrl }`（`statusUrl` 与 `startUrl` 同源，只读 GET 返回 `{ operationId, state: "applied" | "not_applied" | "unknown" }`）。
- 失败、超时或收到 `RECONCILIATION_REQUIRED` 时，**先查 `browser_trace({ traceId })` 或沿用原 `operation.id` 发起只读对账**，严禁换新 ID 盲目重放写操作。
- 严格遵循回执中的 `error.recovery`（`mode: "agent"` 可按指引恢复；`mode: "human"` 如登录/MFA/验证码/权限须升级人工）。

---

## 三、Computer Use MCP（`aap_computer_use`）精准路由

| 场景 | 工具 | 关键能力与边界 |
| --- | --- | --- |
| 枚举当前桌面显示器、窗口列表与前台焦点状态 | `desktop_windows` | 纯只读，先定位目标窗口 `windowId` / 进程名 |
| 截取指定窗口或屏幕、读取 UIA 无障碍元素树与 WinRT OCR 文字 | `desktop_inspect` | 确定性单次观察，支持视觉标注与坐标定位 |
| 执行单个原子桌面动作（点击、输入、快捷键、拖拽、滚动、剪贴板、窗口管理） | `desktop_act` | 适合已知精确目标的确定性操作；`type_text` 降级输入自动聚焦并分块防丢字 |
| 自主多步桌面任务（内置 VLM 观察→规划→执行循环） | `desktop_task` | 支持 `mode: "vision"` 纯视觉/OCR、`drag_path`、`key_hold`、`wait_for` 视觉等待、`recordVideo` 录屏；默认带敏感窗口与焦点守卫 |
| 桌面实时导览与人机协同（透明悬浮框高亮 + 进度条 + 热键接管） | `desktop_guide` | 支持 `narrate` 与 `copilot` 模式；用户按 `Ctrl+Alt+N` 接管、`Ctrl+Alt+F12` 紧急中止（可即时打断视觉等待） |
| 查询最近桌面任务轨迹与录屏/截图产物 | `desktop_trace` | 本地秒读脱敏轨迹索引与详情 |

### 桌面执行关键安全边界
- **Windows UIPI 提权窗口**：若前台被管理员权限窗口占用，非提权 Helper 无法切换焦点，会立即返回 `FOREGROUND_LOCKED_BY_ELEVATED_WINDOW`（`blocked: "permission"`），需提示用户先最小化/关闭提权窗口，严禁盲目重试。
- **敏感窗口拦截**：涉及密码管理器、系统 UAC、支付确认等敏感窗口时自动阻断并升级人工接管。

---

## 四、AAP CLI（`aap`）完整说明书与运维诊断

面向脚本与 Agent 时**始终加 `--json`**。任意命令域均可执行 `aap <命令域> --help` 获取该域完整参数说明。

### 全局选项与稳定退出码
- **全局选项**：`--api <url>`（默认 `AAP_API_URL` 或 `http://127.0.0.1:${AAP_PORT:-8786}`，**强制 `127.0.0.1`，禁止 `localhost`**）、`--ops-token <token>`（默认 `AAP_OPS_TOKEN`）、`--json`（纯 JSON 输出）、`-h, --help`（查看帮助）。
- **退出码契约**：`0` 成功 ｜ `2` 参数/用法错误 ｜ `3` API 4xx ｜ `4` API 5xx/503 ｜ `5` 网络不可达 ｜ `1` 其它未知错误。
- **任务短 ID**：所有接受 `<taskId>` 的命令都支持完整 UUID 或 `aap status` / `aap task list` 中的 4 位以上十六进制短前缀。

### 全量命令域速查（24 个命令域全覆盖）

| 分类 | 命令域与常用子命令 | 用途 |
| --- | --- | --- |
| **端到端交付** | `aap run "<目标>" [--preset\|--spec\|--workflow\|--paths\|--acceptance\|--scale N --scale-strategy best\|race\|--auto-accept\|--no-learn\|--dry-run]` | 单任务一站式端到端交付（自动探测 Git、推荐工作流、等待并提炼经验） |
| | `aap deliver init "<目标>"` / `aap deliver (--plan <file> \| --preset <name>) [--integrate\|--retries 0..3\|--report <md>\|--resume-from <json>]` | 复杂多模块/前后端 DAG 编排、契约接力、安全合流与断点续跑 |
| | `aap capabilities` | 离线一键发现全部工作流、预设、记忆库与 MCP 能力 |
| | `aap repo list \| register [path] [--name <alias>] \| remove <name>` | 多项目 Git 仓库注册表（跨项目动态路由） |
| | `aap preset list \| show \| save (--from\|--spec\|--from-plan) \| capture --from-task <id> \| remove` | 可复用单任务配方与 DAG 计划预设库 |
| | `aap memory list \| add \| learn --from-task <id> \| search \| stats \| prune \| compact \| remove` | 跨会话自学习经验库（自动检索注入与正负反馈） |
| **任务与协作** | `aap task list \| get \| submit \| retry \| wait \| report \| cancel \| archive \| unarchive \| delete \| tree \| trace \| replay \| rerun-plan \| rerun \| replan \| decide \| preview \| watch \| respond` | 任务全生命周期控制面与产物预览验收 |
| | `aap workflow list [--local\|--all] \| show \| recommend "<目标>" \| enable \| disable \| scaffold \| validate \| add \| remove` | 两层工作流目录管理与意图推荐 |
| | `aap status [taskId] [--watch\|-w] [--interval <ms>] [--limit N] [--all]` | 终端实时 Workflow 总览与步骤 DAG |
| | `aap inbox` | 待我决定收件箱（待审批 + 待验收） |
| | `aap approval list \| decide <approvalId> --decision approved\|rejected --by <actor>` | 人工审批管理 |
| | `aap context list <taskId> \| get <contextId> \| write --scope task\|project ...` | 跨任务/项目共享上下文读写 |
| **可观测与诊断** | `aap health` | 服务端健康探针与数据库迁移完整性 |
| | `aap observability` | 任务分布、数据库连接池水位与最近失败摘要 |
| | `aap trace list [--source workflow\|browser\|desktop\|all] \| analyze [--days N]` | 跨端（工作流 + Browser + Desktop）全量 Trace 聚合与根因分析 |
| | `aap doctor [--fix]` | 本机全链路体检与自愈（Node/CLI/MCP/扩展/Helper/T3 实例一致性） |
| **本机服务与 MCP** | `aap service status \| start \| stop \| restart \| check-config \| migrate`（仓内开发另含 `build\|test\|docs-check\|harness-check`） | 本机 AAP 服务生命周期与配置检查（Windows 全程无黑框隐藏链） |
| | `aap worker list \| drain <workerId> \| reap` | 多 Worker 池观测、优雅排水与失联回收 |
| | `aap mcp list \| config <name> \| install <name\|--all> [--client <agent\|all>] \| serve <name>` | 本机 MCP 目录、客户端配置安装与热重载入口 |
| | `aap version [--local\|--all]` / `aap update [status\|check\|apply\|rollback]` | 全组件版本查看、GitHub Releases 一键热更新与回滚 |
| **运维与发版** | `aap backup --out <dir>` / `aap restore --from <dir> --artifacts <dir>` | 隔离数据备份与恢复 |
| | `aap release status \| pack \| verify \| activate \| rollback` | 本机不可变服务端发行管理（源码仓发版专用） |

### 标准派单与端到端交付闭环

推荐优先使用 **`aap run`** 一站式端到端入口（自动探测 Git 上下文、智能推荐工作流、等待完成并返回结构化 `nextAction` 下一步命令）：
```bash
# 0. 新会话一键发现本机全部工作流、预设与 MCP 能力（离线可用）
aap capabilities --json

# 0.5 预览自动推荐的工作流与构造的输入（不实际派单）
aap run "<目标描述>" --dry-run --json

# 1. 一键派单并等待进入待验收/终态（支持 --preset / --spec 复用高频配方，--scale N 开启高并发 Best-of-N/竞速缩放，--auto-accept 自动收口）
aap run "<目标描述>" --paths src/cli --acceptance "单测通过;门禁通过" --json
aap run "<高难度目标>" --scale 3 --scale-strategy best --auto-accept --json   # 并发 3 路差异化探索，客观打分择优并自动归档落选候选
aap run "<高难度目标>" --scale 3 --scale-strategy race --auto-accept --json   # 投机竞速：首个成功即中止其余等待并尽力取消未收口候选
aap run "<蜂群高可靠交付>" --workflow agent.swarm-delivery.v1 --json          # 3 路正交并行评审（正确性/安全规范/跨模型契约）
aap preset save weekly-audit --spec '{"workflow":"agent.trace-optimize.v1","goal":"分析近期 Trace 慢节点并优化"}' --json
aap preset save fullstack-board --from-plan ./.local/plans/board.json --json   # 固化 DAG 交付计划（经 validateDeliverPlan 校验）
aap deliver --preset fullstack-board --integrate --json                        # 直接用预设跑整单 DAG（与 --plan 二选一）
aap preset capture my-flow --from-task <taskId> --json   # 从成功交付的任务一键提炼可复用预设
aap memory add --pattern "Windows 子进程" --guidance "必须设置 windowsHide: true" --tags windows --json
aap memory learn --from-task <taskId> --json              # 从已收口任务自动提炼一条结构化经验（成功记配方 / 失败记根因）
aap memory prune --max-entries 100 --dry-run --json       # 预览淘汰反复失败的低质经验并裁剪到容量上限（去掉 --dry-run 落盘）
aap memory compact --threshold 0.7 --dry-run --json       # 预览语义归并：同 scope 同状态维度的近似经验合并成一条（去掉 --dry-run 落盘）
aap run "<目标描述>" --json                               # 收口后默认自动提炼经验并按 scope+pattern 去重写入本机记忆库（--no-learn 关闭）
aap run --preset weekly-audit --json                     # 自动检索并注入相关历史经验（--no-memory 关闭）

# 2. 异步任务挂接等待 & 失败任务一键重试升级
aap task wait <taskId> --auto-accept --json
aap task retry <taskId> --wait --json

# 2. 或按需显式走细粒度分步闭环
aap workflow recommend "<目标描述>" --local --json
aap workflow list --json
aap workflow show <workflowId> --json
aap task submit --workflow <workflowId> --title "<标题>" --input '<JSON>' --wait --timeout-ms 300000 --json

# 3. 观测、预览、导出交付报告与验收
aap status [taskId] --json
aap task preview <taskId> --json
aap task report <taskId> --out ./delivery-report.md --json
aap task decide <taskId> --decision accept --json
```

常用运维与全链路诊断：
- `aap doctor [--fix] [--json]`：一键体检 Node、CLI 垫片、`updates/current/mcp` 热重载指针、Native Host 固定路径、Chrome 扩展在线状态、Desktop Helper 二进制、GitHub 认证与 `t3-providers` 实例一致性；加 `--fix` 自动修复客户端配置与触发扩展重载。
- `aap doctor` 的 `t3-providers` 项读取 `T3CODE_HOME`（默认 `~/.t3`）下 `userdata/settings.json` 的 `providerInstances`，比对已启用工作流引用的 `t3Providers.instance`；缺失或未启用时输出 WARN 并列出本机可用实例名与映射建议，齐备时 OK。该项只产出 OK/WARN，不改变 doctor 退出码；设置文件缺失时如实 WARN。
- `aap inbox --json`：查看待审批与待验收汇总。
- `aap memory list | add | learn --from-task <taskId> | search | stats | prune [--max-entries N] [--dry-run] | compact [--scope <scope>] [--threshold 0.5..0.95] [--dry-run] | remove`：本机跨会话经验库。`learn` 从 review/delivered/rejected/failed 任务提炼一条带状态维度的经验（成功与失败互不覆盖），按 `scope+pattern` 去重写入；`aap run` 与 `aap deliver` **默认**在收口后自动提炼并回写正负反馈权重（`--no-learn` 关闭）。`prune` 淘汰 `failureHits >= 2 且 successHits === 0` 的噪声经验，并按 `--max-entries N` 把其余条目裁到容量上限；`--dry-run` 只返回 `removedIds` / `remaining` 不落盘。`compact` 语义归并近似经验：只在同一 `scope` 且同状态维度（`[成功]` / `[失败]` / 通用互不跨状态合并）内比较，相似度取 `pattern+tags` 词元集合的 Jaccard（中文按二元组、英文按词），`>= --threshold`（默认 `0.65`，允许 `0.5..0.95`，非法退出 `2`）归并到同簇代表条目（优先 `successHits` 高 → `hitCount` 高 → `updatedAt` 新），并累加 `hitCount`/`successHits`/`failureHits`、去重合并 `tags`；回执 `mergedGroups` / `removedCount` / `remaining` / `groups[{keptId,mergedIds,similarity}]`，`--dry-run` 只预览不落盘。长期自学习应先 `prune` 清噪声再 `compact` 收敛，避免重复经验挤满 200 条容量。
- `aap preset list | show <name> | save <name> (--from <file.json> | --spec <json> | --from-plan <plan.json|->) | capture <name> --from-task <taskId> | remove <name>`：本机可复用预设库，分两类——单任务配方（`aap run --preset`）与 DAG 计划预设（`aap deliver --preset`，由 `--from-plan` 固化的 `deliverPlan`）。`list` / `show` 用 `kind`（`single` / `dag`）标注类型，表格显示「单任务」/「DAG计划」。
- `aap repo list | register [path] [--name <alias>] | remove <name>`：多项目 Git 仓库注册表；服务端自动按 `repository` 动态路由至对应本地 Git 仓库隔离工作树。
- `aap deliver init "<目标>" [--template fullstack|modular] [--out plan.json]` / `aap deliver (--plan <plan.json> | --preset <name>) [--integrate] [--target-branch <branch>] [--no-learn] [--retries 0..3] [--report <file.md>] [--resume-from <prev-result.json>]`：复杂多模块/前后端需求 DAG 拓扑编排、上游契约接力、安全合流与 `finalVerify` 端到端验收。`--report <file.md>` 把整单结果导出为结构化 Markdown 交付报告（概要、拓扑顺序、每节点状态/taskId/candidateSha/改动文件/耗时/摘要或错误、集成合流与 finalVerify 的命令+exitCode+输出摘要、沉淀经验条数），`--json` 回执新增 `reportFile` 绝对路径；`--dry-run` 下同样生成计划预览报告。
- `aap deliver --resume-from <prev-result.json>`：断点续跑。读取上一轮 `aap deliver --json` 完整回执，`ok=true` 且终态为 `delivered`/`review` 的节点直接复用（保留原 `taskId`/`candidateSha`/`changedFiles`/`summary` 并标注 `resumed: true`），失败节点及其下游重新派单；任一上游本轮被重跑时该节点不得跳过，确保下游契约来自本轮真实产出。回执新增 `resumedNodes`（复用节点 ID 列表），报告概要增加「复用节点」行、节点状态标注「（复用上一轮）」；文件不可读或结构不合法按用法错误退出 `2`。
- `aap preset save <name> --from-plan <plan.json|->` + `aap deliver --preset <name>`：把复杂 DAG 交付计划固化成可复用预设。`--from-plan` 读取计划后先经 `validateDeliverPlan` 校验再存入 `TaskRunSpec.deliverPlan`（`-` 表示 stdin），`aap preset list` 与 `show` 用 `kind`（`single` / `dag`）标注「单任务」/「DAG计划」；`--from-plan` 与 `--from`/`--spec`/`--spec-file` 互斥、文件不可读或 DAG 不合法均退出 `2`。`aap deliver --preset <name>` 取出后再次校验执行，选项与 `--plan` 完全一致、回执额外带 `planPreset`；与 `--plan` 同时传、预设不存在或预设不含 `deliverPlan` 一律退出 `2`。`aap run --preset` 只接受单任务配方（指向 DAG 计划预设会提示改用 `aap deliver --preset`）。
- `aap deliver` 节点级自动重试：计划 `defaultRetries`（0..3，缺省 0）给全节点默认值，节点 `retries`（0..3）单独覆盖，`--retries <0..3>` 在命令行统一覆盖（非法取值退出 `2`）。节点终态为 `failed`/`rejected`/`error` 且仍有剩余次数时，自动把本轮失败步骤 `error` 以 `[上次尝试失败根因与规避提示]` 拼入下次 goal，并用新幂等键重新派单；回执每节点新增 `attempts`（1 表示首次成功），报告与终端表格仅在 `attempts > 1` 时标注「（N次尝试）」。`--dry-run` 不派单故恒为 1 次尝试且不带 `attempts`。
- `aap approval decide <approvalId> --decision approved|rejected --by <actor> --json`：处理人工审批。
- `aap task cancel <taskId> [--reason <文本>]`：取消 queued/running/review 任务（未完成步骤转 `superseded`、清空租约、任务转 `rejected` 并记 `task.cancelled` 事件）；已 `rejected` 幂等返回，`delivered`/`failed` 冲突。`--scale --scale-strategy race` 胜出后会自动尽力取消其余未收口候选，回执字段 `cancelledLosers` / `cancelledLoserErrors`。
- `aap task archive <taskId>` / `aap task archive --status delivered,failed,rejected [--dry-run]` / `aap task unarchive <taskId>` / `aap task delete <taskId>`：对已完成/取消/失败任务单条或批量归档与清理。
- `aap service status | start | stop | restart | check-config --json`：查看运行状态、启停或一键重启本机 AAP 服务。
- `aap trace list [--source workflow|browser|desktop|all] --json` / `aap trace analyze [--source all] --days 7 --json`：一站式浏览与聚类分析工作流归档、Browser Use 与 Computer Use 全量轨迹并生成优化建议；可直接派发 `agent.trace-optimize.v1` 进行定期自迭代。

### 工作流目录管理与创建自定义本地 Workflow

AAP 工作流采用**两层目录**，安装 `aap` 后开箱即用：
1. **产品内置共享目录**：随 `aap` 安装/更新自动同步（如 `agent.general-delivery.v1` 泛任务端到端交付、`agent.code-quick-fix.v1`、`agent.code-delivery.v1`、`agent.trace-optimize.v1`），不依赖 AAP 源码仓库。
2. **本机本地目录**：`~/.local/share/aap/workflows/`（可通过 `AAP_LOCAL_WORKFLOWS_DIR` 覆盖）。
   - `selection.json` 记录本机禁用的工作流 ID；
   - 其余 `*.json` 为本机新增或覆盖内置的工作流/Provider 定义（同 `key` 覆盖内置工作流，同 `key@revision` 覆盖 `t3Providers` / `providers`）。

```bash
aap workflow list --local
aap workflow show <workflowId> --local
aap workflow disable agent.code-delivery.v1
aap workflow enable agent.code-delivery.v1
aap workflow scaffold local.my-flow.v1 --template general --title "自定义泛任务" --install --json
aap workflow validate ./my-workflow.json --json
aap workflow add ./my-workflow.json --name my-workflow.json
aap workflow remove local.my-quick-fix.v1
```

编写自定义工作流的关键门禁：
- DAG 必须有唯一入口节点（`needs: []`），`deliveryStep` 必须位于 `nodes` 末尾且阶段为 `quick` 或 `accept`。
- `stage: "quick"` 为单节点闭环，绑定的 T3 Provider 必须同时声明 `capabilities: ["write_commit", "single_agent"]` 与 `singleAgentPolicy: "claude-workspace-deny"`。
- 思考强度与降级链支持三层配置：内置默认路由 + 本机 `~/.local/share/aap/workflows/` 持久化覆盖 + 单次派单 `--input` 中传 `stageEffort`。

---

## 五、版本观测、一键热更新与回滚（标准更新 SOP）

AAP 的 CLI、内置 `workflows/`、MCP（含 `aap_browser_use` 与 `aap_computer_use`）、Chrome 扩展、Native Host 与本产品 Skill 统一按 GitHub Release 版本锁定，可完全脱离源码仓库独立运行。

### 标准更新 SOP（消费侧 Agent 按序执行）
```bash
# 1. 检查当前版本与最新 Release 差异
aap version --local --json
aap update check --json

# 2. 一键校验 SHA-256、升级全部 5 类组件并接入 MCP 无感热重载入口
aap update --client all --json

# 3. 若本机运行着常驻 AAP 服务端（api / worker），必须重启以加载新版服务端与工作流
aap service status --json       # 若 running=true，执行下一行重启
aap service restart --json

# 4. 全链路体检与收口确认（离线 Chrome Profile 可加 --fix 或手动刷新 chrome://extensions）
aap doctor --json
```

常用补充命令：
```bash
aap update --only mcp,skill      # 仅更新指定组件（cli,mcp,extension,native-host,skill）
aap update rollback              # 一键整组热回滚到上一已验证快照（若跑了服务端，回滚后同样执行 aap service restart）
```

### 更新后的热生效规则与排障
1. **已连接 MCP 无感热重载（无需新起对话）**：各 AI 客户端通过 `aap update --client all` 接入固定入口 `updates/current/mcp/supervisor.mjs` 后，后续每次 `aap update` 或 `aap update rollback` 都会先装好依赖与原生助手，再原子切换 `updates/current/mcp/<dir>` 并更新 `.generation`。Supervisor 会在空闲时（或在途任务返回后）自动热切新版 Worker，并在工具列表变更时推送 `notifications/tools/list_changed`。
2. **Chrome 扩展与 Native Host**：扩展同步至 `updates/extensions/stagehand/current`，Native Host 固定指向 `updates/current/mcp/browser_task/stagehand-native-host.mjs`；升级/回滚时自动触发在线扩展 `/reload` 并拉起新版宿主。若更新时对应 Chrome Profile 未打开（`extensionReloads` 报离线），下次打开 Chrome 后在 `chrome://extensions` 点击刷新或执行 `aap doctor --fix` 即可生效。
3. **Desktop Helper 热切**：Windows `aap-desktop-helper.exe` 随 MCP Worker 热切同步更新，且 `HelperClient` 在空闲调用前自动检测二进制变更并优雅重启。
4. **常驻 AAP 服务端需手动重启**：`aap update` 只原子更新 CLI、内置 `workflows/`、MCP、Chrome 扩展、Native Host 与全局 Skill，**不会自动重启后台正在运行的 AAP 服务端（`api` / `worker`）**。若本机部署并运行了 AAP 服务端，更新后执行 `aap service restart --json`（并用 `aap service status --json` 确认新版本就绪）即可切到新版服务端。
5. **私有仓库认证容错**：自动按 `AAP_GITHUB_TOKEN` / `GITHUB_TOKEN` / `GH_TOKEN` → `gh` keyring → `git credential` 链式降级，若环境变量 PAT 无权限会自动回退到有权限的 keyring 凭据。
