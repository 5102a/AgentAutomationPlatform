# 演进宪章与当前路线

[知识库入口](README.md) · [现行架构](architecture.md) · [架构决策记录](decisions.md) · [工程 Harness 与上下文地图](harness.md) · [操作手册](operations.md)

AAP 聚焦 **Personal Agent 物理外骨骼** 定位：空闲态零常驻后台服务、顶层零第三方运行时依赖，以极简信任根与高可靠执行双肢体（Browser Use 与 Computer Use 同等重要）服务任意 MCP/CLI 宿主 Agent；配合 Browser Use 的 MV3 浏览器插件是第三能力面。

## 一、演进宪章（长期设计铁律）

任何新需求、重构与排期都必须先过本宪章；目标是让 AAP **随着前沿模型与宿主 Agent 能力提升而持续增值**，而不是被模型吞噬。

### 1. 能力布局与平台优先级

- **能力面并重**：**Browser Use（`aap_browser_use`）** 与 **Computer Use（`aap_computer_use`）同等重要，均为核心能力与重投入方向**；**浏览器插件（MV3 扩展 + Native Messaging Host）配合 Browser Use 使用**，把真实登录态 Chrome 标签页以 CDP 暴露给 `aap_browser_use`，未配对时可走隔离无头路径。
- **Computer Use 平台优先级**：**macOS 为第一优先平台，优先打磨 macOS 原生能力**；**Windows 保持现有稳健可用与无黑框基线**；**Linux 桌面显式声明未实现**。
- **写预演边界**：Web 侧做强 `dryRun` 网络写预演护盾；桌面侧保持克制，聚焦敏感窗口/控件拦截与策略审批，不强造重型桌面沙箱。

### 2. 九条核心演进准则

| 准则 | 核心要求 | 决策试金石 |
| --- | --- | --- |
| **1. 顺模型红利，不做模型替代品** | 核心投入聚焦强模型直驱的 L0/L1 原语（Shadow DOM/Iframe 穿透、受控只读探查 `probe`、声明式宏批处理含 `drag/upload/dialog/tab/eval_action`、精确失败现场）；内置 L2 Loop 定位为可选副驾/陌生多页委派器，不与前沿模型拼内部规划 Prompt。 | 如果明天模型视觉准确率 100%、价格降到 1/10，这个能力是更值钱还是变成冗余胶水？ |
| **2. 协议优先的执行分层** | 执行链路严格遵循 **`协议/DOM > 语义树(AX/UIA) > 像素视觉`**，能走 DOM/CDP/网络层的绝不降级到视觉坐标点按；只读侧放开受控表达力，写入侧不限死前端交互形式。 | 同一步操作能否不靠像素猜坐标、且在后台静默完成？ |
| **3. 人机共存——非侵入与人优先** | 运行在用户真实主力机上，优先后台静默执行（不抢焦点、无黑框、不污染剪贴板）；必须借用物理输入时极短占用并保留人工抢控硬熔断。 | 用户正常办公时，AAP 后台并跑多个任务是否几乎无感、绝不被打断？ |
| **4. 物理级安全外置——大脑与闸门分离** | 护栏长在**真实后端副作用边界**而非写死前端动作：只读探查经 CDP 403 网络熔断锁与凭证脱敏物理兜底；写入侧由智能 CDP `dryRun`（自动放行 GraphQL Query，拦截真实写变更与 WebSocket 写帧并绑定 `sideEffectHash`）+ `state-kernel.mjs` 副作用账本 + strict 防自批 + Elicitation 锁死破坏半径。 | 即使主 Agent 被提示词注入或自由交互前端，AAP 能否在协议出口层锁死破坏半径？ |
| **5. 原生多 Agent 并发安全** | 无状态读/隔离浏览原生高并发（Crash-Only）；有状态物理资源按最细粒度（Tab / 窗口 / 剪贴板）通过 OS 跨进程租约仲裁，死进程自动回收。 | 多个 Agent 并行调 AAP 时，会不会互抢鼠标、串剪贴板、互踢标签页或写坏状态？ |
| **6. 渐进式确定性 JIT 飞轮** | Action/Recipe 是优化的结果而非能力的边界：强模型负责探索与自愈，满足 Trace 频次/收益门槛的热路径沉淀为零 LLM L1 Recipe；靠**同构骨架合并 + 滑窗健康分 + TTL 自动归档/GC + 按域按需披露**防止膨胀，兼顾质量、时效性与通用性。 | 高频流程沉淀后能否长期保鲜、不膨胀上下文、失效即自动回退并原地自愈？ |
| **7. Agent-First 低税与闭环可观测** | 严守 `<5KB` 工具面与按需披露（`aap_discover`），返回紧凑结构化因果回执，并以全链路统一 Trace、自动根因诊断与版本回归分析（`trace-engine.mjs`）驱动迭代。 | 换一个新模型接入 AAP，仅靠工具描述 + `SKILL.md` + 返回 JSON/Trace 能否一次用对并自定位根因？ |
| **8. 跨宿主中立与梯度平台适配** | 不绑死单一宿主（Claude Code / Codex / T3 Code / Antigravity / 定时脚本），策略、配方与 Trace 跨宿主原地复用；三端统一上层契约，Computer Use 以 macOS 为首站优先打磨，Windows 保持稳健可用与无黑框基线，Linux 桌面显式声明未实现并显式暴露降级矩阵。 | 切换主 Agent 或平台时，已沉淀资产和调用习惯能否低成本迁移？ |
| **9. 零运维生命周期与自愈韧性** | 空闲态常驻进程 = 0、进程树净清理、零断连热切更新、坏版本自动拉黑回滚（`supervisor.mjs`）、`aap doctor --fix --gc` 一键自愈。 | 装完半年不管它，是否空闲零驻留、磁盘有界、升级不断对话、坏版自动回滚？ |

