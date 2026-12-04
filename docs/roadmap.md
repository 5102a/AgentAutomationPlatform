# 当前路线与演进目标

[知识库入口](README.md) · [现行架构](architecture.md) · [工程 Harness 与上下文地图](harness.md) · [操作手册](operations.md)

AAP 聚焦 **Personal Agent 物理外骨骼** 定位：空闲态零常驻后台服务、顶层零第三方运行时依赖，以极简信任根与高可靠双肢体（Browser Use + Computer Use）服务任意 MCP 宿主 Agent。

## 当前已落地的核心基线

| 能力域 | 现行实现 | 验收口径 |
| --- | --- | --- |
| **统一外骨骼 Hub 与热重载监督** | [mcp/hub.mjs](../mcp/hub.mjs)（11 核心工具 / `<5KB` Schema / progress & cancel 透传 / Elicitation / `aap_recipe` 闭环）与 [mcp/supervisor.mjs](../mcp/supervisor.mjs)（零断连热切 + 崩溃自动拉黑回滚） | `mcp/shared/exoskeleton.test.mjs`、`mcp/supervisor.test.mjs` |
| **四原语分治存储与确定性编译器** | `state/aap.db` 单文件 SQLite WAL（≤5 表，动作指纹绑定 + strict 防自批 + `recipe-compiler.mjs` 跨端 Trace 编译与回放断言）、OS 跨进程文件租约锁、双版本信封原子写 JSON、分片 JSONL + 滚动 GC | `mcp/shared/shared.test.mjs`、`mcp/shared/exoskeleton.test.mjs`、`aap doctor --fix --gc` |
| **Browser Use（真实登录态 + 隔离无头）** | [mcp/browser_task/](../mcp/browser_task/mcp.json)（MV3 Chrome 扩展、Native Host、Web Dry-Run 写预演护盾、65 题分层 Benchmark、泳道头与接口 Mock） | `pnpm run test:mcp-unit`、`pnpm run test:browser-mcp` |
| **Computer Use（原生桌面控制）** | [mcp/computer_use/](../mcp/computer_use/mcp.json)（Windows C# / macOS Rust Helper、65 题原生 Benchmark、焦点锁与敏感窗口护栏） | `pnpm run test:computer-mcp` |
| **极简本机 CLI 与统一热更新** | [src/cli/index.ts](../src/cli/index.ts)（`mcp` / `doctor` / `update` / `recipe` / `trace` / `version`）与 [scripts/aap-bundle.mjs](../scripts/aap-bundle.mjs) | `pnpm test`、`pnpm run check:harness` |

## 下阶段演进重点

1. **配方飞轮深化（L2 → L1 自动沉淀）**：扩充 `aap recipe compile-from-trace` 对跨页 Browser 与复杂 Desktop 轨迹的参数化提取与断言生成，降低高频重复任务对视觉模型的依赖。
2. **三端真机对等验收**：在 Windows 全绿基线上，持续补齐 macOS（Rust Helper 窗口管理/标注）与 Linux（X11/Wayland AT-SPI 后端及无头浏览器扩展重载）的真机回归回执。
3. **真实 Trace 驱动的持续可靠性收敛**：依托 `aap trace analyze --by-version --json` 持续按版本追踪失败根因簇与 P95 延迟，用混沌单测固化每一类真实故障修复。
