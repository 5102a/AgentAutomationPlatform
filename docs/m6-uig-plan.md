# AAP M6（前端重设计）切面体素办公工厂大盘与 UIG 全量重构详细设计

[知识库入口](README.md) · [现行架构](architecture.md) · [工程 Harness](harness.md) · [操作手册](operations.md) · [路线与差距](roadmap.md) · [M5（v14）详细设计](m5-plan.md) · [M4（v13）详细设计](m4-plan.md) · [发布验收证据](history/releases.md)

本文是 M6（前端重设计）的**落地设计与文件互斥工单表**。承接基线是 M5（v14）双通道不可变上线 `c556dfb644dee3be9ff6ecf48345705fa82875c7`（主发行 229 文件、UIG 独立通道 `3637012a…caa58`、迁移 `015` 已对生产库只追加落地），此后的 `1a984da` 只隔离了 `windows-concurrency` 的测试配置、未重新发版。回执见[发布验收证据](history/releases.md)与[结构化回执](evidence/2026-11-21.json)。

> **本文的性质**：第一至四节是设计与映射口径，第五至八节是波次、工单表、冻结契约与验收门禁。文中以代码字体书写的路径（例如 `apps/uig/src/app/shell.tsx`、`apps/uig/src/features/factory/scene-model.ts`、`tests/m6-scene-model.test.ts`）在对应波次交付前**并不存在**，因此一律不写成 Markdown 链接，避免制造死链；已存在的文件使用仓库相对链接，并由 `node scripts/check-docs.mjs` 与 `node scripts/check-harness.mjs` 核验。
>
> **本文只改三个文件**：本文件、[知识库入口](README.md)、[路线与差距](roadmap.md)。它不触碰任何代码、构建配置、迁移或发行指针，提交前工作区必须干净。

## 一、M6 定位与五条硬不变量

### 1.1 一句话口径

M6 要把 AAP 的工作台从「一个能用的表单页」，换成**一座可以被看着运转的微缩办公工厂**：外层是冷静精密的暗色 HUD，画布是「**切面大厅（双点医院风）× 立体体素积木组合（乐高 / 体素风）× 发光连线（线组合）**」的全屏 2.5D 大盘，**AAP 的调度、组织架构与协同分工被一比一投影成办公场景**——每间办公室是一个任务，每个派发出来的 Agent 是一个体素积木小人，Leader 坐在指挥桌，桌与桌之间的发光连线就是真实的依赖与合流关系。

一句话：**M5 让平台能并行地改自己；M6 让人能一眼看明白它此刻在干什么、堵在哪、哪扇门没过。**

### 1.2 承接基线（全部可源码复核）

| 维度 | v14 实测状态 | 权威来源 |
| --- | --- | --- |
| SDK 面 | `createClient` 返回 **40 个成员**：22 个只读 GET、1 个 `eventsUrl` 拼接、17 个写入 | [index.ts](../packages/sdk/src/index.ts) |
| 可 503 的方法 | 去重 **19 个**（`traceTree` / `autoPolicy` / `workers` / `plugins` / `optimizerPool` / `devTracks` / `previewManager` / `integrationRunner` 未装配时整组或整条 fail-closed） | [http.ts](../src/server/http.ts) |
| `GET /api/v1/version` | 响应体恰好 `{ release: string \| null }`；来源是启动器注入的 `AAP_RELEASE_SHA` | [http.ts](../src/server/http.ts) · [windows.pyw](../scripts/windows.pyw) |
| UIG 独立通道指针 | `.local/releases/uig-active.json`：`version` / `bundleSha256` / `sourceSha` / `previousBundleSha256` / `activatedAt`；**`src/` 下无任何代码读它**，只有 [aap-release.mjs](../scripts/aap-release.mjs) 与 [windows.pyw](../scripts/windows.pyw) 读 | [aap-release.mjs](../scripts/aap-release.mjs) · [windows.pyw](../scripts/windows.pyw) |
| 连接池遥测 | **没有任何 HTTP 投影**，只有启动期日志 `pool.configured` 与 `pool.budget_warning`；池实例经 `PgTasks.pool` 可达 | [main.ts](../src/server/main.ts) · [tasks.ts](../src/postgres/tasks.ts) |
| 编排模型 | `agent.lead-orchestrate.v1`：子任务上限 **5**（`MAX_ORCHESTRATED_SUBTASKS`），委派深度上限 **3**（默认 2），`needs` 是同批兄弟 key，步骤为 `decompose` / `delegate` / `verify` | [lead.ts](../src/orchestration/lead.ts) |
| 门禁 | 固定六项 `build` / `check` / `migration-check` / `docs-check` / `harness-check` / `full-regression`；单条回执字段 `name` / `exitCode` / `durationMs` / `failures` / `skipped` / `passed` | [integration.ts](../src/orchestration/integration.ts) · [types.ts](../packages/sdk/src/types.ts) |
| 四轨优化器 | 固定顺序 `general` / `repo-aap` / `uig` / `business` | [optimizer-policy.ts](../src/rsi/optimizer-policy.ts) |
| UIG 现有实现 | M6 前基线为 14 个文件（10 个 `.tsx` + 1 个 `.ts` + 2 个 `.css` + 1 个 `vite-env.d.ts`；`check-harness` 只扫 `.ts` / `.tsx`，故报告 12 个源文件），旧 `style.css` 312 行、全手写 class、无 token、**无任何 canvas / 3D / 拓扑依赖**；`SYNC_INTERVAL_MS = 900`、状态轮询 7000ms。Phase 1 已把该文件换成 token 化的 `styles/app.css` + `styles/tokens.css` | [main.tsx](../apps/uig/src/main.tsx) · [app.css](../apps/uig/src/styles/app.css) · [tokens.css](../apps/uig/src/styles/tokens.css) |
| e2e 契约 | `tests/browser.e2e.ts` 全文 1014 行，headless Chromium、视口 1440×940、`locale: zh-CN`、**不传任何 `args`** | [browser.e2e.ts](../tests/browser.e2e.ts) |
| 构建 | Node `>=26.13.1 <27`、Vite 8.3.8、React 19.3.1、TS 6.0.3、`erasableSyntaxOnly`、`module: NodeNext`（相对导入带扩展名） | [package.json](../package.json) · [tsconfig.json](../tsconfig.json) |
| 发行 | 入口必须是 `dist/uig/index.html`；逐文件 SHA-256、禁止符号链接、干净检出、顶层只允许 `uig-release.json` 与 `dist/`、**完全离线** | [aap-release.mjs](../scripts/aap-release.mjs) |
| 服务端静态服务 | 只有 `GET /` → `index.html` 与静态根，**没有 SPA fallback** → 前端只能用 query 路由 | [http.ts](../src/server/http.ts) |
| 信任边界 | `TCB_IMMUTABLE_PATHS` **不含** `apps/uig/` 与 `packages/sdk/`；RSI 的 `uig` 作用域只允许 `apps/uig/src/` | [policy.ts](../src/rsi/policy.ts) |

### 1.3 五条硬不变量（M6 全程不可违反）

| # | 不变量 | 含义与强制点 |
| --- | --- | --- |
| **I1** | **数据只走 `@aap/sdk`** | 页面、画布、抽屉一律不得直接 `fetch`；请求只出现在 `apps/uig/src/lib/queries.ts`。`check-harness` 的 `checkUig` 已拦「导入服务端 `src/`」「`pg` / `fastify`」「裸 `src`」，本设计再加一条自检：**`fetch(` 只允许出现在 SDK 内**。 |
| **I2** | **DOM 是事实的唯一一等公民，画布只是背景层** | 任何 e2e 断言依赖的文案 / 角色 / `data-testid` / 语义类名都必须存在于 DOM；画布上的任何可点对象在 DOM 里都有等价入口。画布不承载任何「只在 3D 里才看得到」的状态。 |
| **I3** | **`browser.e2e.ts` 在 Phase 1–3 零改动且全绿** | 结构冲突必须走「保留等价 DOM」优先；确需改测试时同工单同步改并写明更强的新断言，绝不许弱化断言、绝不 `waitForTimeout` 掩盖竞态。 |
| **I4** | **离线与不可变发行不可动摇** | 无外链、无 CDN、无在线 3D runtime；字体与图标打进包；`dist/uig` 只产普通文件；`uig-pack` → `uig-verify` → `uig-activate` 往返必须通过，断网可启动。 |
| **I5** | **前端不新增任何服务端权限** | 画布 / 抽屉上的按钮只能是既有 SDK 写入方法的再排布（派单、审批、验收、改计划、排水、回收、熔断、启停预览、触发集成）。不新增「UI 侧批量放行」「UI 侧改状态」这类入口；服务端红线（`isIrreversibleSideEffect`、TCB、`release.activate` 人工）一律不因界面而放宽。 |

### 1.4 明确不做的事（留 M7+）

多机分布式 Worker 的可视化拓扑（M6 只做单机）、历史回放与时间轴拖动、自定义布局持久化到服务端、多租户主题、移动端完整适配、浅色主题的像素级验收、真实 `.glb` 角色资产与骨骼动画。M6 的美术**全部程序化生成**（零外部素材），把「换模型」留作接口不变的后续增强。

## 二、视觉与交互模型（本文主轴）

### 2.1 三种画风的叠加关系

用户最终拍板：**切面大厅（双点医院风）× 立体体素积木组合（乐高 / 体素风）× 发光连线（线组合）**，暗黑科技感全屏 2.5D 大盘——工程代号 **Obsidian Cyber Voxel Office-Factory**。

| 层 | 借鉴 | 在本设计里的职责 | 不许滑向 |
| --- | --- | --- | --- |
| **切面（cutaway）** | 《双点医院》的俯视剖面科室 | 决定**空间组织**：矮隔断房间、朝向观众的两面墙剔除、房间即语义单元、走廊连通 | 「被刀切开的空腔」——用墙剔除实现，不用 `clippingPlanes` 切实体 |
| **体素积木（voxel）** | 乐高 / 体素建模 | 决定**角色与道具的构造**：一切由 1u 网格上的圆角方块叠成，小人可辨识、可组装、配色随 token 变 | 「我的世界」方头无细节——必须有发光面罩、工牌、圆角、微缩比例 |
| **发光连线（line bundle）** | 线束 / 光纤束可视化 | 决定**关系与流动**：床桌之间的依赖是立体发光线束，运行中的线束内有光点流动 | 「RGB 线缆大爆炸」——线只在真实关系处出现，且只占画面 ≤5% 面积 |

三者是叠加不是并列：**切面提供骨架，体素提供实体，线束提供因果**。任何一个缺席都会退化成「抽象拓扑图」或「玩具屋」。

### 2.2 核心拟人投影：AAP → 办公工厂（唯一映射表）

这张表是 M6 的实现口径。**左列是服务端真实字段，右列是视觉表达；不存在反向推断**（不许从画面猜状态，也不许为画面编数据）。

