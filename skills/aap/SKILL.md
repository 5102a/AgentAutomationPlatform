---
name: aap
description: AAP（Agent Automation Platform）产品使用指南与 CLI 实战补充：当需要使用 aap CLI 派发/编排/观测/验收工作流任务（run/deliver/task/slot/merge-queue/preset/memory/dream/service）、使用 AAP Browser MCP（aap_browser_use：browser_profiles/extract/inspect/task/guide/trace）、AAP Computer Use MCP（aap_computer_use：desktop_windows/inspect/act/task/guide/trace）、执行 aap doctor 体检、aap trace 跨端分析，或执行 aap update 版本检查、热更新与回滚时加载。
---

# AAP 产品使用指南（CLI 实战补充 & MCP 路由手册）

本 Skill 面向**跨项目使用 AAP 产品**（CLI + 多项目 DAG 交付编排 + Browser Use MCP + Computer Use MCP + 自学习记忆 + 热更新体系），作为 `aap --help` 的实战补充：不机械罗列每个子命令的全部 flag，重点沉淀**场景选型、命令组合配方、安全边界、防踩坑纪律与排障闭环**。

> **实时发现原则**：具体子命令参数、最新工作流列表与输入 Schema 以实时 CLI 输出为准——新会话先执行 `aap capabilities --json`，任一命令域的详细参数查 `aap <命令域> --help`（全局入口 `aap --help`）。

---

## 一、3 秒能力路由：拿到需求先选入口

| 需求形态 | 首选入口 | 说明 |
| --- | --- | --- |
| 单个代码修复、调研、单模块需求交付 | `aap run "<目标>" --json` | 自动探测 Git、推荐工作流、注入历史经验、等待终态并提炼经验 |
| 复杂多模块 / 前后端全栈 / 三权分立并发交付 | `aap deliver init` → `aap deliver` | 拓扑并发、契约接力、独占槽位、断点续跑、自动 Rebase 合流 |
| 需要精细控制单任务参数、重跑、取消、审批、事件流 | `aap task` / `aap status` / `aap inbox` | 面向底层任务生命周期与人工 Gate 审批 |
| 网页读取、表单交互、前端 UI 验收、登录态后台操作、接口 Mock/泳道 | **`aap_browser_use`**（MCP） | Chrome 扩展 + CDP，后台蓝色 `AAP` 分组执行不抢键鼠 |
| 原生桌面应用（微信/Excel/IDE/Electron/系统弹窗）、OCR、物理键鼠 | **`aap_computer_use`**（MCP） | 原生无障碍树（UIA/AX）+ WinRT OCR + 物理键鼠与录屏 |
| 混合流程（先网页操作，再桌面软件处理） | **两者组合** | 网页段走 `aap_browser_use`，桌面段走 `aap_computer_use`，轨迹统一用 `aap trace --source all` 聚合 |

---

## 二、AAP CLI 实战补充与高频组合配方

### 1. 命令域全景地图（按职责分组）

| 分组 | 命令域 | 典型用途 |
| --- | --- | --- |
| **能力与仓库** | `capabilities`、`workflow`、`repo`、`preset` | 离线能力发现、查询/启用/自定义工作流、多项目仓库登记、沉淀复用配方 |
| **交付编排** | `run`、`deliver`、`slot`、`merge-queue` | 单任务端到端交付、复杂 DAG 并发交付、独占运行槽位池、持久化串行合流队列 |
| **任务与审批** | `task`、`status`、`inbox`、`approval`、`context` | 底层派单/取消/重跑/事件监听、终端实时 DAG、待审批/待验收一屏收件箱、共享上下文 |
| **记忆与巩固** | `memory`、`dream` | 跨会话分层经验库（写入/检索/正负反馈/压缩）、离线 AutoDream 巩固与 Skill 草案审批 |
| **诊断与运维** | `doctor`、`trace`、`service`、`worker`、`observability`、`backup`/`restore` | 全链路体检自愈、跨端 Trace 聚合分析、本机服务端启停迁移、Worker 池治理、数据备份恢复 |
| **MCP 与升级** | `mcp`、`update`、`version`、`health` | MCP 安装与客户端配置刷新、GitHub Releases 一键热更新/回滚、全组件版本核对 |

