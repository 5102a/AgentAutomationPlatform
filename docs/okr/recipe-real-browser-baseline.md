# Browser 配方真实回放基线（AAP-OKR-RECIPE-REAL-01）

本文记录 **15 条 Browser 配方 × 每条 10 次 = 150 次真实尝试** 的零模型确定性回放基线：
口径、链路、隔离方式、统计定义、复现命令与本次实跑结果。权威证据是运行产出的 JSON（`--out <path>`），
本文只固化口径与本次实测数字。

- 执行脚本：[scripts/okr-recipe-real-baseline.mjs](../../scripts/okr-recipe-real-baseline.mjs)
- 纯函数回归：[tests/okr-recipe-real-baseline.test.ts](../../tests/okr-recipe-real-baseline.test.ts)
- 真实链路：[mcp/hub.mjs](../../mcp/hub.mjs) → [mcp/shared/hub-stdio.mjs](../../mcp/shared/hub-stdio.mjs)（recipe 快路径）→ [mcp/browser_task/browser-batch.mjs](../../mcp/browser_task/browser-batch.mjs)（`runBrowserBatch`）

## 1. 口径（冻结）

| 项 | 冻结值 |
| --- | --- |
| 配方数 | 15（Browser 域） |
| 每条尝试次数 | 10 |
| 分母 | 150（固定，**禁止**因失败/超时/漂移/回退而收缩） |
| 模型调用 | 0（`advanced.fallbackToL2=false`，并显式拒绝任何非 `browser_batch` 下游调用） |
| 成功判定 | Hub 调用无错误 **且** 配方断言全过 **且** 无 `driftDetected` **且** 未超时 **且** 未回退 L2 **且** `modelRequests === 0` |
| 失败处理 | 保留在分母与延迟样本中；**不重试**，首试即终试 |
| R0 | `successes / 150` |
| L0 | 全部 150 次尝试的端到端耗时（含 Chrome 进程启动）P50 / P95 / max |
| 百分位口径 | 最近秩 `index = ceil(p/100 × n) - 1`（与仓库基准脚本一致） |

超时、漂移、LLM 回退、模型调用四类一律计失败并单独计数；任何一类出现都不会被"重跑一次"洗掉。

**冻结状态**：配方数 / 每条次数 / 分母 150 / 零模型口径 / R0 定义 **已冻结**；
**R0 = 1.0 与 L0（711 / 1172 / 1424 ms，干净窗口实测，见第 6 节）均已冻结**。
第一轮并发负载窗口的 L0（927 / 1543 / 1971 ms）只作上界，已由干净窗口重跑取代，
旧证据保留为 `recipe-real-browser-15x10.round1-superseded.json`（不删历史）。

## 2. 15 条配方

每条配方都含 `goto`/起始导航之外的**真实写动作组合**与至少 2 条断言（`url_prefix` + 步骤级断言 + `min_steps`）。

| # | 配方 id | 动作序列 | 关键断言 |
| --- | --- | --- | --- |
| 1 | `search-and-read` | fill → click → read | 结果文本含「命中」 |
| 2 | `login-two-fields` | fill ×2 → click → read | 欢迎语含「欢迎」 |
| 3 | `select-carrier-quote` | select → click → read | 报价含「次日达」 |
| 4 | `checkbox-consent` | check → click → read | 状态为「已确认」 |
| 5 | `press-enter-submit` | fill → press(Enter) → read | 回显含「已保存」 |
| 6 | `hover-reveal-menu` | hover → wait(selector) → read | 子菜单含「子菜单」 |
| 7 | `scroll-lazy-reveal` | scroll(窗口) → wait(selector) → read | 懒加载内容可见 |
| 8 | `extract-table-rows` | extract(all) → read | `step_items_non_empty` |
| 9 | `extract-order-attr` | extract(attr, 参数化选择器) → read | 抽取项非空 + 状态文本 |
| 10 | `async-load-wait-text` | click → wait(text) → read | 异步内容含「已加载」 |
| 11 | `navigate-detail-page` | click(waitForNavigation) → read | 落地 URL 为详情页 |
| 12 | `goto-second-page` | goto → read | 落地 URL 为目标页 |
| 13 | `tab-open-and-list` | tab(open) → tab(list) → read | 新标签页标题可读 |
| 14 | `dialog-confirm-delete` | dialog(accept) → click → read | 结果为「已删除」 |
| 15 | `drag-reorder` | drag(源→目标) → read | 顺序为「A→B」 |

