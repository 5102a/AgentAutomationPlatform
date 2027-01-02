# AAP MCP 目录

每个服务放在一个独立子目录。`mcp.json` 登记名称、说明、入口和可选的支持平台。省略名称时使用目录名。当前入口为 Node.js stdio 服务。各 MCP 独立锁定依赖，安装时使用自己的 `package-lock.json`。

```text
aap mcp list
aap mcp install aap_browser_use
aap mcp install aap_browser_use --client codex
aap mcp install aap_browser_use --client all
aap mcp config aap_browser_use
aap mcp serve aap_browser_use
```

- `list` 列出登记服务及其版本号（来自 `mcp.json` 的 `version` 字段），可加 `--json`。
- 统一版本升级与回滚：使用 `aap update check` / `aap update` / `aap update rollback` 可联动 GitHub Releases（或 `--source local|git`）一次性校验并升级 CLI、MCP、Chrome 扩展与 Native Messaging 宿主；更新扩展后会自动通过本机 Native Host 触发在线扩展的 `chrome.runtime.reload()`（扩展固定同步目录为 `~/.local/share/aap/updates/extensions/stagehand/current`）。
- `install` 可传多个名称，或用 `--all`。省略 `--client` 时只准备服务依赖。指定客户端时也写入其用户 MCP 配置。支持 `claude`、`claude-desktop`、`codex`、`cursor`、`windsurf`、`vscode`、`antigravity`、`pi`、`omp`。传 `all` 会处理已找到的客户端配置。修改前备份文件，已有独立同名配置会报错。
- `config` 输出可直接粘贴的 stdio 连接配置。Windows 配置使用 `pythonw.exe` 转发 stdio。先运行 `install` 准备依赖。
- `serve` 让已准备好的服务使用当前进程的 stdin 和 stdout，供 Agent 作为 MCP 命令直接启动。
- 从源码仓库可用 `pnpm aap ...`。独立垫片中的 CLI 自动从 `~/.local/share/aap/updates/current/mcp` 读取此目录，也可通过绝对路径 `AAP_MCP_ROOT` 指定可信目录。

## AAP Browser Use

MCP 服务标识为 `aap_browser_use`，源码在 [browser_task](browser_task/mcp.json)，完整能力蓝图与端到端评测库规范见 [Browser Use 能力规格](../docs/browser-use-spec.md)。

支持 Windows、macOS 与 Linux，按不同浏览器使用场景提供八个工具。

**浏览器插件（配合 Browser Use）**：MV3 扩展位于 [stagehand-extension](browser_task/stagehand-extension/manifest.json)（AAP Stagehand Runtime），经 Native Messaging Host 配对，把真实登录态 Chrome 标签页以 CDP 暴露给 `aap_browser_use`；同时提供配对面板、Header Profile 与接口 Mock 配置。未配对时 Browser Use 走隔离无头路径。