### 2. 单任务端到端交付（`aap run`）

```bash
# 0. 若多模型 Token 充足，开启无限算力质量优先路由（跳过 quick-fix 试错，直起三权分立/蜂群工作流）
export AAP_ROUTING_POLICY=unlimited_quality

# 1. 不确定会匹配哪条工作流时，先 dry-run 预览（不实际派单）
aap run "<目标描述>" --dry-run --json

# 2. 正式派单：自动探测 Git、注入历史经验、等待进入 review/终态并返回 nextAction，收口后自动提炼经验
aap run "<目标描述>" --acceptance "单测通过;核心路径无回归" --json

# 3. 高难度任务开启多候选择优（best）或投机竞速（race，胜出后自动取消其余候选）
aap run "<复杂目标>" --scale 3 --scale-strategy best --report ./run-report.md --json

# 4. 高频任务沉淀与复用（支持 --spec <file.json|-> 零转义派单）
aap preset capture my-recipe --from-task <taskId> --json
aap run --preset my-recipe --auto-accept --json
```

**内置核心工作流选型参考**（实时全量查 `aap workflow list --json`）：
- `agent.code-quick-fix.v1`：极小 typo、单行补丁、局部明确修复（单节点闭环）。
- `agent.code-delivery.v1`：常规代码需求（设计 → 开发 → 独立评审 → 验收）。
- `agent.separation-delivery.v1`：日常高可靠产品研发（立法契约 → 开发//红队物理隔离测试 → 正确性+反过度设计双盲审 → 对抗验收）。
- `agent.frontend-delivery.v1`：纯前端页面/组件（7 态状态矩阵 + `aap_browser_use` 独占槽位真机硬裁判验收）。
- `agent.backend-delivery.v1`：后端 API/DB/并发幂等/越权（接口与 DB 契约 + 红队边界对抗 + 独占测试库验收）。
- `agent.swarm-delivery.v1`：高可靠核心模块或安全敏感改动（4 路正交并行盲审含反过度设计）。
- `agent.tiered-swarm.v1`：三级异构阶梯蜂群（Flash 蒸馏 → Gemini 定案 → 3 路 Flash 竞标 → GPT 融合 → Gemini 终审）。
- `agent.trace-optimize.v1`：基于真实 Trace 归档定位根因并自迭代优化工作流/架构。

### 3. 复杂多模块 / 全栈并发交付（`aap deliver`）

```bash
# 1. 离线能力发现与仓库登记（aap run / deliver 也会自动登记）
aap capabilities --json
aap repo register . --json

# 2. 按模板初始化 DAG 计划：
#    - fullstack（冻结契约总线 -> 后端/前端Mock/红队E2E三路并行 -> 真接口E2E）
#    - frontend / backend / separation（三权分立：物理隔离红队 + 盲审 + 反过度设计 + 浏览器硬裁判）
#    - modular / tiered（多模块 / 三级异构阶梯蜂群）
aap deliver init "<复杂需求目标>" --template fullstack|frontend|backend|separation|modular|tiered --out .aap-plan.json --json

# 3. 执行 DAG 并发交付：自动契约接力、失败节点重试（0..3）、合流走持久化串行 Rebase 队列
aap deliver --plan .aap-plan.json --integrate --merge-queue --retries 2 --report ./deliver-report.md --json

# 4. 某轮有节点失败时断点续跑：已交付节点直接复用，只重跑失败节点及其下游
aap deliver --plan .aap-plan.json --resume-from ./prev-result.json --integrate --merge-queue --json

# 5. 高频 DAG 计划固化为预设，后续直接执行
aap preset save fullstack-std --from-plan .aap-plan.json --json
aap deliver --preset fullstack-std --integrate --merge-queue --json
```

