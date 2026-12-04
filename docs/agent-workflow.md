# Agent 工作方法

[知识库入口](README.md) · [工程 Harness 与上下文地图](harness.md) · [现行架构](architecture.md) · [操作手册](operations.md)

## 基本原则

1. **先查实再动手**：修改前先读入口源码与所有调用方；能用测试、日志或真实 Trace 核实的问题不做臆断。
2. **严守无状态/有状态分层**：
   - 读操作、计算与沙箱走纯无状态路径，绝不写锁、绝不落库；
   - 副作用写操作必须走幂等账本（`operations`），超时或异常绝不自动重发；
   - 跨进程资源互斥一律走 [mcp/shared/cross-process-lease.mjs](../mcp/shared/cross-process-lease.mjs) 文件租约锁。
3. **以真实 Trace 驱动改进**：用 `aap trace analyze --by-version --json` 定位最高频失败簇，优先修复根因并补充对应单测或混沌测试，禁止针对 Benchmark 用例 ID 写特判。
4. **上下游同步收口**：代码、测试、打包白名单（[scripts/aap-bundle.mjs](../scripts/aap-bundle.mjs)）、产品 Skill（[skills/aap/SKILL.md](../skills/aap/SKILL.md)）与文档在同一变更中完成。

## Codex 并行开发

每个需求在同一项目下新建一个 Codex 聊天，发送首条需求前选 **Worktree** 和对应基线分支。主会话负责验收条件、任务分派和汇总。

复用内置 `explorer` 查调用链、`worker` 实现，使用项目角色 `reviewer` 审查、`qa` 验收。每个主会话最多同时打开 3 个子智能体，同一角色可在多个需求中分别调用。同一 worktree 内给并行写入者划分互不重叠的文件，涉及同一文件时安排单人修改。

共享 Chrome Profile、物理桌面、固定端口和本机热切目标的验收由主会话安排串行。

在 Codex **设置 → Worktrees** 把本机工作树根目录放在与 pnpm 缓存相同的磁盘。新建需求聊天时选用 **AAP** 本地环境，创建后按根目录锁文件安装依赖。MCP 子目录仍按各自的锁文件安装，见 [MCP 目录](../mcp/README.md)。新建 AAP worktree 时选 **AAP** 本地环境，按锁文件安装依赖并优先复用本机 pnpm 缓存。每个 worktree 有自己的 `node_modules`。Windows 使用 `pythonw.exe` 和仓库的隐藏执行入口。

仓库根目录的 `.worktreeinclude` 只复制本地托管 worktree 创建时需要的忽略文件。目前列出 `.env`，各 worktree 获得一份独立副本。需要从主目录更新配置时，按需重新复制指定文件。新增条目时使用精确路径。

## 关键验证入口

| 改动范围 | 核心测试文件 / 命令 |
| --- | --- |
| 共享存储与可靠性底座 | `mcp/shared/exoskeleton.test.mjs`、`mcp/shared/shared.test.mjs`、`mcp/supervisor.test.mjs` |
| Browser Use MCP 与扩展 | `pnpm run test:mcp-unit`、`pnpm run test:browser-mcp` |
| Computer Use MCP | `pnpm run test:computer-mcp` |
| CLI、热更新与静态门禁 | `tests/cli.test.ts`、`tests/update.test.ts`、`tests/harness.test.ts`、`tests/trace-version-and-optimizations.test.ts`、`tests/windows-tree.test.ts` |
| 文档与架构红线 | `pnpm run check:docs && pnpm run check:harness` |