| # | 场景对象 | 映射的 AAP 实体 | 真实数据源（全部 `@aap/sdk`） | 视觉与交互 |
| --- | --- | --- | --- | --- |
| 1 | **办公室 / 项目隔间** | **一个根任务**（无委派父任务的任务） | `getWorkbench().tasks`、`listTasks()`、`getTask(id)` | 一间带发光踢脚线的切面隔间，门牌写 `task.title`，隔间主色由 `task.status` 决定；点整间房 → 打开抽屉并聚焦 |
| 2 | **Leader 小人** | 使用 `agent.lead-orchestrate.v1` 的根任务 | `getTask(id).task.workflow`、步骤 `decompose` / `delegate` / `verify` | **金色指挥标识（金冠 + 金工牌 + 指挥桌）**，坐在房间中央偏后的指挥桌；其 `verify` 步骤的状态决定金冠的呼吸节奏 |
| 3 | **成员小人** | 被委派的子任务（`TaskTreeView` 的节点） | `getTaskTree(rootId)` → `children` / `delegations[]` | 体素积木小人，工牌写 `taskId` 短码 + `v<version>`，头顶全息气泡随状态变化 |
| 4 | **大组 / 小组桌阵** | 委派的**第一层**为「大组」，第二层为「小组」（受 `MAX_DELEGATION_DEPTH = 3` 约束） | `TaskTreeNode.children`、`delegation.parentVersion/parentStepId` | **同波并发子任务并排坐**：同一委派层、无上下游关系的成员排成一行；有 `needs` 上下游的成员之间**串接发光线束** |
| 5 | **办公桌** | **一个子任务的当前版本** | `TaskDetail.steps` 中 `step.version === task.version` 的步骤集合 | 桌面 = 进度条（`done / total`），桌角 = 步骤状态灯（`queued` 灰 / `running` 青蓝脉动 / `done` 翡翠 / `failed` 红 / `superseded` 暗），桌面正上方悬浮**体素交付物模型**（有 `delivery` 或 `step.output.artifactId` 才出现） |
| 6 | **发光连线（线组合）** | **真实依赖关系** | `TaskDependencyView`、`step.upstreamIds`、`needs` 解析出的 `tasks.bind` 上游 | 立体线束：`idle` 细虚线 / `active` 粗线 + 光点流动（上游 `running`）/ `blocked` 红色断线（上游 `failed`）/ `truncated` 琥珀点线（Trace 截断） |
| 7 | **叫号大厅（PG 调度 + 连接池）** | 队列与连接池 | `getObservability().tasks.byStatus`（`queued` / `running`）+ **Phase 0 新增** `observability.databasePool` | 门厅翻牌叫号屏 + 一池发光水位柱（`total` / `idle` / `waiting` / `max`）；**口径必须写在画面上**：「api 进程池」 |
| 8 | **Worker 池工位区** | Worker 槽位 | `listWorkers()` → 每台 `maxConcurrency` / `inflight` / `status` / `alive` | 工位格阵列，**行数按真实 `Σ maxConcurrency` 自适应**（不硬编码 32）；空位暗、占用亮、`draining` 琥珀、失联灰 |
| 9 | **配件 / 插件工坊** | 领域插件目录 | `listDomainPlugins()` → `plugins[]` / `rejected[]` | 一排机柜，柜门贴 `pluginId`；`rejected` 显示为红色封印柜；柜面 `entrySha256` 短码可复制 |
| 10 | **四轨调度牌** | 优化器四轨 | `getOptimizerTracks()` → `tracks[4]`（固定序）| 四块竖排泳道牌，牌上是配额环与 `allocation.digest` 短码 |
| 11 | **玻璃隔离预览办公室** | DevTrack 预览舱 | `listDevTracks().tracks[].preview`（`status` / `port` / `health` / `schema`） | 透明能量玻璃隔间，**门牌写动态端口** `127.0.0.1:<port>`；`running` 时门框呼吸发光，`stopped` 时房间熄灯 |
| 12 | **6 门禁激光安检门** | 集成批次的上线前门禁 | `listIntegrationBatches().batches[].regressions`（按固定 `GATE_ORDER` 映射为 `passed` / `failed` / `skipped` / `missing`） | 六道激光门，通过为绿束常亮、失败为红束闪烁、跳过为**红束 + 横杠**（与失败同色，见 §6.2）、缺失为无光束的空框 |
| 13 | **双通道发布前台** | 主发行 + UIG 独立通道 | `getRelease().release` + **Phase 0 新增** `release.uig`（`bundleSha256` / `sourceSha` / `activatedAt`） | 两个发光集装箱并排：主发行 / UIG 通道；每箱挂 SHA 短码与「上一版可回滚」标牌；**「上线」按钮不存在**——只能看，不能点 |
| 14 | **状态气泡** | 各类阻塞事实 | `task.status === 'review'`、`getDecisionInbox().pendingApprovals[]`、`latestFailure`、`ApiError.status === 503` | 四主三辅：执行中（转轮 + 进度环）/ 待验收（琥珀 `!`）/ 门禁通过（绿勾）/ **状态未知（灰紫 `?` + 断续电波，唯一不发光的气泡）**；辅：排队、搬运、阻塞 |

**关于「一间办公室」的边界**：AAP 没有「项目」实体，只有任务与委派树。因此「办公室」一律由**根任务**派生；`getTaskTree(rootId)` 的 `totalTasks` / `maxDepth` 决定房间内部的桌位数与层数。文中不引入任何服务端不存在的新概念。

### 2.3 一间办公室的内部组织

```
┌────────────────────────── 办公室：任务标题（门牌） ──────────────────────────┐
│                                                              ╭─ 金冠 ─╮    │
│   ┌ 大组 A ┐      ┌ 大组 B ┐        ┌ 大组 C ┐             │ Leader │    │
│   │ 桌 桌 桌│══线══│ 桌 桌  │        │  桌    │═════════════╡ 指挥桌 ╞═╗  │
│   └───┬────┘      └───┬───┘        └───┬────┘             ╰────────╯ ║  │
│       │══线══╗        │                │                              ║  │
│   ┌ 小组 A1 ┐╚═线══════╝          ┌ 小组 C1 ┐                        ║  │
│   │ 桌 桌   │                     │  桌     │                        ║  │
│   └─────────┘                     └─────────┘                        ║  │
│   走廊（发光轨道）══════════════════════════════════════════════════════╝  │
└──────────────────────────────────────────────────────────────────────────────┘
```

| 规则 | 口径 |
| --- | --- |
| 谁坐指挥桌 | 仅当根任务确实由 `agent.lead-orchestrate.v1` 执行；普通工作流（`mv.excerpt.v1`、`local.jsonl-summary.v1`、`local.llm-brief.v1`、`agent.code-worktree.v1`）的办公室**没有 Leader 金冠**，只有一排执行工位——不许为了好看给每个房间都扣一顶皇冠 |
| 大组怎么排 | `TaskTreeNode.children` 按 `delegation.key` 稳定排序；同一大组内，`needs` 为空的成员**并排**，有 `needs` 的成员按拓扑层**后移一层**并用线束串接（复用 `lead.ts` 的拓扑排序语义，UI 侧只做稳定重排，不做调度） |
| 小组怎么排 | 大组成员的 `children` 即小组，缩进一个台阶、桌体小一号；`maxDepth` 之外不再展开（服务端 `MAX_TREE_DEPTH = 10`，UI 只渲染前 3 层并在房间角落标注「更深层未展开」——**这是显式标注，不是静默截断**） |
| 桌子亮什么 | 只由当前版本的步骤决定。`superseded` 步骤画成桌上的旧稿纸（暗色），不参与进度分母 |
| 交付物什么时候出现 | `node.delivery !== null`（有 `sha256` + `previewUrl`）或当前版本存在带 `artifactId` 的 `output`；否则桌面空着——**空就是空，不摆占位方块** |
| 房间上限 | 同屏最多渲染 **12 间办公室**，其余折叠为「更多 N 间」入口（点击进入列表页）。这是渲染预算，也是信息密度的取舍，必须在 UI 上明说 |

### 2.4 外围公共基础设施区（六个街区）

共享设施不在任何「办公室」内部，而是工厂的公共区域。**它们的点亮条件与右侧面板的 `enabled` 严格一致**（见 §3.4）：

| 街区 | 语义 | 数据源 | 点亮条件 |
| --- | --- | --- | --- |
| **叫号大厅** | 任务队列 + 连接池 | `getObservability()`（Tasks 页常驻读取，已经是默认行为） | 页面加载即可亮（该接口不在折叠零请求白名单内） |
| **Worker 池工位区** | 机队 | `listWorkers()` | **仅当「运行时面板」被展开**；未展开时该街区显示暗色围挡 + 「未读取」牌 |
| **配件 / 插件工坊 + 四轨调度牌** | 插件与优化器 | `listDomainPlugins()` / `getOptimizerTracks()` | 同上，跟随「运行时面板」的 `expanded` |
| **玻璃隔离预览办公室** | DevTracks 预览 | `listDevTracks()` | **仅当「并行开发面板」被展开** |
| **6 门禁激光安检门** | 集成批次 | `listIntegrationBatches()` | 同上，跟随「并行开发面板」 |
| **双通道发布前台** | 主发行 + UIG 通道 | `getRelease()`（30s 轮询）+ Phase 0 `release.uig` | 页面加载即可亮 |

> 这条「街区跟随面板」的规则不是美术取舍，而是 e2e 硬约束：`tests/browser.e2e.ts` 在展开前把 `/api/v1/workers`、`/api/v1/plugins`、`/api/v1/rsi/optimizer/tracks`、`/api/v1/dev-tracks`、`/api/v1/integrations` 的请求数记在数组里并断言为 **0**。工厂是默认视图，若它在首屏就为 Worker 街区拉一次 `listWorkers()`，这条断言立刻失败。**画布与面板共享同一个 query 与同一份 `expanded` 状态：一处点亮，两处同时点亮，且全程只发一次请求。**

### 2.5 全对象可点击投影：右侧毛玻璃抽屉

点击画布上的**任何对象**（整间办公室 / Leader / 某个成员 / 某张办公桌 / 任一平台配件 / Worker 工位 / 预览舱 / 门禁 / 发布箱），右侧滑出磨砂毛玻璃抽屉，投影出该对象的**真实拟人档案**：

| 抽屉区块 | 内容（全部来自 SDK 真实字段） |
| --- | --- |
| 抬头 | 头像（体素小人的正视图，用同一套几何参数渲染成 SVG）+ 名称 + 身份（Leader / 成员 / 工位 / 插件 / 预览舱 / 批次 / 通道）+ 状态徽标 |
| 拟人档案 | 任务：`taskId` / `version` / `status` / `workflow` / `updatedAt`；成员：`delegation.key` / `parentVersion` / `attempt`；工位：`workerId` / `host` / `pid` / `capabilities[]` / `maxConcurrency` / `inflight` / `heartbeat 距今` / `releaseSha` |
| 进度 | 步骤时间线（当前版本）、`done/total`、`attempt`、失败步骤的错误摘要（服务端已脱敏的那一层） |
| 产物预览 | `delivery.previewUrl` 的原生 `preview` 链接与 SHA-256；**视频元素只在任务详情处存在一个**（见 §6.4） |
| Trace 钻取 | 复用既有 Trace 面板（不复制），`truncated` 与 `gaps` 原样呈现 |
| 操作 | 通过与既有面板同源：通过并交付 / 退回 / 批准 / 打回 / 改计划 / 一键熔断 / 解除熔断 / 排水 / 回收 / 启停预览 / 触发集成。**每个按钮的可用性由服务端事实决定，不由画面决定** |
| 503 时 | 该对象所在街区**整体熄灯 + 顶上一块「状态未知」告示牌 + 小人停止动作（`stuck`）**，抽屉里如实写「本机未装配该能力」并禁用全部写按钮；**绝不把「读不到」画成「没人」** |

