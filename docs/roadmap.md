# 演进宪章与当前路线

[知识库入口](README.md) · [现行架构](architecture.md) · [架构决策记录](decisions.md) · [工程 Harness 与上下文地图](harness.md) · [操作手册](operations.md)

AAP 聚焦 **Personal Agent 物理外骨骼** 定位：空闲态零常驻后台服务、顶层零第三方运行时依赖，以极简信任根与高可靠执行双肢体（Browser Use 主力 + Computer Use 轻量补充）服务任意 MCP/CLI 宿主 Agent。

## 一、演进宪章（长期设计铁律）

任何新需求、重构与排期都必须先过本宪章；目标是让 AAP **随着前沿模型与宿主 Agent 能力提升而持续增值**，而不是被模型吞噬。

### 1. 战场权重与投入梯度

- **场景权重**：**Browser Use（绝对主力，重投入）** > **Computer Use（轻量补充，够用即可，不做重）**。
- **Desktop 三端梯度**：**macOS（原生 AX 能力最全、效率优先）** > **Windows（稳健可用、无黑框基线）** > **Linux（基础契约兼容、按需显式降级）**。
- **写预演边界**：Web 侧做强 `dryRun` 网络写预演护盾；桌面侧保持克制，聚焦敏感窗口/控件拦截与策略审批，不强造重型桌面沙箱。

### 2. 九条核心演进准则

| 准则 | 核心要求 | 决策试金石 |
| --- | --- | --- |
| **1. 顺模型红利，不做模型替代品** | 核心投入聚焦强模型直驱的 L0/L1 原语（高信噪比感知、声明式宏批处理、精确失败现场）；内置 L2 Loop 定位为可选副驾/省 Token 委派器，不与前沿模型拼内部规划 Prompt。 | 如果明天模型视觉准确率 100%、价格降到 1/10，这个能力是更值钱还是变成冗余胶水？ |
| **2. 协议优先的执行分层** | 执行链路严格遵循 **`协议/DOM > 语义树(AX/UIA) > 像素视觉`**，能走 DOM/CDP/网络层的绝不降级到视觉坐标点按。 | 同一步操作能否不靠像素猜坐标、且在后台静默完成？ |
| **3. 人机共存——非侵入与人优先** | 运行在用户真实主力机上，优先后台静默执行（不抢焦点、无黑框、不污染剪贴板）；必须借用物理输入时极短占用并保留人工抢控硬熔断。 | 用户正常办公时，AAP 后台并跑多个任务是否几乎无感、绝不被打断？ |
| **4. 物理级安全外置——大脑与闸门分离** | 高危写操作（提交、外发、付款、删除、敏感窗口/凭证）由 AAP 进程外物理闸门拦截（`state-kernel.mjs` 副作用账本 + 动作指纹 + strict 防自批 + Web `dryRun` + Elicitation），不依赖主 Agent 提示词自觉。 | 即使主 Agent 被提示词注入或产生幻觉，AAP 能否在物理层锁死破坏半径？ |
| **5. 原生多 Agent 并发安全** | 无状态读/隔离浏览原生高并发（Crash-Only）；有状态物理资源按最细粒度（Tab / 窗口 / 剪贴板）通过 OS 跨进程租约仲裁，死进程自动回收。 | 多个 Agent 并行调 AAP 时，会不会互抢鼠标、串剪贴板、互踢标签页或写坏状态？ |
| **6. 渐进式确定性飞轮** | 强模型负责首跑探索与异常自愈，高频稳定路径低摩擦沉淀为零 LLM、毫秒级、带断言的 L1 Recipe；页面/软件小改版时支持局部断点自愈并演进配方版本。 | 高频流程第 1 次探索跑通后，后续能否转为秒级、零额外模型调用且可自动验真？ |
| **7. Agent-First 低税与闭环可观测** | 严守 `<5KB` 工具面与按需披露（`aap_discover`），返回紧凑结构化因果回执，并以全链路统一 Trace、自动根因诊断与版本回归分析（`trace-engine.mjs`）驱动迭代。 | 换一个新模型接入 AAP，仅靠工具描述 + `SKILL.md` + 返回 JSON/Trace 能否一次用对并自定位根因？ |
| **8. 跨宿主中立与梯度平台适配** | 不绑死单一宿主（Claude Code / Codex / T3 Code / Antigravity / 定时脚本），策略、配方与 Trace 跨宿主原地复用；三端统一上层契约，按 `macOS > Windows > Linux` 梯度投入并显式暴露降级矩阵。 | 切换主 Agent 或平台时，已沉淀资产和调用习惯能否低成本迁移？ |
| **9. 零运维生命周期与自愈韧性** | 空闲态常驻进程 = 0、进程树净清理、零断连热切更新、坏版本自动拉黑回滚（`supervisor.mjs`）、`aap doctor --fix --gc` 一键自愈。 | 装完半年不管它，是否空闲零驻留、磁盘有界、升级不断对话、坏版自动回滚？ |

