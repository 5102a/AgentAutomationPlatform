# AAP Browser Use 能力规格与演进标准

`aap_browser_use` 是 AAP 面向主 Agent 的**“目标驱动、受控、零干扰、可自愈”浏览器执行子系统**，与 `aap_computer_use` 同等重要，服务于前端端到端回归、UI 视觉走查、跨页取证与受控业务操作。

桌面与手机模式可在同一会话切换。设备实测、触摸操作、用户标注及原位复验见[网页走查与接管](web-review.md)。

## 一、核心定位与边界

- **上层契约**：主 Agent 只下达目标、起始页、模式与安全边界，不背 DOM/选择器/翻页细节；只收回结构化答案、来源 URL、标注截图、耗时拆解与可追溯 `traceId`。
- **职责边界**：
  - 有现成 API / CLI 时优先直调接口，不走浏览器；
  - 浏览器外原生桌面应用归 `aap_computer_use`；
  - **浏览器插件配合**：MV3 扩展（`mcp/browser_task/stagehand-extension/`，AAP Stagehand Runtime）经 Native Messaging Host 配对，把真实登录态 Chrome 标签页以 CDP 暴露给 `aap_browser_use`；未配对时可走隔离无头路径。插件同时承载配对面板、Header Profile 与接口 Mock 配置。
  - 严禁破解验证码或绕过登录/MFA/站点权限控制，遇到访问门禁必须结构化升级人工。

## 二、六大核心能力支柱

### 1. 完备的人类原子操作集（Atomic Primitives）
所有上层复合流程（批量填表、行内编辑、拖放排序、筛选翻页、弹窗与文件流转等）均由标准原子操作组合，不针对单一站点硬编码：
- **指针类**：`click`、`dblclick`、`right_click`、`hover`、`drag`（源元素拖拽至目标元素）、`scroll`（页面/容器滚动）。
- **键盘与表单类**：`fill`、`type`、`press`（单键与组合键）、`select`、`upload`（基于 CDP `DOM.setFileInputFiles` 的无系统弹窗本地文件上传）。
- **导航、宿主事件与观测类**：`url`、`follow`（按已观察链接 ID 跳转）、`history`（`back` / `forward` / `reload`）、`wait`（`text` / `textGone` / `selector` / `ms` 显式等待原语）、`tab`（`list` / `switch` 多标签页协同）、`dialog`（`alert` / `confirm` / `prompt` / `beforeunload` 原生弹窗策略与单次预设）、`diagnostics`（控制台错误、未捕获异常、4xx/5xx 失败请求、弹窗、下载与 Mock 捕获载荷观测）、`snapshot`、`screenshot`（支持 `fullPage` 整页长截图与 `clipSelector` 局部元素截图）、`annotate`。

配对会话的 `run` 每次仅接受一个顶层操作。等待必须给出至少一个条件或固定时长。选择器等待检查元素可见性，非法 CSS 选择器会返回 `INVALID_WAIT_SELECTOR`。

