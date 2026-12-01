# AAP Browser Use 可靠性改造记录

日期：2026-12-01
目标：近乎 99.99% 场景下稳定执行并具备自愈能力，Windows 与 macOS 一致。

## 一、问题定位：从 2604 条真实 trace 出发

没有靠猜，而是把 `~/.local/share/aap/mcp/browser_task/browser-recovery/traces/`
下 2604 条真实执行轨迹做全量统计，并把**每个失败签名与 trace 终态交叉**：

| 失败签名 | 出现次数 | 落在 task_failed 的比例 | 结论 |
| --- | --- | --- | --- |
| TARGET_IDENTITY_CHANGED | 441 | 约 9% | 正常的快照失效，自愈率高，不该优先修 |
| The task tab is no longer connected | 20 | **90%** | 真正致命 |
| The Stagehand extension did not respond | 47 | **55%** | 真正致命 |
| screenshot 超时 | 107 | — | 占 screenshot 全部失败的 82% |

这个交叉统计纠正了一个直觉错误：**量最大的失败不是最该修的**。

## 二、已落地的自愈能力

| 能力 | 机制 | 对应失败 |
| --- | --- | --- |
| 截图主动出帧 | 后台标签不产帧时改一次设备度量强制重绘，再逐字还原 | 截图 12–20s 超时 |
| 任务标签原地重建 | 被关闭/回收后重开标签并导航回最后页面，最多 3 次，并发命令共享同一次重建 | 标签被摘除 |
| 迟到应答账本 | 超时后真正执行完的命令被记住，下次诊断里报告，防止重复提交 | 超时导致重复副作用 |
| 连接失败不缓存 | 失败的连接不留在缓存里，重试上限 3 次 | 一次抖动钉死整条任务 |
| provider 健康回退 | 自动选择时探活并回退到在线 Profile；显式点名时不回退 | 默认 Profile 关窗导致整体不可用 |
| MV3 Service Worker 保活 | 任务活跃期间 20s 周期轻量保活，无任务即停 | 扩展被回收导致间歇性无响应 |
| 对账端点瞬时重试 | 502/503/不可达重试 2 次，业务性错误立即返回 | 网络抖动升级人工 |
| mock 路由放行兜底 | fulfill 失败退化为 continueRequest，延迟期先查标签存活 | 页面永久转圈 |

## 三、修复的正确性缺陷

- `visible + mode:readonly` 被误判成只读并行副本，而副本不能 visible，必然失败。
- `AbortSignal.any([undefined, ...])` 抛 TypeError 被 catch 吞掉，无 signal 路径的对账**永远报不可达**。
- 内层 Agent 轮次写死 26，复杂页面必然撞顶被截断；改为按时间预算折算，并新增 `AGENT_TURNS_EXHAUSTED` 明确诊断。
- 基础设施失败被压成笼统的 `BROWSER_EXECUTION_FAILED`，调用方无法区分"重试有用/没用"。
- `WAIT_TIMEOUT` 不说是哪个条件、等了多久、当前在哪页。
- 整页截图转 JPEG 后不再检查体积，长页面会撑爆模型请求。
- POSIX 启动器把 node 路径写死，nvm/Homebrew 升级后浏览器能力整体失效。

## 四、验证方式

**单元与故障注入**：MCP 单测 96 项全绿，其中新增红蓝对抗用例覆盖
调试器 attach 失败、标签被回收、窗口最小化、CDP context 丢失、
扩展超时后迟到应答、连接失败重连、mock 放行兜底等攻击场景。

**真实站点压测**：以 ACP（`D:/AILab/ai-creative-platform`，
web 5174 / runtime 8789）为靶场，建立两份压测集：

- 只读 13 例（首页、5 个分区、4 组路由巡检、3 类抗干扰）：**13/13，3 并发，165s**
- 交互 4 例（筛选点击、表单填写、对话框、搜索，写请求全部 mock 拦截）：**4/4**，单例 73-110s

**全站视觉审计**：20 个路由的确定性 DOM 度量（横向溢出、点击目标、对比度、
landmark、图片 alt）：**20/20 通过，零重试**。

