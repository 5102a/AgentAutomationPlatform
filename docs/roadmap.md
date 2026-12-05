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
| **1. 顺模型红利，不做模型替代品** | 核心投入聚焦强模型直驱的 L0/L1 原语（Shadow DOM/Iframe 穿透、受控只读探查 `probe`、声明式宏批处理含 `drag/upload/dialog/tab/eval_action`、精确失败现场）；内置 L2 Loop 定位为可选副驾/陌生多页委派器，不与前沿模型拼内部规划 Prompt。 | 如果明天模型视觉准确率 100%、价格降到 1/10，这个能力是更值钱还是变成冗余胶水？ |
| **2. 协议优先的执行分层** | 执行链路严格遵循 **`协议/DOM > 语义树(AX/UIA) > 像素视觉`**，能走 DOM/CDP/网络层的绝不降级到视觉坐标点按；只读侧放开受控表达力，写入侧不限死前端交互形式。 | 同一步操作能否不靠像素猜坐标、且在后台静默完成？ |
| **3. 人机共存——非侵入与人优先** | 运行在用户真实主力机上，优先后台静默执行（不抢焦点、无黑框、不污染剪贴板）；必须借用物理输入时极短占用并保留人工抢控硬熔断。 | 用户正常办公时，AAP 后台并跑多个任务是否几乎无感、绝不被打断？ |
| **4. 物理级安全外置——大脑与闸门分离** | 护栏长在**真实后端副作用边界**而非写死前端动作：只读探查经 CDP 403 网络熔断锁与凭证脱敏物理兜底；写入侧由智能 CDP `dryRun`（自动放行 GraphQL Query，拦截真实写变更与 WebSocket 写帧并绑定 `sideEffectHash`）+ `state-kernel.mjs` 副作用账本 + strict 防自批 + Elicitation 锁死破坏半径。 | 即使主 Agent 被提示词注入或自由交互前端，AAP 能否在协议出口层锁死破坏半径？ |
| **5. 原生多 Agent 并发安全** | 无状态读/隔离浏览原生高并发（Crash-Only）；有状态物理资源按最细粒度（Tab / 窗口 / 剪贴板）通过 OS 跨进程租约仲裁，死进程自动回收。 | 多个 Agent 并行调 AAP 时，会不会互抢鼠标、串剪贴板、互踢标签页或写坏状态？ |
| **6. 渐进式确定性 JIT 飞轮** | Action/Recipe 是优化的结果而非能力的边界：强模型负责探索与自愈，满足 Trace 频次/收益门槛的热路径沉淀为零 LLM L1 Recipe；靠**同构骨架合并 + 滑窗健康分 + TTL 自动归档/GC + 按域按需披露**防止膨胀，兼顾质量、时效性与通用性。 | 高频流程沉淀后能否长期保鲜、不膨胀上下文、失效即自动回退并原地自愈？ |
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
| **统一外骨骼 Hub 与热重载监督** | [mcp/hub.mjs](../mcp/hub.mjs)（9 核心工具 / `<4.5KB` Schema / 浏览器统一走 L2 `browser_task` / progress & cancel 透传 / Elicitation / `aap_recipe` / `aap_trace` 闭环）与 [mcp/supervisor.mjs](../mcp/supervisor.mjs)（零断连热切 + 崩溃自动拉黑回滚） | `mcp/shared/exoskeleton.test.mjs`、`mcp/supervisor.test.mjs` |
| **四原语分治存储与确定性 JIT 编译器** | `state/aap.db` 单文件 SQLite WAL（≤5 表，动作指纹绑定 + strict 防自批 + `recipe-compiler.mjs` 骨架哈希/质量评分/跨端 Trace 编译 + 同构合并 + 滑窗健康分 + TTL 归档与 `pruneRecipes` 防膨胀 GC）、OS 跨进程文件租约锁、双版本信封原子写 JSON、分片 JSONL + 滚动 GC | `mcp/shared/shared.test.mjs`、`mcp/shared/exoskeleton.test.mjs`、`aap doctor --fix --gc` |
| **全链路透明可观测与诊断引擎** | [mcp/shared/trace-engine.mjs](../mcp/shared/trace-engine.mjs)（Hub / Browser / Desktop / Runtime 全工具因果链 `parentTraceId`、自动根因诊断、阶段耗时拆分、Recipe JIT 晋升门槛候选、`--by-version` / `--compare` 版本回归对比） | `mcp/shared/trace-engine.test.mjs`、`tests/trace-version-and-optimizations.test.ts` |
| **Browser Use（核心主力：真实登录态 + 隔离无头）** | [mcp/browser_task/](../mcp/browser_task/mcp.json)（MV3 Chrome 扩展、Native Host、L0 Shadow/Iframe 穿透与受控只读 `probe` + CDP 403 写熔断锁、L1 `drag/upload/dialog/tab/eval_action` 下沉原语、智能 Web Dry-Run 写预演护盾（放行 GraphQL Query / 拦真实写变更 + `sideEffectHash`）、65 题分层 Benchmark、泳道头与接口 Mock） | `pnpm run test:mcp-unit`、`pnpm run test:browser-mcp` |
| **Computer Use（轻量补充：原生桌面控制）** | [mcp/computer_use/](../mcp/computer_use/mcp.json)（macOS Rust Helper / Windows C# Helper、65 题原生 Benchmark、焦点锁与敏感窗口护栏） | `pnpm run test:computer-mcp` |
| **极简本机 CLI 与统一热更新** | [src/cli/index.ts](../src/cli/index.ts)（`mcp` / `doctor` / `update` / `recipe` / `trace` / `version`）与 [scripts/aap-bundle.mjs](../scripts/aap-bundle.mjs) | `pnpm test`、`pnpm run check:harness` |