| 工具 | 内部子模型 | 典型耗时 | 适用场景 | 使用边界 |
| --- | --- | --- | --- | --- |
| `browser_profiles` | 无 | `< 50ms` | 查询本机 Chrome Profile，读取已登记项的默认项与实时在线状态 | 纯只读，不打开网页、不改配置 |
| `browser_extract` | 无 | `~0.2–0.6s` | 单页只读提取标题、正文文本与 CSS 选择器结果（支持登录态、`waitFor` SPA 就绪等待、`laneHeaders`、组合条件与可编程 `mockRoutes`、`viewport`/`colorScheme` 与运行时诊断） | 严格只读，不做点击/填表交互、不截图 |
| `browser_inspect` | 无 | `~0.3–0.7s` | UI 验收、编号 Bug 标注、无损 PNG / `fullPage` 长截图 / `clipSelector` 局部截图（支持 `waitFor` SPA 就绪等待、`laneHeaders`、组合条件与可编程 `mockRoutes`、`viewport`/`colorScheme` 与运行时诊断） | 单页视觉检查与标注，不做多步交互 |
| `browser_batch` | 无 | `< 2s` | 按给定的 CSS 选择器顺序执行点击、填值、选择和读取（接入策略门禁与 `aap recipe`） | 配对 Chrome，支持跨站执行，首错停止 |
| `browser_task` | 有（Anthropic Messages 兼容，默认 `claude-sonnet-4-5`） | `~5–20s` | 多步自治操作（填表/筛选/跳转/文件上传下载/原生弹窗/多标签页/显式等待/DevTools 调试/页面内动态录屏 `recordVideo`/自动巡检并标注 Bug） | 简单读取用 `browser_extract`，确定性标注截图用 `browser_inspect` |
| `browser_headers` | 无 | `< 50ms` | 按 Chrome Profile 独立管理多套 Header Profile（增删改、一键启停、单条 Header 开关、切空配置、自动识别 K-V、cURL、JSON，按格式导出），与插件面板实时同步 | 仅管理纯 Header 规则；手动配置与开关仅作用于非 MCP 普通标签页 |
| `browser_guide` | 无 | 实时 | 页面元素高亮引导（零注入请人类亲手完成敏感/登录步骤） | 仅引导标注，不代点 |
| `browser_trace` | 无 | 本机文件读取 | 按 `traceId` 读取单次详细轨迹，或省略 `traceId` 从 `traces/index.jsonl` 列表回捞最近 `browser_task` / `browser_extract` / `browser_inspect` / `browser_batch` 轨迹（支持按工具/仅失败过滤） | 只读本机记录 |

`browser_profiles` 和 Hub 的 `aap_discover(topic="profiles")` 在 `discoveredProfiles` 列出尚未登记的本机 Profile。扩展配对面板也会显示这些候选。浏览器工具从 `providers` 取得已登记项。标记为 `explicitOnly: true` 的窗口需要在调用时指定 `provider`。

浏览器执行工具在已配对 Chrome Profile 下将任务标签页收敛到 **`AAP` 蓝色标签分组**，任务完成后自动关闭自己打开的标签页；支持 `keepOpen` 的工具可永久保留任务页供人工查看（会断开 CDP），而 `browser_task` / `browser_extract` / `browser_batch` / `browser_inspect` 均共享常驻 Tab 会话池：传入 `keepSession: true` 或自定义 `sessionTtlMs`（**默认 `180000`ms = 180 秒**，支持 **`5000`–`7200000`ms = 5 秒–2 小时**）后保留活跃 Tab 与 CDP 会话并返回 `sessionId`/`sessionTtlMs`/`sessionExpiresAt`，后续调用传 `sessionId`（可省略 `startUrl`）零重载原地复用页面 DOM、`sessionStorage` 与进行中的上传进度，并在空闲到期或显式传 `keepSession: false` 时自动关闭回收（Supervisor 自动按常驻租约推迟空闲休眠）。`browser_task` 支持按任务复杂度自动预判超时预算 + 活进度看门狗，并返回毫秒级耗时拆解 `timings`。L2 自治子模型走标准 Anthropic Messages API（默认 `https://api.anthropic.com/v1/messages` + `claude-sonnet-4-5`），支持 `ANTHROPIC_API_KEY` / `ANTHROPIC_BASE_URL` / `AAP_GATEWAY_URL` / `AAP_MODEL` 环境变量或 `local.json` 的 `gatewayUrl`、`model`、`modelRoute` 自由覆盖（兼容官方 API、OpenRouter、LiteLLM 与任意自建本地网关）。

`browser_batch` 接收 `startUrl`、可选 `provider`、最多 20 个 `steps` 和可选总超时。每步传 `op` 与唯一的 CSS `selector`。`fill` 适用于文本输入框和文本域，`select` 按原生单选下拉框的 `value` 选择，`read` 可用 `text` 等待可见文本精确匹配。预期改变 URL 的点击设置 `waitForNavigation: true`。调用返回逐步结果、耗时和清理回执。失败回执包含 `completedSteps`、失败步骤与 `effect`，效果未知时先核对页面状态再重试。有业务副作用的提交沿用 `browser_task` 的 `operation` 对账路径。普通配对 `browser_task` 在掌握唯一选择器后可以复用相同执行器，将完整动作和读取校验合并到一个模型回合。