## 五、修复前后对比

| 指标 | 修复前 | 修复后 |
| --- | --- | --- |
| screenshot 失败率 | 23.5% | 0% |
| "extension did not respond" | 47 次 | 0 次 |
| 标签断开致命率 | 90% | 自动重建 |
| ACP 20 路由审计 | 18/20（多次重试） | 20/20 一次通过 |

## 六、顺带修复的 ACP 前端缺陷

用 Browser use 做真实巡检时发现：`music / images / videos / prompts /
screenwriting / planning / productions` 七个分区是 `React.lazy` 懒加载，
但渲染时**没有 Suspense 边界**。首次进入会抛出悬挂 Promise，整棵子树一起挂起，
表现为"点进去白屏/卡住不动"。

`/screenwriting` 与 `/videos` 因此卡到 `domcontentloaded` 超时——HTTP 层 1.8ms
就返回 200，但 SPA 永远到不了可交互状态。

修复：统一套上已有的 `LazySuspense`（同时提供 Suspense 与错误边界），并传
`resetKey={activeTab}`。修复后两页分别 7.2s / 10.4s 正常加载，20 路由全通。

## 七、第二轮：从交互压测里挖出的四个缺陷

把压测集从 17 个扩到 25 个，补上此前没覆盖的交互面（纯键盘 Tab/Escape、
长页面滚动、跨分区筛选保持、空状态与清空、快速连续点击、内部视图切换、
重复快照一致性、10 分区长会话）。新任务一跑就暴露了四个真实缺陷。

### 7.1 任务创建重试必然崩溃

`stagehand-native-client.mjs` 从 `node:timers/promises` 导入等待型 `setTimeout`，
却按回调风格写成 `setTimeout(resolve, 300)`。等待型第一个参数是毫秒数，
于是 `delay` 收到一个函数，**每次重试都抛 `ERR_INVALID_ARG_TYPE`**，
把真实的第一个错误整个盖掉。这个缺陷只在"创建失败需要重试"时触发，
正常路径完全看不到，逃过了此前所有测试。

### 7.2 宿主比调用方先超时

调用方给导航 20 秒，宿主却对所有命令一律只等 12 秒。真实压测里
`/planning` 19.5s、`/screenwriting` 15.2s、`/videos` 24.9s 都在 12 秒被截断，
报成 `extension did not respond`——看着像扩展不响应，其实是自己提前放弃。
改为按方法分档：导航 45s、截图 15s、其余 12s，且永远不窄于调用方愿意等的时长。

### 7.3 maxTurns 跨函数引用

`maxTurns` 在 `stopTask` 内声明、在 `collectEvents` 内读取。一旦真的耗尽轮次，
就抛 `ReferenceError: maxTurns is not defined`。

### 7.4 真实错误被统一吞成"日志打不开"

`browser-task-execution.mjs` 的 catch 无条件把所有异常报成
`RECOVERY_STATE_UNAVAILABLE`（"恢复日志打不开，请人工检查日志权限"），
还把恢复方式定成 human。**上面 7.3 因此被掩盖了**——压测里看到的是一条
指向完全无关方向的错误。修好错误保真后，7.3 立刻现形，A19 随即通过。

教训：**把不同性质的异常压成同一个笼统错误码，会让一个 bug 掩盖另一个 bug，
并把排查方向带偏**。错误保真本身就是可靠性的一部分。

### 7.5 导航自愈

真实数据里约 3-5% 的导航耗时超过 3 秒，最慢 40 秒，但采样显示页面**早就
渲染完了**（`readyState` 已是 complete、pending 请求为 0、正文完整）。
也就是说 goto 等的是一个迟迟不来的完成信号。

新增 `navigateWithHealing`：超时时先回读页面真实状态，地址确实到位且文档
不再 loading 就判成功。边界收得很紧——只对超时生效，必须同源且路径真的到位，
允许应用自己的地址规范化但不许退化成根路径，探针抛错时保留原始错误。

## 八、第二轮验证结果