> 完整互联网产品研发三权分立 SOP、7 态状态矩阵与盲审纪律见同级产品 Skill：`product-delivery`。

### 4. 并发工厂运维、任务控制与人工 Gate

```bash
# 动态运行槽位池（隔离端口 / 测试库 / Chrome Profile）与僵尸槽位回收
aap slot list --json
aap slot reclaim --json

# 持久化合流队列（并发需求串行 Rebase + 回归验证 + 原子 CAS 合入）
aap merge-queue list --json
aap merge-queue drain --json
aap merge-queue retry <itemId> --json

# 终端实时观测任务 DAG 与一屏待办收件箱（Gate 1 契约审批 + Gate 2 终审验收）
aap status --watch
aap inbox --json
aap task decide <taskId> --decision accept --json
aap approval decide <approvalId> --decision approve --json

# 底层任务治理（取消 / 重跑 / 重规划 / 树状血缘 / 归档清理）
aap task cancel <taskId> --reason "<原因>" --json
aap task rerun <taskId> --json
aap task tree <taskId> --json
```

### 5. 自学习记忆与离线 AutoDream 巩固

所有记忆与草案资产统一托管在 `~/.local/share/aap/`，零污染业务仓库：

```bash
aap memory stats --json
aap memory search "<关键词>" --json
aap memory learn --from-task <taskId> --json
aap dream run --dry-run --json
# 仅在人工确认后才将已批准的 Skill 草案显式安装到客户端目录：
aap dream draft install <draftId> --client claude|codex|cursor|agents
```

### 6. 跨端诊断、本机服务运维与 CLI 硬约定

```bash
# 全链路体检（Node / CLI / MCP / Chrome 扩展 / Native Host / Desktop Helper / GitHub 认证 / T3 实时目录）
aap doctor --json
aap doctor --fix --json

# 按 AAP 版本分桶聚合分析工作流、Browser 与 Desktop 全量轨迹并生成优化建议
aap trace analyze --source all --by-version --days 7 --json
aap trace list --source all --limit 20 --json

# 本机常驻服务端（api / worker）启停、配置检查与迁移
aap service status --json
aap service restart --json
aap service check-config --json
```

**CLI 通用硬约定**：
- 面向脚本与 Agent 时**始终加 `--json`**。
- **主机安全边界**：`--api` / `AAP_API_URL` 强制 `127.0.0.1`（禁止 `localhost`，否则以退出码 `2` 拒绝）。
- **稳定退出码**：`0` 成功 ｜ `2` 参数/用法错误 ｜ `3` API 4xx ｜ `4` API 5xx/503 ｜ `5` 网络不可达 ｜ `1` 其它错误。
- **任务短 ID**：凡接受 `<taskId>` 的命令均支持 4 位以上十六进制短前缀。
- **两层工作流目录**：内置共享工作流随 `aap` 更新自动同步；本机覆盖/自定义位于 `~/.local/share/aap/workflows/`（通过 `aap workflow --help` 管理，DAG 须有唯一 `needs: []` 入口且 `deliveryStep` 位于末尾）。

---

## 三、Browser Use vs Computer Use 精准选型

| 任务场景 | 优先选择 | 原因 |
| --- | --- | --- |
| 网页读取、表单填写、前端 UI 验收、登录态后台交互、网页录屏、接口 Mock/泳道 | **`aap_browser_use`** | Chrome 扩展 + CDP + DOM/无障碍快照，后台标签页执行不抢键鼠、更快更稳 |
| 原生桌面应用（WinForms/WPF/Electron/微信/Excel/IDE/系统弹窗）、多显示器操作、Canvas 绘图、游戏按键长按、非浏览器截屏/OCR | **`aap_computer_use`** | 原生无障碍树（UIA/AX）+ WinRT OCR + 物理键鼠与实时录屏 |
| 混合流程（先网页下载，再桌面软件处理） | **组合调用** | 网页段用 `aap_browser_use`，桌面段用 `aap_computer_use`，轨迹均可用 `aap trace --source all` 聚合 |

