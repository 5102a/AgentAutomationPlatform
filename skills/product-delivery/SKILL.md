---
name: product-delivery
description: 互联网产品高并发三权分立研发 SOP：当使用 AAP 在无限 Token / 质量优先模式下交付纯前端、纯后端或前后端联调需求，需要冻结契约与 7 态状态矩阵、物理隔离红队测试、跨模型盲审与反过度设计审计、aap_browser_use 真机浏览器硬裁判、动态运行槽位池与持久化合流队列时加载。
---

# AAP 产品三权分立与高并发交付指南（product-delivery）

本 Skill 将「无限 Token + 多 Agent 真分权 + 一天并发多个前后端需求」沉淀为与 AAP 平台内核（L3）及声明式工作流（L2）严格对齐的可执行 SOP。

---

## 一、开启无限算力质量优先模式

当多模型 Token 充足时，通过环境变量切换路由策略，跳过「先 quick-fix 试错再升档」的串行延迟：

```bash
export AAP_ROUTING_POLICY=unlimited_quality
```

- 除极简 typo/注释微调外，`aap run` 与 `aap workflow recommend` 会直接优先路由至三权分立（`agent.separation-delivery.v1` / `agent.frontend-delivery.v1` / `agent.backend-delivery.v1`）或三级异构阶梯蜂群（`agent.tiered-swarm.v1`）。

---

## 二、按需求类型选型（内置工作流 + DAG 模板）

| 需求类型 | 单任务工作流 | 多节点并发 DAG 模板 | 核心硬裁判（Oracle） |
| :--- | :--- | :--- | :--- |
| **纯前端需求** | `agent.frontend-delivery.v1` | `aap deliver init "<目标>" --template frontend --out plan.json` | 7 态状态矩阵 + `aap_browser_use` 真机零报错与多视口截图 |
| **纯后端需求** | `agent.backend-delivery.v1` | `aap deliver init "<目标>" --template backend --out plan.json` | 物理隔离红队边界/并发/幂等/越权测试 + 独占测试库 Schema |
| **前后端联调** | `agent.separation-delivery.v1` | `aap deliver init "<目标>" --template fullstack --out plan.json` | 冻结契约总线 → 后端/前端(Mock)/红队 E2E 三路零等待并行 → 真实联调 E2E |
| **通用核心重构** | `agent.separation-delivery.v1` / `agent.tiered-swarm.v1` | `aap deliver init "<目标>" --template separation --out plan.json` | 3 路竞标融合 + 物理盲审 + 奥卡姆极简审计 |

---

## 三、立法阶段：冻结契约与前端 7 态状态矩阵

动工前**必须**完成契约冻结；存在真实业务歧义时，一次性通过 `needs_user_input` 打包上升到 `aap inbox`（Gate 1），严禁开发到一半反复打断人类。

### 1. 前端 7 态状态矩阵（纯前端 / 全栈必填）
每个页面或交互组件在 `contract` 阶段必须显式写出 7 种状态的预期行为：
1. **正常态（Normal）**：字段展示、排序/筛选默认值、主流程操作反馈。
2. **加载态（Loading）**：骨架屏 / Spinner / 按钮禁用态，防抖动布局偏移。
3. **空数据态（Empty）**：无记录或筛选无命中时的空态文案与引导操作。
4. **接口报错态（Error）**：4xx/5xx/超时时的错误提示与可重试入口，不得白屏。
5. **超长文案与极端数据（Overflow）**：长标题、超大数字、缺失可选字段时的截断与换行。
6. **权限不足态（Permission）**：无操作权限时的隐藏/禁用及服务端 403 兜底。
7. **快速连点与竞态（Debounce / Race）**：重复点击提交按钮不发重复写请求，快速切换 Tab 不出现旧响应覆盖新状态。

### 2. 前后端冻结契约总线（后端 / 全栈必填）
- 端点路径、HTTP Method、请求体与响应体 JSON Schema（明确必填/可选/可空字段与枚举值）。
- 错误码表与前端对应提示语义。
- 数据库变更的向后兼容策略（灰度窗口新老版本共存）与回滚步骤。
- 冻结后前后端并行：**前端依据冻结契约生成类型与高保真 Mock（含慢网/报错态），绝不干等后端写完**；联调阶段若字段不一致，一律以冻结契约为准，违约方整改。

