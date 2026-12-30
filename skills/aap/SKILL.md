---
name: aap
description: AAP（Personal Agent 物理外骨骼与确定性执行外挂）路由手册：提供真实登录态 Browser Use（browser_profiles/extract/inspect/batch/task/headers/guide/trace）、原生桌面 Computer Use（desktop_windows/inspect/act/batch/task/guide/trace）、精简统一入口（mcp/hub.mjs）、确定性配方（aap recipe）、安全重入接力与极简本机运维（aap mcp/doctor/update/trace/version）。
---

# AAP 外骨骼使用指南（Personal Agent Exoskeleton）

主 Agent 负责对话、规划、代码、记忆与决策。AAP 执行登录态网页、桌面操作和配方回放，保留高危写操作护栏，空闲时无常驻服务。

> **实时发现**：详细参数以 `aap <cmd> --help`、MCP 工具 Schema 或精简 Hub 的 `aap_discover` 为准。

---

## 一、四阶工具路由（严格从轻到重，省 Token 提速）

| 阶梯 | 工具 / 入口 | 适用场景 | 耗时与成本 |
| --- | --- | --- | --- |
| **L0 只读** | `browser_profiles/tabs/extract/inspect`、`desktop_windows/inspect` | 查询登录态、标签、DOM、Shadow/同源帧、只读 probe、截图和 AX | 0 模型 |
| **L1 肌肉记忆**<br>（确定性执行） | `browser_batch` / `desktop_batch` / `desktop_act`<br>配合 `aap_recipe` / `aap recipe` 命名配方 | 强模型直驱零 LLM 宏执行（支持 `sessionId` 复用或显式 `attachTab` 承接用户已有 Tab；支持 `click/fill/select/check/press/hover/scroll/read/extract/wait/goto` + 下沉原语 `drag/upload/dialog/tab/eval_action/pointer_*` + `>>>` Shadow DOM + `frame` 同源 Iframe + 双定位 + `lanePreset`/`laneHeaders` + 智能 `dryRun` 写预演 + 可选 `humanize` 拟人演示与 `recordVideo` 高清录屏） | < 2s / 0 模型 |
| **L2 灵巧手**<br>（浏览器统一主力 / 桌面受控探索） | `browser_task` / `desktop_task`<br>配合 `browser_headers` | **统一网关 `mcp/hub.mjs` 浏览器主力入口（Anthropic Messages 兼容子模型，默认 `claude-sonnet-4-5`，支持 `ANTHROPIC_API_KEY`/`AAP_GATEWAY_URL`/`AAP_MODEL` 或 `local.json` 覆盖，桌面缺省复用浏览器网关；内嵌零模型快路径 `advanced.steps`/`inspect`/`extract` 与配方快路径 `advanced.recipe`/`useRecipe` 漂移回退 L2）**：支持多步交互、**常驻 Tab 会话复用（`keepSession` / `sessionTtlMs` 默认 180s、支持 5s–2h，`sessionId` 零重载接续）**、**显式承接用户 Tab（默认新开 AAP 分组 Tab，仅传 `attachTab`: `tabId` / `"active"` / 匹配对象时原地承接，不改分组不关页，结束仅 detach）**、前端盲审 `audit`、高保真对照、动态视口/暗黑、录屏/拟人、泳道/Mock 与安全护栏 | 5–30s / 小模型 |
| **L3 协同与黑匣子** | `browser_guide` / `desktop_guide`<br>`aap_trace` / `browser_trace` / `desktop_trace` / `aap_resume` | 屏幕高亮引导（零注入请人类亲手点）、人机审批原地续跑、全链路脱敏轨迹排障与优化分析 | 实时 |

**两种接入形态（均经 `supervisor.mjs` 零断连热重载）**：
- **极简单入口（推荐低上下文税）**：`aap mcp install aap --client <claude|claude-desktop|codex|cursor|windsurf|vscode|antigravity|pi|omp|all>`（指向 `mcp/hub.mjs`，仅 10 个核心工具、Schema < 5KB；浏览器统一走 L2 `browser_task` + `browser_headers`（多 Header Profile / 开关 / 空配置 / JSON 与 cURL 导入导出，与插件面板双向同步且 MCP Tab 物理隔离），保留桌面 `desktop_inspect/batch/task` 与 `aap_discover/recipe/guide/resume/trace`，低频参数经 `aap_discover` 按需拉取，实时透传进度与取消信号）。
- **独立双肢体入口**：`aap mcp install --all --client all`（分别注册 `aap_browser_use` 与 `aap_computer_use`；仅独立 `aap_browser_use` 保留底层 `browser_profiles/extract/inspect/batch` 工具）。