### 3. 刻意不做（Anti-Goals）

- **不做大脑与记忆**：不自建用户长期记忆库、对话历史管理、多 Agent 编排平台或独立聊天 UI。
- **不做常驻重服务**：不引入后台常驻守护进程、重型 Web Server 或重型数据库。
- **不做大而全重型桌面 RPA**：Computer Use 聚焦 macOS 优先的原生能力打磨与本机轻量原生执行，不强造重型桌面 RPA 或独立桌面沙箱。
- **不膨胀公开工具数**：新增能力优先增强现有原语或沉入 `aap_discover` 按需披露，避免拉高主 Agent 上下文税。

## 二、当前已落地的核心基线

| 能力域 | 现行实现 | 验收口径 |
| --- | --- | --- |
| **统一外骨骼 Hub 与热重载监督** | [mcp/hub.mjs](../mcp/hub.mjs)（10 核心工具 / `<5KB` Schema / 浏览器统一走 L2 `browser_task` / progress & cancel 透传 / Elicitation / `aap_recipe` / `aap_trace` 闭环）与 [mcp/supervisor.mjs](../mcp/supervisor.mjs)（零断连热切 + 崩溃自动拉黑回滚） | `mcp/shared/exoskeleton.test.mjs`、`mcp/supervisor.test.mjs` |
| **四原语分治存储与确定性 JIT 编译器** | `state/aap.db` 单文件 SQLite WAL（≤5 表，动作指纹绑定 + strict 防自批 + `recipe-compiler.mjs` 骨架哈希/质量评分/跨端 Trace 编译 + 同构合并 + 滑窗健康分 + TTL 归档与 `pruneRecipes` 防膨胀 GC）、OS 跨进程文件租约锁、双版本信封原子写 JSON、分片 JSONL + 滚动 GC | `mcp/shared/shared.test.mjs`、`mcp/shared/exoskeleton.test.mjs`、`aap doctor --fix --gc` |
| **全链路透明可观测与诊断引擎** | [mcp/shared/trace-engine.mjs](../mcp/shared/trace-engine.mjs)（Hub / Browser / Desktop / Runtime 全工具因果链 `parentTraceId`、自动根因诊断、阶段耗时拆分、Recipe JIT 晋升门槛候选、`--by-version` / `--compare` 版本回归对比） | `mcp/shared/trace-engine.test.mjs`、`tests/trace-version-and-optimizations.test.ts` |
| **Browser Use（核心能力：真实登录态 + 隔离无头）** | [mcp/browser_task/](../mcp/browser_task/mcp.json)（L0 Shadow/Iframe 穿透与受控只读 `probe` + CDP 403 写熔断锁、L1 `drag/upload/dialog/tab/eval_action` 下沉原语、智能 Web Dry-Run 写预演护盾（放行 GraphQL Query / 拦真实写变更 + `sideEffectHash`）、含手机验收的 74 题[常规 Benchmark](browser-use-spec.md#常规-browser-use-benchmark)、泳道头与接口 Mock） | `pnpm run test:mcp-unit`、`pnpm run test:browser-mcp` |
| **浏览器插件（配合 Browser Use：真实登录态配对）** | [mcp/browser_task/stagehand-extension/](../mcp/browser_task/stagehand-extension/)（MV3 扩展，AAP Stagehand Runtime）经 Native Messaging Host 配对，把真实登录态 Chrome 标签页以 CDP 暴露给 `aap_browser_use`；同时提供配对面板、Header Profile 与接口 Mock 配置；未配对时 Browser Use 走隔离无头路径 | `pnpm run test:mcp-unit`、`mcp/browser_task/stagehand-extension/*.test.mjs` |
| **Computer Use（核心能力：原生桌面控制，macOS 第一优先）** | [mcp/computer_use/](../mcp/computer_use/mcp.json)（macOS Rust Helper 第一优先打磨 / Windows C# Helper 稳健可用与无黑框基线、65 题原生 Benchmark、焦点锁与敏感窗口护栏；Linux 桌面显式声明未实现） | `pnpm run test:computer-mcp` |
| **极简本机 CLI 与统一热更新** | [src/cli/index.ts](../src/cli/index.ts)（`mcp` / `doctor` / `update` / `recipe` / `trace` / `version`）与 [scripts/aap-bundle.mjs](../scripts/aap-bundle.mjs) | `pnpm test`、`pnpm run check:harness` |

## 三、M1–M4 阶段演进验收状态（已收口至 `v0.1.102`）

本轮演进严格按上述宪章、Bitter Lesson 试金石与 [Browser Use 评测协议 v1.3](browser-eval-protocol.md) 防过拟合飞轮，全部四个里程碑已落地并通过实机验真：

| 里程碑 | 状态 | 核心落地与实机验收回执 |
| --- | --- | --- |
| **M1：封板与硬核建池** | 已完成 | 发布 `v0.1.101` 基线；Wave-2 盲测（12/12）轮换归档入回归池；新建 **Wave-3（12 `active-eval` `FW301–FW312` + 12 封存 `holdout` `FW313–FW324`）** 深水区题池，并收紧 [check-harness.mjs](../scripts/check-harness.mjs) 反过拟合红线。 |
| **M2：深水区感知与交互** | 已完成 | 落地无文字纯 SVG 图标激活态、`contenteditable` 值回显与后台失焦 `type` 兜底、多 Tab 新开 State Delta、安全纯样式层 `devtools({ action: 'inject_css' | 'clear_css' })`、CDP 被动 N+1 重复端点与慢请求性能遥测，以及零静态页延迟税的瞬态 Busy 自动收敛；Wave-3 `active-eval` 由 `11/12 (85.0)` 升至 `12/12 (100.0)` 后强制毕业，**Wave-3 一次性未见盲测（`FW313–FW324`）达成 `12/12 = 100.0`**，Core 65 守门回归 `65/65` 且 `P50` 降至 `10.9s`（`-22.4%` vs `v0.1.100`）。 |
| **M3：外轨真应用与 JIT 飞轮** | 已完成 | **REAL Bench v2** `active-eval` 16 题升至 **`15/16`（93.8 分，P50 62.1s）**、此前连续失败的 `v2.topwork-14` 随通用 SVG 图标态升级一举通过，叠加 `reserve` 2 题共 `17/18 (94.4%)`；修复上游 `ServiceNow/webarena-verified` Hard 258 `start_urls` 适配并完成 258/258 导出校验（活容器执行需 Docker 宿主）；实机跑通 Hub **Browser JIT 飞轮**：冷启动 L2 `6.49s` → `aap_recipe` 编译（质量分 100）→ 零 LLM `recipe_fast_path` **`187ms`（34.7× 提速 / 0 Token）** → DOM 漂移后零误写自动回退 L2 自愈。 |
| **M4：Trace 反哺与并发稳态** | 已完成 | 落地脱敏离线工具 [trace-to-eval.mjs](../mcp/browser_task/benchmarks/trace-to-eval.mjs)；补齐多 Agent 同 Profile 同路由串行 / 跨路由并行写隔离压测并根治 [cross-process-lease.mjs](../mcp/shared/cross-process-lease.mjs) 并发空锁 TOCTOU 竞态与错误码对齐；增加 `OS_BOUNDARY_HANDOFF` / `EXTERNAL_PROTOCOL_HANDOFF` 轻边界协同提示（保持 Hub 10 工具 / `<5KB` Schema 与 Computer Use 原生能力边界）。 |