---

## 四、三权分立硬约束（由 AAP 宿主物理落实）

以下约束已写入 AAP 内核（L3），无需靠 Prompt 祈祷模型自觉：

1. **红队写目录硬分权（`stage: redteam` + `pathGuard: "tests_only"`）**：
   - 红队测试节点与开发节点同步并行启动，只读冻结契约（`upstreamProjection: "contract_only"`），物理隔离看不到实现代码；
   - 宿主强拦截红队提交中的任何非测试文件；开发阶段不得私改红队验收用例。
2. **物理盲审隔离（`upstreamProjection: "blind_diff"`）**：
   - 评审节点收到的 `.aap-stage-input.json` 由宿主物理剥离 `develop` / `synthesize` 的 `summary` 与自证 `evidence`（标 `blindedByHost: true`），只给冻结契约 + 真实 `git diff`，根除同源附和（Sycophancy）。
3. **无证据不得否决（`requireP0Evidence: true`）**：
   - 每条 `p0Findings` 必须携带可核验的 `evidence`（复现命令、报错输出或具体反例）或 `contractRef`（违背的契约条款），空口挑刺会被宿主直接拒收。
4. **奥卡姆剃刀反过度设计审计（`product.review.simplicity` / `swarm.review.simplicity`）**：
   - 独立评审视角专门制衡无限算力下的过度抽象、顺手改无关文件与死代码，逐文件核问「这行改动是完成冻结契约所必需的吗？」。

---

## 五、前端真机浏览器硬裁判 SOP（`aap_browser_use`）

前端 `accept-browser` 与全栈 `e2e-accept` 阶段不得凭「代码看起来对」或「单测绿了」放行，必须按以下步骤用真实浏览器留证：

1. **绑定宿主分配的独占运行槽位（`runtimeSlot`）**：
   - 读取 `.aap-stage-input.json` 中的 `runtimeSlot`（`frontendPort`、`backendPort`、`previewPort`、`browserProfile`），避免与并发需求撞 `3000`/`8080` 端口。
2. **执行真机多路径核验**：
   - 用 `browser_inspect` 做确定性视觉与 DOM 检查，输出带编号标注的 PNG 截图（至少覆盖桌面宽屏与窄屏视口）。
   - 用 `browser_task` 逐条走通冻结状态矩阵的主流程、表单提交、快速连点防抖与异常态回退。
3. **硬断言零报错**：
   - 确认零 `console.error`、零未捕获异常、零预期外 `4xx`/`5xx` 网络请求。
   - 把截图绝对路径、实测 URL、断言结果与复现命令逐条写入回执 `criteria[].evidence`。

---

## 六、一天并发 N 个需求的异步工厂跑法

```bash
# 1. 为每个独立需求生成计划并启用持久化合流队列（--merge-queue）
aap deliver init "订单列表支持多维筛选与导出" --template fullstack --out plan-orders.json --json
aap deliver --plan plan-orders.json --integrate --merge-queue --report ./report-orders.md --json

# 2. 监控与回收动态运行槽位池（多任务端口/测试库/Chrome Profile 隔离）
aap slot list --json
aap slot reclaim --json

# 3. 查看并排干并发合流队列（自动基于最新 main Rebase + 重跑 finalVerify + 原子 CAS）
aap merge-queue list --json
aap merge-queue drain --json
# 若某单发生冲突或回归失败，修复后单独重试（不会阻塞其他无关需求合入）
aap merge-queue retry <itemId> --json && aap merge-queue drain --json

# 4. 每 30~60 分钟集中清理一屏压缩决策卡（Gate 1 签发契约 / Gate 2 证据终审）
aap inbox --json
```

---

## 七、熔断与反内耗纪律

- **自动返工熔断**：评审与修复之间仅对带客观证据的 **Blocker（P0）** 触发打回，风格类 P1 记账不阻断；达到返工上限立即带证据上升至 `aap inbox`，禁止无限拉扯。
- **收口即沉淀**：默认保持 `aap deliver` / `aap run` 的自动经验提炼开启，配合 `aap memory stats` 与 `aap dream run` 将高频踩坑固化回仓库与个人经验库。