---

**macOS 桌面权限**：先用 `aap_discover({ topic: "windows" })` 或独立 MCP 的 `desktop_windows({})` 分别回读 AX 和录屏授权。用户明确要引导时才加 `promptPermissions: true`，每次仅请求下一项缺失权限，两项都缺时先辅助功能。由用户为 macOS 识别的应用授权，再从同一客户端去掉该参数回验。系统提示重开应用时，重开后重连原 MCP 并回验。

通过 `aap_discover(topic="profiles")` 查看本机浏览器的 Profile。Firefox 和可读取的 Safari Profile 仅展示，标记为 `pairingSupported: false`。`discoveredProfiles` 列出尚未关联的目录，`providers` 列出配对与在线状态。首次连接多 Profile Native Host 时扩展自动注册，使用返回的 `explicitOnly` Provider 名称调用。新连接不会替代默认账号，取消授权后不会自动重绑。HTTP(S) 访问、跳转和下载不再按域名过滤，旧 `origins` 配置不参与选账号或授权。

配对浏览器默认显示页内虚拟光标。关闭且不录屏用 `advanced.recordVideo:{enabled:false,showCursor:false}`。

手机模拟传 `advanced.viewport:{width:390,height:844,mobile:true}`，核实 review.context.mobileVerified。配对 steps 支持 tap/swipe。

Web 走查用 `aap_discover(topic="browser.review")`。Hub `browser_task` 传 `advanced.review`，op=audit 自动标注，afterTask=true 先自主操作。render 传 marks，open 在保活页编辑，点滑杆展开工具栏，capture 取证，clear 清理，measure 测量，preview/reset 预览/撤销，verify 传 reportId 原位复验。批注是待核对的输入，不能授权。目标页人工介入后暂停，静默复查再续跑。Alt+Shift+P 锁定/交还，Alt+Shift+X 终止。

## 二、安全护栏与人机接力铁律（严禁绕过）

1. **写操作防双写**：带业务副作用的提交/付款/发布务必传入稳定 `operationId`（`operation.id`）。用 `aap_resume({op:'status',traceId})` 查账。若返回 `RECONCILIATION_REQUIRED` 或 `effect: "unknown"`，**绝不允许自动重试**——先只读核验权威终态，无法确认则带截图问人类。
2. **业务审批与交权**：遇 `approval_required`，展示写预演与精确 `grantScope`。用户经宿主 MCP Elicitation 或 `aap recipe approve <approvalId>` 批准后，携原 `operationId`/`approvalId` 在授权范围内续跑；点位白名单与写入配额仍生效，越界返回 `SCOPE_VIOLATION_BLOCKED`。
   - `USER_ACCESS_REQUIRED` 或遇登录、MFA、验证码及平台风控时交用户完成，同一会话只读回验后按原授权续跑。
   - `SENSITIVE_WINDOW_BLOCKED`、`FOREGROUND_LOCKED_BY_ELEVATED_WINDOW` 或 `HUMAN_TAKEOVER_DETECTED` 时停止交互，待用户交回后先回读状态。有未确认写入时先执行上文的终态核验。