`browser_task` / `browser_batch` / `browser_extract` / `browser_inspect` 均可选传入 `lanePreset` 和 `laneHeaders`。除兼容 `local.json` 的静态 `lanePresets` 外，推荐使用 Chrome 扩展面板或 `browser_headers` 按各 Chrome Profile 独立维护多套 Header Profile（持久化于 `stagehand-native-<provider>.headers.json`，切到对应 Profile 即激活，支持一键启停、单条 Header 开关、切空配置、K-V / cURL / JSON 自动识别与按格式导出）。插件面板手动配置与开关仅对非 MCP 普通标签页生效，MCP 任务标签页通过 DNR `excludedTabIds` 物理隔离，始终忽略用户手动配置。调用时可单独传 `laneHeaders`，也可与预设合用；头名按大小写不敏感处理，临时值覆盖同名预设值，有效头集合最多 4096 字节。

配对 Chrome 的 `browser_task`、`browser_extract` 和 `browser_inspect` 可传 `laneUrlPrefixes`，或在预设中配置 `urlPrefixes`。调用值优先于预设。前缀为 1–16 个绝对 HTTP(S) URL，不含凭据、查询参数或片段。Chrome 扩展需要所有站点访问权限，以便通过 DNR 会话规则同时匹配 AAP 任务标签页和 URL，例如 `https://api.example.test/v1/`。规则在 AAP 主任务页和主动创建的子页首次导航前生效。网站自行打开的弹窗只有被识别为任务子页并由任务切换接管后才应用。没有任务标签页归属的 Worker 请求不在此模式覆盖范围内。独立会话和强制使用独立会话的并行预读阶段会拒绝该模式。任务结束或保留任务标签前撤销规则。

Native Host 支持受控扩展模块：把单文件模块放入 `AAP_EXTENSION_MODULES_DIR`（默认 `~/.local/share/aap/mcp/browser_task/extension-modules`），并通过已配对的本地 `/extension-modules/<id>/<method>` 端点调用。模块只能获得隔离的 `browser` API（打开/复用任务标签、CDP 命令、Fetch 拦截与响应读取），用于实现 Gemini Web 等业务桥接；模块热加载或拆除时会自动关闭其打开的标签。

省略 URL 范围时沿用会话级泳道头，覆盖任务页面及其子资源（含跨站请求）、独立 Worker，以及配对和普通隔离会话中附加到任务的 Service Worker 请求。SharedWorker 脚本的加载属于页面请求，SharedWorker 内部请求本期不在泳道头覆盖范围内。只填写允许发给这些站点的测试路由值，避免凭据。并行隔离只读副本禁用 Service Worker。声明 `operation` 时，权威状态查询遵循同一 URL 范围，恢复时需保持有效泳道头、URL 范围与实际会话一致。

`browser_task` 会并行准备模型连接和起始页，在独立 Chrome 或 Stagehand 配对会话中将首屏快照交给模型。同页已知目标可批量执行，导航或动作批次成功后会返回新快照。跨页操作使用当前页面的 ID，独立浏览器遇到异步内容时也可按页面状态等待。`modelRequests`、`usage` 与 `timings` 可用于对比往返次数、token 和耗时。独立会话以无头模式运行。已配对会话只在已有 Chrome 窗口内创建后台任务标签，保留当前窗口层级和选中的标签。需要观看时可手动选中 AAP 任务标签，想在完成后继续查看可设 `keepOpen: true`。

Stagehand 配对会话遇到较大的页面快照时，会优先返回唯一的主内容区及其元素 ID。需要操作全局菜单或查看其他区域时，内部 Agent 可以请求 `snapshot({full:true})`。可用 `run({follow: 链接 ID})` 在当前标签页直接打开已观察并核对过的 HTTP(S) 链接，得到新页面快照。点击普通链接时也会短暂等待实际导航。