### 2. 高信息密度页面感知
- 紧凑无障碍快照在保留交互元素 ID 与层级的同时，直接附带链接关键 `href` 元数据，减少模型为获取链接地址或验证跳转目标而产生的无效点击与多轮往返。
- 视觉验收支持高 DPI 精准编号标注（`annotate` / `browser_inspect`，支持按元素 `id`、`selector` 或 `box` 框选标注并输出无损 PNG），并配合 `query({ selector, includeStyles: true })` 检测长宽高、内外边距、圆角、字体与溢出/遮挡。标注回执显式报告缺失目标及原因，元素标注绑定原节点而不跟随替换元素；原位复验的遮挡、消失与缩放状态变化判为不可比，详见[网页走查与接管](web-review.md#标注原位复验web-03)。
- **UI 稿还原验收口径**：允许浏览器与 Figma/设计稿之间的合理渲染容差（如 95%–99% 还原度、±2px 子像素/字体行高差异），重点关注整体排版范式、视觉观感、溢出/重叠缺陷与页面交互逻辑是否一致，不因 1px 渲染差异误报。

截图调用保存 PNG 后，即使预览采集失败或超过内联上限，也会返回已保存路径和 `previewUnavailable: true`。模型只获取大小受限的内联预览。

### 3. 只读与有副作用操作明确分离

浏览器和桌面共用的内置支付与删除规则会区分查看控件和执行操作。单纯查看“确认支付”按钮不会单独触发审批。实际点击高危控件、复合操作及自定义策略仍按原规则检查，批量操作保留全部步骤的风险信息。

- **只读模式（`mode: "readonly"` 或只读并发副本）**：拦截写动作与非 GET/HEAD 网络请求，防止误点触发业务副作用，并天然支持多副本并行验证（`race` / `verify` / `auto`）。
- **交互/写模式（`mode: "interactive"` / `auto`）**：派发前执行元素身份防漂移校验与 DOM 高危控件点位守卫（命中 `policy_rules` 且未获点位授权时 0 派发停机、附带高亮截图与精确 `grantScope` 签发 `point_action_guard` 票据）；`dryRun: true` 写预演签发绑定 `method + origin + pathname + 业务键 + 去噪声业务值摘要 + maxCount` 的点位能力票据，用户明确授权后重入自动挂载 CDP 点位白名单写锁（仅放行授权点位，越界/改载荷/超次重放自动 403 `SCOPE_VIOLATION_BLOCKED` 熔断）；HTTP(S) 页面、跨域跳转和下载均不依赖域名名单，浏览器 CORS、敏感请求头范围和已审批写入范围仍有效；声明 `operation: { id, statusUrl }` 的受保护业务写强制单步派发、意图落盘、权威只读对账与跨重启锁保护。

配对 Chrome 任务指定 `downloadDir` 时，扩展通过 `chrome.downloads` 追踪任务触发的原生下载并在完成后由 Native Host 原子搬运至目标 `downloadDir`（不覆盖已有文件），同时 AAP 核验该目录生成新文件；无法确认时报告 `DOWNLOAD_ARTIFACT_UNVERIFIED`。若此前的操作需要对账，下载原因随 `RECONCILIATION_REQUIRED` 的 `deliveryError` 返回。

此外，指定下载目录时，常规交互任务也可通过页面已经观察到的同源 HTML 下载链接直拉最多 384 KiB 的文件（回执 `downloadArtifacts` 提供实际路径、字节数和来源，遇到重定向返回 `DOWNLOAD_REDIRECT_BLOCKED`）。

已知选择器的同源流程可使用 `browser_batch` 一次提交动作与读取条件，跳过模型往返。普通配对 `browser_task` 也可在一轮内执行这些已确定的步骤，并从快照获取可用的 CSS ID。批量动作的目标缺失或选项尚未出现时，后续等待只做只读探测。确认没有派发或已收到部分步骤回执时，从失败步骤重新观察并继续。派发状态无法确认时停止后续写入。配对只读副本与隔离副本都按实际浏览过的页面核验返回来源。只读、导览及带操作 ID 的任务继续使用各自的执行约束。浏览器导航成功后立即结束等待，慢导航保留原有自愈探测。配对浏览器通过已观察链接完成导航后校验实际来源，并按显式就绪条件等待。

明确要求滚动、切页或其他动作时，任务须执行受权限允许的动作并查看结果证据。初始快照可用于定位和读取直接问询的事实。所需动作或结果无法核验时，代理应标明任务未完成。

配对浏览器保存截图时优先采用 Chrome 的快速无损 PNG 编码。慢截图可临时启动低分辨率 screencast 帮助后台标签出帧，结束后立即停止。已录屏的任务复用自己的出帧路径。大图的模型预览从已保存的 PNG 转码，转码失败时返回原图路径和预览不可用的提示。

`browser_task` 通过进程内轻量 Agent Loop（`InMemoryTransport` 直连 Stagehand 工具并自动折叠较早轮次的完整 DOM 快照与历史截图）驱动，支持任意 Anthropic Messages API 兼容端点（默认 `claude-sonnet-4-5`，可通过 `AAP_GATEWAY_URL`/`ANTHROPIC_BASE_URL`、`AAP_MODEL` 或 `local.json` 覆盖，默认关闭思考并在上游不支持 `thinking` 参数时自动回退），零外部 CLI 子进程冷启动开销。配对 Chrome 宿主层对多标签并发启用重命令错峰闸门（对 `open`、`Page.navigate`、`Page.captureScreenshot`、`Accessibility.getFullAXTree` 限流错峰，轻命令与模型推理全并行）。

标注操作复用已经捕获的 PNG 提供预览。超出内联大小上限时，回执提供保存路径和实际标注信息。

### 4. 抗干扰与自愈能力
- **非破坏性干扰自愈**：面对人为误触、短暂弹层遮挡、页面滚动偏移或 DOM 异步重渲染导致的 `SNAPSHOT_CHANGED` / 0-dispatched `TARGET_IDENTITY_CHANGED` / 元素短时不可见，工具层自动滚入视口并允许 Agent 刷新快照、回正路由后继续执行，不误锁任务。
- **SPA 提交容错**：`press`（如 `Enter`）在 `keydown` 已送达目标元素并触发前端框架立即卸载输入框时，不再将紧随的 `keyup` 误判为目标偏移。
- **有副作用红线不变**：一旦受保护写操作已派发且结果不确定，仍严格阻断盲目重放并走权威对账。

### 5. 动态任务执行策略
- **动态任务执行策略与常驻 Tab 会话复用**：
  - 按任务语义、步数特征与运行模式动态计算时间预算、空闲看门狗与最大轮次（`simple` / `standard` / `complex`）。
  - 并发策略按场景切换：`race`（竞速降延迟）、`verify`（JSON 归一化多数一致防幻觉）、`auto`（慢首屏/5xx 自动补路）、`readOnlyGoal`（并发预查 + 单实例执行）。
  - **可自定义常驻时长的 Tab 会话复用（`keepSession` / `sessionTtlMs` / `sessionId`）**：`browser_task` 与直连工具（`browser_extract`/`browser_batch`/`browser_inspect`）共享内存级 `ephemeral-tab-pool`（零落盘、按 `sessionId` 互斥、跨会话并发）；开启 `keepSession: true` 或直接传 `sessionTtlMs` 后，任务结束不关 Tab、不断开 CDP 并返回 `sessionId`/`sessionTtlMs`/`sessionExpiresAt`，**默认空闲常驻 180 秒（`180000`ms）**，支持自定义传入 **`5000`–`7200000`ms（5 秒–2 小时）**；后续 `browser_task` 传入 `sessionId`（可省略 `startUrl`）零重载原地接续（保留 DOM、`sessionStorage`、进行中的大文件上传进度，默认自动延续并刷新倒计时，最后一步传 `keepSession: false` 立即关闭回收）；任务超时/失败时只要 Tab 仍存活且无不确定写副作用，继续保活返回 `sessionId` 供无损续跑；同时通过内部租约通知自动推迟 `supervisor.mjs` 空闲休眠直至常驻会话到期或释放，守住空闲态 0 常驻红线。
  - 保活回执的 `sessionHealth: "ready"` 表示已入池。每次借用先检查空闲到期时间、通道和页面关闭状态。空闲过期或断连后，进程内最多保留 180 秒的一次性恢复信息，数量不超过会话池容量。仅当原会话始终只读、显式提供相同 `startUrl`、原 Profile 名称和目录一致时，才允许只读请求新开页面。回执 `sessionRecovery` 说明原编号与原因，不能恢复原 DOM 或上传进度。附着页、受保护会话、未知编号、曾用于写操作的会话均不重开。
  - 写入结果不明时，`RECONCILIATION_REQUIRED` 回执和索引保留 `operationId`、`effect` 与原因。隐式编号供查账，不能用它伪造新的显式操作。原任务有可信 `statusUrl` 时，同参数续作先用 GET 核对。没有可靠结论时禁止自动重发。恢复时已证实前次未生效、再次派发后丢失观察且页面关闭可确认时，只接受状态接口正向确认，其他结果继续锁定。带操作号的写配方如允许回退且未带已批准的票据，普通执行直接走 L2，避免先按步骤后按目标重复绑定。要求只执行配方时用 `fallbackToL2: false`。批次首步定位失败提供结构化 `BATCH_TARGET_MISSING` 等错误码，只有零完成步骤且 `effect: "not_dispatched"` 才能考虑更换定位方案。
  - **显式承接用户已打开 Tab（`attachTab` + `browser_tabs` / `aap_discover(topic="tabs")`）**：默认行为仍为新开 `AAP` 分组标签页，**仅在显式传入 `attachTab` 时启用**；支持精确 `tabId`（整数或 `{ tabId }`）及便捷匹配（`"active"` 或 `{ active?, url?, urlContains?, titleContains?, windowId? }`，多候选返回 `ATTACH_TAB_AMBIGUOUS` 列出候选绝不盲猜）；全链覆盖 `browser_task` 及底层 `browser_extract`/`browser_inspect`/`browser_batch`。承接时零重载原地继续（保留已填表单与页面状态，省略 `startUrl` 即可，若显式传不同源 `startUrl` 则 `ATTACH_TAB_URL_MISMATCH` 保护）；严守零侵入红线——**不改变原 Tab 分组与位置、不写入托管回收账本、不触发自动重开替代标签、任务结束/异常/断连或叠加 `keepSession` 释放时仅干净清理临时 CDP 副作用并 `detach`，绝不关闭用户原 Tab 及其在操作中打开的新子 Tab**；未传 `laneHeaders` 时保留用户原有手动 Header Profile，显式传 `laneHeaders` 时仅在任务期内隔离覆盖。

#### 配方回放漂移失效与写重入幂等（WEB-07）

- **定位身份交叉校验**：`browser_batch` 步骤同时提供 `selector` 与 `target` 时，唯一可见 selector 命中必须同时满足 `target` 的 role/name/text/label/placeholder；不满足时返回 `BATCH_TARGET_CHANGED` 且 `effect: "not_dispatched"`，零派发、不误点同名替代控件。selector 命中多个可见节点时只在该命中集合内按 `target` 收敛，仍多个返回 `BATCH_TARGET_AMBIGUOUS`；selector 仅命中隐藏节点时 fail-closed；selector 完全消失时才允许按 `target` 显式语义重定位，并在回执的 `matchedBy: "semantic"`、`resolvedSelector` 与 `driftDetected`（`oldSelector`/`resolvedSelector`）记录差异（含 humanize 的 click 与 fill 路径）。`wait` 的 `target` 不匹配按 `missing` 继续轮询。
- **坐标型配方前置拒绝**：`pointer_click`、`pointer_drag`、`pointer_wheel`、`swipe` 以及无 selector 的 `tap` 无法在控件漂移后安全重放。配方快路径在派发前返回 `RECIPE_UNSAFE_COORDINATE_STEP`（`effect: "not_dispatched"`）；仅当未受保护且允许回退时交 L2 并记录 `recipeFallback`，写配方同时沿用同一幂等账本键。
- **写配方自动幂等账本**：未显式传 `operationId` 的非只读、非 dryRun 配方，在快路径派发前按配方名、递归稳定键序后的 `recipeParams`、`startUrl`、`sessionId`/`attachTab` 派生稳定的 `recipe_replay_<24hex>` 操作号并预留账本（派发中为 `dispatching`/`unknown`）。成功置 `applied`；明确零派发置 `not_dispatched`；回执丢失/超时保持 `unknown`。同参数重入时：`applied` 返回 `OPERATION_ALREADY_APPLIED`；`unknown`/`dispatching` 返回 `RECONCILIATION_REQUIRED`；`not_dispatched` 允许重试。可用 `aap_resume({ op: "reconcile_confirm", operationId, confirmedEffect: "applied" | "not_dispatched" })` 对账，并用 `aap_resume({ op: "status", operationId })` 读回账本。漂移回退 L2 时保留同一账本键，在 L2 派发前置 `dispatching`/`unknown`；L2 派发抛异常时保持未决账本并返回带 `operationId` 的 `RECONCILIATION_REQUIRED`，同参数重入被拒；`approval_required` 与预派发拒绝类错误码回写 `not_dispatched` 且不覆盖 L2 自身 `operationId`/`executionPath`，回执与 `recipeFallback` 携带派生编号（`recipeReplayOperationId` 或 `operationId`）。账本为 `unknown`/`dispatching` 且请求携带同源可信 `statusUrl`（`advanced.operation.statusUrl` 或 `advanced.statusUrl`，与 `startUrl` 同源、http/https、无凭据/片段）时，续作先 GET 查询权威状态：返回 `applied` 且 `operationId` 匹配则回写 `applied` 并返回 `OPERATION_ALREADY_APPLIED`；返回 `not_applied` 则回写 `not_dispatched` 并允许同参数重试（`cleanup_unverified` 行除外：只接受 `applied` 正向确认，其余保持锁定）；`unknown`、HTTP 错误、非 JSON、重定向、ID/状态不匹配或不可达均保持锁定并返回 `RECONCILIATION_REQUIRED`（带 `statusReason`），不重发。
- **显式与只读边界**：显式 `operationId` 保持既有单一 owner 语义（受保护写配方默认回退 L2，`fallbackToL2: false` 强制仅配方）；纯读配方不占用写账本、可重复回放；dryRun 不写账本。同一写配方 + 相同参数 + 相同起始 URL 被视为同一业务操作，需要新操作时请改参数或显式传新的 `operationId`。
- **合成回归证据**：`mcp/browser_task/browser-recipe-drift-reentry.test.mjs` 共 24 个测试。用 fake DOM 驱动真实页内解析器覆盖 selector/target 冲突、多匹配歧义、语义重定位（含 humanize fill 的 `driftDetected`）、输入框占位符漂移、参数/attachTab 键序不变性；并用真实 `registerDirectBrowserTools` 的 `browser_batch` handler、`runBrowserBatch`、`createAapHub` 与 `openStateKernel` 账本，对两个仅监听 `127.0.0.1` 的 `node:http` 合成业务夹具（表单填写→提交→确认页；列表项选择→弹窗确认）验证：成功仅写一次、丢失回执后重入不重复写、派发超时保持 `unknown` 并返回 `operationId`、HTTP 500 对账 `not_dispatched` 后重试、漂移 fail-closed 且不误点、账本 `aap_resume status` 与服务端 `/api/status` 读回一致、纯读重复回放、L2 回退账本、L2 派发异常/`approval_required`/预派发拒绝终态映射，以及 R4 回归（自动匹配扫描全部同形候选账本、显式 `recipe_replay_*` 回执拦截、参数校验先于回退、可信 `statusUrl` 权威状态 GET 解锁/锁定）。测试仅用 `node:module` `registerHooks` 替换原生 Chrome 传输与 MCP SDK server 类，不触碰真实浏览器、桌面或外网。
- **验证结果与边界**：本分支最后一次本地复验（`pnpm run setup:deps` 离线安装后串行执行）：`node --test mcp/browser_task/browser-recipe-drift-reentry.test.mjs` 24/24 通过；`node --test mcp/browser_task/browser-batch.test.mjs mcp/browser_task/browser-task-recovery.test.mjs` 36/36 通过；`node --test mcp/shared/exoskeleton.test.mjs` 29/29 通过；`node --test tests/okr-business-replay-baseline.test.mjs` 5/5 通过；`pnpm run build`、`pnpm run check`、`pnpm run check:docs`、`pnpm run check:harness`、`node scripts/check-modules.mjs` 均通过。`pnpm test` 中与 `okr-entry-latency-baseline`/`okr-sdk-install-sample` 相关的环境相关用例本地存在失败（依赖干净工作树 `commitInfo.dirty=false` 或 Node 安装目录旁存在 `npm-cli.js`），非本改动引入；真实浏览器/真实站点 E2E 未运行，以上仅为 loopback 合成夹具证据，派生账本行依赖状态内核数据库保留策略。

#### 可选的进展判断实验

只在进程内 [Browser Agent Loop](../mcp/browser_task/browser-agent-loop.mjs) 注入下列选项。公开 MCP 和 CLI 不接收此参数。默认仍按原调用、错误和快照指纹提示。Windows、Linux、macOS 都可用 Node 运行合成回归，无需桌面或模型凭据。

```js
const progressCheck = {
  turn: 3,
  evidence: ({ turn }) => ({
    turn, source: 'synthetic', approvedForExport: true,
    before: '40%', after: '60%', state: 'Goal: finish. Observed 20%, 40%, 60%.',
  }),
  decisionBatch: (args, { signal }) =>
    client.callTool({ name: 'decision_batch', arguments: args }, undefined, { signal }),
};
```

仅限单个低风险任务。先由宿主独立核准并准备合成或人工脱敏的简短摘要，确认两个片段确实对应本轮和上轮同一指标。摘要最多 1200 个 UTF-16 单元，禁止放入网址、凭据、日志、原始页面或工具参数。宿主负责绑定本次调用和账目。`source` 仅允许 synthetic 或 redacted，授权标志不能代替人工审查。回调只收到指定的轮号和取消信号，外部请求仅含摘要、摘要与问题的散列标识和固定三题。接入已连接的 System One 客户端会外发并可能产生费用。

指定一个从 1 开始的轮次，连续三轮仅有成功的单个 snapshot，中途没有纯文本草稿，末两轮指纹改变、前后片段分别独有且在摘要中各出现一次并按先后排列，才允许一次比较。错误、访问门、预算告警、相同观察、非快照和末轮均跳过。三题检查推进、噪声和阻塞。只有确认推进才可撤下本轮 exact_repeat，只有确认停滞且无原有提示才补充核验提醒。模型不决定是否完成，不改变执行许可或写入对账。冲突、置信度低于 0.8、缺账、异常或超时保留原路径。取证与请求合计最多五秒，不重试。取证前和派发前各检查一次余量，必须超过停止探索预警线（25 秒与总预算的 22% 取较大值）并额外留出五秒。超时取消未必阻止计费，先由宿主核账。删除 progressCheck 即回退。

**影子验证**。保留上述回调并显式传入 `mode: 'shadow'` 和 `onShadow`。同时不传 mode 和 onShadow 时，原实验仍可改变提示。仅传 onShadow、非法 mode 或影子模式缺少观察回调时不取证、不请求。关闭实验请移除整个 progressCheck。

```js
const records = [];
const result = await runInProcessBrowserAgent({
  ...task,
  progressCheck: { ...progressCheck, mode: 'shadow', onShadow: record => records.push(record) },
});
```

影子模式不会等待比较，也不改写提示、截止时间或任务结果。宿主须提供非阻塞回调，避免占用 Node 事件循环。指定轮有工具结果且还有后续轮次时，最多回调一次。提前结束、草稿轮或末轮可能没有记录。循环返回时记录可能尚未到达，宿主如需收齐，应在任务之外限时等待并保持客户端可用。循环结束后尚未完成的取证不能发起新请求。已发请求继续受原五秒上限与任务 signal 约束，宿主退出时应取消并核账。影子模式同样可能产生外发和费用。离线回放请传入本地模拟的 decisionBatch。

每条记录只含轮号 turn、原提示与候选提示类别 baseline 和 candidate（无提示为 null，考虑提示冷却）、变化 change（add、remove、keep）、判断 verdict（progress、stalled、review）和风险 risk（guarded 表示观察条件未满足，review 表示未能确认，none 表示通过本次校验）。不含原文、错误消息或网络信息。none 不代表完成、获准写入或可免除对账。

离线复现用 `node --test mcp/browser_task/browser-agent-loop.test.mjs`。单问对照使用相同 state，调用 choose_one，question 为 “Is there verified progress toward the stated goal? Use review for blocked, contradictory or insufficient evidence.”，options 为 progress、stalled、review。仅在无复核标记且置信度至少 0.8 时接受有效标签。与 [三题判断](../mcp/browser_task/browser-progress.mjs) 分开记录正确数、弃权、耗时与账目。

待核验异常先核对原任务回执和错误码。按 [Trace 诊断](trace-diagnosis.md) 用 `aap trace suggest --sample sample.json --json` 离线检查人工摘要。需要复现时，对获准的本地失败记录执行 `node mcp/browser_task/benchmarks/trace-to-eval.mjs --trace <file> --out <private-dir> --json`，人工检查草案脱敏与预期，再把最小反例加入循环回归。不要自动转发草案或重跑原任务。

### 6. 去重、多维度、可持续演进的端到端评测库
### 常规 Browser Use Benchmark

从仓库根目录运行。配对浏览器需已关联 Chrome、AAP 扩展和 Native Host，模型沿用本机配置。Windows 仍通过隐藏入口启动。每个移动场景都是单独评分的真实任务，M06–M09 使用配对 Chrome，其他移动题覆盖隔离 Chromium 和派发前保护。iPhone 是 Chromium 设备模拟，不能代表真实 Safari。使用 `--providers single` 固定单一 Profile，默认策略按当前在线 Profile 调度。

| 运行方式 | 组成 | 适用范围 |
| --- | --- | --- |
| `pnpm run bench:browser --check-baseline` | 62 道原题、3 道替换题、9 道移动题 | 每周常规回归，74 题 |
| `pnpm run bench:browser --regular fixed` | 原 65 题和移动 9 题 | 固定回放，74 题 |
| `pnpm run bench:browser --regular all` | 原 65 题、移动 9 题与全部 6 道替换题 | 题库扩展或整体验收，80 题 |
| `pnpm run bench:browser --regular legacy` | 只跑原 65 题 | 与历史直接对比 |

直接使用 `node mcp/browser_task/benchmarks/run.mjs --no-clear-locks` 也支持上述参数。默认每周一 UTC 零点切换轮换序号，每周换下一个候选并回补一个旧题。每个候选只占用同分类、同子类、同难度、同读写模式的历史题位。暂时退出当周的旧题仍保留，安全关卡、固定题与空白对照不参与轮换。当前常规覆盖 10 个大类、19 个子类、57 个复杂度组合。轮换不使用盲测题，不自动将已见候选标成盲测。开发新业务样本时，在[候选清单](../mcp/browser_task/benchmarks/regular-reserve.json)声明 replaces，添加同源测试页面与终态断言，在 all 模式核验覆盖和重复度。移动清单见[手机任务](../mcp/browser_task/benchmarks/mobile-web-tasks.json)。

- 先用 `--validate-only` 查看 rotation、seed、selectedIds 和覆盖率。按报告的 `--regular rolling --seed 2971` 可回放该期。显式 `--ids F01,M08,R06` 默认在全量题库选题，指定轮换模式时按当期限制。可用 `--category mobile-web` 只验移动场景。专用 `--tasks`、`--suite-track` 和 `--suite-tier` 不拼接常规题库。
- 加 `--report <path>` 保存每次尝试、首试和含重试 P95、模型请求、分组与移动证据目录。移动任务串行占用一个执行槽，避免触摸争抢，仍遵循统一的 2/3 早停。严格策略题与整页截图题直接验证 AAP 对应真实入口，其余按需调用浏览器任务、批次与模型。组合报告中的新题计入通过率和首试可靠性，缺少历史耗时的新题列入 pendingBaseline。historical 只比较有参考的原题及已建基线的新题，不用新题冲淡旧题门禁。无参考并不等于性能已验证。
- 在 Windows 隔离任务中，若 SDK 清理时 taskkill 返回 255，只接受本次启动的 Chrome 进程实际退出作为对账依据。没有进程退出证据或其他清理异常不会回报成功。检查 tabCleanup 的 processExited 和 reconciled 字段。关闭失败时先检查任务窗口、原进程及临时目录，再决定如何处理。

- 原始固定任务清单维护在 [benchmarks/tasks.json](../mcp/browser_task/benchmarks/tasks.json)，运行器与维度去重守卫在 [benchmarks/run.mjs](../mcp/browser_task/benchmarks/run.mjs)。
- **新增用例准入规则**：
  1. 每条用例必须声明 `id`、`difficulty`（`L1`–`L5`）、`mode`（`readonly` / `mutating`）、`dimensions`（覆盖的能力维度标签）与 `startUrl`；
  2. 禁止新增与已有用例维度集合完全相同或 Jaccard 重叠度 ≥ 80%（且同 `mode`）的重复用例；
  3. 优先收录免登录、公开稳定、能代表一类通用前端交互或视觉走查场景的用例。
  4. **三层正交分层结构**：`tasks.json` 按 **9 大类 (`category`) → 16 子类 (`subcategory`) → 低/中/高三档复杂度 (`complexity`: `low` / `medium` / `high`)** 组织（涵盖「浏览器宿主事件、媒体与设备仿真」「现代前端框架、组件库浮窗与动效」「长程多维复合任务」「插件与网络代理能力」等，当前已 **65 条 Case / 48/48 全槽位满格覆盖 / 175 个能力维度**，含页面内整屏/区域动态录屏（`recordVideo` + `recording(start/stop)` + `clip`/`clipSelector` + 虚拟鼠标与点击波纹 + 自动起止与最大时长上限）、长截图与元素/自定义坐标区域截图、浏览器窗口级 Alert/Confirm/Prompt、DevTools/CDP 全套调试面板、WebSocket 双向帧调试、多文件上传、跨标签页 `BroadcastChannel` 实时通信、访问门禁负面用例、组合快捷键、SSE 流式推送与 Canvas/SVG 图表交互），支持按分类与复杂度过滤运行，并默认以 **受控并行 + Pass@K (2/3) + 80% 效率底线** 验收。
  5. **通过 65 条回归实测补齐的通用三端同构核心能力**：
     - **现代前端生态与浮窗动效适配**：针对 React/Vue 受控状态与乐观回滚、SPA 路由与 AJAX 并发竞态、AntD/Radix/Shadcn Portal 非原生控件（Combobox/Popover/DatePicker）、HoverCard 交互浮窗、Drawer→Modal 多层嵌套栈、Tailwind Sticky/Fixed 与 `group-hover`/`peer`/`sr-only`、动效过渡稳定性、虚拟滚动长列表与 `contenteditable` 富文本完成全链路适配；底层新增 `scroll` 祖先/唯一子滚动容器自动穿透与同步 `scroll` 事件触发、`fill` 对 `contenteditable` 的原生兼容，以及 `click` 对 `sticky`/`fixed` 遮挡层的自动微调避让。
     - **泳道请求头、扩展 Header Profile 面板与接口 Mock**：`browser_task` / `browser_batch` / `browser_extract` / `browser_inspect` 均支持 `laneHeaders` / `lanePreset` 和 `mockRoutes`。Chrome 扩展面板内置按 Chrome Profile 独立维护的多套 Header Profile（落盘 `stagehand-native-<provider>.headers.json`，切到哪个 Profile 即激活哪套配置，支持一键启停总开关、单条 Header 独立开关、切「空配置」、导入时自动识别 K-V、cURL 和 JSON，导出时可选格式并复制或下载，默认脱敏），并通过 `browser_headers` 与 MCP 双向同步；手动注头使用 DNR Session Rules（`excludedTabIds` 排除全部 MCP 任务 Tab 与子 Tab），保证非 MCP 普通标签页按用户配置生效，MCP 任务 Tab 始终完全忽略插件手动配置与开关状态。配对 Chrome 的 `laneUrlPrefixes` 使用高优先级 DNR 会话规则按任务标签页和 URL 选择注头，任务结束时清理。Mock 使用 CDP `Fetch`（DNR 无法读请求体、执行代码或改写响应体），支持 URL + 方法 + 请求头（`requestHeaders`）+ 请求体（`requestBodyContains`/`requestBodyRegex`/`requestBodyJson`）组合匹配，以及 `stage: "request" | "response" | "both"` 与宿主 Node.js `vm` 沙箱编码 `handler`（绕过 Chrome MV3 / 页面 CSP 限制；默认开启 `autoCors` 自动放行跨域 `OPTIONS` 预检并按请求 `Origin` 补齐 `Access-Control-Allow-Origin` / `Access-Control-Allow-Credentials`，支持任意拦截、请求改写、静态/动态 Mock、`delayMs` 慢接口、`failReason` 断网模拟、真实响应体改写与 `capturedRequests` 载荷回传）。
     - **浏览器宿主事件、媒体与设备仿真**：支持原生弹窗自动/预设处理（`dialogPolicy` + `run({dialog})`）、无系统弹窗本地文件上传（`upload`）、受控目录文件下载观测（`downloadDir` + `diagnostics.downloads`）、`target="_blank"` 多标签页列表与切换（`run({tab})`）、前端运行时异常与 4xx/5xx 失败请求诊断（`diagnostics()`）、视口/移动端/暗黑主题仿真（`viewport` / `colorScheme`）、整页长截图与局部元素截图（`fullPage` / `clipSelector`）、显式等待原语（`run({wait})`）及可控前台执行模式（`foreground: true`，自动恢复原活跃标签页）。
     - **可选拟人演示录屏模式（`humanize`）、有效窗口压缩（`trimIdle`）与可调画质录屏（`recordVideo.quality`）**：`browser_task`（含 `advanced.humanize`）与 `browser_batch`（含 Hub 配方快路径）均支持可选 `humanize`（`true` / `"demo"` / `"natural"` / `"slow"` / 细粒度对象，默认关闭零额外开销），由零依赖引擎 [humanize.mjs](../mcp/browser_task/humanize.mjs) 驱动三次贝塞尔曲线鼠标移动、真实 CDP `mouseMoved` 与虚拟光标按压缩放与光圈同步（松开即消失）、逐字自然敲击（折翼指针随状态变化，HUD 只显示动作，不显示输入内容和具体按键）、`easeOutCubic` 平滑分段滚动（保留 `overflow: hidden` 祖先防裁剪保护锁）与动作间自然停顿，同时与 `recordVideo` 自动协同默认 1x 原速输出；`recordVideo` 默认开启 `trimIdle: true` 与 `maxIdleGapMs: 1500`（`0` 关闭或 `300..15000`），为每个动作保留前后边界缓冲（前 1.0s / 后 1.5s / 末尾 2.0s）与全片显著画面变化，同时把超长模型思考静帧段保留过程检查点并平滑压缩至 ~1.5s（不粗暴删光过程画面，压缩后 `<18s` 保持 1x 自然原速），并输出 `rawDurationMs` / `trimmedIdleMs` 诊断字段（设 `trimIdle: false` 可保留原始全时长）；`recordVideo.quality` 支持 `"standard"`（720p 轻量）、`"high"`（默认 1080p 2× HiDPI + JPEG 92 + H.264 CRF 17 + BT.709）与 `"ultra"`（2K 1440p + JPEG 96 + H.264 CRF 14），单源同分辨率编码无闪帧抖动；遇到访问门禁或高危写拦截时仍严格遵守安全停机与人工接管红线。
     - **跨端验收状态**：Core/MCP/扩展/Native Host 全链保持三端同构；Windows 已完成全量能力单测与 65 条端到端 Case 实机验收；macOS 与 Linux 已通过 POSIX 路径/启动器/清单单测校验，待在对应实机运行同一回归命令签收。
     - **Shadow DOM & Iframe 跨文档穿透**：`page.snapshot({ includeIframes: true })`、多层 `//` Shadow DOM 与 `iframe[n]/html...` XPath 穿透、`deepElementFromPoint`、`composedPath()` 事件反重定向、`ownerDocument`/`defaultView` 跨 Realm 兼容。
     - **后台无干扰按键兜底**：保持原 Chrome 窗口层级不变的后台 Tab 中，若 CDP `Input.dispatchKeyEvent` 未送达目标元素，自动以标准 DOM `KeyboardEvent` 兜底派发。
     - **高并发无干扰隔离与状态外置无残留收敛**：`mode: "readonly"` 无锁并发、Chrome 扩展 `onCreated` 并发竞态防护（含 `noopener` 分组继承子标签追踪）与跨任务活跃 Tab 关闭保护、`stagehand-native-host` 100 并发 Tab + WebSocket `ping/pong` 心跳防半开僵死；扩展侧将托管 Tab 账本与用户手动激活时间外置到 `chrome.storage.local`（`aapManagedTabsV1`），并在每次新自动化任务开启（`open`）、重连握手与 30s `alarm` 中按外部事实源（Chrome 原生 `tabs`/`tabGroups`/`debugger.getTargets`/`declarativeNetRequest.getSessionRules` + Native Host 权威 `activeTaskIds`）执行无状态幂等对账，自动清扫 SW 重启/热更新/进程强杀及跨版本历史遗留的静默 `AAP` 标签、孤儿 Debugger 附加态与过期 scoped DNR 规则；**5 分钟手动激活保护窗**确保用户在 5 分钟内手动切到过的自动标签不被自动关闭，5 分钟未再激活后由下一次自动化任务或周期对账自动清理；`keepOpen: true` 自动移出 `AAP` 分组且用户拖出分组自动解除托管防误杀，Popup 提供闲置 AAP 标签一键清理，MCP `server.mjs` 在 `SIGTERM`/`SIGINT`/`stdin end` 时优雅等待 `tabPool.closeAll()` 收口。
     - **多 Profile 与 Header 泳道并发隔离回归（WEB-04 / WEB-05）**：`mcp/browser_task/profile-header-isolation.test.mjs` 以无第三方依赖的 `registerHooks` 模拟与 `node:vm` 双扩展 worker 实例覆盖：直连工具在新建任务与 `attachTab` 路径上于连接/枚举标签前拒绝显式 `provider` 与 `lanePreset` 所属 Profile 冲突（`LANE_PROVIDER_CONFLICT`），且 `attachTab` + Header Profile / legacy lanePreset 正常连接并转发解析后的 `laneHeaders` 与 `laneUrlPrefixes`；复用 `sessionId` 时携带 `lanePreset` / `laneHeaders` / `laneUrlPrefixes` 按 `SESSION_REUSE_OPTION_CONFLICT` fail-closed 且不关闭或占用池化会话；两个 Profile 的 Header Profile 文件独立读写、同名 preset 分别解析到各自请求头与 URL 前缀；显式指定的离线 Profile 不静默借用默认 Profile；两个独立 worker（各自独立 DNR Session Rules 与 storage）并发挂载 scoped lane 规则与手动规则，子标签关闭、任务关闭和子标签打开失败都会清理对应 scoped 规则并把手动规则的 `excludedTabIds` 收敛到仅本 Profile 存活的 MCP 标签，任务结束保留原手动设置，且关闭任务在手动规则重同步完成后再回执；scoped 规则删除失败时保留安装记录供重试，且 `AAP.childTabClosed` 在清理完成后发出（失败时在事件参数记录 `cleanupError`）。**缺口**：该回归是进程内 mock / VM 级验证，未在真实双 Chrome Profile 与真实站点接收端矩阵上验证请求头实收、普通标签/子标签/非目标域矩阵；真实双 Profile 断开隔离由既有 `stagehand-native.test.mjs` 多 Profile 配对用例间接覆盖，尚未在本机真机复验。
     - **只读 DOM/样式查询与轻量走查**：`query({ selector, includeShadow, includeStyles })` 支持盒模型/溢出/颜色对比度检测，配合 `annotate`（支持 ID / CSS selector / box）完成前端明显缺陷标注截图（允许 95%–99% 设计稿渲染容差）。
