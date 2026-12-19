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
- 适配器对任何非 `browser`/`browser_batch` 的下游调用返回 `ZERO_MODEL_L2_BLOCKED` 并计入 `llmFallbacks`；
- 每次尝试记录 `modelRequests`（本轮恒为 0）与 `executionPath`（`recipe_fast_path`）。

## 4. 隔离与清理

- 每次尝试使用 `chromium.launchPersistentContext` 的**独立临时 profile**（临时目录在系统 tmp 下，跑完删除）；
- 页面只允许访问 `http://127.0.0.1:<port>` 本地 fixture（`node:http` 静态站），其余请求一律 `route.abort()` 并计数；
- fixture 页面全部内嵌在脚本中，无外网、无第三方依赖、无随机/时间相关内容；
- 每次尝试结束关闭 context 并删除 profile；报告校验要求 `residualProfiles === 0` 且临时根目录已删除；
- Windows 全链零弹窗：Chrome 以 headless 启动，Node 子进程无控制台窗口。

## 5. 重入 / 中断恢复场景

场景 `interrupt_after_first_step_then_resume_same_session`（真实执行，非模拟）：

1. 以 `keepSession: true` 执行重入配方，在**第 1 步完成后**用 `AbortController` 真实中断批次；
2. 期望结果：批次以 `BATCH_TIMEOUT_OR_CANCELLED` 结束、`effect=unknown`（不确定写，禁止回退 L2），但 session 保持存活；
3. 用同一 `sessionId` 重新进入 Hub 快路径重放整条配方；
4. 校验：重入成功，且页面提交计数仍为 1（由配方断言 `step_text_includes「提交次数 1」` 保证未重复提交）。

## 6. 本次实跑结果

环境：Node `v24.19.0`（win32-x64）、Chrome `158.0.8127.108`、`playwright-core 1.65.2`、
提交 `34481fc41cca84e38e0c6bb35627f76b7224a4af`、分支 `5102a/aap-okr-recipe-real-01`（在已提交工作树上实跑）。
运行窗口 `2026-12-19T20:39:50Z` → `2026-12-19T20:42:36Z`（约 166 秒）。

| 指标 | 值 |
| --- | --- |
| 尝试总数 | 150（15 × 10） |
| 成功 / 失败 | 150 / 0 |
| 超时 / LLM 回退 / 漂移 | 0 / 0 / 0 |
| **R0** | **1.0** |
| **L0 P50 / P95 / max** | **927 ms / 1543 ms / 1971 ms**（mean 991 ms） |
| 外部请求被拦截 | 0（未发生任何非 fixture 请求） |
| profile 创建 / 删除 / 残留 | 152 / 152 / 0 |
| 重入场景 | 已覆盖（中断 741 ms 后重入 19 ms 成功，提交计数 1） |
| 报告校验 | 通过 |

各配方 P95（ms，10 次）：`search-and-read` 1388、`login-two-fields` 1459、`select-carrier-quote` 1353、
`checkbox-consent` 1386、`press-enter-submit` 1083、`hover-reveal-menu` 1172、`scroll-lazy-reveal` 1483、
`extract-table-rows` 1971、`extract-order-attr` 1222、`async-load-wait-text` 1773、`navigate-detail-page` 1301、
`goto-second-page` 1857、`tab-open-and-list` 1770、`dialog-confirm-delete` 1838、`drag-reorder` 1289。

指纹：

- fixture 指纹（稳定）：`sha256:24230f77a01037c01220be0f50728731a4f4cdca686f646b97a8f313ca3e6f59`
- 配方集指纹（**含本次 fixture origin 的随机端口，跨次运行不同**）：`sha256:c9d16c82fb96b9da04e79025b879e718762f4d8ac2a0dca5ee3b3f25a0fd4cdc`

同口径的第二次实跑（提交前工作树，`ad4b206`）为 150/150、R0 1.0、L0 731 / 1230 / 1685 ms；
两次差异来自 Chrome 进程启动与页面加载抖动，量级一致。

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

退出码：`0` 报告校验通过；`1` 校验失败（分母收缩、残留 profile、缺指纹等）；`2` 环境/参数失败。

## 8. 与离线基线的关系、Desktop 阻塞与局限

- 本基线是**真实浏览器链路**；仓库另有的离线重入/延迟基线（in-process Hub 驱动，不启动浏览器）属于不同分支，
  两者口径不同：离线基线衡量 Hub + state-kernel 开销，本基线衡量"Hub + 真实 Chrome + 真实页面"端到端。
- **Desktop 15 条配方本轮未执行**：受宿主安全约束（HOST-SAFE-01：禁止真实桌面捕获、输入注入、锁键鼠与全屏），
  阻塞项如实保留，未用 mock 或脚本伪造结果。
- 局限：
  - 本轮 150 次尝试在单机、单 Chrome 版本、单 fixture 上完成，不构成跨机器/跨版本稳定性结论；
  - L0 含每次尝试的 Chrome 进程启动开销（隔离 profile 的代价），与"热 session 复用"场景不可直接比较；
  - 配方集指纹绑定随机端口，跨次不可直接比对；需要稳定比对时请比对 fixture 指纹与 `attempts` 明细。
