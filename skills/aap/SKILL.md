---
name: aap
description: AAP（Agent Automation Platform）产品使用指南：当需要使用 AAP Browser MCP（aap_browser_use：browser_profiles/extract/inspect/task/guide/trace）、AAP Computer Use MCP（aap_computer_use：desktop_windows/inspect/act/task/guide/trace）、通过 aap CLI 派发/观测/验收工作流任务、执行 aap doctor 体检、aap trace 跨端分析，或执行 aap update 版本检查、热更新与回滚时加载。
---

# AAP 产品使用指南

配对 Chrome 可用 `laneHeaders` 配合 `laneUrlPrefixes`，将泳道头限制到本次任务标签页的指定 HTTP(S) URL 前缀。预设中的对应字段为 `urlPrefixes`。该模式依赖支持 DNR 会话规则的 AAP 扩展和 Chrome 站点访问权限。

本 Skill 面向**跨项目使用 AAP 产品**（CLI + 多项目 DAG 交付编排 + Browser MCP + Computer Use MCP + 自学习记忆 + 热更新体系），不涉及修改 AAP 平台源码。

> **零重复原则**：具体子命令参数、可用工作流与输入 Schema 以实时 CLI 输出为准——新会话先执行 `aap capabilities --json`，任一命令域的详细参数直接查 `aap <命令域> --help`（全局入口 `aap --help`），本文档只沉淀 SOP、选型路由、边界与防踩坑纪律。

---

## 一、端到端交付标准 SOP

### 1. 复杂多模块 / 前后端全栈 / 三权分立并发需求（`aap deliver`）
```bash
# 0. 若多模型 Token 充足，开启无限算力质量优先路由（跳过 quick-fix 试错，直起三权分立/蜂群工作流）
export AAP_ROUTING_POLICY=unlimited_quality

# 1. 离线能力发现与仓库登记（aap run / deliver 也会自动登记）
aap capabilities --json
aap repo register . --json

# 2. 生成或固化 DAG 计划：
#    - fullstack（冻结契约总线 -> 后端/前端Mock/红队E2E三路并行 -> 真接口E2E）
#    - frontend / backend / separation（三权分立：物理隔离红队 + 盲审 + 反过度设计 + 浏览器硬裁判）
#    - modular / tiered（多模块 / 三级异构阶梯蜂群）
aap deliver init "<复杂需求目标>" --template fullstack|frontend|backend|separation|modular|tiered --out .aap-plan.json --json

# 3. 执行 DAG 并发交付；多并发需求合入同一主分支时加 --merge-queue 走持久化串行 Rebase 队列
aap deliver --plan .aap-plan.json --integrate --merge-queue --retries 2 --report ./deliver-report.md --json
# 若某轮有节点失败，用 --resume-from <上轮result.json> 断点续跑，只重跑失败节点及其下游
# 高频计划可用 aap preset save <name> --from-plan <plan.json> 固化，后续直接 aap deliver --preset <name>

# 4. 并发工厂基础设施与异步一屏决策卡
aap slot list --json            # 查看动态运行槽位池（隔离端口/测试库/浏览器 Profile）；僵尸清理：aap slot reclaim
aap merge-queue list --json     # 查看并发合流队列；串行排干：aap merge-queue drain；单条重试：aap merge-queue retry <id>
aap inbox --json                # 批量处理 Gate 1（契约/上升）与 Gate 2（终审放行）一屏压缩决策卡

# 5. 含前端 UI 时，绑定槽位端口拉起本地服务后用 aap_browser_use（browser_inspect / browser_task）做真机验收
#    完整产品研发三权分立 SOP、7 态状态矩阵与盲审纪律见同级产品 Skill：`product-delivery`
# 6. 定期维护本机分层经验库与离线 AutoDream 巩固（所有资产统一托管在 ~/.local/share/aap/，零污染业务仓库）
aap memory stats --json
aap dream run --dry-run --json
# 仅在确认后才将已批准的 Skill 草案显式安装到用户客户端目录：aap dream draft install <draftId> --client claude|codex|cursor|agents
```

### 2. 单任务快速端到端交付（`aap run`）
- 优先使用 `aap run "<目标>" --json`（自动探测 Git、推荐工作流、注入相关历史经验、等待终态并返回 `nextAction`，收口后默认自动提炼经验）。
- 内置三权分立工作流：`agent.separation-delivery.v1`（立法契约 → 开发//红队隔离测试 → 物理盲审+极简审计 → 独立验收）、`agent.frontend-delivery.v1`（7 态状态矩阵 + `aap_browser_use` 真机硬裁判）、`agent.backend-delivery.v1`（接口/DB 契约 + 红队边界对抗）、`agent.swarm-delivery.v1`（4 路正交并行盲审含反过度设计）。
- 不确定路由时先加 `--dry-run --json` 预览；高难度任务可用 `--scale 3 --scale-strategy best|race` 做多候选择优/竞速；异步跟进或失败升级用 `aap task wait` / `aap task retry`。
- 高频配方用 `aap preset save` / `aap preset capture --from-task <id>` 沉淀，用 `aap run --preset <name>` 复用。