### 3. 刻意不做（Anti-Goals）

- **不做大脑与记忆**：不自建用户长期记忆库、对话历史管理、多 Agent 编排平台或独立聊天 UI。
- **不做常驻重服务**：不引入后台常驻守护进程、重型 Web Server 或重型数据库。
- **不做大而全重型桌面 RPA**：Computer Use 坚持轻、快、稳、够用，不在桌面端投入过重工程。
- **不膨胀公开工具数**：新增能力优先增强现有原语或沉入 `aap_discover` 按需披露，避免拉高主 Agent 上下文税。

## 二、当前已落地的核心基线

| 能力域 | 现行实现 | 验收口径 |
| --- | --- | --- |
| **统一外骨骼 Hub 与热重载监督** | [mcp/hub.mjs](../mcp/hub.mjs)（11 核心工具 / `<5KB` Schema / progress & cancel 透传 / Elicitation / `aap_recipe` / `aap_trace` 闭环）与 [mcp/supervisor.mjs](../mcp/supervisor.mjs)（零断连热切 + 崩溃自动拉黑回滚） | `mcp/shared/exoskeleton.test.mjs`、`mcp/supervisor.test.mjs` |
| **四原语分治存储与确定性编译器** | `state/aap.db` 单文件 SQLite WAL（≤5 表，动作指纹绑定 + strict 防自批 + `recipe-compiler.mjs` 跨端 Trace 编译与回放断言）、OS 跨进程文件租约锁、双版本信封原子写 JSON、分片 JSONL + 滚动 GC | `mcp/shared/shared.test.mjs`、`mcp/shared/exoskeleton.test.mjs`、`aap doctor --fix --gc` |
| **全链路透明可观测与诊断引擎** | [mcp/shared/trace-engine.mjs](../mcp/shared/trace-engine.mjs)（Hub / Browser / Desktop / Runtime 全工具因果链 `parentTraceId`、自动根因诊断、阶段耗时拆分、Recipe 候选推荐、`--by-version` / `--compare` 版本回归对比） | `mcp/shared/trace-engine.test.mjs`、`tests/trace-version-and-optimizations.test.ts` |
| **Browser Use（核心主力：真实登录态 + 隔离无头）** | [mcp/browser_task/](../mcp/browser_task/mcp.json)（MV3 Chrome 扩展、Native Host、Web Dry-Run 写预演护盾、65 题分层 Benchmark、泳道头与接口 Mock） | `pnpm run test:mcp-unit`、`pnpm run test:browser-mcp` |
| **Computer Use（轻量补充：原生桌面控制）** | [mcp/computer_use/](../mcp/computer_use/mcp.json)（macOS Rust Helper / Windows C# Helper、65 题原生 Benchmark、焦点锁与敏感窗口护栏） | `pnpm run test:computer-mcp` |
| **极简本机 CLI 与统一热更新** | [src/cli/index.ts](../src/cli/index.ts)（`mcp` / `doctor` / `update` / `recipe` / `trace` / `version`）与 [scripts/aap-bundle.mjs](../scripts/aap-bundle.mjs) | `pnpm test`、`pnpm run check:harness` |

## 三、下阶段演进方向（依宪章收敛）

下阶段高 ROI 事项将严格按上述宪章与战场权重推导并落地，聚焦三条主线：

1. **Browser Use 主战场强化（顺模型红利 + 协议/DOM 优先）**：围绕强模型直驱的 L0/L1 原语（`browser_extract` / `browser_batch`）、真实登录态跨页 `aap_recipe` 确定性沉淀与漂移自愈，以及多 Agent 细粒度并发隔离持续深化。
2. **Computer Use 轻量够用闭环（macOS > Windows > Linux）**：优先保障 macOS 原生 AX 后台效率与高频场景闭环，保持 Windows 无黑框稳健基线，Linux 维持基础契约与显式降级，不做重型桌面扩张。
3. **Trace 驱动的持续可靠性收敛**：依托 `aap trace analyze --by-version` / `--compare` 追踪真实高频失败簇与 P95 延迟，用可复现单测固化每一类真实故障修复。