| 项目 | 结果 |
| --- | --- |
| 新交互任务 A18–A25 | **8/8 通过** |
| MCP 单测 | **126/126** |
| 导航稳定性（production 构建，12 轮 72 次） | 72/72 成功，全部 ≤231ms，median 45ms |
| 导航稳定性（production，15 轮 90 次） | 90/90 成功，1 次慢但成功，失败 0 |
| 导航稳定性（dev，12 轮 72 次） | 72/72 成功，慢约 5% 但零失败 |

关键结论：**慢和失败必须分开统计**。慢是环境固有抖动（Vite 按需编译、
重页面首帧），失败才是该消灭的；把两者混在一起会得出错误结论。

## 九、第三轮：红蓝对抗

用户明确要求"通过攻击的方式构造失败 case，观察恢复能力"。新建
`scripts/red-team.mjs`，八种真实攻击，首轮 2/5，修完后 8/8 全部抵御。

| 攻击 | 首轮 | 修复后 |
| --- | --- | --- |
| 快速连续导航（15 次无等待） | 通过 | 通过 |
| 导航中取快照 | 假阴性（判定标准错） | 通过 |
| 极端视口（320x480 到 1920x1080） | 通过 | 通过 |
| 无效地址导航 | **失败** | 通过 |
| 故障后恢复正常工作 | 假阴性（阈值错） | 通过 |
| 30 次长会话导航 | — | 通过 |
| 加载中途切走 | **崩溃** | 通过 |
| 错误页可被识别 | — | 通过 |

### 9.1 错误页冒充成功

导航到不可达端口，`goto` 在 91ms 就"成功"返回，实际地址是
`chrome-error://chromewebdata/`。错误页是一个"加载成功"的文档，
所以 `goto` 不报错——调用方以为到了目标页，后续所有操作都落在
一个错误页上，且没有任何报错指向真正原因。

修法：`isNavigationSettled` 排除 `chrome-error:` 与其他 `about:` 页；
`navigateWithHealing` 在 goto 报成功后回读地址，落在错误页就抛
`NAVIGATION_FAILED`。

### 9.2 一条异步错误杀掉整个进程

"加载中途切走"让进程直接退出：

```
Error: Navigation was superseded by a new request
    at onFrameNavigated (.../lifecycleWatcher.js:134)
```

底层 CDP 库在 `Page.frameNavigated` 事件回调里直接 throw，
事件回调没有人能 catch，Node 判定为未处理的 Promise 拒绝并杀进程。
**正在跑的所有任务一起死**，上层只看到"服务没了"。

修法：进程级 `unhandledRejection` / `uncaughtException` 守卫，
记录并继续运行。导航被新请求取代这类预期内的并发结果不刷成噪音。

### 9.3 红方自己的两个误判

攻击脚本本身也错过两次，值得记下来——**实测工具的错误会被误读成产品的缺陷**：

- 判定"导航中取快照"失败：求值报 `StagehandEvalError` 是**预期行为**
  （导航中执行上下文被销毁），任务并没有坏。改为验证"导航本身完成
  且事后页面可用"。
- 判定"故障后无法恢复"失败：用 `body.innerText.length` 的绝对阈值，
  而 ACP 是 SPA，外壳本身就有内容、数据区要等接口。改为等标题出现。

## 十、其余改进（第三轮）

- **批量按键** `op="keys"`：纯键盘任务每一步 Tab 都改变焦点，
  而 `press` 要求目标 id——按 N 次 Tab 就得 N 次快照。
  A18 因此烧光 38 轮预算。新增 `keys` 在当前焦点上按序派发，
  A18 从 109 秒失败变为 24.4 秒通过，交互压测 **10/10** 首次满分。
- **跨平台一致性**：macOS/Linux 路径推导、POSIX 启动器脚本生成、
  扩展 ID 推导，全部用生产函数直接验证（不是抄一份逻辑）。
  这仍不能替代 macOS 实机验证（浏览器行为、扩展重载、native host
  握手都没在真机跑过）。
