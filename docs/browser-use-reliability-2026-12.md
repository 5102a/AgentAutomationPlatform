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

## 七、尚未解决

- 交互任务单例耗时 73-110s（每次操作一次模型调用），属正常开销。
- ACP 的 `/videos`（10.4s）与 `/screenwriting`（7.2s）在 dev 模式下首次加载偏慢，
  属于 Vite 开发模式的数据加载开销，未做针对性优化。
- 跨平台验证以代码路径审查与单元测试为主，macOS 实机未跑。