---

## 四、Browser MCP（`aap_browser_use`）路由、进阶能力与硬纪律

优先按任务复杂度选择最小工具，避免用重型 Agent 跑简单只读任务：

| 场景 | 工具 | 典型耗时 | 关键边界 |
| --- | --- | --- | --- |
| 查询已配对 Chrome Profile 与在线状态 | `browser_profiles` | `< 50ms` | 纯只读；不确定 `provider` 时先调它 |
| 单页只读提取文本、标题、链接或选择器 | `browser_extract` | `~0.2–0.6s` | 严格只读，无内部 LLM；支持登录态、`waitFor`（SPA 就绪等待）、泳道头、Mock 与运行时诊断 |
| 确定性 UI 视觉验收、画编号标注并输出 PNG | `browser_inspect` | `~0.3–0.7s` | 单页检查，无内部 LLM；`severity` 支持 `bug`/`warning`/`ok`/`info`，支持 `waitFor`、`fullPage`/`clipSelector` |
| 按明确选择器执行已知同源流程 | `browser_batch` | 单次传入 `click` / `fill` / `select` / `read` 步骤，无内部模型，首错停止；未知效果先核对再重试 |
| 多步交互（填表、点击、翻页、跨页）或自主巡检 | `browser_task` | `~5–20s` | 在已配对 Chrome 蓝色 `AAP` 分组后台执行（进程内轻量循环 + 重命令错峰闸门）；独立无头 `mode: "readonly"` 默认 3 并发，配对 Chrome 默认单副本把并发槽留给多任务并行 |
| 实时带教导览与人机协同 | `browser_guide` | 按步骤 | 支持 `narrate` 与 `copilot`（不锁写操作），默认 `keepOpen: true` 留给用户交互 |
| 排障或写操作对账 | `browser_trace` | 本地秒读 | 用 `traceId` 查最近 100 条脱敏轨迹，跨重启可查 |

### 进阶能力与实战纪律

1. **标签页生命周期与清理纪律（严禁堆积 Tab）**：
   - `browser_extract` / `browser_inspect` / `browser_task` 默认在任务结束后**自动关闭**自己打开的标签页。
   - **只在确有必要（需用户人工接管登录/验证码，或用户明确要求留页查看现场）时才传 `keepOpen: true`**；常规读取、批量验收、多轮回归严禁默认保留标签页。
   - 统一通过 `aap_browser_use` MCP 工具调用，**避免绕过 MCP 写临时脚本直连 Native Host 并硬编码 `'aap-keep-open': '1'`**（会导致蓝色 `AAP` 分组堆积大量未关标签页且脱离 Trace 审计）。
2. **泳道 / 灰度路由头（`lanePreset` / `laneHeaders` + `laneUrlPrefixes`）**：
   - 配对 Chrome 可用 `laneHeaders` 配合 `laneUrlPrefixes`（预设中对应字段为 `urlPrefixes`），通过扩展 DNR 会话规则将泳道头精确限定到本次任务标签页的指定 HTTP(S) URL 前缀（需 AAP 扩展具备站点访问权限）。
   - 省略 `laneUrlPrefixes` 时沿用会话级泳道头，覆盖任务页及其子资源与附加到任务的 Worker/SW 请求。