未纳入本轮的动作与原因：`upload`（需要真实本地文件路径与 CDP 文件注入）、`tap`/`swipe`（需要移动端视口与触摸点）、
`pointer_*`（坐标级动作与本轮"配方确定性回放"口径正交）、`eval_action`（逃生舱，不作为基线动作）。
`tab` 的 `switch` 需要运行时 tabId，配方无法静态表达，因此本轮只覆盖 `open` + `list`。

## 3. 真实链路与零模型证明

每次尝试的调用链：

1. `openStateKernel({ env })` 打开临时 SQLite，15 条配方（外加 1 条重入配方）经 `saveRecipe` 落库；
2. `createAapHub({ kernel, callDownstream, env })`；
3. `hub.callTool('browser_task', { goal, startUrl, advanced: { recipe, recipeParams, fallbackToL2: false, timeoutMs } })`；
4. Hub 命中 `tryBrowserRecipeFastPath` → 渲染参数 → `invokeDownstream('browser', 'browser_batch', …)`；
5. 下游适配器用隔离 headless Chrome 的**真实页面**执行 `runBrowserBatch`（zod 校验的声明式步骤）；
6. Hub 侧 `evaluateRecipeAssertions` 校验断言，成功后 `recordRecipeOutcome(name, true)`。

零模型证明（三重）：

- `advanced.fallbackToL2=false`：快路径失败时 Hub 直接返回错误，不进入 L2；
- 适配器对任何非 `browser`/`browser_batch` 的下游调用返回 `ZERO_MODEL_L2_BLOCKED`，
  并同时计入 `stats.llmFallbackCalls` 与 `stats.blockedL2Calls`；
- 每次尝试的 `modelRequests` / `blockedL2Calls` 由**适配器计数器的前后差值实测写入**（不是字面常量），
  `executionPath` 由 Hub 成功路径写入（`recipe_fast_path`）。

报告顶层 `zeroModel` 字段如实记录 `modelRequestsTotal`、`blockedL2Calls`、`llmFallbackCalls`、测量方式，
以及**结构性为零的原因**：适配器拒绝任何非 `browser_batch` 下游调用、`runBrowserBatch` 执行链不含模型调用、
`fallbackToL2=false` 使 Hub 不进入 L2。零模型结论依赖上述结构性保证，而非一个静默写死的 0。

## 4. 隔离与清理

- 每次尝试使用 `chromium.launchPersistentContext` 的**独立临时 profile**（临时目录在系统 tmp 下，跑完删除）；
- 页面只允许访问 `http://127.0.0.1:<port>` 本地 fixture（`node:http` 静态站），其余请求一律 `route.abort()` 并计数；
- fixture 页面全部内嵌在脚本中，无外网、无第三方依赖、无随机/时间相关内容；
- 每次尝试结束关闭 context 并删除 profile；报告校验要求 `residualProfiles === 0` 且临时根目录已删除；
- Windows 全链零弹窗：Chrome 以 headless 启动，Node 子进程无控制台窗口。

## 5. 重入 / 中断恢复场景

场景 `interrupt_after_first_step_then_resume_same_session`（真实执行，非模拟）。**覆盖范围严格收窄如下**：

1. 以 `keepSession: true` 执行重入配方，在**第 1 步（`fill`）完成后**用 `AbortController` 真实中断批次；
2. 第 2 步（`click` 提交）在 `browser-batch.mjs` 派发前的 `stepSignal.throwIfAborted()` 处**直接抛出、未派发**；
3. 因此 `effect=unknown` 来自**第 1 步已生效的 `mutated=true`**，而**不是**"提交已派发但结果不确定"
   （`dispatchUncertain=false`，这也是 session 能保留为 `kept_alive` 的前提）；
4. 用同一 `sessionId` 重新进入 Hub 快路径重放整条配方（不带顶层 `startUrl`，页面不重载、计数器跨中断保留）；
5. 判据是**页面状态 oracle**而非被测代码自述：fixture `/reentry-form` 用页面内 `let submits` 计数写入 `#submit-count`，
   重入批次第 4 步 `read` + 断言 `step_text_includes「提交次数 1」`；若重复提交则计数为 2 → 步骤失败 → 批次报错。

**未覆盖（Q3 前补强缺口）**：本场景**没有**演练"第 2 步 `click` 已派发但结果不确定（`dispatchUncertain=true`）
→ 重入不得重复提交"这一真正风险路径。因此"无重复副作用"的结论**不得外推**到派发不确定场景。
该路径记为 Q3 前补强项；新增该场景会改动配方集与分母，本轮不改（证据 `reentry.interruptSemantics` 如实记录）。