配对浏览器的普通操作、批量步骤和坐标操作默认在任务页显示虚拟光标，无需录屏或启用拟人模式。光标不接收点击，不切换前台标签，普通操作停止约 5 秒后淡出。只读提取和等待不会移动光标。仅关闭光标且不录屏时，Hub 传 `advanced.recordVideo: { enabled: false, showCursor: false }`，独立工具传同名 `recordVideo` 对象。点击过程中不会描绘交互元素边框，UI 截图标注仍可显式请求。L2 子模型使用单独的浏览器系统提示词，按已观察状态取证、批量操作和恢复失败。

### 单任务并发

省略 `parallel` 时，走独立无头会话的无写操作 `mode: "readonly"` 任务默认启动三个副本；走配对 Chrome 会话时默认走单副本（避免单个任务裂变占满同一 `chrome.debugger` 通道，把并发槽留给外部并发的多个独立任务，且宿主内置重命令错峰闸门保障多标签并行稳定）。其他任务走单实例。只读验收可传 `parallel: { instances: 3, strategy: "race" }`，取首个完整结果并取消其余副本。需要交叉验证时传 `strategy: "verify"`。两个实例须一致，三个实例须至少两个答案一致。工具会规范化 JSON 对象键顺序和字符串空白。建议在目标中指定稳定的答案格式。未达到一致时返回各副本结果和来源，供调用方核对。

传入 `strategy: "auto"` 时，普通只读任务先启动一个副本。首屏超过 3.5 秒仍未取得证据，或之后 6.5 秒没有新页面证据时启动备份。没有其他副本在运行且遇到明确失败时立即补位。首路出现 502、503 或 504 且站点未返回 Retry-After 时，也会提前启动一个备份。最多使用 `instances` 个副本。完成后取消运行中的副本，标记未启动的副本为 `skipped`。混合任务配置多个副本时，自动路由要求预查多数一致再启动执行阶段。回执的 `parallel.route`、`replicas[].trigger` 和 `startedAfterMs` 可用来核对实际行为。

需要提交、保存或其他状态变更时，将总任务放在 `goal`，将并发的只读部分放在 `parallel.readOnlyGoal`。预查成功后，服务将证据交给唯一执行实例，按顺序执行原任务。预查失败时结束本次调用。执行阶段出现不确定状态时由该阶段返回结果，调度器不会重新发起写任务。

只读副本用互相独立的无头浏览器会话，支持观察、截图和按已观察的链接导航，拦截非 GET/HEAD HTTP 请求并禁用 Service Worker 和 WebSocket。调用方应选择可安全读取的站点，因为网站仍可能在 GET 请求中改变状态。需要复用登录态时，可用于混合任务的单实例执行阶段，或省略并发参数走单实例。前台、可见、保留标签、引导、录屏和自定义下载目录用于单实例执行，显式请求纯只读并发时会报告冲突。返回的 `parallel` 字段包含策略、一致的副本编号和每个副本的状态。


### 写操作恢复与轨迹

调用方用一个稳定的 `operation.id` 标识一项业务变更，例如 `order-123-confirm`。同时传入与 `startUrl` 同源的 `operation.statusUrl`。状态接口只接受只读核验，MCP 使用 GET 请求并核对返回的 `operationId`。接口以站点的权威业务记录为准，响应格式如下。

```json
{ "operationId": "order-123-confirm", "state": "applied" }
```

`applied` 表示已完成，`not_applied` 表示确认未生效且没有仍可能生效的请求，`unknown` 表示尚不能下结论。状态请求独立于 Chrome，不携带浏览器 Cookie，不跟随重定向。MCP 在发动作前持久化意图。声明了 `operation` 的任务，每次只派发一个页面动作，下一次派发前会检查业务状态。回执丢失时，后续调用必须沿用原 `operation.id`、目标、状态地址及 Profile。确认已生效时直接返回结果。只有明确未生效才进入下一次执行。未提供 `operation` 时，仍会记住同一目标、原始任务和 Profile 的未确认动作，拒绝直接重放。业务写任务应始终传入稳定操作 ID，便于让不同 Agent 对齐同一操作。