**抽屉与既有面板的关系（关键工程约束）**：抽屉**不复制**任何已冻结的 `data-testid`。画布点击只做两件事——① 设置 `inspectorTarget`；② 让右侧 Inspector 滚动到并高亮对应的**既有**区块。抽屉里新增的「拟人档案」块使用**全新的、未冻结的** `data-*`（如 `data-persona-kind`）。原因很直接：`browser.e2e.ts` 用 `getByTestId('worker-row').count()` 与 `listWorkers()` 逐行比对，多渲染一份 `worker-row` 会让计数断言当场失败。

### 2.6 双视图与全站菜单

- **默认落地页 = 全屏 2.5D 办公工厂**（用户拍板，覆盖了设计稿里「工厂不是默认页」的建议）。为了让这条与 e2e 契约共存，默认视图由「画布背景层 + 常驻 HUD」组成，而不是「一个必须点开才出现的页面」（§3.1）。
- **悬浮毛玻璃 HUD** 常驻顶部与左侧，可随时一键切换到 **React Flow 精准拓扑图**，以及 任务 / 收件箱 / Worker / 插件 / 轨道 / 发版 / 自迭代 等菜单页。切换用 query 参数（`?page=` / `?view=`），保留既有 `?task=<id>` 语义。
- **无 GPU / Headless CI 自动平滑降级**：探针失败 → 画布层换成拓扑图（`off`）或静态简化场景（`low`），**HUD 与所有 DOM 入口一行不差**。降级只换背景层，不换信息。
- 视图切换时**选中状态保持**（Zustand 里的 `inspectorTarget` / `selectedTaskId` 双视图共享）。

### 2.7 三态诚实表达（画布版本）

| 事实 | 画布上的样子 | 禁止 |
| --- | --- | --- |
| 503（能力未装配） | 街区熄灯 + 「状态未知」牌 + 角色 `stuck`；抽屉禁用写操作 | 画成空房间 / 画成「0 个」 |
| Trace `truncated === true` | 线束改为琥珀点线，并在房间角落挂「链路不完整（受控截断）」 | 宣称完整链路 |
| Trace `gaps` 非空 | 每条缺口在对应房间的门牌下挂一枚红色小旗，点击出原文 | 静默省略 |
| 数据不可得（无投影） | 该读数位置显示「不可得」+ 口径说明 | 编造数字、用 0 冒充 |
| 连接池 | 明确写「api 进程池」；worker / rsi / 预览各自独立的池**不可得** | 把三个进程的池相加当成平台总数 |

### 2.8 视觉纪律（防「廉价赛博」六条判据）

| # | 判据 |
| --- | --- |
| 1 | 画面暗部占 **70% 以上**；一眼看过去「很亮」即判失败 |
| 2 | 每一处发光都能说出它**在表达什么状态**；说不出的立刻删 |
| 3 | 关掉 Bloom 后画面依然成立（靠明暗与色相分层） |
| 4 | 没有全屏滤镜、没有 glitch、没有彩虹渐变按钮、没有霓虹外发光文字 |
| 5 | 小人**有停顿**：空闲就真的静止，只有呼吸；不是一直在动 |
| 6 | 截图缩到 25% 时仍能靠色相与布局认出各街区（不靠读字） |

调色沿用设计稿的 token 角色：深曜石 `#070B12`、金属面板 `#111927` / `#1A2430`、翡翠 `#2FE0A6`（品牌 / 成功）、青蓝 `#38D3FF`（链路 / 执行中）、电紫 `#9B7BFF`（中控 / 次要）、琥珀 `#FFC24B`（待办 / 门禁）、警示红 `#FF5C7A`（失败 / 跳过）、**灰紫 `#8C87A8`（状态未知，绝不复用 warn 或 danger）**。

## 三、目标架构与模块划分

### 3.1 默认视图的落地方式（全屏工厂 × 零 e2e 改动的唯一解）

「默认全屏 2.5D 大盘」与「e2e 现有断言全部冻结」这两件事能同时成立，靠的是**分层而不是取舍**：

```
AppShell（新壳层）
├── <BackgroundLayer>            ← 画布层（R3F canvas 或 React Flow 或静态图），position: fixed; inset: 0; z-index: 0
│     · 默认挂载；工厂质量 = high / low / off 由探针决定
│     · 只渲染「工厂全景」；不吃任何还在折叠态的面板数据（用 enabled:false 的 query）
│
└── <HudLayer>                   ← DOM 层，z-index: 10，透明背景
      ├── TopBar（品牌 + 遥测胶囊「本机已连接」+ 视图切换 + Cmd+K）
      ├── SideRail（概览 / 工厂 / 拓扑 / 任务 / 收件箱 / 工位 / 插件 / 轨道 / 发版 / 自迭代）
      ├── <MainPane>             ← 当前页面（任务详情等），默认是「办公室详情」的空态
      │     · e2e 依赖的全部定位器都在这一层（含 <main>、video、heading、data-testid）
      └── <Inspector>            ← 右侧抽屉（可收起），点击画布对象时滑入
```

三条不变量把风险压到零：

1. **画布层永不承载断言目标**。`本机已连接`、`任务名称`、`派发短片任务`、`技术验收`、`<main>`、`video`、全部 `data-testid`、`.gate-*` 全部在 `HudLayer` 的 DOM 里，与画布是否渲染、渲染成什么样完全无关。
2. **画布层零新增请求**。工厂消费的每一项数据都来自已有 query（`workbench` 900ms、`inbox` 900ms、`observability` 7000ms、`release` 30s，以及四个面板 `enabled:false` 的 query）。折叠态下工厂只画「未读取」围挡，**不请求**。这直接满足 `browser.e2e.ts` 的折叠态零请求断言。
3. **`prefers-reduced-motion` 与探针优先**。headless Chromium（e2e 用它）即便拿到 SwiftShader 的 WebGL，也应当走 `low` 甚至 `off`：探针把 `matchMedia('(prefers-reduced-motion: reduce)')`、`navigator.deviceMemory`、WebGL2 上下文可用性三者按 §4.5 的矩阵降级；`VITE_AAP_FACTORY_QUALITY` 提供显式覆盖。

> **与设计稿的差异（显式记录）**：设计稿建议「工厂不是默认页，e2e 全程不点它，canvas 永不创建」。用户最终拍板改为**默认全屏**，因此本设计把「e2e 稳定性」从「依赖测试不进入画布」改为「依赖画布不进入断言路径」——更强的约束，也更接近真实使用。这条差异必须在 Phase 1 的首个验收里被证明：`browser-test` 在默认工厂视图下全绿。

### 3.2 目录结构（`apps/uig/src/` 重构后）

```
apps/uig/src/
├── main.tsx                     # 引导：QueryClient + 路由 + AppShell
├── app/
│   ├── shell.tsx                # AppShell / HudLayer / SideRail / TopBar
│   ├── routes.ts                # query 路由（?page= / ?view= / ?task=）
│   └── providers.tsx            # QueryClientProvider / Toaster / ErrorBoundary
├── pages/                       # 一页一目录：overview / factory / topology / tasks / inbox / workers / plugins / optimizer / dev-tracks / improvements
├── features/
│   ├── dispatch/                # 派单 Sheet（schema 驱动表单 + 幂等键）
│   ├── trace/                   # Trace 钻取（列表 / 图 / 缺口）
│   ├── auto-policy/             # 自动放行策略（冻结钩子宿主）
│   ├── runtime/                 # Worker 池 / 插件 / 优化器（冻结钩子宿主）
│   ├── dev-tracks/              # 并行开发与集成（冻结钩子宿主）
│   ├── factory/
│   │   ├── scene-model.ts       # ★ 纯函数：SDK 快照 → 工厂场景描述（可单测，无 DOM 无 WebGL）
│   │   ├── office.ts            # 任务树 → 办公室 / 大组 / 小组 / 桌子 排布
│   │   ├── links.ts             # 依赖 → 线束（idle / active / blocked / truncated）
│   │   └── infrastructure.ts    # 六个街区（叫号 / 工位 / 工坊 / 预览 / 门禁 / 发布）
│   └── inspector/               # 右侧抽屉（拟人档案 + 跳转既有面板）
├── components/
│   ├── ui/                      # vendored shadcn 组件源码（归仓库所有）
│   ├── canvas/                  # 画布实现
│   │   ├── factory-r3f/         # Three.js + R3F 场景（体素小人 / 房间 / 线束 / 材质）
│   │   ├── factory-probe.ts     # 质量探针（high / low / off）
│   │   └── topology-flow/       # React Flow 节点与边
│   └── state/                   # Skeleton / EmptyState / UnknownState
├── lib/
│   ├── api.ts                   # SDK client 单例 + query key 工厂
│   ├── queries.ts               # 唯一允许调用 client.* 的地方
│   ├── cn.ts                    # clsx + tailwind-merge
│   └── format.ts                # SHA 短码 / 时间 / 数字
├── stores/                      # Zustand：视图、密度、抽屉、expanded、画布选中
└── styles/
    ├── tokens.css               # @theme token（唯一真相）
    └── components.css           # ★ e2e 冻结的语义钩子（.gate-* / .inbox-* / .trace-*）
```

**边界纪律（做成 Phase 1 的静态自检）**：

| 规则 | 违反时的后果 |
| --- | --- |
| `pages/` 与 `components/` 不得 `import { createClient }` | 请求散落各处 → 折叠态零请求断言必碎 |
| `components/ui/` 不得 import 任何业务模块 | 组件层被业务污染，无法回归 |
| `components/canvas/` 不得直接取数据，只接收 props | 画布触碰网络 → 请求计数失控 |
| `fetch(` 只允许出现在 `@aap/sdk` 内 | 绕过 SDK 即绕过唯一数据源（I1） |

### 3.3 数据层：现有轮询的等价迁移

现状 `main.tsx` 手写了三套轮询与 in-flight 去重（`SYNC_INTERVAL_MS = 900`、状态 7000ms、`document.hidden` 跳过、`AbortController`）。M6 用 TanStack Query v5 承接，口径逐条对齐：

| 现有手写逻辑 | Query 等价能力 |
| --- | --- |
| `boardInFlight` / `inboxInFlight` 去重 | 同 key 并发请求内置去重 |
| `document.hidden` 跳过 | `refetchIntervalInBackground: false`（默认即 false） |
| `focus` / `visibilitychange` 补拉 | `refetchOnWindowFocus: true`（默认） |
| 逐个传 `AbortController` | `queryFn({ signal })`，卸载自动 abort |
| 错误存一个字符串 | `ApiError` 实例，`status === 503` 直接判「未装配」 |
| 手动合并看板 | `setQueryData` + 结构化 key 精确失效 |