- **跨皮肤对比度审计** `scripts/skin-audit.mjs`：7 套皮肤 × 深浅两种模式，
  发现并修掉 ACP 一处真实缺陷（record 深色纸面按钮对比度 1.69）。
- **导航自愈改为边导航边轮询**：ACP 120 次导航 100% 成功且全部 ≤248ms，
  原 p99 为 38 秒。

## 十一、第四轮：ACP 前端调优与一次闭包回归

### 11.1 三个新的审计维度

此前只覆盖确定性布局度量（溢出、对比度、点击目标）。这轮补上
`scripts/ux-audit.mjs`（加载态、焦点管理、键盘可达、动效支持、语义结构）
与 `scripts/error-state-audit.mjs`（用 mockRoutes 把接口打成 500）。

基线结果：18 个路由在焦点可见、reduced-motion、h1、键盘可达上全部达标；
7 个路由在接口失败时都有可读提示，没有空白或卡在加载态。

### 11.2 修掉的两处真实 UX 缺陷

**错误信息暴露技术细节**。接口失败时界面直接渲染 SDK 拼的技术串：

```
Runtime request failed: GET /workbench/tasks?limit=25&offset=0 -> HTTP 500
处理建议：Check Runtime Host logs; retry after resolving the underlying error.
```

普通用户看到 HTTP 状态码、API 路径和英文排查建议，既看不懂也不知道下一步做什么。
在 `formatApiError` 这一层做用户化改写（SDK 的详细错误保留给调试）：

```
暂时读不到数据。请稍后重试；若持续出现，检查数据服务是否在运行。
（GET /workbench/tasks · HTTP 500）
```

顺带修掉两处绕过共用格式化函数、自己拼 "Runtime 处理失败（HTTP 500）" 的地方。

**项目列表缺页面级标题**。同一页面在两种状态下标题层级不一致：
回收站分支用 PageHeader（h1），项目分支只用 Section（h2），
于是项目视图没有任何一级标题，屏幕阅读器无法定位页面主题。

### 11.3 一次自己造成的回归

改用 `navigateWithHealing` 时，`captureInlinePreview` 与 `savePng`
被留在了顶层，而它们依赖的 `captureRawImage` 在 `createStagehandPairedBrowser`
内部。运行时抛 `captureRawImage is not defined`——**截图能力整个失效**，
交互压测从 10/10 掉到 6/10。

这个缺陷的隐蔽之处在于错误信息："未定义"看起来像拼写错误或漏了 import，
很难联想到是闭包作用域；而且它只在真正调用截图时才触发。

修法：把两个函数移回同一个闭包，并加断言三者深度一致的测试。

**更普遍的教训**：这已经是第二次踩到同类问题（第一次是 `maxTurns`
跨函数读取）。两次的错误信息都只是"未定义"，从信息本身看不出是作用域问题。
为此新增 `scripts/check-modules.mjs`，把"每个生产模块都能被成功导入、
关键导出真的可调用"接入 `test:mcp-unit` 作为第一道门。
静态扫描假阳性太多（字符串内容、模板占位、对象方法都会被误判），
直接加载模块更可靠。

### 11.4 红蓝对抗扩到十一种

新增恶意页面（脚本抛错并塞死主线程）、极深 DOM 与超长文本、
连续失败风暴。三种全部抵御，11/11。

## 十二、慢导航的根因与并发上限（2026-12-01 补充）

### 12.1 慢导航定位完成：不是页面，是空窗期探针

此前记录"慢导航仍间歇出现，触发条件尚未定位"。现在用 `scripts/nav-timing-probe.mjs`
逐阶段计时定位到了：

```
  raw evaluate#1 FAILED: main world not ready for frame 46FD2C70...  1016ms
  raw evaluate#2 FAILED: main world not ready for frame 46FD2C70...  1012ms
  raw evaluate#3 FAILED: main world not ready for frame 46FD2C70...  1013ms
  goto /tasks                                                          69ms
  post-evaluate                                                         9ms
```

**任务标签页创建时是 `about:blank`，它没有可求值的主世界**。在这个状态下
`Runtime.evaluate` 不是"慢"，而是**必然失败，且每次白等满 1 秒超时**。
而 goto 之后同一条 evaluate 只要 9ms。

