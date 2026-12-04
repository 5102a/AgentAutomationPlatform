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

## 关键验证入口

| 改动范围 | 核心测试文件 / 命令 |
| --- | --- |
| 共享存储与可靠性底座 | `mcp/shared/exoskeleton.test.mjs`、`mcp/shared/shared.test.mjs`、`mcp/supervisor.test.mjs` |
| Browser Use MCP 与扩展 | `pnpm run test:mcp-unit`、`pnpm run test:browser-mcp` |
| Computer Use MCP | `pnpm run test:computer-mcp` |
| CLI、热更新与静态门禁 | `tests/cli.test.ts`、`tests/update.test.ts`、`tests/harness.test.ts`、`tests/trace-version-and-optimizations.test.ts`、`tests/windows-tree.test.ts` |
| 文档与架构红线 | `pnpm run check:docs && pnpm run check:harness` |