| Query | 间隔 | 依据 |
| --- | --- | --- |
| `workbench` | 900ms | 派单后要快速看到新任务（沿用现状数值） |
| `inbox` | 900ms | 审批 / 终验的人手感知区间（沿用现状数值） |
| `observability` | 7000ms | 全局状态变化慢（沿用现状数值，新增 `databasePool` 字段同频） |
| `task(id)` | 不轮询 | 由 `eventsUrl` 的 SSE 驱动 `invalidateQueries` |
| `release` | 30s | 发版状态变化慢；新增 `uig` 字段同频 |
| `workers` / `plugins` / `optimizer` / `devTracks` / `integrations` | **无** | `enabled: expanded.panels.*`，展开读一次 + 手动「重新读取」 |

**重试策略**：`503` 与 4xx 一律不重试（重试毫无意义，且会污染 e2e 的请求计数）；5xx 最多 2 次。

### 3.4 折叠态：唯一的状态源

`expanded` 是 Zustand 里的**唯一**布尔集合：`{ runtime: false, devTracks: false, trace: false, autoPolicy: false }`。

- 既有面板的折叠 / 展开读写它；
- 工厂街区的点亮条件读它；
- 四个只读投影 query 的 `enabled` 读它。

**一条状态、三个消费者**，这是「画布与 DOM 不打架」的工程保证。任何绕过 `expanded` 直接发请求的写法都视为缺陷。

### 3.5 渲染层选型（与既有约束的对照）

| 能力 | 选型 | 为什么受约束 |
| --- | --- | --- |
| 组件 | shadcn/ui 源码 vendored 进 `components/ui/` + Radix 原语 + Lucide 图标 | `checkUig` 只拦服务端导入，第三方前端包允许；源码归仓库避免黑盒升级 |
| 样式 | Tailwind v4（`@tailwindcss/vite`）+ CVA + `tailwind-merge` | 零运行时、`@theme` 产出真 CSS 变量 → 画布可从 `getComputedStyle` 读同一套色 |
| 服务端状态 | TanStack Query v5 | 折叠态零请求靠 `enabled` 表达，最贴合断言 |
| UI 状态 | Zustand | 高频画布选中不适合同步 Context 全树重渲染 |
| 路由 | 约 60 行 query 路由 | 服务端**没有 SPA fallback**，pathname 路由会 404 |
| 命令栏 / 通知 | cmdk / Sonner | 纯 ESM、离线可用；Sonner 承载 `已一键熔断` / `已解除熔断` 这类既有回执文案 |
| 拓扑 | `@xyflow/react` v12 + `@dagrejs/dagre` | 节点是 React 组件，可复用 shadcn 与 token |
| 2.5D | Three.js + `@react-three/fiber` + `@react-three/drei`（正交相机） | 切面房间的质感来自光照；体素小人必须能被 Selective Bloom 捕捉（面罩自发光） |

**明确不引入**：Ant Design / Mantine / Arco（主题主权与体积）、ECharts / Recharts（全站只有迷你趋势、利用率环、门禁条、槽位网格四类微图，手写 SVG 即可）、Spline（在线 runtime，违反离线红线）、`import * as drei`（体积翻倍）。

### 3.6 离线打包与体积预算

| Chunk | 内容 | 预算（gzip） | 加载时机 |
| --- | --- | --- | --- |
| `index` | React + 路由 + 壳层 + shadcn 基础 | ≤ 180KB | 首屏 |
| `ui-vendor` | Radix + Lucide + cmdk + Sonner | ≤ 90KB | 首屏 |
| `data` | TanStack Query + Zustand | ≤ 25KB | 首屏 |
| `engine-3d` | three + r3f + drei（tree-shaken）+ postprocessing | ≤ 675KB | **默认视图也用，但必须 `import()` 动态加载**，首屏先出 HUD 与骨架 |
| `engine-flow` | `@xyflow/react` + dagre | ≤ 60KB | 切到拓扑时 |
| 字体 | Inter + JetBrains Mono 子集（中文走系统字体栈） | ≤ 80KB | 首屏 |

**离线硬要求**（发行校验逐文件 SHA-256，且运行时无网络）：字体自托管子集、图标静态导入、**3D 零外部资产**（地砖用 Canvas2D 生成 `CanvasTexture`；环境光用自建 `Lightformer`，**绝不用 `<Environment preset>`**，那会拉 CDN 的 HDR）。构建后再加一条静态自检：`apps/uig/src` 与 `apps/uig/index.html` 内除 `127.0.0.1` / `localhost` 外不得出现 `http(s)://`。

**帧率预算**：draw call ≤ 80（工位用 `InstancedMesh` 合并）、三角面 ≤ 120k、光源 2 直射 + 1 环境、气泡 DOM ≤ 24、（`high` 档）Bloom 发光体 ≤ 60；`document.hidden` 或页面切走时 `frameloop='demand'` 停帧。

---

## 四、设计系统（Token / 组件 / 状态）

### 4.1 Token 分层

两级：**角色层**（`--surface-*`、`--border-*`、`--ink-*`、`--brand`、`--status-*`）与**主题值层**（暗色为默认，浅色只定义值、v1 不做像素级验收）。组件只引用角色。

**四条硬规则**：

1. `.gate-skipped` 与 `.gate-failed` 的 `color` 必须同为 `--status-danger`（e2e 逐字符比对计算色）。
2. 「状态未知」用**独立**的 `--status-unknown`（灰紫），绝不复用 warn / danger——它是「不知道」，不是「坏了」。
3. 截断用 `--status-warn` + 斜纹底；缺口用 `--status-danger` + 左侧 3px 竖条。
4. 全站数字一律 `tabular-nums`；UI 字重只用 400 / 500 / 600。

### 4.2 组件分层清单

| 层 | 组件 | 备注 |
| --- | --- | --- |
| 壳层 | `AppShell` / `HudLayer` / `SideRail`（64↔220px 可折叠） / `TopBar` / `TelemetryPill` / `CommandPalette`（Cmd+K） / `ToastHost` / `ErrorBoundary` / `ConnectionBadge` | `TelemetryPill` 是 `本机已连接` 文案的宿主（e2e 226 行） |
| 基础 | `button` / `input` / `select` / `checkbox` / `switch` / `dialog` / `sheet` / `popover` / `tooltip` / `dropdown-menu` / `tabs` / `segmented` / `scroll-area` / `data-table` / `badge` / `status-dot` / `chip` / `progress` / `meter` / `sparkline` / `copy-button` / `relative-time` | 全部源码归仓库 |
| 状态 | `Skeleton`（形状与真实内容一致）/ `EmptyState`（图标 + 一句事实 + 一个下一步）/ **`UnknownState`（503 专用）** | `UnknownState` 是全站最重要的组件 |
| 画布 | `OfficeRoom` / `AgentFigure` / `LeaderDesk` / `TaskDesk` / `LinkBundle` / `InfrastructureBlock` / `StatusBubble` / `TopologyCanvas` / `FactoryCanvas` | 见 §4.4 |
| 业务 | 十个页面 + 派单 Sheet + Trace 钻取 + 自动放行 + 运行时 + 并行开发 | 冻结钩子宿主 |

### 4.3 `UnknownState` 的七条规则（全部由 e2e 强制）

| 规则 | 依据 |
| --- | --- |
| 标题精确为 `状态未知（读取失败）` | `innerText().trim()` 精确比对 |
| 必须**清空**旧快照（行数归 0） | `worker-row` / `dev-track-row` / `integration-row` 的 `count()` 断言 |
| 必须**禁用**该区块全部写操作 | 排水 / 回收 / 启停预览 / 创建轨道 / 触发集成 |
| `/integrations` 读失败时 `integration-trigger` **不渲染** | 比禁用更严格：`count()` 必须为 0 |
| 必须显示服务端 `message` 原文 | 注入的 `测试注入：…` 必须可见 |
| 必须显示「已清空旧快照」这一事实 | 防止操作员误以为是空数据 |
| 区块之间**互不连坐** | 一块 503 不影响另一块的读取与写按钮 |

### 4.4 画布组件的实现口径

| 组件 | 关键参数 |
| --- | --- |
| `OfficeRoom` | 墙高 1.4u（隔断）/ 2.2u（承重）；墙厚 0.18u；**隐藏 +z 与 +x 两面**（固定，不依赖 `clippingPlanes`）；踢脚 0.05u 自发光条（唯一边界光源，`emissiveIntensity ≥ 2.0` 才能被 Bloom 捕捉）；地板用 Canvas2D 生成的深空网格贴图，**网格线不做 emissive** |
| `AgentFigure` | 程序化体素小人：头（近球体 0.34u，略扁）+ **发光面罩（占头部正面 62% 的弧片，emissive 科室色）** + 胶囊身体 + 4 个胶囊四肢 + 天线小球（心跳闪烁）+ 胸前工牌。头身比 **1 : 2.4**，全高 0.62u. 关节只有 4 个，动作由 `mood` 驱动 |
| `LeaderDesk` | 金冠（`RoundedBox` 三层叠成）+ 指挥桌 + 环绕的金色细线束；只在 `workflow === 'agent.lead-orchestrate.v1'` 时挂载 |
| `TaskDesk` | 桌面 1.4×1.0u、矮挡板 0.6u、悬浮全息屏（0.5×0.32u，倾斜 72°）；进度用桌面边缘的发光条长度表达；状态灯用桌角小球 |
| `LinkBundle` | 三类**立体线束**（3 根细管并束 + 端点小环），而非单线：`idle` 暗青虚线 / `active` 亮青 + 内部光点沿路径流动 / `blocked` 红断线 / `truncated` 琥珀点线；同房间内走低位（0.25u），跨街区走高架（2.2u） |
| `InfrastructureBlock` | 六个街区各一个组件：`CallHall`（翻牌 + 水位柱）/ `WorkerBay`（自适应槽位阵列）/ `PluginWorkshop`（机柜）/ `OptimizerBoard`（四轨牌）/ `PreviewBooth`（玻璃舱 + 端口门牌）/ `GateCorridor`（六道激光门）/ `ReleaseDock`（双通道集装箱） |
| `StatusBubble` | 用 `<Html>` 渲染真实 DOM（玻璃 + 发光描边 + 扫描线），而不是 3D 文字；**只有可见且有状态的气泡才渲染**，上限 24 |

**动作映射（唯一口径，禁止随机游走）**：

| 真实数据 | 小人动作 | 气泡 |
| --- | --- | --- |
| 该成员当前版本有 `running` 步骤 | `type`（在全息屏上敲） | 执行中（转轮 + 进度环） |
| `task.status === 'review'` 或收件箱里该任务有 `pending` 审批 | 走向安检门并停住 | 待验收（琥珀 `!`） |
| 该版本全部步骤 `done` | 抱发光数据块走向发布前台 | 门禁通过（绿勾） |
| 上游 `failed` | 站在断线端点 | 阻塞（红 `OctagonX`） |
| 所属街区 503 | `stuck`（悬浮降低、面罩转灰紫、天线红慢闪） | **状态未知（灰紫 `?`，唯一不发光的气泡）** |
| 其它（无在途工作） | `idle`（原地呼吸，频率很低） | 无 |

### 4.5 质量探针与降级矩阵