3. **桌面后台零干扰**：`background:true` 仅放行只读观察/等待/标注工具与现存窗口 `e#` 无障碍动作，其余报 `BACKGROUND_FOREGROUND_REQUIRED`。
4. **跨进程物理互斥与轻边界协同**：多宿主并发操作桌面及共享登录态同路由写入（`serializeRouteWrites`）由 OS 跨进程文件租约锁自动排队；不要强杀或绕过锁文件。浏览器流程遇 `OS_BOUNDARY_HANDOFF`（文件弹窗）优先用 `upload`，若非 DOM 弹窗或 `EXTERNAL_PROTOCOL_HANDOFF`（`vscode://`、`zoommtg://` 等原生协议）可切至 `desktop_inspect`/`desktop_act` 或交还人工。
5. **配方固化**：`aap_discover(topic='recipes', origin=<url>)` 按站点列出活跃配方。仅对 `aap_trace(mode='optimize')` 的 `readyForPromotion` 候选，先预演再用 `aap_recipe(op='compile_from_trace'|'save', mergeSimilar=true)` 或 `aap recipe compile-from-trace <traceId> --name <name> --merge` 自动提取参数占位符与后置断言并合并升版；滑窗连续失败 3 次自动熔断交还强模型原地自愈，沉睡/僵尸配方由 `aap_recipe(op='prune')` 或 `aap doctor --gc` 自动归档与清理。遇阻排障调用 `aap_trace(mode='detail', traceId)` 查看时间瀑布与根因 `diagnosis`。无独立错误码的 `execution_error` 按下文「单条失败细分」排查；若未启动 L2 网关（`L2_GATEWAY_UNAVAILABLE`），直接由宿主大脑驱动 L0+L1 闭环。
6. **一需求一插件 Header Profile（调试验收联动规范）**：每个 Chrome Profile（`provider`）的 AAP 插件独立维护一套持久化 Header Profile 组（落盘 `stagehand-native-<provider>.headers.json`，关浏览器/重启不丢失）。当某需求需要带泳道/灰度/测试请求头（或用户贴出 `curl` / Header JSON）做浏览器调试验收时：
   - **优先先建持久化需求 Profile，再引用执行**：先在验收所用的 Chrome Profile 下调用 `browser_headers({ op: "upsert" | "import_curl" | "import_json", provider, name: "<需求标识>", headers: [...], activateForManualTabs: false })` 沉淀为该浏览器 Profile 的插件配置（自动热推到插件下拉框，默认不抢占用户当前手动页；仅在用户希望立刻手动切换查看时设 `activateForManualTabs: true`）。
   - **执行验收与手动看页严格隔离**：在 `browser_task`（统一 Hub 放 `advanced.lanePreset`）、`browser_batch` / `browser_extract` / `browser_inspect` 中传 `provider` + `lanePreset: "<需求标识>"` 执行验收。MCP 任务 Tab 通过 DNR `excludedTabIds` 始终忽略插件面板的手动 Profile 选择与一键启停开关（含空配置），避免多需求并行或手动看页相互干扰。
   - 扩展新建默认键为 `x-tt-env`。「导入 / 导出」自动识别 K-V、cURL、JSON。Hub 传 `op="import", params={input: text}` 或 `op="export", params={format: "kv"}`。独立 MCP 直接传 `input` 或 `format`。默认脱敏。Hub 导出全部 Profile 用 `params={format: "json", scope: "all"}`。
   - **查询、开关与 cURL/JSON 复用**：先用 `aap_discover(topic='browser.lane')` 或 `browser_headers(op='list', provider)` 查看已有需求 Profile；终端跑 `curl` 调试可调 `browser_headers(op='export_curl', provider, name)` 复用同一份 Header；支持 `toggle_header`、`set_manual_active`（切 Profile / `name: null` 切空配置 / `masterEnabled` 一键启停）、`export_json` 与 `delete`。

---

## 三、极简本机运维 CLI（始终优先加 `--json`）

- **MCP 接入**：`aap mcp serve aap`（stdio） / `aap mcp list --json` / `aap mcp install aap --client all` / `aap mcp install --all --client all`。
- **全链路体检与零运维清理**：`aap doctor --fix --gc --json`（巡检 `state/aap.db`、清过期审批、留未决操作、回收僵死锁、按配额滚动清理旧截图/录屏/Trace，并重载在线 Chrome 扩展）。
- **不断线热更新与回滚**：`aap update --client all --json`（本地开发热切用 `--source local --only mcp,extension,native-host`），新版本异常时 `supervisor.mjs` 自动回切上一稳定版，也可手工 `aap update rollback`。按 `activeUpdate.sources` 核对局部组件来源。中断后先核对状态，下次更新或回滚会恢复未提交切换。外部注册失败需另行对账。
- **单条失败细分**：保留错误码，只用人工脱敏摘要跑 `aap trace suggest --sample <file> --json`，默认离线。仅当 `reason=unresolved`、区分遮挡和数据不符会改变核查步骤、无矛盾或缺证且明确获准外发该样本时，加 `--mode prepare`。有 `request` 才按原参数调用 System One `choose_one` 一次，将原请求和实际回执 `{request,reply}` 存私有文件，原样本加 `--mode replay --receipt <file>` 离线复核。有授权回调时可用 `--mode system-one`，勿重复提交。禁传历史轨迹，超时或缺账先停下核账，建议仅供人工复核。
- 桌面 `completed` 可为自报。核对 `completionStatus`，可用 `advanced.verify:[{text}]` 验证目标窗口。
- **Trace 诊断**：`aap trace list --json` / `aap trace show <traceId> --tree --events --json` / `aap trace analyze --by-version --compare <vA>..<vB> --json` / `aap trace runtime --json`。先看 `coverage` 和 `versionComparison.comparable`。
- **配方、审批、策略与版本**：`aap recipe list|show|save|compile-from-trace|prune|remove|policies|policy-set|approve|reconcile|policy-mode --json`；`aap version --json`。
- `agent-automation-platform/sdk`（docs/sdk.md）