| 回执情况 | 上层 Agent 的下一步 |
| --- | --- |
| `TARGET_IDENTITY_CHANGED` / `TARGET_UNAVAILABLE` 且 `effect: "not_dispatched"` | 查询轨迹，重新读取页面，根据业务记录身份定位目标。可用 `recoveryHint` 提供已观察到的替代路径，并沿用原任务参数。 |
| `TASK_TIMEOUT_OR_CANCELLED` / `BROWSER_EXECUTION_FAILED` 且未发出动作 | 检查轨迹，在站点、模型网关或工具可用后重试，或改变读取路径。 |
| `RECONCILIATION_REQUIRED` 且 `recovery.mode: "agent"` | 使用相同参数调用 `browser_task`。MCP 先只读对账。站点持续无法给出终态时，再升级人工。 |
| `WRITE_BATCH_REQUIRES_SINGLE_ACTION` | 按当前快照一次派发一个动作，先读取上一步结果。 |
| `OPERATION_BUSY` | 等待原调用，查看其轨迹和结果。 |
| `recovery.mode: "human"` | 按 `recovery.action` 处理登录、MFA、验证码、权限、配对或持久记录故障。缺少权威状态时由操作方核对业务记录，再决定如何完成该操作。 |

失败回执包含 `error.code`、`stage`、`effect`、`recovery.mode` 和 `recovery.action`。有轨迹时可用 `browser_trace({traceId})` 读取最近 100 个事件。受保护写操作幂等账本托管于 `~/.local/share/aap/state/aap.db`（`operations` 表）与 `leases/` 跨进程租约锁，脱敏轨迹落盘于配置旁的 `browser-recovery/traces/` 目录，跨 MCP 重启可查。轨迹记录时间、动作类型、快照引用、页面同源与路径指纹、调用结果和对账结果。输入值、Cookie、查询参数和页面正文不写入轨迹。界面缺少可区分的目标证据时刷新快照或换路径。受保护动作使用当前页面的结构化动作，依赖受信任硬件点击或跨域 iframe 的操作可能需要改走站点支持的操作入口。多步骤业务交付分别为各项写操作传稳定 ID。达到任务截止时间时立即返回超时回执。若 `tabCleanup.status` 为 `pending`，浏览器仍在清理，由原调用继续持有锁。关闭无法确认时仍可只读判定已生效，确认未生效也要等到旧执行器安全停止。进程异常退出后，匹配的持久记录可用于只读确认已生效，遗留锁继续阻止新写入。

运行配置默认放在用户目录下的 `~/.local/share/aap/mcp/browser_task/local.json`，也可用 `AAP_BROWSER_TASK_CONFIG` 指定。参考 [配置示例](browser_task/local.example.json)：
- **Windows**：需要配置 `pythonw`（用于经 `stdio.pyw` 隐藏控制台启动子进程）。
- **macOS / Linux**：无需 `pythonw`；若省略 `chromeExecutable`，服务会自动探测本机 Chrome/Chromium 路径。

浏览器配对令牌和网关凭据源都在用户目录，由配置引用。令牌路径可为相对于本地配置的路径。已运行的 CLI 会话需重连 MCP 才会使用新地址。

Stagehand MCP facade 源自 Browserbase 的固定提交 `9a5b63d18b1d2fab7e118332324f85567fc5e8b7`，本目录保留了原许可证和本机启动、光标、窗口保留的适配。[许可证](browser_task/stagehand/LICENSE)

校验目录、配置与配对绑定可运行 `pnpm run test:mcp-unit`。


### 浏览器 MCP 端到端回归