## 6. 本次实跑结果

环境：Node `v24.19.0`（win32-x64）、Chrome `158.0.8127.108`、`playwright-core 1.65.2`、
提交 `50c5bd355b6d9e1d71d2207926c74728e5250ac7`、分支 `5102a/aap-okr-recipe-real-01`（工作区干净，重跑前后 `git status --porcelain --untracked-files=all` 均为空）。
运行窗口 `2026-12-19T21:39:12.302Z` → `2026-12-19T21:41:12.363Z`（120.1 秒；CST `05:39:12–05:41:12`）。

| 指标 | 值 | 冻结状态 |
| --- | --- | --- |
| 尝试总数 | 150（15 × 10） | 已冻结 |
| 成功 / 失败 | 150 / 0 | — |
| 超时 / LLM 回退 / 漂移 | 0 / 0 / 0 | — |
| **R0** | **1.0** | **已冻结** |
| **L0 P50 / P95 / max** | **711 ms / 1172 ms / 1424 ms**（mean 787 ms） | **已冻结（干净窗口）** |
| 外部请求被拦截 | 0（未发生任何非 fixture 请求） | — |
| profile 创建 / 删除 / 残留 | 152 / 152 / 0 | — |
| 重入场景 | 已覆盖（中断 360 ms 后重入 16 ms 成功，页面提交计数 1） | 覆盖范围见第 5 节 |
| 报告校验 | 通过 | — |

证据 JSON：`<evidence-dir>/recipe-real-browser-15x10.json`
（sha256 `f39f66be35c1c67dc6096254ebc1023f531584555d3da2cad6cb46718e66fd96`，134,064 字节）。
逐次 `startedAt`/`finishedAt` 150/150 齐备且无重叠（Σ `elapsedMs` 118,024 ms < 窗口 120,061 ms，串行自证）；
`zeroModel`、`environment.dependencySource`、`reentry.interruptSemantics`、`perRecipe[].p95EqualsMax`、
`statistics.perRecipeP95Note`、`cleanup`、`validation` 均已写入证据。
第一轮（并发负载窗口，sha256 `3f4833374aa86b1e949f178cb70d1de7aab152e0663675f98be684e7d6a7b2e0`，113,186 字节）
证据保留为 `<evidence-dir>/recipe-real-browser-15x10.round1-superseded.json`。
该第一轮修订前证据**不含** `attempts[].startedAt`/`finishedAt`、`attempts[].blockedL2Calls`、`zeroModel`、`statistics`、
`perRecipe[].p95EqualsMax`、`reentry.interruptSemantics` 与 `environment.dependencySource`，仅作历史留档；
上文与第 9 节对上述字段的引用均以本次新证据为准。`environment.gitDirty` 字段在两版证据中均未产出
（原因与干净性佐证见第 9 节）。

### 干净窗口主机样本（L0 冻结依据）

采样：名义 2 秒/样本，`GetSystemTimes` + `GlobalMemoryStatusEx`（与 `okr-perf-supervisor` 同口径；
采样器原始输出 `recipe-real-browser-15x10.window.json` 与 `.samples.jsonl`，汇总
`recipe-real-browser-15x10.window-summary.json`）。窗口前 4 样本（无基线运行，环境常驻）、
窗口内 54 样本（实际覆盖约 118.2 秒）、窗口后 2 样本。60 样本的 59 个间隔 min 2.003 秒 / max 3.553 秒，
其中 12 个间隔为 2.64–3.55 秒（约每 10 秒一次 `tasklist` 进程计数阻塞导致的周期性空洞）；
样本数少于名义 2 秒网格，判读按实际采样点计：

| 段 | CPU busy mean | P50 | P95 | max | PhysFree min | CommitFree min |
| --- | --- | --- | --- | --- | --- | --- |
| 窗口前（环境常驻） | 8.85% | 7.79% | 10.52% | 10.52% | 46.21 GiB | 27.67 GiB |
| **证据窗口** | **24.72%** | **25.73%** | **33.93%** | **35.61%** | **45.25 GiB** | **26.02 GiB** |
| 窗口后 | 21.70% | — | — | 25.32% | 46.15 GiB | 27.42 GiB |