## 三、下阶段演进方向（M1–M4 里程碑 · 依宪章收敛）

下阶段高 ROI 事项严格按上述宪章、Bitter Lesson 试金石与 [Browser Use 评测协议 v1.3](browser-eval-protocol.md) 防过拟合飞轮推进，分四个里程碑收口：

| 里程碑 | 核心目标 | 关键交付与验收口径 |
| --- | --- | --- |
| **M1：封板与硬核建池** | 稳落 `v0.1.101` 基线并打破浅题饱和区 | 发版 `v0.1.101`（CDP 零远端写边界 + Loop Guard + 静态前缀 KV Cache + 透明 Browser Recipe Fast-Path + 表单校验/虚拟表感知）；归档 Wave-2 盲测并新建 **Wave-3（12 `active-eval` + 12 `holdout`）** 深水区题池，聚类 REAL Bench 残余短板。 |
| **M2：深水区感知与交互** | State over Action 底层升级（不增工具数） | 图标/SVG 激活态语义化、富文本/块级编辑器原生通道、多 Tab 新开 State Delta 与乐观回滚收敛、Canvas 局部标尺与 N+1 慢请求性能审计原语；Wave-3 `active-eval` 毕业 + 一次性 `holdout` 盲测验真。 |
| **M3：外轨真应用与 JIT 飞轮** | 验证外部跨站泛化并打通零 LLM 热路径 | 跑通 REAL Bench 残余与 WebArena-Verified Hard 258 适配闭环；实机验证 `aap_trace -> aap_recipe(browser) -> browser_task(recipe fast-path) -> 漂移自愈回退 L2` 端到端飞轮（热路径 `< 3s` / `0 Token`）。 |
| **M4：Trace 反哺与并发稳态** | 生产故障自动沉淀为回归防线 | 落地 **Trace-to-Eval** 脱敏模板反哺工具、多 Agent 同 Profile 同路由/跨路由写并发混沌回归，以及 Browser × Computer Use 轻边界协同提示（macOS 优先 > Windows 稳健 > Linux 基础兼容，不做重型桌面扩张）。 |