压测慢一个数量级的原因就在这里：渲染确认循环每轮都要 evaluate，
每轮白付 1 秒。**用更多 CDP 请求去探测一个拥塞的 CDP，越探越慢。**

修法（三处，缺一不可）：

| 改动 | 作用 |
| --- | --- |
| `probeStartAfterMs`（默认 max(500, pollMs×1.5)） | 导航刚发出的空窗期完全不做探针；正常导航（几百 ms 返回）根本轮不到探针 |
| `evaluateWhenReady()` | 只在识别出"上下文未就绪"类错误时快速重试，其它错误立刻抛出 |
| 探针退避 + 状态变化即重置 | 页面毫无变化的僵局才退避；状态一推进就重置，避免"页面早就好了却在退避" |

实测效果：同样 31 次导航从 6 分钟以上降到 **58 秒**（约 1.9 次/秒），
全部 1020ms 左右，零失败。

### 12.2 并发的真实上限：`chrome.debugger` 是共享资源

用 `scripts/concurrent-soak.mjs` 测并发（每个 worker 一个独立任务）：

| 并发度 | 样本 | 失败 | 失败率 | 中位耗时 | 吞吐 |
| --- | --- | --- | --- | --- | --- |
| 1（串行） | 90 | 0 | 0% | 1020ms | ~1.9 次/秒 |
| 2 | 80 | 5 | 6.25% | 1476ms | 0.56 次/秒 |
| 3 | 90 | 4 | 4.44% | 2206ms | 0.61 次/秒 |

**并发不会提速，反而显著降低可靠性。** 失败集中出现（w0 与 w1 在同一轮 16、
相邻轮 17 同时失败），说明是共享资源层面的整体卡顿，而不是单任务问题。
指向 Chrome MV3 的 `chrome.debugger`：同一扩展对不同标签的 `sendCommand`
会互相排队，并发度上去后单条命令的排队时间超过调用方的超时预算。

失败分两类，性质不同：

- **"15 秒内没有渲染出内容"**：页面确实慢了，属于预算问题；
- **"The Stagehand extension did not respond"（45–51 秒）**：扩展真的卡住，
  这是并发下的真实故障，不是预算能解决的。

**结论：把并发当作提速手段是错的。** 需要吞吐时应该横向扩浏览器实例
（不同 Profile / 不同 Chrome 进程），而不是在同一浏览器里堆任务。

### 12.3 验证成本：99.99% 需要多少样本

`scripts/sample-size.mjs` 把这件事算清楚：

| 目标失败率 | 零失败所需样本（99% 置信） |
| --- | --- |
| ≤ 1% | 657 |
| ≤ 0.1% | 6,630 |
| ≤ 0.01% | **66,352** |

当前串行样本 480 次、2 次失败（点估计 0.42%，99% 置信上界 2.10%）。
**离 99.99% 还差两个数量级**，而且前提是先做到零失败。
继续堆样本之前必须先把失败清零，否则样本再多也压不下上界。

### 12.4 800 次压测基线与长尾的排除过程

`scripts/stability-soak.mjs --rounds 100`（800 次导航）的完整结果：

| 指标 | 数值 |
| --- | --- |
| 成功率 | **99.625%**（797/800） |
| 失败 | 3 次，全部 `The Stagehand extension did not respond`（53 秒） |
| median / p90 | **1048ms / 1299ms** |
| p99 | **37.7 秒** |
| 慢于 10 秒 | **54/800 = 6.75%** |

失败的 3 次全在 `/workflows`，但慢的分布不是——`/`、`/tasks`、`/assets`、`/design`
的 p99 同样在 36–42 秒。**慢是全局的偶发长尾，与具体页面无关。**

为定位这 6.75%，逐个排除了以下假设，全部否定：