3. **接口 Mock 与响应改写（`mockRoutes`）**：
   - 支持 `urlPattern` + `method` + `requestHeaders`（大小写不敏感、通配符）+ `requestBodyContains`/`requestBodyRegex`/`requestBodyJson`（深度子集匹配）组合条件。
   - 支持 `stage: "request" | "response" | "both"` 搭配 JS `handler`（在宿主 Node.js `vm` 沙箱运行，不受浏览器 MV3/页面 CSP 限制；可动态 `skip`/`fulfill`/`fail`/`modifyRequest`/`modifyResponseHeaders` 及改写后端真实响应体；异常/超时自动 fail-open 放行）。
   - 默认 `autoCors: true`，自动放行跨域 `OPTIONS` 预检并补齐跨域 CORS 响应头（可设 `false` 专门测 CORS 失败）。
4. **模式与并发边界**：
   - 纯阅读用 `mode: "readonly"`；SPA 需点标签/展开筛选用 `mode: "auto"`。
   - `visible`、`foreground`、`keepOpen`、引导、录屏和自定义下载目录仅用于单实例执行；显式并发只读请求同时携带这些选项会返回 `INVALID_EXECUTION_SCOPE`，此时设 `parallel.instances: 1`。
5. **写操作防重放与下载核验**：
   - 有业务写副作用时**必须**传稳定 `operation: { id, statusUrl }`；失败、超时或收到 `RECONCILIATION_REQUIRED` 时，先查 `browser_trace` 或沿用原 `operation.id` 只读对账，**严禁换新 ID 盲目重放**。
   - 配对 Chrome 下载可指定 `downloadDir`，按返回的 `downloadArtifacts` 实际路径核验；收到 `DOWNLOAD_ARTIFACT_UNVERIFIED` 或同码 `deliveryError` 时先核对 Chrome 下载记录与文件位置。
   - 严格遵循 `error.recovery`（`mode: "human"` 如登录/MFA/验证码/权限须升级人工）。

### 内置自愈行为（无需调用方干预，但须知边界）

| 场景 | 自动处理 | 调用方该做什么 |
| --- | --- | --- |
| 选中的 Profile 离线 | 自动回退到另一个在线 Profile，并记 `provider_failover` 轨迹 | 不用管；若想锁定某个 Profile 就显式传 `provider` |
| 任务标签被关闭/回收 | 原地重建标签并导航回最后已知页面 | 收到 `TASK_TAB_RECREATED` 后**重新快照**再操作，不要重开任务 |
| 标签重建失败（超过 3 次） | 判定任务不可继续 | 收到 `TASK_TAB_DETACHED` 立即停止重试，重开任务 |
| 截图等不到合成帧 | 主动触发重绘再截，不再傻等超时 | 不用管 |
| 扩展超时但命令其实执行了 | 在下次诊断里报告 `lateReplies` | 看到迟到成功提示时先重读页面，不要盲目重做写操作 |
| 连接建立失败 | 清除失败缓存并重试（最多 3 次） | 不用管 |

---

## 五、Computer Use MCP（`aap_computer_use`）路由与安全边界

| 场景 | 工具 | 关键能力与边界 |
| --- | --- | --- |
| 枚举显示器、窗口列表与前台焦点 | `desktop_windows` | 纯只读，先定位 `windowId` / 进程名。Windows 所属窗口可带 `ownerWindowId` |
| 截屏、读取 UIA 无障碍树与 WinRT OCR | `desktop_inspect` | 确定性单次观察与视觉标注 |
| 执行单个原子桌面动作（点击/输入/快捷键/拖拽/滚动/剪贴板/窗口） | `desktop_act` | 适合已知精确目标的确定性操作 |
| 自主多步桌面任务（VLM 观察→规划→执行，支持本地批量验收与标注回执） | `desktop_task` | 支持 `mode: "vision"`、`drag_path`、`key_hold`、`wait_for`、`recordVideo`；带桌面独占互斥锁（忙时排队或返 `DESKTOP_BUSY`）、进度心跳与敏感窗口守卫 |
| 桌面实时导览与人机协同 | `desktop_guide` | `Ctrl+Alt+N` 人工接管、`Ctrl+Alt+F12` 紧急中止 |
| 查询最近桌面轨迹与录屏/截图产物 | `desktop_trace` | 本地秒读脱敏轨迹 |