### 3. 跨端诊断与自迭代
- `aap doctor [--fix] --json`：体检 Node、CLI、MCP、Chrome 扩展、Native Host、Desktop Helper、GitHub 认证，并根据 T3 实时目录核对工作流引用的实例。Windows 可自动识别 T3 Code 桌面版的 `t3.cmd`。T3 离线或查询失败时报告无法验证。
- `aap trace analyze --source all --by-version --days 7 --json`：按 AAP 版本分桶聚合分析工作流、Browser 与 Desktop 全量轨迹并生成优化建议（可用 `--aap-version v0.1.76` 精准筛选单版）。

---

## 二、Browser Use vs Computer Use 精准选型

| 任务场景 | 优先选择 | 原因 |
| --- | --- | --- |
| 网页读取、表单填写、前端 UI 验收、登录态后台交互、网页录屏 | **`aap_browser_use`** | Chrome 扩展 + CDP + DOM/无障碍快照，后台标签页执行不抢键鼠、更快更稳 |
| 原生桌面应用（WinForms/WPF/Electron/微信/Excel/IDE/系统弹窗）、多显示器操作、Canvas 绘图、游戏按键长按、非浏览器截屏/OCR | **`aap_computer_use`** | 原生无障碍树（UIA/AX）+ WinRT OCR + 物理键鼠与实时录屏 |
| 混合流程（先网页下载，再桌面软件处理） | **组合调用** | 网页段用 `aap_browser_use`，桌面段用 `aap_computer_use`，轨迹均可用 `aap trace --source all` 聚合 |

---

## 三、Browser MCP（`aap_browser_use`）路由与安全纪律

优先按任务复杂度选择最小工具，避免用重型 Agent 跑简单只读任务：

| 场景 | 工具 | 典型耗时 | 关键边界 |
| --- | --- | --- | --- |
| 查询已配对 Chrome Profile 与在线状态 | `browser_profiles` | `< 50ms` | 纯只读；不确定 `provider` 时先调它 |
| 单页只读提取文本、标题、链接或选择器 | `browser_extract` | `~0.6s` | 严格只读，无内部 LLM；可复用登录态 |
| 确定性 UI 视觉验收、画编号标注并输出 PNG | `browser_inspect` | `~0.7s` | 单页检查，无内部 LLM；`severity` 支持 `bug`/`warning`/`ok`/`info` |
| 多步交互（填表、点击、翻页、跨页）或自主巡检 | `browser_task` | `~6–20s` | 在已配对 Chrome 蓝色 `AAP` 分组后台执行（`keepOpen: true` 保留）；无副作用只读模式（`mode: "readonly"`）默认 3 并发独立执行并合并最优/成功片段（支持 `merge`/`race`/`verify`/`auto`，可设 `parallel.instances: 1` 关闭） |
| 实时带教导览与人机协同 | `browser_guide` | 按步骤 | 支持 `narrate` 与 `copilot`（不锁写操作） |
| 排障或写操作对账 | `browser_trace` | 本地秒读 | 用 `traceId` 查最近 100 条脱敏轨迹，跨重启可查 |

**硬纪律**：
- 纯阅读用 `mode: "readonly"`；SPA 需点标签/展开筛选用 `mode: "auto"`。
- `visible`、`foreground`、`keepOpen`、引导、录屏和自定义下载目录用于单实例执行。默认只读调度会自动走单实例。显式并发只读请求同时携带这些选项会返回 `INVALID_EXECUTION_SCOPE`，可设置 `parallel.instances: 1`。混合任务的这些选项用于单实例执行阶段。
- 有业务写副作用时**必须**传稳定 `operation: { id, statusUrl }`；失败、超时或收到 `RECONCILIATION_REQUIRED` 时，先查 `browser_trace` 或沿用原 `operation.id` 只读对账，**严禁换新 ID 盲目重放**。
- 配对 Chrome 下载任务可指定 `downloadDir`。已观察的同源声明式小文件下载可直接返回 `downloadArtifacts`，按其中的实际路径核验。收到 `DOWNLOAD_ARTIFACT_UNVERIFIED` 或同码的 `deliveryError` 时，先核对 Chrome 下载记录和实际文件位置。
- 接口 Mock 与响应改写（`mockRoutes`）：支持 `urlPattern` + `method` + `requestHeaders` + `requestBodyContains`/`requestBodyRegex`/`requestBodyJson` 组合匹配，以及 `stage: "request" | "response" | "both"` 搭配 JS `handler`（在宿主 Node.js `vm` 沙箱运行，不受浏览器 MV3/页面 CSP 限制；默认 `autoCors: true` 自动放行跨域 `OPTIONS` 预检并补齐跨域 CORS 响应头，可设为 `false` 测 CORS 失败；支持动态判断拦截、改写请求参数或改写后端真实响应体；异常/超时自动放行不挂死页面）。
- 严格遵循 `error.recovery`（`mode: "human"` 如登录/MFA/验证码/权限须升级人工）。

**自愈行为**（无需调用方干预，但要知道它们存在）：

