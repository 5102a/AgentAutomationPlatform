---
name: release-and-rollback
description: 从已验收候选打包、校验、发布 GitHub Releases、本机热切激活或一键回滚时加载，含版本同步与核对命令。
---

# 发版与回滚（release-and-rollback）

## 触发条件

- 已通过独立验收的候选需要打标并发布到 GitHub Releases。
- 需要执行本机无感热切（同步 `updates/current/*` 与重载在线 Chrome 扩展）或回滚到前一稳定快照。

## 权威源码入口

| 事项 | 权威入口 |
| --- | --- |
| 统一打包与 SHA-256 校验 | [scripts/aap-bundle.mjs](../../../scripts/aap-bundle.mjs) |
| 本机更新引擎、热重载触发与快照回滚 | [src/cli/update-engine.ts](../../../src/cli/update-engine.ts) |
| 自动发版 CI 工作流 | [.github/workflows/release.yml](../../../.github/workflows/release.yml) |
| MCP 零断连热切与坏版本自动回滚监督器 | [mcp/supervisor.mjs](../../../mcp/supervisor.mjs) |
| 体检、自愈与滚动 GC | [src/cli/commands/doctor.ts](../../../src/cli/commands/doctor.ts) |
| 更新与回滚回归测试 | [tests/update.test.ts](../../../tests/update.test.ts) |

## 跨平台统一发版步骤（GitHub Releases + `aap update`）

1. 按语义化版本同步更新受影响组件的版本号：
   - CLI 与统一 Hub（`mcp/hub.mjs`）：[package.json](../../../package.json)
   - Browser MCP：`mcp/browser_task/mcp.json`
   - Computer MCP：`mcp/computer_use/mcp.json`
   - Chrome 扩展：`mcp/browser_task/stagehand-extension/manifest.json`
   - 产品 Skill：`skills/aap/skill.json`
2. 核对上下游同步与全套门禁通过：
   ```text
   pnpm run build
   pnpm run check
   pnpm run check:docs
   pnpm run check:harness
   pnpm test
   pnpm run test:mcp-unit
   ```
3. 提交变更，打带注释标签 `v<version>` 并推送 `main` 与标签；GitHub Actions `AAP Release` 自动执行打包、SHA-256 校验并发布 Release 资产。
4. 本机热切激活与核对：
   - 仅热切 MCP/扩展/Native Host：`aap update --source local --only mcp,extension,native-host --json`
   - 全量激活并刷新宿主配置：`aap update --source local --client all --json`
   - 体检核对：`aap doctor --fix --gc --json`
5. 回滚：`aap update rollback --json`（或指定 `--to v<version>`），引擎原子切回快照指针并自动触发扩展与 Supervisor 热重载。

## 禁止事项与边界红线

- 不得把 `.env`、真实 Chrome 登录态、配对密钥（`stagehand-native-*.json`）或用户本地状态打进发行包。
- 不得绕过 SHA-256 校验强行覆盖激活快照；坏版本加载失败时由 `supervisor.mjs` 自动拉黑回切。
- 未知状态的外部写操作（`effect: "unknown"`）在升级或回滚前必须先只读对账，不得盲目重放。