**安全边界**：
- **Windows UIPI 提权窗口**：前台被管理员窗口占用时返回 `FOREGROUND_LOCKED_BY_ELEVATED_WINDOW`，须提示用户最小化/关闭提权窗口，严禁盲目重试。
- **敏感窗口拦截**：遇到密码管理器、UAC、支付确认自动阻断并升级人工。

---

## 六、标准更新、热重载与回滚 SOP

AAP 的 CLI、内置 `workflows/`、MCP、Chrome 扩展、Native Host 与产品 Skill 按 GitHub Release 版本锁定，脱离源码仓独立运行。

```bash
# 1. 检查本地版本与最新 Release 差异
aap version --local --json
aap update check --json

# 2. 一键校验 SHA-256、升级全部 5 类组件并接入 MCP 无感热重载入口（开发态本机秒级热切 MCP/扩展可用 --source local --only mcp,extension,native-host）
aap update --client all --json

# 3. 若本机常驻运行着 AAP 服务端（api / worker），必须重启以加载新版服务端与工作流
aap service status --json       # 若 running=true，执行下一行（同时展示隔离自愈重启次数）
aap service restart --json

# 3b. 7×24 无人值守保活（支持 macOS launchd / Linux systemd --user / Windows 计划任务无黑框）
aap service install-daemon --dry-run --json
aap service install-daemon --json
aap service daemon-status --json

# 4. 全链路体检确认（离线 Chrome Profile 可加 --fix 或手动刷新 chrome://extensions）
aap doctor --json
```

**生效与回滚规则**：
1. **已连接 MCP 无感热重载**：客户端接入固定入口 `updates/current/mcp/supervisor.mjs` 后，升级或 `aap update rollback` 都会在空闲时自动热切新版 Worker（含 Windows `aap-desktop-helper.exe`），无需重启对话。
2. **Chrome 扩展与 Native Host**：在线桌面 Profile 自动 `/reload`，无头实例自动重启并刷新 SW 缓存；更新时未打开的 Profile 下次打开后刷新 `chrome://extensions` 或跑 `aap doctor --fix`。
3. **常驻服务端边界**：`aap update` 与 `aap update rollback` 只原子切换客户端工具链，**不会自动重启后台常驻的 AAP 服务端**；部署了本机服务端的机器在更新或回滚后均须执行 `aap service restart`。
4. **私有仓库认证**：自动按 `AAP_GITHUB_TOKEN` / `GITHUB_TOKEN` / `GH_TOKEN` → `gh` keyring → `git credential` 链式回退。

---

## 七、高频排障速查表

| 现象 | 第一步诊断 | 标准处理 |
| --- | --- | --- |
| `aap` 报错连接被拒或 `localhost` 被拒 | `aap service status --json` / 检查 `AAP_API_URL` | 改用 `http://127.0.0.1:8786`；如服务未启动执行 `aap service start` |
| Browser MCP 提示 Profile 离线或扩展未响应 | `browser_profiles` + `aap doctor --json` | 打开对应 Chrome Profile；若刚升级则刷新 `chrome://extensions` 或执行 `aap doctor --fix` |
| Chrome 蓝色 `AAP` 分组残留大量标签页 | 查是否传了 `keepOpen: true` 或脚本直连传了 `aap-keep-open: 1` | 右键 `AAP` 分组关闭群组；去掉不必要的 `keepOpen: true` / `aap-keep-open: 1` |
| 并发交付槽位耗尽或合流队列卡住 | `aap slot list --json` / `aap merge-queue list --json` | `aap slot reclaim` 回收僵尸槽位；`aap merge-queue drain` 或 `retry <itemId>` |
| 任务失败/超时/降级需要复盘优化 | `aap trace analyze --source all --by-version --days 7 --json` | 按 `traceId` 定位慢节点或失败根因，必要时运行 `agent.trace-optimize.v1` |