- 窗口内 `java` 进程 0 个、`python` 1–2 个（采样器自身）、`chrome` 全采样 28–36 个（含窗口前常驻样本 28；窗口内 29–36，环境常驻 28 + 基线 headless 进程树）、
  `node` 12–16 个（环境常驻 + 基线 1 个）；60m 性能基线监督器已于 `05:29:39 CST` 结束，窗口在其后；
  窗口后快照 `headlessOrOkrChrome=0`，无残留 Chrome、无 `aap-okr-real-*` 临时目录。
- 采样器 `window.json` 内 `hostCpuBusyPct` 分母误含 idle（`total=idle+kernel+user`），与监督器口径
  （`total=kernel+user`）相差固定变换 `true% = 200 − 10000/mine%`；已用双公式同窗对测验证（5 轮，
  最大误差 0.002 个百分点），上表与 `window-summary.json` 的 `segments.*.cpuBusyTruePct` 为校正值。

### L0 冻结结论

对照第一轮并发窗口（CPU busy 均值 41.7%、P50 42.3%）与提交前窗口（26.1%），本次窗口均值 **24.72%**、
峰值 35.61%，且窗口前环境基线仅 8.85%——增量与基线自身 152 次隔离 Chrome 启动相容，窗口内未见其他性能/
浏览器批量负载；内存余量充足
（PhysFree ≥ 45.25 GiB、CommitFree ≥ 26.02 GiB，高于 20 GiB 门槛）。**L0 711 / 1172 / 1424 ms 可冻结**；
R0 = 1.0 与"150 分母 / 零模型 / 真实链路"口径维持冻结。

对照数字来源：同机 60m 性能基线监督器 `perf-60m-formal-hub-idle-20261220-042933.monitor.json`
（sha256 `462dd62dd9652f2ba943b61ebe8377f5b3a22ef3a4644ee1293b32e70a107f8e`）：第一轮窗口
`04:39:50.094–04:42:35.954 CST` 82 样本 mean 41.715% / P50 42.274%；提交前窗口 `04:31:41–04:33:40 CST`
60 样本 mean 26.051% / P50 25.024%。

### 统计口径披露（per-recipe P95 = 该配方 max）

各配方 P95（ms，10 次）——**n=10 + 最近秩下 `ceil(0.95×10)−1 = 9`，每条配方的 P95 恒等于该配方 max**，
不提供独立分位信息，**不得当作独立分位数使用**（证据 `perRecipe[].p95EqualsMax` 15/15 为 true，
`statistics.perRecipeP95Note` 如实标记）：
`search-and-read` 993、`login-two-fields` 1091、`select-carrier-quote` 1102、
`checkbox-consent` 1424、`press-enter-submit` 1393、`hover-reveal-menu` 1261、`scroll-lazy-reveal` 1237、
`extract-table-rows` 1072、`extract-order-attr` 994、`async-load-wait-text` 886、`navigate-detail-page` 745、
`goto-second-page` 699、`tab-open-and-list` 934、`dialog-confirm-delete` 1305、`drag-reorder` 1034。

指纹：

- fixture 指纹（稳定）：`sha256:24230f77a01037c01220be0f50728731a4f4cdca686f646b97a8f313ca3e6f59`
- 配方集指纹（**含本次 fixture origin 的随机端口，跨次运行不同**）：`sha256:30c08fbb140bf2d1447f9656ed21cbe6f9b637d38c1f6c48c1387951c8b4335a`

依赖来源：本次实跑时 `mcp/browser_task` 的依赖目录是指向兄弟工作树 `aap-okr-bench-gate-01` 的**临时 junction**
（证据 `environment.dependencySource`：`present=true`、`isSymbolicLink=true`、`linkTarget` 指向该兄弟工作树；
跑完已移除，兄弟依赖完好）。当前工作树该目录不存在，复现需先装依赖（见第 7 节）。

## 7. 复现

```bash
# 纯函数自检（零依赖、零浏览器）
node scripts/okr-recipe-real-baseline.mjs --self-test

# 单元回归（已登记在 pnpm test）
node scripts/run-node-test.mjs tests/okr-recipe-real-baseline.test.ts

# 真实 150 次回放并写证据
node scripts/okr-recipe-real-baseline.mjs --out <evidence-dir>/recipe-real-browser-15x10.json
```

前置条件：`mcp/browser_task` 依赖已安装（`zod`、`playwright-core` 等，`pnpm run setup:deps`），
本机存在 Chrome（可用 `AAP_OKR_CHROME` 或 `--chrome` 指定）。缺依赖时脚本 **fail-closed**（退出码 2），不联网安装。