优化策略、并发、任务提示词或浏览器执行时，运行同一套[端到端测试](browser_task/test/browser-task.e2e.test.mjs)。

- Windows 用 `pythonw.exe scripts/windows.pyw test:browser-mcp` 隐藏执行。输出追加到 `.local/launcher.log`。
- macOS 和 Linux 用 `pnpm run test:browser-mcp`。Node 版本沿用根目录 `package.json`。
- Chrome 或 Chromium 在非默认路径时设置 `AAP_BROWSER_E2E_CHROME`。

测试实际启动 MCP 服务、进程内 Agent Loop（`browser-agent-loop.mjs`）和无头 Chrome。测试页和可重复的流式模型替身都在本机回环接口，临时配置和浏览器目录逐次隔离。网页、Chrome 和模型网关均无需登录或 API Key。模型替身按实际浏览器证据发出工具调用，包括页面快照、表单操作、跨页导航和截图。

套件覆盖单次读取、表单交互、跨页视觉质检，同一 MCP 客户端并发调用、三路竞速、交叉验证及分歧、自动补路、并发查验后单次写入、节点复用拦截，以及回执超时和重启后的只读对账。验收断言检查页面数据、真实请求次数和顺序、停止剩余副本、工具轨迹和持久化回执。日志提供模型请求次数、测试用 token、耗时及副本状态，便于比较执行开销。具备登录态的配对 Profile 和真实模型的答案质量单独验收。

### 浏览器 Profile 自动配对（Windows / macOS / Linux）

首次安装运行 `node mcp/browser_task/setup-stagehand-native.mjs --init --all` 注册当前用户的 Native Host。在所需 Profile 安装并启用 [AAP 扩展](browser_task/stagehand-extension/manifest.json)。通过 `aap_discover(topic="profiles")` 查看本机浏览器的 Profile。Firefox 和可读取的 Safari Profile 仅展示，标记为 `pairingSupported: false`。`discoveredProfiles` 列出尚未关联的目录，`providers` 列出配对与在线状态。首次连接多 Profile Native Host 时扩展自动注册，使用返回的 `explicitOnly` Provider 名称调用。新连接不会替代默认账号，取消授权后不会自动重绑。HTTP(S) 访问、跳转和下载不再按域名过滤，旧 `origins` 配置不参与选账号或授权。

发现范围包括 Chrome、Chromium、Edge、Brave 和 Vivaldi 的标准用户目录。其他产品和自定义目录取决于 Native Messaging 支持。扩展实例独立认证。目录名称来自 Local State，宿主在 AAP 自身扩展存储的最近日志中查找随机标记以关联显示名。无法唯一识别时按实例命名。手动指定单个 Provider 的旧宿主可用 `--all` 启用多 Profile 模式。旧 `allowCrossOrigin` 参数保留兼容，浏览器 CORS、Header 作用范围与授权写入范围保持生效。

Chrome 和 AAP 分别保存配对凭据。之后正常打开已配对的 Chrome Profile，MCP 读取本机绑定并通过 Native Messaging 使用 Stagehand 3.7.4 控制任务新开的标签页。返回结果中的 `browserSession.transport` 为 `stagehand-native`。

管理已配对的 Profile 可直接点扩展图标查看总览并点击「取消授权 / 更换」，或运行管理脚本：
```text
node mcp/browser_task/manage-stagehand-native.mjs list
node mcp/browser_task/manage-stagehand-native.mjs unpair <providerName|--all>
node mcp/browser_task/manage-stagehand-native.mjs reassign <providerName> "<Profile N>"
```

## AAP Computer Use

MCP 服务标识为 `aap_computer_use`，源码在 [computer_use](computer_use/mcp.json)，完整能力规格与端到端桌面评测库见 [Computer Use 能力规格](../docs/computer-use-spec.md)。面向本机桌面原生应用与跨应用界面操作，与 `aap_browser_use` 同等重要（浏览器任务仍走 `aap_browser_use`）；macOS 为第一优先平台，Windows 保持稳健可用与无黑框基线，Linux 桌面显式声明未实现。