| 假设 | 实验 | 结果 |
| --- | --- | --- |
| Service Worker 冷启动 | `sw-cold-start.mjs`：空闲 0/5/10/20/30/45 秒后发命令 | 全部 3–11ms，**否定** |
| CPU 争用 | 32 核机器上 Chrome 只占 3.1% | **否定** |
| 特定路由 | `/workflows` 单独打 6 次：72–311ms | **否定** |
| 路由切换顺序 | `repro-workflows-chain.mjs`：6 条前置链 | 0 次慢，**否定** |
| 后台标签节流 | `bg-throttle.mjs`：前台 32 次 vs 后台 32 次 | 两边 median 都 192ms，**否定** |
| 长跑累积退化 | 800 次按 10 轮分桶看慢的次数 | 每桶 4–7 次，完全均衡，**否定** |

唯一能观察到的规律是：**慢导航的耗时几乎等于它距上一条命令的间隔**
（26838ms←27s、15814ms←16s、53058ms←53s）。但 Service Worker 冷启动实验
直接否定了因果——空闲 45 秒后命令仍只要 8ms。

**尝试过但失败的兜底**：卡住 8 秒后重发一条同地址导航。
42 次样本里慢的比例 9.5%，**比不重发的 6.75% 还差**。
原因很清楚：慢在 CDP 的 `Page.navigate` 通道本身，重发只是再排一次队。
代码保留但默认关闭（`resendAfterMs = 0`），它对"命令丢了"这类故障仍然是对的。

**结论**：这 6.75% 的长尾在当前架构（扩展 + `chrome.debugger` 中继）下
无法从应用层消除。它不导致失败（800 次里只有 3 次失败，且都是 53 秒后超时），
所以正确的做法是**如实记录**，而不是继续加补救逻辑把复杂度堆上去。

同时补了一条必要的防护：`navigateWithHealing` 增加了与重发无关的硬性总时限。
重发会重置 `done`，"goto 自己抛超时"这条退出路径被抵消；若底层真的挂住
（不是抛超时），循环会永远转下去。

## 十三、Linux 真机验证（2026-12-01）

此前三端验证以代码路径审查与单元测试为主。这一轮在一台真实的 Debian 13
（x86_64，Node v26.13.1 便携版）上跑了实际检查，不是模拟：

**平台检查 9/9 通过**（`scripts/cross-platform-check.mjs`）：
- Native Messaging 目录正确落在 `~/.config/google-chrome/`、`~/.config/chromium/`、
  `~/.config/google-chrome-for-testing/`
- Local State 路径正确
- 三端模拟（darwin/linux/win32）形态全部正确，互不串味
- POSIX 启动器通过真实的 `sh -n` 语法解析

**启动器实机执行验证**（这一步模拟测不出来）：

```
$ ./launcher.sh
{"argv":["/tmp/aap-check/cfg.json","default"],"node":"v26.13.1"}
```

生成的脚本在真实 Linux 上可执行、参数正确落位、用对了 node 版本。

**回退链实机验证**——这一条对应之前修的"node 路径写死导致 nvm/Homebrew
升级后浏览器能力整体失效"：把主路径指向 `/nonexistent/nvm/v18/bin/node`，
启动器正确回退到 `/usr/local/bin/node` 并成功执行：

```
$ ./launcher-fb.sh
{"argv":["/tmp/aap-check/cfg.json","fallback-test"],"node":"v26.13.1"}
```

**仍缺 macOS 实机**：当前环境没有可访问的 Mac。
`macos-parity.test.mjs`（19 项）与 `cross-platform-check.mjs` 的 darwin 模拟
覆盖了路径推导与启动器生成，但"在 Mac 上真的跑起来"仍未验证。

## 十四、尚未解决

- 交互任务单例耗时 73-120s（每次操作一次模型调用），属正常开销。
- **并发下的扩展卡死尚未解决**：`chrome.debugger` 是共享资源，
  同一浏览器里堆并发任务会在某一刻整体无响应 45 秒以上。
  当前建议是串行使用；横向扩展需要独立浏览器实例。
- 跨平台验证以代码路径审查与单元测试为主，macOS 实机未跑。
  本轮补齐了 `macos-parity.test.mjs`（19 项）与 `cross-platform-check.mjs`
  的三端模拟，但仍是模拟而非实机。