依赖来源如实留痕：本次证据产出自**兄弟工作树 `aap-okr-bench-gate-01` 的临时 junction**（跑完已移除，
当前工作树依赖目录不存在），复现前必须先装依赖；证据 `environment.dependencySource` 记录该目录是否存在、
是否为符号链接/junction 及其 `linkTarget`，不得用未记录的借用依赖冒充可就地复跑。

退出码：`0` 报告校验通过；`1` 校验失败（分母收缩、残留 profile、缺指纹等）；`2` 环境/参数失败。

## 8. 与离线基线的关系、Desktop 阻塞与局限

- 本基线是**真实浏览器链路**；仓库另有的离线重入/延迟基线（in-process Hub 驱动，不启动浏览器）属于不同分支，
  两者口径不同：离线基线衡量 Hub + state-kernel 开销，本基线衡量"Hub + 真实 Chrome + 真实页面"端到端。
- **Desktop 15 条配方本轮未执行**：受宿主安全约束（HOST-SAFE-01：禁止真实桌面捕获、输入注入、锁键鼠与全屏），
  阻塞项如实保留，未用 mock 或脚本伪造结果。
- 局限：
  - 本轮 150 次尝试在单机、单 Chrome 版本、单 fixture 上完成，不构成跨机器/跨版本稳定性结论；
  - L0 含每次尝试的 Chrome 进程启动开销（隔离 profile 的代价），与"热 session 复用"场景不可直接比较；
  - 配方集指纹绑定随机端口，跨次不可直接比对；需要稳定比对时请比对 fixture 指纹与 `attempts` 明细；
  - 重入场景未覆盖"提交已派发但结果不确定"路径（第 5 节，Q3 前补强）；
  - per-recipe P95 在 n=10 下恒等于该配方 max，不是独立分位数（第 6 节）；
  - 依赖来自兄弟工作树 junction，当前工作树无法就地复跑（第 7 节）。

## 9. 干净窗口重跑结果（L0 冻结前置已完成）

协调者授权后于 `2026-12-19T21:39:12Z` → `21:41:12Z`（CST `05:39:12–05:41:12`）执行了**干净窗口**重跑
（同机 60m 性能基线监督器已于 `05:29:39 CST` 结束；窗口内无其他测试/性能/浏览器批量负载，见第 6 节主机样本）。
命令 `node scripts/okr-recipe-real-baseline.mjs --out <evidence-dir>/recipe-real-browser-15x10.json` 退出码 `0`。

重跑产出的字段（均已在证据 JSON 中核对）：

- **逐次时间戳**：150/150 条 attempt 具备 `startedAt` / `finishedAt`，`finishedAt >= startedAt`，相邻尝试无重叠；
- **`zeroModel`**：`modelRequestsTotal=0`、`blockedL2Calls=0`、`llmFallbackCalls=0`，附测量方式与结构性为零原因；
- **`perRecipe[].p95EqualsMax`**：15/15 为 `true`；`statistics.perRecipeP95Note` 与 `percentileMethod` 已写入；
- **`environment.dependencySource`**：`present=true`、`isSymbolicLink=true`、`linkTarget` 指向兄弟工作树
  `aap-okr-bench-gate-01`（临时 junction，跑完已移除）；
- **`reentry.interruptSemantics`**：中断点 `fill`（第 1 步后）、下一步 `click` 未派发、`dispatchUncertain=false`、
  判据为页面计数器 oracle、未覆盖项为"提交已派发但结果不确定"（Q3 前补强）；
- **`cleanup`**：`profilesCreated=152` / `profilesRemoved=152` / `residualProfiles=0` / `tempRootRemoved=true`；
- **`validation`**：`{ ok: true, errors: [] }`；
- **来源提交**：`environment.gitCommit = 50c5bd355b6d9e1d71d2207926c74728e5250ac7`。
  该提交的脚本未产出 `environment.gitDirty` 字段；干净性由重跑前后 `git status --porcelain --untracked-files=all`
  均为空自证（sidecar `recipe-real-browser-15x10.window-summary.json` 的 `gitClean`）。

结论：**L0 已冻结**（711 / 1172 / 1424 ms），第 6 节数值与来源提交已刷新为本次干净窗口结果；
第一轮并发窗口证据保留为 `recipe-real-browser-15x10.round1-superseded.json`，不再作为基线。