底层采用 **Node.js MCP 协议层 + 原生桌面 Helper**（NDJSON over stdio 常驻子进程，无 `node-gyp` 原生编译依赖）：
- **macOS**：Rust 后端（[helper/Cargo.toml](computer_use/helper/Cargo.toml)，CoreGraphics / ScreenCapture / `AXUIElement` / `CGEvent` / Vision OCR）。
- **Windows**：零外部工具链的原生 .NET Framework 4.x Helper（[DesktopHelper.cs](computer_use/helper-win/DesktopHelper.cs)，Win32 `SendInput` + `BitBlt`/`PrintWindow` + `UIAutomationClient` + 剪贴板/窗口管理/标注与录屏叠加 + Per-Monitor DPI 感知；由 Windows 自带 `csc.exe` 编译，运行 `aap mcp install aap_computer_use` 或 `node mcp/computer_use/setup-windows.mjs` 自动构建）。前置条件：需要已解锁的交互式 Windows 桌面会话；操作管理员提权（UAC）窗口需匹配权限级别。
- **Linux**：桌面控制显式声明未实现，仅按同一 `DesktopBackend` trait 预留。

| 工具 | 内部子模型 | 适用场景 | 使用边界 |
| --- | --- | --- | --- |
| `desktop_windows` | 无 | 查询显示器、DPI 缩放、可见窗口、前景应用与系统权限状态。Windows 所属窗口及 macOS 前台 `AXSheet`/`AXDialog` 可带 `ownerWindowId`（未匹配或其他窗口保持省略） | 纯只读，不截图、不触发键鼠 |
| `desktop_inspect` | 无 | 截取全屏、指定窗口或 `region` 局部区域 PNG/JPEG，支持 `annotations` 编号 UI 缺陷标注 + 提取含 `toggleState`/`isSelected`/`rangeValue` 的语义无障碍控件树 | 单次只读检查与验收标注，不做交互 |
| `desktop_act` | 无 | 执行单步确定性键鼠、滚动、快捷键、剪贴板读写（`clipboard_read`/`clipboard_write`）、窗口生命周期（`move/resize/minimize/maximize/restore/close_window`）或后台 UIA 动作（支持窗口焦点锁、策略护栏与敏感弹窗拦截） | 供上层 Agent 精确单步驱动 |
| `desktop_batch` | 无 | 按给定步骤或命名配方（`aap recipe`）批量执行确定性桌面动作，首错即停，零 VLM 往返 | 确定性重复步骤 |
| `desktop_task` | 有（Anthropic Messages 兼容，默认 `claude-sonnet-4-5`） | 多步自治桌面任务：支持 `groundingMode`（`auto`/`a11y`/`vision`/`hybrid`）、Windows/macOS 原生 OCR、顶部可感知状态浮窗与手动退出（按钮或 `Ctrl+Alt+F12`）、多屏切换（`switch_display`）、桌面图标操作（`show_desktop`）、连续轨迹绘制（`drag_path`）、按键长按与扫描码（`key_hold`）、纯视觉变化等待（`wait_for`）、`clipboard`、`window_manage`、`annotate`、`recordVideo` 录屏及敏感窗口护栏 | 简单查看用 `desktop_windows` / `desktop_inspect` |
| `desktop_guide` | 无 | 在目标屏幕区域渲染高亮引导框（零注入请人类亲手点击/输入） | 仅视觉引导，不触发键鼠 |
| `desktop_trace` | 无 | 按 `traceId` 查询脱敏动作轨迹与耗时拆解，或省略 `traceId` 从 `traces/index.jsonl` 列表回捞最近 `desktop_task`/`desktop_batch`/`desktop_inspect`/`desktop_act`/`desktop_windows`/`desktop_guide` 轨迹（支持按工具/仅失败过滤） | 只读本机记录，不记录输入明文 |

### 配置与构建