| 场景 | 自动处理 | 调用方该做什么 |
| --- | --- | --- |
| 选中的 Profile 离线 | 自动回退到另一个在线 Profile，并记 `provider_failover` 轨迹 | 不用管；若想锁定某个 Profile 就显式传 `provider` |
| 任务标签被关闭/回收 | 原地重建标签并导航回最后已知页面 | 收到 `TASK_TAB_RECREATED` 后**重新快照**再操作，不要重开任务 |
| 标签重建失败（超过 3 次） | 判定任务不可继续 | 收到 `TASK_TAB_DETACHED` 立即停止重试，重开任务 |
| 截图等不到合成帧 | 主动触发重绘再截，不再傻等超时 | 不用管 |
| 扩展超时但命令其实执行了 | 在下次诊断里报告 `lateReplies` | 看到迟到成功提示时先重读页面，不要盲目重做写操作 |
| 连接建立失败 | 清除失败缓存并重试（最多 3 次） | 不用管 |

---

## 四、Computer Use MCP（`aap_computer_use`）路由与安全边界

| 场景 | 工具 | 关键能力与边界 |
| --- | --- | --- |
| 枚举显示器、窗口列表与前台焦点 | `desktop_windows` | 纯只读，先定位 `windowId` / 进程名 |
| 截屏、读取 UIA 无障碍树与 WinRT OCR | `desktop_inspect` | 确定性单次观察与视觉标注 |
| 执行单个原子桌面动作（点击/输入/快捷键/拖拽/滚动/剪贴板/窗口） | `desktop_act` | 适合已知精确目标的确定性操作 |
| 自主多步桌面任务（VLM 观察→规划→执行） | `desktop_task` | 支持 `mode: "vision"`、`drag_path`、`key_hold`、`wait_for`、`recordVideo`；带敏感窗口守卫 |
| 桌面实时导览与人机协同 | `desktop_guide` | `Ctrl+Alt+N` 人工接管、`Ctrl+Alt+F12` 紧急中止 |
| 查询最近桌面轨迹与录屏/截图产物 | `desktop_trace` | 本地秒读脱敏轨迹 |

**安全边界**：
- **Windows UIPI 提权窗口**：前台被管理员窗口占用时返回 `FOREGROUND_LOCKED_BY_ELEVATED_WINDOW`，须提示用户最小化/关闭提权窗口，严禁盲目重试。
- **敏感窗口拦截**：遇到密码管理器、UAC、支付确认自动阻断并升级人工。

---

## 五、AAP CLI 关键约定（详细命令请查 `aap --help`）

- 面向脚本与 Agent 时**始终加 `--json`**；详细命令域列表与各域参数执行 `aap --help` / `aap <域> --help`。
- **主机安全边界**：API 地址强制 `127.0.0.1`（禁止 `localhost`，否则以退出码 `2` 拒绝）。
- **稳定退出码**：`0` 成功 ｜ `2` 参数错误 ｜ `3` API 4xx ｜ `4` API 5xx/503 ｜ `5` 网络不可达 ｜ `1` 其它错误。
- **任务短 ID**：接受 `<taskId>` 的命令均支持 4 位以上十六进制短前缀。
- **两层工作流目录**：内置共享工作流随 `aap` 更新自动同步；本机覆盖/自定义位于 `~/.local/share/aap/workflows/`（通过 `aap workflow --help` 管理，DAG 须有唯一 `needs: []` 入口且 `deliveryStep` 位于末尾）。

---

## 六、标准更新与回滚 SOP

AAP 的 CLI、内置 `workflows/`、MCP、Chrome 扩展、Native Host 与本 Skill 按 GitHub Release 版本锁定，脱离源码仓独立运行。

```bash
# 1. 检查本地版本与最新 Release 差异
aap version --local --json
aap update check --json

# 2. 一键校验 SHA-256、升级全部 5 类组件并接入 MCP 无感热重载入口
aap update --client all --json

# 3. 若本机常驻运行着 AAP 服务端（api / worker），必须重启以加载新版服务端与工作流
aap service status --json       # 若 running=true，执行下一行
aap service restart --json

# 4. 全链路体检确认（离线 Chrome Profile 可加 --fix 或手动刷新 chrome://extensions）
aap doctor --json
```

**生效与回滚规则**：
1. **已连接 MCP 无感热重载**：客户端接入固定入口 `updates/current/mcp/supervisor.mjs` 后，升级或 `aap update rollback` 都会在空闲时自动热切新版 Worker（含 Windows `aap-desktop-helper.exe`），无需重启对话。
2. **Chrome 扩展与 Native Host**：在线 Profile 自动 `/reload`；更新时未打开的 Profile 下次打开后刷新 `chrome://extensions` 或跑 `aap doctor --fix`。
3. **常驻服务端边界**：`aap update` 与 `aap update rollback` 只原子切换客户端工具链，**不会自动重启后台常驻的 AAP 服务端**；部署了本机服务端的机器在更新或回滚后均须执行 `aap service restart`。
4. **私有仓库认证**：自动按 `AAP_GITHUB_TOKEN` / `GITHUB_TOKEN` / `GH_TOKEN` → `gh` keyring → `git credential` 链式回退。