```
质量 = 显式 VITE_AAP_FACTORY_QUALITY（off / low / high）
      → 否则 prefers-reduced-motion ? low
      → 否则 WebGL2/WebGL 上下文取不到 ? off
      → 否则 deviceMemory < 4 ? low
      → 否则 high
```

| 质量 | 内容 |
| --- | --- |
| `high` | 完整场景：办公室 + 线束 + 小人跑动 + ContactShadows + Selective Bloom + Vignette + 轨道粒子流 + 气泡 |
| `low` | 静态房间 + 静态小人（不移动）+ **无后处理** + 无粒子流 + 气泡 ≤ 12 |
| `off` | **不渲染 canvas**，画布层换成 React Flow 拓扑图，并常驻一行提示「本机图形能力不足，已切换到精准拓扑图」 |

**`off` 是优雅退化而不是报错**：信息完整性不受影响，因为拓扑与工厂消费完全相同的 query。WebGL 上下文丢失（`context lost`）必须被捕获并降级，**不允许抛到 window**（e2e 的 `pageErrors` 零容忍）。

### 4.6 与拓扑视图的无缝切换

同一份 query、同一份 Zustand 状态（`selectedTaskId` / `inspectorTarget` / `expanded`）。切换时当前视图 120ms 淡出；首次进入工厂用与拓扑同布局的骨架（不是 spinner）等待 `engine-3d` 加载；加载完成 280ms 淡入；拓扑里选中的 Worker 切到工厂后对应工位高亮并聚焦相机。

## 五、五波次实施拆解（Phase 0 → Phase 4）

沿用 M1–M5 的**文件互斥**原则：白名单之外一律不改；跨白名单需求在该波次内提出、由收口波次统一处理。**每个 Phase 都必须让 `browser-test` 全绿**，这是唯一的纵向验收线。

### Phase 0：后端两处只读遥测投影（最小平台改动）

**目标**：把画布与抽屉里两处「不可得」变成真实读数。这是**唯一**触碰 `src/` 与 `packages/sdk/` 的波次，必须单独成单、单独审查，绝不与前端改动混在一个提交里。

| 任务 | 内容 | 落点 |
| --- | --- | --- |
| 0.1 连接池投影 | `Observability` 新增 `databasePool`：`{ mode, max, total, idle, waiting }`。`total` / `idle` / `waiting` 直接读本进程 `pg.Pool` 的 `totalCount` / `idleCount` / `waitingCount`（`@types/pg` 已声明这三个只读属性），`max` 读 `pool.options.max`；**`mode` 与 `max` 由装配侧显式传入**，不在 `observability.ts` 里猜——`CreateApiOptions` 新增可选 `poolMeta: { mode: PoolMode; max: number }`，由 `main.ts` 用它已经算好的 `poolMode` / `poolMax` 注入（`readObservability(pool, poolMeta)`；缺省时 `databasePool` 为 `null`，不编造）。**只报本进程**，不汇总 worker / rsi / 预览（它们各有独立池，跨进程汇总在这个进程里不可得）。 | `src/server/observability.ts`、`src/server/http.ts`、`src/server/main.ts`、`packages/sdk/src/types.ts` |
| 0.2 UIG 通道投影 | `GET /api/v1/version` 的响应新增 `uig`（保留 `release` 原字段）：`{ bundleSha256, sourceSha, activatedAt, previousBundleSha256 } \| null`。数据由**启动器**在拉起 api 时注入（与 `AAP_RELEASE_SHA` 同构，`http.ts` 直接读 `process.env`，不改 `main.ts`）；未注入或格式非法时为 `null`，**绝不编造**。 | `scripts/windows.pyw`（TCB，人工单）、`src/server/http.ts`、`packages/sdk/src/types.ts` |
| 0.3 SDK 类型与方法 | `Observability` 与 `ReleaseInfo` 同步新字段；不新增方法（复用 `getObservability` / `getRelease`）。 | `packages/sdk/src/index.ts` 无改动，`packages/sdk/src/types.ts` 改 |
| 0.4 回归 | `tests/observability.test.ts` 扩展：`databasePool.mode === 'api'`、`max` 为正、`total ≤ max`；`uig` 在未注入时为 `null`、注入时逐字段相等。**注意 `/version` 现有精确断言 `deepEqual(..., { release: 'a'.repeat(40) })` 必须同工单改成含 `uig: null` 的新形状**——这是本次唯一需要改既有断言的处所，属于「接口变更必须同步下游」的显式登记。 | `tests/observability.test.ts` |

**为什么 Phase 0 必须最先做**：Phase 1 的抽屉与 Phase 4 的发布前台都要显示这两项；先有真实投影，后面才不会出现「先画 UI 再补数据」导致的返工或假数据。

**Phase 0 的独立验收**：

```text
node --env-file=.env --test --test-isolation=none tests/observability.test.ts   # 0 skipped
node scripts/check-docs.mjs && node scripts/check-harness.mjs                  # 全绿
```

### Phase 1：设计系统与全屏悬浮 HUD 底座（零 e2e 改动）

**目标**：全站换皮 + 建立「画布背景层 + HUD 层」的骨架，功能与 e2e 契约 100% 不变。

| 任务 | 内容 |
| --- | --- |
| 1.1 依赖与构建 | `apps/uig/package.json` 增加 §3.5 依赖（只用 `pnpm add` 解析实际版本，不手抄）；`vite.config.ts` 接入 `@tailwindcss/vite` 与 `manualChunks`（`engine-3d` / `engine-flow` / `ui-vendor`）；`index.html` 改 `color-scheme: dark light` |
| 1.2 Token 与字体 | `styles/tokens.css`（`@theme` + 暗色默认）、字体自托管子集、`styles/components.css`（**e2e 冻结钩子**，含 `.gate-skipped` / `.gate-failed` 同色） |
| 1.3 shadcn 基础层 | vendored `components/ui/*`（§4.2 基础层全部） |
| 1.4 全局壳层 | `AppShell` / `HudLayer` / `SideRail` / `TopBar` / `TelemetryPill` / `CommandPalette` / `ToastHost` / `ErrorBoundary` / `ConnectionBadge` |
| 1.5 状态组件 | `Skeleton` / `EmptyState` / `UnknownState` |
| 1.6 路由 | `app/routes.ts`：query 路由，**保留 `?task=<id>` 语义**（派单后 URL 必须带 `task`） |
| 1.7 数据层 | `lib/api.ts` + `lib/queries.ts` + `QueryClient` 默认值；把现有三套轮询等价迁移（900 / 900 / 7000ms），四个面板 query `enabled: false` |
| 1.8 旧组件换皮 | `decision-inbox` / `trace-drilldown` / `auto-policy-panel` / `platform-runtime-panel` / `dev-tracks-panel` 五个**保留全部 `data-testid` 与文案**，内部视觉全换；`style.css` / `improvements.css` 的语义钩子搬进 `components.css` 后删除旧文件 |
| 1.9 画布骨架 | `BackgroundLayer` + 探针 + `off` 档的拓扑占位；`high` / `low` 先只渲染静态街区（无小人、无线束流动） |

**Phase 1 独立验收**：

- `browser-test` 全绿且 **`tests/browser.e2e.ts` 零改动**；
- 折叠态五条路径请求数为 0；
- `pageErrors` 为空、`>=400` 响应只有既有六类白名单；
- 首屏（不含 `engine-3d`）≤ 400KB gz；
- `check` / `build` / `docs-check` / `harness-check` 全绿。

### Phase 2：四大核心入口与全站菜单业务页重构

| 任务 | 内容 |
| --- | --- |
| 2.1 任务页 | 列表（虚拟化）+ 详情（步骤时间线 / 交付预览 / 改计划 / 事件流）+ 树状视图；`<main>` 内必须保留状态文本（`已退回` / `已交付`）与唯一 `<video>` |
| 2.2 派单 | schema 驱动表单（读 `listWorkflows()` 的 `inputSchema`）+ 幂等键（payload 不变复用同一 key）+ 预检 |
| 2.3 收件箱 | 审批卡 / 终验卡 / 批量 / 视频预览；`#decision-inbox`、`.inbox-card`、`.inbox-review-card`（整卡可点）保留 |
| 2.4 工位页 | 槽位网格（**行数按真实 `Σ maxConcurrency` 自适应**）+ Worker 详情 + 排水确认 + 回收回执 |
| 2.5 插件 / 优化器 / 自动放行 | 目录卡片、四轨泳道（固定 `general` / `repo-aap` / `uig` / `business`）、策略表 + 熔断 |
| 2.6 并行开发与发版 | 轨道看板 + 预览舱 + 六门禁条 + 批次时间线 + 双通道发布视图（含 Phase 0 的 `uig` 通道） |
| 2.7 自迭代页 | `rsi.html` 内容并入 React；**保留 `/rsi.html` 静态页与原链接**（`main.tsx` 现有一处 `href="/rsi.html"`，不许断） |
| 2.8 `修改计划` 的交互模型 | 若改为 Button + 内联展开区，必须保持「点击后表单立即可填」语义（e2e 在 click 与 fill 之间**没有任何等待**） |

**Phase 2 独立验收**：四个入口（派单 / 查看 / 预览 / 验收）全部可用；`browser-test` 零改动全绿；`gate-skipped` 与 `gate-failed` 计算色仍相等。

### Phase 3：`@xyflow/react` v12 精准拓扑图

| 任务 | 内容 |
| --- | --- |
| 3.1 画布骨架 | `@xyflow/react` + dagre 布局 + 背景 / 控件 / Minimap |
| 3.2 平台拓扑节点 | `DispatchHubNode` / `PgQueueNode`（含 Phase 0 的池读数 + 口径说明）/ `WorkerClusterNode`（自适应槽位）/ `PreviewSandboxNode`（`http://127.0.0.1:<port>/`）/ `IntegrationGateNode`（六门禁 + 「绝不自动上线」常驻文案） |
| 3.3 单任务 DAG 展开 | 以办公室为起点展开 `Leader → 大组 → 小组`；节点数据来自 `getTaskTree`；**展开上限 150 节点，超出显式显示「已展开 150 / 共 N」**，绝不静默截断 |
| 3.4 边与脉冲 | 四类边（`idle` / `active` / `blocked` / `truncated`）+ 流量动画 + `prefers-reduced-motion` 降级；同时动画边 ≤ 40 |
| 3.5 Trace 图视图 | 复用同一批节点，只读模式；`truncated` 与 `gaps` 常驻呈现 |

**Phase 3 独立验收**：拓扑页可用；**不新增折叠态请求**；节点内按钮不误触拖拽（`nodrag`）；`off` 档的工厂降级落到本页时信息一致。

### Phase 4：Three.js / R3F「切面大厅 × 体素积木 × 线组合」全屏拟人办公工厂 + 独立 UIG 发版

