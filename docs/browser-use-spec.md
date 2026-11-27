# AAP Browser Use 能力规格与演进标准

`aap_browser_use` 是 AAP 面向主 Agent 的**“目标驱动、受控、零干扰、可自愈”浏览器执行子系统**，服务于前端端到端回归、UI 视觉走查、跨页取证与受控业务操作。

## 一、核心定位与边界

- **上层契约**：主 Agent 只下达目标、起始页、模式与安全边界，不背 DOM/选择器/翻页细节；只收回结构化答案、来源 URL、标注截图、耗时拆解与可追溯 `traceId`。
- **职责边界**：
  - 有现成 API / CLI 时优先直调接口，不走浏览器；
  - 浏览器外原生桌面应用归 `aap_computer_use`；
  - 严禁破解验证码或绕过登录/MFA/站点权限控制，遇到访问门禁必须结构化升级人工。

## 二、六大核心能力支柱

### 1. 完备的人类原子操作集（Atomic Primitives）
所有上层复合流程（批量填表、行内编辑、拖放排序、筛选翻页等）均由标准原子操作组合，不针对单一站点硬编码：
- **指针类**：`click`、`dblclick`、`right_click`、`hover`、`drag`（源元素拖拽至目标元素）、`scroll`（页面/容器滚动）。
- **键盘与表单类**：`fill`、`type`、`press`（单键与组合键）、`select`。
- **导航与观测类**：`url`、`follow`（按已观察链接 ID 跳转）、`history`（`back` / `forward` / `reload`）、`snapshot`、`screenshot`、`annotate`。

### 2. 高信息密度页面感知
- 紧凑无障碍快照在保留交互元素 ID 与层级的同时，直接附带链接关键 `href` 元数据，减少模型为获取链接地址或验证跳转目标而产生的无效点击与多轮往返。
- 视觉验收支持高 DPI 精准编号标注（`annotate` / `browser_inspect`，支持按元素 `id`、`selector` 或 `box` 框选标注并输出无损 PNG），并配合 `query({ selector, includeStyles: true })` 检测长宽高、内外边距、圆角、字体与溢出/遮挡。
- **UI 稿还原验收口径**：允许浏览器与 Figma/设计稿之间的合理渲染容差（如 95%–99% 还原度、±2px 子像素/字体行高差异），重点关注整体排版范式、视觉观感、溢出/重叠缺陷与页面交互逻辑是否一致，不因 1px 渲染差异误报。

### 3. 只读与有副作用操作明确分离
- **只读模式（`mode: "readonly"` 或只读并发副本）**：拦截写动作与非 GET/HEAD 网络请求，防止误点触发业务副作用，并天然支持多副本并行验证（`race` / `verify` / `auto`）。
- **交互/写模式（`mode: "interactive"` / `auto`）**：派发前执行元素身份防漂移校验；声明 `operation: { id, statusUrl }` 的受保护业务写强制单步派发、意图落盘、权威只读对账与跨重启锁保护。

### 4. 抗干扰与自愈能力
- **非破坏性干扰自愈**：面对人为误触、短暂弹层遮挡、页面滚动偏移或 DOM 异步重渲染导致的 `SNAPSHOT_CHANGED` / 0-dispatched `TARGET_IDENTITY_CHANGED` / 元素短时不可见，工具层自动滚入视口并允许 Agent 刷新快照、回正路由后继续执行，不误锁任务。
- **SPA 提交容错**：`press`（如 `Enter`）在 `keydown` 已送达目标元素并触发前端框架立即卸载输入框时，不再将紧随的 `keyup` 误判为目标偏移。
- **有副作用红线不变**：一旦受保护写操作已派发且结果不确定，仍严格阻断盲目重放并走权威对账。

### 5. 动态任务执行策略
- 按任务语义、步数特征与运行模式动态计算时间预算、空闲看门狗与最大轮次（`simple` / `standard` / `complex`）。
- 并发策略按场景切换：`race`（竞速降延迟）、`verify`（JSON 归一化多数一致防幻觉）、`auto`（慢首屏/5xx 自动补路）、`readOnlyGoal`（并发预查 + 单实例执行）。

### 6. 去重、多维度、可持续演进的端到端评测库
- 真实端到端任务清单维护在 [benchmarks/tasks.json](../mcp/browser_task/benchmarks/tasks.json)，运行器与维度去重守卫在 [benchmarks/run.mjs](../mcp/browser_task/benchmarks/run.mjs)。
- **新增用例准入规则**：
  1. 每条用例必须声明 `id`、`difficulty`（`L1`–`L5`）、`mode`（`readonly` / `mutating`）、`dimensions`（覆盖的能力维度标签）与 `startUrl`；
  2. 禁止新增与已有用例维度集合完全相同或 Jaccard 重叠度 ≥ 80%（且同 `mode`）的重复用例；
  3. 优先收录免登录、公开稳定、能代表一类通用前端交互或视觉走查场景的用例。
  4. **三层正交分层结构**：`tasks.json` 按 **7 大类 (`category`) → 11 子类 (`subcategory`) → 低/中/高三档复杂度 (`complexity`: `low` / `medium` / `high`)** 组织（包含独立「长程多维复合任务」与「插件与网络代理能力」大类，当前已 **34 条 Case / 33/33 全槽位满格覆盖**），支持按分类与复杂度过滤运行，并默认以 **无上限并行 + Pass@K (2/3) + 80% 效率底线** 验收。
  5. **通过 33 条回归实测补齐的通用三端同构核心能力**：
     - **插件网络代理能力（泳道 Header 注入 + 接口 Mock 拦截）**：支持 `laneHeaders` / `lanePreset` 注入测试泳道头，以及 `mockRoutes`（基于 CDP `Fetch.enable` / `Fetch.fulfillRequest`）拦截未就绪后端接口并返回真实契约格式的 Mock 响应，实现“后端未就绪前端先测闭环”，任务结束自动清理不污染其他标签页。
     - **Shadow DOM & Iframe 跨文档穿透**：`page.snapshot({ includeIframes: true })`、多层 `//` Shadow DOM 与 `iframe[n]/html...` XPath 穿透、`deepElementFromPoint`、`composedPath()` 事件反重定向、`ownerDocument`/`defaultView` 跨 Realm 兼容。
     - **后台无干扰按键兜底**：保持原 Chrome 窗口层级不变的后台 Tab 中，若 CDP `Input.dispatchKeyEvent` 未送达目标元素，自动以标准 DOM `KeyboardEvent` 兜底派发。
     - **高并发无干扰隔离**：`mode: "readonly"` 无锁并发、Chrome 扩展 `onCreated` 并发竞态防护与跨任务活跃 Tab 关闭保护、`stagehand-native-host` 100 并发 Tab 支持。
     - **只读 DOM/样式查询与轻量走查**：`query({ selector, includeShadow, includeStyles })` 支持盒模型/溢出/颜色对比度检测，配合 `annotate`（支持 ID / CSS selector / box）完成前端明显缺陷标注截图（允许 95%–99% 设计稿渲染容差）。