- **构建与安装 macOS Helper**：正式发布包内含 `bin/darwin-arm64` 与 `bin/darwin-x64` 预编译 `aap-desktop-helper`，干净 Mac 不需要 Rust 工具链。运行 `node mcp/computer_use/setup-macos.mjs --install`（或 `aap mcp install aap_computer_use` / `aap update --client all`）会优先使用预编译二进制，缺失时用本机 Cargo 执行 `cargo build --release --locked`，再封装并签名安装到 `~/Applications/AAP Desktop Helper.app`；既无预编译产物也无 Cargo、构建失败或签名失败都会显式报错并给出修复提示。`AAP_COMPUTER_HELPER_BIN` 可覆盖 helper 路径，`AAP_MACOS_HELPER_SOURCE=prebuilt|release` 可固定来源。修改 Rust helper 源码后需重新运行 `node mcp/computer_use/setup-macos.mjs --install` 刷新 `~/Applications/AAP Desktop Helper.app`（运行时优先使用该 App Bundle 以保持独立的 TCC 身份）。
- **macOS Helper 手工打包**：`node mcp/computer_use/scripts/bundle-macos-app.mjs` 生成 `AAP Desktop Helper.app`（`com.aap.desktop-helper`）并通过 `AAP_MACOS_SIGN_IDENTITY` 签名；`AAP_MACOS_APP_OUT_DIR` 可指定输出目录。具体授权对象以实际启动链的 macOS 归属为准。
- **多屏、严格后台与自适应精度**：`desktop_task` 默认 `background: false`（常规前台模式，必要时聚焦目标窗口）；显式 `background: true` 为严格零干扰后台模式，只允许只读观察/等待/标注（`list_windows`、`observe`（内部按需调用只读 helper 方法 `accessibility_tree`/`capture`）、`wait`、`wait_for`、`switch_display`、`annotate`）与针对已存在窗口的 Accessibility elementId 动作（`click`/`type_text` 带 `e#`，以及 `act_batch` 的 `ax_expand`/`ax_collapse`/`ax_toggle`/`ax_select`），不自动聚焦或启动应用、不注入物理键鼠、不读写剪贴板、不显示状态浮窗；前台专属动作（物理输入、`focus_app`/`open_app`、`clipboard`、`window_manage`、`show_desktop`、`guideMode` 浮层与 `recordVideo`）以 `BACKGROUND_FOREGROUND_REQUIRED` fail-closed 拒绝。与 `fidelity: "auto"`（按 A11y 密度、窗口尺寸、失败升级与局部 `region` 放大自动在 `fast` 768px JPEG / `balanced` 1280px JPEG+标尺 / `high` 1600px PNG 三档切换）和 `act_batch` 批量动作配合使用；Windows Helper 与编译子进程均使用 `windowsHide: true`。
- **本机配置**：可选读取 `~/.local/share/aap/mcp/computer_use/local.json`（可通过 `AAP_COMPUTER_USE_CONFIG` 覆写，参考 [配置示例](computer_use/local.example.json)）及 `ANTHROPIC_API_KEY` / `ANTHROPIC_BASE_URL` / `AAP_GATEWAY_URL` / `AAP_MODEL` 环境变量（L0/L1 零模型工具无需配置即可使用）。
- **macOS 授权引导与回验**见 [桌面权限步骤](../docs/computer-use-spec.md#macos-桌面权限)。从实际使用的 MCP 客户端发起，逐项读取并请求权限，由用户在系统设置操作。
- **端到端离线回归**：运行 `pnpm run test:computer-mcp`（测试文件 [computer-task.e2e.test.mjs](computer_use/test/computer-task.e2e.test.mjs)），覆盖全套工具、VLM 闭环、截图裁剪、焦点锁、敏感弹窗拦截与脱敏轨迹；合成后台零干扰回归见 [background-zero-interference.test.mjs](computer_use/test/background-zero-interference.test.mjs)（登记在 `pnpm run test:mcp-unit`）。