| 任务 | 内容 |
| --- | --- |
| 4.1 场景骨架 | 正交相机（等轴测 35.26°，方位固定 `[24,20,24]`，`polarAngle` 夹在 29°–41°，**禁止自由旋转**）+ 冷主光 / 青蓝轮廓光 / 半球补光 + `ContactShadows` + 深空网格地砖（Canvas2D 生成） |
| 4.2 街区与房间 | `OfficeRoom`（矮墙 + 发光踢脚 + 两面剔除）+ 六个基础设施街区；布局按 `scene-model.ts` 的纯函数结果落位 |
| 4.3 体素小人 | `AgentFigure` 程序化几何（头 0.34u、面罩 62%、头身比 1:2.4、4 关节）+ 8 种动作（`idle` / `walk` / `type` / `carry` / `queue` / `scan` / `celebrate` / `stuck`）+ 4 主 3 辅气泡 |
| 4.4 Leader 与桌阵 | 金冠 Leader + 指挥桌 + 大组 / 小组桌阵 + 桌面进度条 / 状态灯 / 体素交付物 |
| 4.5 线束 | `LinkBundle` 四类立体线束 + 光点流动 + 跨街区高架 |
| 4.6 拾取与交互 | 房间 / 桌子 / 小人 / 街区点击 → `inspectorTarget` + 相机 `lerp` 聚焦（280ms，`reduced-motion` 瞬切）；hover 描边提亮；`raycast` 只对地板 / `InstancedMesh` / 小人开启 |
| 4.7 后处理 | Selective Bloom（`luminanceThreshold ≥ 0.7`、`multisampling 0`、`mipmapBlur`）+ 轻 Vignette，**仅 `high` 档**；帧率不达标自动降 `low` |
| 4.8 性能收敛 | draw call ≤ 80、Bloom 发光体 ≤ 60、气泡 ≤ 24、`frameloop='demand'` 停帧；实测而非估算 |
| 4.9 独立 UIG 发版 | `uig-pack` → `uig-verify` → `uig-activate`；断网启动；`uig-rollback` 演练 |

**Phase 4 独立验收**：

- `VITE_AAP_FACTORY_QUALITY=off` 与 `high` 两种模式都 `pageErrors` 为空；
- 工厂视图**零新增 HTTP 请求**（与 Phase 1 的请求计数口径一致）；
- draw call / 帧率达标（在目标机器上实测并记录数字）；
- `uig-verify` 通过，断网启动正常，回滚演练成功；
- 若新增 e2e 断言（建议：切工厂后 canvas 存在且 `pageErrors` 为空、`off` 档渲染拓扑且有提示文案、切视图后请求数不增、主题切换后门禁配色仍相等、`Cmd+K` 焦点归还），**只增不弱化**。

### 5.1 阶段依赖与风险

```
Phase 0 ──▶ Phase 1 ──▶ Phase 2 ──▶ Phase 3 ──▶ Phase 4
   │            │            │            │            │
   └ 两处投影    └ 换皮 + 骨架 └ 业务页      └ 拓扑        └ 2.5D + 发版
     改既有断言   零 e2e 改     零 e2e 改     零 e2e 改     新增断言
```

| 风险 | 缓解 |
| --- | --- |
| 默认工厂视图与 e2e 抢资源 | 画布层零请求、不进断言路径、探针优先降级、`frameloop` 停帧；Phase 1 首个验收即证明 |
| TanStack Query 迁移引入轮询回归 | 用 e2e 的折叠态零请求断言守住；每个 query 的 `enabled` 显式声明 |
| 3D 拖累首屏与发行包体积 | `manualChunks` + 动态 `import()`；首屏预算 400KB 硬线；`engine-3d` 永不进首屏 |
| 美术方向来回改 | Phase 4 开工前先做**一张静态成品截图评审**，通过后再做交互 |
| 抽屉复制了冻结钩子导致计数断言失败 | §2.5 已定死：抽屉不复用任何冻结 `data-testid`，只用全新 `data-persona-*` |
| 上一版 UIG 回滚 | 独立通道指针与主发行分离；`uig-rollback` 已在 M2/M4/M5 验证 |

### 5.2 文件互斥工单表（每行一个可独立验收、可独立并行的工单）

| 工单 | 阶段 | 允许新建 / 改动的白名单 | 禁止项 | 独立验收 |
| --- | --- | --- | --- | --- |
| `m6-p0-observability` | 0 | `src/server/observability.ts`、`src/server/http.ts`、`src/server/main.ts`、`packages/sdk/src/types.ts`、`tests/observability.test.ts` | 不改 `src/postgres/`、不改迁移、不改 `scripts/`、不改 `apps/uig/` | `tests/observability.test.ts` 0 skipped；`docs-check` / `harness-check` 全绿；`/observability` 多出 `databasePool` 且 `mode` 正确 |
| `m6-p0-uig-channel` | 0（**人工单**） | `scripts/windows.pyw`（TCB）、`src/server/http.ts`、`packages/sdk/src/types.ts`、`tests/observability.test.ts` | 不改发行指针文件、不改 `aap-release.mjs` 的 UIG 校验逻辑 | 未注入时 `uig` 为 `null`；注入时逐字段相等；`GET /version` 仍返回 `release` 原值 |
| `m6-p1-shell` | 1 | `apps/uig/package.json`、`apps/uig/vite.config.ts`、`apps/uig/index.html`、`apps/uig/src/app/**`（新建）、`apps/uig/src/styles/tokens.css`、`apps/uig/src/styles/components.css`、`apps/uig/src/lib/**`、`apps/uig/src/stores/**`、`apps/uig/src/main.tsx` | 不改任何 `data-testid` / 文案 / `.gate-*` 语义；不新增任何 HTTP 调用；不引入外链 | `browser-test` **零改动**全绿；折叠态零请求；首屏 ≤ 400KB gz |
| `m6-p1-ui` | 1 | `apps/uig/src/components/ui/**`（新建，vendored shadcn）、`apps/uig/src/components/state/**` | 不得 import 任何业务模块；不得直接取数据 | `pnpm check` 通过；`checkUig` 零违规 |
| `m6-p1-reskin` | 1 | `apps/uig/src/decision-inbox.tsx`、`trace-drilldown.tsx`、`auto-policy-panel.tsx`、`platform-runtime-panel.tsx`、`dev-tracks-panel.tsx`、`style.css`、`improvements.css` | **不得改任何定位器、属性、文案、类名**；不得改请求时机 | 五个面板逐条与服务端投影一致；未知态七条规则全过 |
| `m6-p1-canvas` | 1 | `apps/uig/src/components/canvas/factory-probe.ts`、`apps/uig/src/app/background-layer.tsx`（新建） | 不得在画布层发请求；不得让 WebGL 异常冒泡到 `window` | `off` 档渲染拓扑占位；`pageErrors` 为空；三档质量切换不崩 |
| `m6-p2-pages` | 2 | `apps/uig/src/pages/**`（新建）、`apps/uig/src/features/**`（新建） | 不得复制冻结钩子到新组件；不得新增服务端权限 | 四个入口可用；`browser-test` 零改动全绿 |
| `m6-p2-rsi-page` | 2 | `apps/uig/src/pages/improvements/**`、`apps/uig/public/rsi.html`（只可增强，不可删） | **不得删除 `/rsi.html` 与原链接** | 原链接仍可打开；新页面数据与静态页一致 |
| `m6-p3-topology` | 3 | `apps/uig/src/components/canvas/topology-flow/**`、`apps/uig/src/features/factory/scene-model.ts`（只读复用） | 不得新增折叠态请求；节点内交互必须 `nodrag` | 拓扑页可用；请求数与 Phase 1 一致；150 节点上限显式标注 |
| `m6-p4-factory` | 4 | `apps/uig/src/components/canvas/factory-r3f/**`、`apps/uig/src/features/factory/office.ts`、`links.ts`、`infrastructure.ts` | 不得用外部 HDR / 贴图 / 字体；不得 `import * as drei`；不得关掉降级路径 | `off` 与 `high` 都 `pageErrors` 空；draw call ≤ 80；断网可启动 |
| `m6-p4-release` | 4（**人工单**） | `.local/releases/`（运行时产物，不入库）、发行命令 | 不得改 `aap-release.mjs` 的校验逻辑；**不得自动激活** | `uig-verify` 通过；`uig-activate` 后 `GET /` 与包逐字节一致；`uig-rollback` 演练成功 |
| `m6-docs` | 收口 | `docs/m6-uig-plan.md`、`docs/README.md`、`docs/roadmap.md`、`docs/evidence/` 新回执 | 不改其它文档的既有结论 | `docs-check` / `harness-check` 全绿；三处入口一致 |

**并行说明**：Phase 1 的 `p1-shell` / `p1-ui` / `p1-reskin` / `p1-canvas` 四路文件完全不重叠（壳层 / 组件库 / 既有面板 / 画布），可并行；但 `p1-reskin` 依赖 `p1-ui` 与 `p1-shell` 的基础件，实际执行顺序是先 shell + ui、再 reskin + canvas 收口。`main.tsx` 只由 `p1-shell` 拥有，其它三路只调用。

## 六、e2e 冻结契约（重构的唯一硬标准）

本节把 `tests/browser.e2e.ts`（1014 行）里**任何重构都不得破坏**的事实集中列出，作为每个 Phase 的验收清单。行号对应当前基线（`1a984da`）。

### 6.1 三层冻结策略

| 层 | 内容 | Phase 1–3 | Phase 4 |
| --- | --- | --- | --- |
| **契约层（永不改）** | `data-testid`、`data-*` 属性、`aria-label`、`role`、可见文案、`.gate-*` / `.inbox-*` / `.trace-*` / `.runtime-*` 语义类名 | 冻结 | 冻结 |
| **结构层（谨慎改）** | DOM 层级、`<details>` 是否换成 Button、卡片是 div 还是 button | 尽量不动 | 可按需改，**必须同工单改 e2e 并写明更强的新断言** |
| **视觉层（随便改）** | 颜色、字号、间距、圆角、阴影、动画、布局排列 | 完全自由 | 完全自由 |

### 6.2 计算样式级冻结（最容易翻车的一条）

| 断言 | 行号 | 含义 |
| --- | --- | --- |
| `.gate-skipped` 元素在种子批次行里**恰好 1 个** | 763 | 缺省态与「跳过」必须能区分 |
| `.gate-skipped strong` 与 `.gate-failed strong` 的 `getComputedStyle().color` **逐字符相等** | 764–768 | 跳过不得灰掉；两者共用 `--status-danger`，且 skipped 元素内部必须是 `<strong>` |

> Tailwind 化时把 `.gate-skipped` / `.gate-failed` 作为**语义样式钩子**保留在 `@layer components`（即 `styles/components.css`），并让二者引用同一个 `--status-danger`。任何「顺手改成 `text-muted`」都会被这条断言当场拦下。

### 6.3 定位器冻结清单（按类别）

| 类别 | 冻结值 | 代表行号 |
| --- | --- | --- |
| 连接状态 | 文本 `本机已连接` | 226 |
| 派单表单 | `getByLabel('任务名称', {exact:true})`、`getByLabel('目标时长（秒）', {exact:true})`、`getByRole('button', {name:'派发短片任务'})` | 227–229 |
| 任务标题 / 技术验收 | heading `桌面闭环验收`（exact）、heading `技术验收` | 230、254 |
| 首屏视频 | `page.locator('video')` 必须唯一（Playwright strict mode 会因多元素直接抛错），且 `readyState ≥ 2`、可播放、`currentTime > 0.15`、`duration ≈ 27.767`、`1080×1920` | 275–289 |
| 主区状态 | `getByRole('main')` 内精确文本 `已退回` / `已交付` | 293、324、390 |
| 改计划 | `getByText('修改计划', {exact:true})` → **点击后表单立即可填**（中间无任何等待）；`getByLabel('新的目标时长（秒）')`；`getByRole('button',{name:'重新派发'})` | 294–296 |
| 计划标签 | 文本含 **`计划 v2 · 目标 21 秒`**（全角中点与空格） | 297 |
| 验收按钮 | `通过并交付`、`退回`（exact） | 292、298、323 |
| 收件箱 | `#decision-inbox`、`.inbox-card`（含标题文本）、内部按钮 `批准`、`.inbox-review-card`（**整卡可点**）、回执 `已批准「${title}」` | 365–390 |
| Trace | `[data-testid=trace-drilldown]`、按钮 `展开 Trace 钻取`、`trace-node`（`data-task-id`，**顺序须与服务端 `nodes` 一致**）、`trace-summary`、`trace-routing`（匹配 `/路由\s+\w+/`）、`.trace-delivery .trace-sha`、`trace-gaps-empty`、`trace-truncated`（count 0）、`trace-gaps`（count 0） | 412–433 |
| 自动放行 | `auto-policy-panel`、`policy-row`、`auto-policy-redline`（六条红线短语）、`freeze-state-detail`（innerText 精确等于 `未冻结` / `已冻结` / `状态未知（读取失败）`）、`一键熔断` / `解除熔断` / `重新读取`、`freeze-button` / `unfreeze-button`、toast `/已一键熔断/` `/已解除熔断/` | 438–506 |
| 运行时 | `platform-runtime-panel`、`worker-row`（`data-worker-id` / `data-status` / `data-alive`）、`workers-summary [data-metric=total\|alive]`、`worker-drain`、`worker-reap`、`plugin-row`（`data-plugin-id` / `data-workflow` / `data-kind`）、`.runtime-sha` 的 `title`、`plugin-external-notice`、`optimizer-track`（`data-track`，**固定 4 条且顺序 `general,repo-aap,uig,business`**）、`optimizer-digest`（64 位 hex）、`optimizer-reason`、`optimizer-selected`、`optimizer-redline`、`workers-state` / `plugins-state` / `optimizer-state` | 514–646 |
| 并行开发 | `dev-tracks-panel`、`dev-stable-release`（`data-sha`）、`dev-isolation-notice`（五个短语）、`dev-tracks-state`、`dev-track-row`（`data-track-key` / `-status` / `-head-sha` / `-review-ready` / `-review-p0` / `-preview-status`）、`dev-tracks-summary [data-metric=total]`、`dev-preview-link`（`href` 必须恰为 `http://127.0.0.1:<port>/`，带尾斜杠）、`dev-preview-toggle`、`integration-state`、`integration-row`（`data-batch-key` / `-status` / `-attempt` / `-candidate-sha`）、`integration-gate`（`data-gate` 固定六项；`data-state` 四态）、`integration-redline`、`integration-track-select`、`integration-trigger`、`dev-track-create-submit` | 655–849 |

### 6.4 行为级冻结

| 断言 | 行号 | 含义 |
| --- | --- | --- |
| 折叠态零请求 | 516–517、659–661 | 面板挂载后**不得**请求 `/workers`、`/plugins`、`/rsi/optimizer/tracks`、`/dev-tracks`、`/integrations`；展开才读 |
| 展开后不加轮询 | 512、652 的注释 + 全文无轮询断言 | 展开后是「读一次 + 手动重读」，**不得**改成定时刷新（否则请求计数与 `重新读取` 语义都失真） |
| 未知态清空快照 | 631–632、802–803、840 | 503 后对应 `*-row` 的 `count()` 必须为 0 |
| 未知态禁用写 | 492–495、633–634、804–811、845 | 全部变更按钮 `disabled` |
| 未知态入口不存在 | 843–844 | `/integrations` 读失败时 `integration-trigger` **count 为 0** |
| 区块独立 | 636–637、813 | 一块失败不连坐其它块 |
| 请求白名单按 URL 全等匹配 | 869–891 | 端口与路径写死；新增 query 参数或尾斜杠变化会让白名单失效 |
| 页面零错误 | 852、902、914–917 | `pageErrors` 为空；`>=400` 响应只允许六类；`console.error` 只允许对应白名单 |
| 幂等 | 239–242 | 同 key 重派返回同一 `id` |
| 视频 Range | 272–274 | `206` 且 `byteLength === 128` |
| Origin 校验 | 302–306 | 跨源 `POST /decision` 返回 403 |
| 产物篡改 | 311–321 | 篡改后验收 409，状态回 `review` |
| 输出秒数精确值 | 269、300 | `27.767` / `20.767`（精确 `assert.equal`） |
| 排序敏感 | 418–420、585–596、748–759 | Trace 节点顺序、四轨顺序、六门禁顺序 |

### 6.5 冲突决策流程

```
该钩子能否原样保留？
├── 能（绝大多数：data-testid 挂到等价元素）
│     → 保留，e2e 不改
└── 不能（例如 <details> 换成 Dialog）
      ├── 是否有 DOM 等价物能保留？（summary → button，同文案）
      │     → 保留文案 + 补 role，尽量不改 e2e
      └── 确实要改交互模型
            → 同一提交内改 browser.e2e.ts
            → 提交说明写明：改哪一行、为什么、新断言是否更强
            → 绝不允许弱化断言（精确等于 → 包含），绝不允许 waitForTimeout
```

### 6.6 提前登记的候选冲突点

| 现状 | 目标 | 处理 |
| --- | --- | --- |
| `<details><summary>修改计划</summary>` | Button + 内联展开区 或 Sheet | 若用 Sheet，仍要保证「点击即可填」；优先内联展开，**不改 e2e** |
| 面板「展开 xxx」→ 条件渲染 | 折叠态渲染外壳（内容空） | 安全：query `enabled: false` 时请求数仍为 0 |
| `.inbox-review-card` 整卡可点 | 改为卡内按钮 | **保留整卡可点**（加 `role="button"` 与键盘支持） |
| 状态徽标在 `<main>` 内 | 徽标可能移出 | 必须保证 `<main>` 内仍有一处 `已退回` / `已交付` 文本 |
| 全站仅任务详情一个 `<video>` | 抽屉 / 预览也可能放视频 | **全站只允许一个 `<video>`**；其它预览用链接新标签打开 |
| `off` 档工厂 | 降级为拓扑 | 拓扑与工厂共用 query，信息不丢；提示文案新增，不改既有断言 |

## 七、验收门禁（Definition of Done）

1. **默认全屏工厂与 e2e 共存**：默认视图是 2.5D 办公工厂，`browser-test` 在**不改 `tests/browser.e2e.ts`** 的前提下全绿（Phase 1–3），`pageErrors` 与 `console.error` 为空，`>=400` 响应只有既有的六类白名单。
2. **画布零新增请求**：折叠态下工厂不请求 `/workers`、`/plugins`、`/rsi/optimizer/tracks`、`/dev-tracks`、`/integrations`；展开面板时工厂与 DOM 面板**共用同一次读取**（总请求数不因画布而增加）。
3. **拟人投影三方一致**：画布上的每间办公室 / 每个小人 / 每张桌 / 每条线束都能追溯到 SDK 真实字段（清单见 §2.2），且 DOM 抽屉里显示的档案与对应面板逐字段一致；不存在任何「画出来但没有数据来源」的对象。
4. **状态未知诚实表达**：任一街区 503 时整体熄灯 + 告示牌 + 角色 `stuck` + 抽屉禁用写操作；`UnknownState` 的七条规则全部满足。
5. **两类不可得如实标注**：连接池只报「api 进程池」，其余进程的池标「不可得」；Trace `truncated` / `gaps` 在画布与抽屉里都显式呈现。
6. **离线与不可变发行**：`apps/uig/src` 与 `index.html` 无外链；`dist/uig/index.html` 存在；`uig-pack` → `uig-verify` → `uig-activate` 往返通过；断网启动正常；`uig-rollback` 演练成功。
7. **依赖红线不破**：`checkUig` 零违规（不导入 `src/`、不导入 `pg` / `fastify`）；`packages/core` 仍零第三方依赖；无迁移新增（M6 不改数据库结构）。
8. **体积与帧率达标**：首屏（不含 `engine-3d`）≤ 400KB gz；`engine-3d` 只在进入工厂时加载；draw call ≤ 80；目标机器上实测帧率达标并记录数字（不是估算）。
9. **可访问性与键盘**：Cmd+K 开合后焦点归还；画布上每个可点对象在 DOM 里有等价入口；`prefers-reduced-motion` 下所有动效降级为瞬时或静态。
10. **文档与登记同步**：`docs-check` / `harness-check` 全绿；本文件、[知识库入口](README.md)、[路线与差距](roadmap.md) 三处入口一致；每个 Phase 的门禁数字写入 `docs/evidence/` 新回执。

**常用命令（Node 26 置于 PATH 最前）**：

```text
node scripts/check-docs.mjs                       # 文档入口与库内链接
node scripts/check-harness.mjs                    # 依赖红线 + 迁移登记 + Skills
pnpm check                                        # tsc -p tsconfig.json（含 apps/）
pnpm build                                        # core/sdk + 服务 + 独立 UIG 构建
pythonw.exe scripts/windows.pyw browser-test      # 需 AAP_TEST_DATABASE_URL / AAP_CHROME / AAP_RSI_PYTHONW
node scripts/aap-release.mjs uig-pack / uig-verify / uig-status
```

## 八、风险与未决项（如实记录）

| 项 | 现状 / 风险 | 处理 |
| --- | --- | --- |
| 默认工厂视图与设计稿建议相反 | 设计稿建议「工厂非默认页」，用户拍板默认全屏 | 本设计改用「画布不进断言路径」承压（§3.1），并在 Phase 1 首个验收即证伪；若实测 e2e 受画布拖累，回退方案是 `VITE_AAP_FACTORY_QUALITY=off` + 拓扑占位，仍满足「全屏双视图」的意图 |
| headless Chromium 的 WebGL 走软件渲染 | 帧率可能只有个位数；`pageErrors` 对 `context lost` 零容忍 | 探针把 `prefers-reduced-motion` / 低内存 / 无 WebGL 全部导向 `low` / `off`；上下文丢失必须捕获并降级 |
| `engine-3d` 体积 ~600KB gz | 默认视图也要它，与「首屏 400KB」冲突 | 首屏先出 HUD + 骨架，`engine-3d` 用 `import()` 动态加载；首屏预算的度量口径是「骨架可交互时」而非「3D 就绪时」，必须在回执里写清 |
| 连接池只能报本进程 | worker / rsi / 预览各有独立池，api 进程读不到 | UI 明确标注「api 进程池」；不汇总、不推测（§2.7） |
| `GET /api/v1/version` 形状变更 | 现有断言 `deepEqual(..., { release })` 会失败 | Phase 0 同工单改 `tests/observability.test.ts`，并在提交说明写明「字段只增不减，`release` 语义不变」 |
| UIG 通道投影需要启动器注入 | `scripts/windows.pyw` 在 TCB 内，属人工工单 | 列为 Phase 0 的人工单；未注入时接口返回 `uig: null`，界面显示「本通道不可得」，**不阻断其余功能** |
| 12 间办公室的渲染上限 | 任务多于一屏时信息被折叠 | 显式「更多 N 间」入口，绝不静默丢弃；上限数字写进 UI |
| 大组 / 小组的排布语义 | AAP 只有委派树与 `needs`，没有「小组」实体 | §2.3 已定死：大组 = 第一层委派，小组 = 第二层；UI 只做稳定重排，不改调度 |
| 体素小人的辨识度 | 程序化几何容易所有小人长得一样 | 工牌必带 `taskId` 短码 + 版本；Leader 金冠唯一；状态灯与气泡是主要区分手段 |
| 美术返工 | 画风主观，容易来回改 | Phase 4 前先出静态成品截图评审；token 化配色让「换皮肤」不改代码 |
| RSI `uig` 作用域只含 `apps/uig/src/` | `package.json`、`vite.config.ts`、`index.html` 不在自迭代白名单 | 新增依赖与构建配置一律走**人工工单**；这与设计稿结论一致，必须写进工单表 |
| `rsi.html` 静态页 | 随 `public/` 进包并计入发行摘要；`main.tsx` 有 `href="/rsi.html"` | Phase 2 并入 React 后**保留**该静态页与原链接，删页会让链接 404 |

## 九、决策清单（回填用）

| # | 决策 | 状态 | 备注 |
| --- | --- | --- | --- |
| D1 | 视觉主方向 | ✅ 已定稿 | **Obsidian Cyber Voxel Office-Factory**：切面大厅 × 体素积木 × 发光连线（§2.1） |
| D2 | 工厂是否默认落地页 | ✅ 已定稿（用户拍板） | **是**；与设计稿建议相反，改用「画布不进断言路径」承压（§3.1） |
| D3 | 连接池与 UIG 通道两处只读投影 | ✅ 已定稿（用户拍板） | 纳入 Phase 0；`databasePool` 只报 api 进程池；`release.uig` 由启动器注入 |
| D4 | 浅色主题 | ✅ v1 只做暗色 | token 同步定义，不做像素级验收 |
| D5 | 中文字体 | ✅ 走系统字体栈 | 只自托管 Inter + JetBrains Mono 子集（≤80KB） |
| D6 | 新增前端依赖 | ✅ 接受 | 全部在 `apps/uig/package.json`，不触服务端运行时 |
| D7 | 角色实现路线 | ✅ 程序化几何 | 零资产、随 token 变色、面罩自发光；`.glb` 作为接口不变的后续增强 |
| D8 | 后处理档位 | ✅ 仅 `high` 档 | Selective Bloom + 轻 Vignette；`low` / `off` 全关 |
| D9 | 办公室 / 大组 / 小组的实体来源 | ✅ 由根任务与委派树派生 | 不新增服务端概念（§2.2、§2.3） |
| D10 | 抽屉是否复用冻结钩子 | ✅ 不复用 | 只用全新 `data-persona-*`；画布点击只设 `inspectorTarget` 并跳转既有面板（§2.5） |

## 十、实施状态（Phase 0–4 已全部落地，回填）

五波次已全部实现并合流到 `main`。下表是逐阶段的实施状态与**实测**结论；数字来自本机 `pnpm build`（Node 26.13.1 / vite 8.3.8 / Rolldown）与 `tests/browser.e2e.ts` 真实浏览器运行，不是估算。

| Phase | 状态 | 落地证据（源码入口） | 实测结论 |
| --- | --- | --- | --- |
| 0 后端两处只读遥测 | ✅ 已落地 | [observability.ts](../src/server/observability.ts) 的 `databasePool`、[http.ts](../src/server/http.ts) 的 `version.uig`、[types.ts](../packages/sdk/src/types.ts)、[observability.test.ts](../tests/observability.test.ts) | 两处均只增字段；`databasePool` 只报 api 进程池（`mode` / `max` 由装配侧注入，缺省为 `null`）；`uig` 未注入时严格为 `null`，不编造 |
| 1 设计系统与壳层 | ✅ 已落地 | [tokens.css](../apps/uig/src/styles/tokens.css)、[components/ui/](../apps/uig/src/components/ui/button.tsx)、[side-rail.tsx](../apps/uig/src/components/shell/side-rail.tsx)、[top-bar.tsx](../apps/uig/src/components/shell/top-bar.tsx)、[command-palette.tsx](../apps/uig/src/components/shell/command-palette.tsx)、[nav.ts](../apps/uig/src/components/shell/nav.ts)、[query.ts](../apps/uig/src/lib/query.ts)、[store.ts](../apps/uig/src/lib/store.ts) | `tests/browser.e2e.ts` 零改动全绿；折叠态零请求；`.gate-skipped strong` 与 `.gate-failed strong` 的 computed color 逐字符相等（二者共用同一组 token） |
| 2 拟人投影与业务页 | ✅ 已落地 | [projection.ts](../apps/uig/src/lib/projection.ts)（纯函数投影，`Availability` 四态）、[persona-drawer.tsx](../apps/uig/src/components/persona/persona-drawer.tsx)、[office-card.tsx](../apps/uig/src/components/persona/office-card.tsx)、[platform-telemetry.tsx](../apps/uig/src/components/persona/platform-telemetry.tsx)、[workers-view.tsx](../apps/uig/src/views/workers-view.tsx)、[plugins-view.tsx](../apps/uig/src/views/plugins-view.tsx)、[dev-tracks-view.tsx](../apps/uig/src/views/dev-tracks-view.tsx)、[inbox-view.tsx](../apps/uig/src/views/inbox-view.tsx)、[rsi-view.tsx](../apps/uig/src/views/rsi-view.tsx) | 抽屉 / 画布 / 拓扑共用同一份投影与同一个 `selectedEntity`；`/rsi.html` 静态页与原链接保留 |
| 3 拓扑图（`@xyflow/react` v12） | ✅ 已落地 | [topology-view.tsx](../apps/uig/src/views/topology-view.tsx)（轻壳）→ [topology-screen.tsx](../apps/uig/src/components/canvas/topology/topology-screen.tsx)（引擎层，`lazy()`） | 引擎独立 chunk `topology-screen`，实测 **267.47KB raw / 85.02KB gz**；首屏不加载 |
| 4 2.5D 体素办公工厂（Three.js / R3F） | ✅ 已落地（**独立 UIG 发版仍为人工单，本次未执行**） | [factory-view.tsx](../apps/uig/src/views/factory-view.tsx) → [factory-screen.tsx](../apps/uig/src/components/canvas/factory/factory-screen.tsx) → [factory-scene.tsx](../apps/uig/src/components/canvas/factory/factory-scene.tsx)；布局 [factory-layout.ts](../apps/uig/src/components/canvas/factory/factory-layout.ts)；探针 [factory-probe.ts](../apps/uig/src/components/canvas/factory/factory-probe.ts)；后处理 [factory-post.tsx](../apps/uig/src/components/canvas/factory/factory-post.tsx) | 壳 `factory-screen` **12.38KB**、3D 场景 `factory-scene` **989.30KB raw / 257.79KB gz**，均为独立懒加载 chunk；`off` / `low` / `high` 三档与上下文丢失降级到内嵌拓扑 |

### 10.1 Rolldown `import()` 自动懒加载边界（Phase 3/4 实测结论）

这是 M6 唯一一处**推翻原设计**的工程结论：原设计（§3.5 / 1.1 工单）要求用 `manualChunks` 显式分出 `engine-3d` 与 `engine-flow` 两个分组，实测证明这样做会**破坏**懒加载边界。

| 写法 | 实测后果 | 结论 |
| --- | --- | --- |
| `manualChunks` 把 `@xyflow/react` + dagre 钉进 `'engine-flow'` | Rolldown 把「同时被首屏与懒加载 chunk 引用」的共享模块（React 运行时、`jsx-runtime`、`use-sync-external-store`）搬进该分组，首屏 `index.html` 直接 `modulepreload` 整块 `engine-flow`（242KB raw） | ❌ 弃用 |
| 不拦截、落到兜底的 `'vendor'` | 引擎被塞进首屏 vendor，vendor 涨到 276KB raw | ❌ 弃用 |
| 引擎包前缀命中后返回 `undefined`，**不指定分组** | Rolldown 按 `import()` 边界切出独立 chunk，首屏只剩五块（`rolldown-runtime` / `vendor` / `vendor-react` / `vendor-data` / `vendor-ui`） | ✅ 现行 |

同样的结论对 3D 引擎成立：预分组曾经让首屏 `index-*.js` 静态 `import` 了整块 `engine-3d`（1.18MB raw / 318KB gz）。现在 [vite.config.ts](../apps/uig/vite.config.ts) 的 `ENGINE_3D_SCOPE` 与 `FLOW_ENGINE_SCOPE` 命中后都显式返回 `undefined`，注释里逐条记了这三组实测数字，防止以后有人「顺手加回分组」。

### 10.2 本次收口的四项 P1 修复（跨家族盲审发现）

| 缺陷 | 根因 | 修复 |
| --- | --- | --- |
| `CameraRig` 锁死用户拖拽 | `useFrame` 每帧无条件 `lerp`，用户拖完立刻被拽回插值终点 | 新增 `animatingRef`：只有 `focus` / `preset` 变化才打开插值，`OrbitControls.onStart`（按下拖拽或滚轮）立刻关闭，位姿进入 0.05 邻域后自动收手；插值系数改为帧率无关，掉帧不再慢动作 |
| `HallFloor` 的 `CanvasTexture` 显存泄漏 | 贴图只创建不释放，React 卸载组件不会回收 GPU 纹理 | 补 `useEffect(() => () => texture.dispose(), [texture])`，`extent` 变化重建时同样释放上一张 |
| 点击外围街区不聚焦镜头 | `selectDistrict` 直接 `setFocus(null)` 回全景，点哪都没反应 | 按 [factory-layout.ts](../apps/uig/src/components/canvas/factory/factory-layout.ts) 的 `DISTRICT_LAYOUT` 查真实世界坐标 `[x, 0, z]` 飞镜，查不到才回退 `null` |
| 「2.5D 工厂」与「拓扑图」仍标「预告」 | `nav.ts` 里两项带 `soon: true`，且埋在末尾的「前瞻」组 | 摘掉 `soon`，独立成「可视化大盘」首组，描述改为落地能力（`切面体素拟人办公工厂（实时 2.5D 大盘）` / `平台设施拓扑与 Leader→大组→小组 DAG`） |

## 十一、与其它文档的关系

- 系统归属与边界以[现行架构](architecture.md)为准；本文件只描述前端的形态、波次与工单。
- 工程验证命令与红线以[工程 Harness](harness.md)为准；本文件第七节只是把与本设计相关的项摘出来。
- 发版、回滚与停机顺序以[操作手册](operations.md)为准；本文件的 Phase 4 只引用其命令，不重复其步骤。
- 逐项进度与真实差距以[路线与差距](roadmap.md)为准；本文件落地后必须在该文件追加 M6 段落，并在[知识库入口](README.md)的表格里新增一行入口。
- 前端的**设计系统细节**（token 数值、组件清单、选择理由的完整对照表、e2e 逐条行号清单）保存在立项时生成的完整规范里；本文只保留执行必需的结论与口径，避免两份文档各写一套数字。

