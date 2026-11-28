---
name: release-and-rollback
description: 从已验收候选打包、校验、激活或回滚本机不可变发行时加载，含停机顺序与核对命令。
---

# 发版与回滚（release-and-rollback）

## 触发条件

- 已通过独立验收的候选需要打包为不可变发行并切换上线。
- 需要核对线上实际运行的发行 SHA，或需要回滚到前一已验证发行。
- 需要补发版回执与验收记录。

通用目标工作、仅开发验证或尚未验收的候选不要走本 Skill。

## 权威源码入口

| 事项 | 权威入口 |
| --- | --- |
| 跨平台统一发版包（CLI/MCP/扩展/Skill） | [统一打包脚本](../../../scripts/aap-bundle.mjs)、[更新引擎](../../../src/cli/update-engine.ts)、[GitHub Release 工作流](../../../.github/workflows/release.yml) |
| 服务端本机不可变发行（打包/校验/激活/回滚） | [发行脚本](../../../scripts/aap-release.mjs)：`packRelease`、`verifyRelease`、`activateRelease`、`rollbackRelease`、`releaseStatus` |
| Windows 无控制台入口与发行启动 | [Windows 启动器](../../../scripts/windows.pyw)：`release` 分支、`active_release`、`AAP_RELEASE_SHA` |
| 线上版本与健康回执 | [HTTP 边界](../../../src/server/http.ts)：`GET /api/v1/version`、`GET /api/v1/health` |
| 停机、激活、回滚顺序 | [操作手册](../../../docs/operations.md) |
| 备份与跨环境恢复 | [备份程序](../../../scripts/aap-backup.mjs) |
| 验收记录位置 | [发布与验收历史](../../../docs/history/releases.md) |
| 发布相关回归 | [发行测试](../../../tests/release.test.ts) |

## 跨平台统一发版与热更新（GitHub Releases + `aap update`）

1. 按语义化版本同步更新受影响组件的版本号：`package.json`（CLI）、`mcp/browser_task/mcp.json`、`mcp/computer_use/mcp.json`、`mcp/browser_task/stagehand-extension/manifest.json`、`skills/aap/skill.json`。
2. 确认上下游同步：`skills/aap/SKILL.md`、`docs/cli.md`、测试与 `pnpm run check:docs && pnpm run check:harness && pnpm run check && pnpm run test:mcp-unit` 全绿。
3. 提交后打带注释 tag `v<version>` 并推送 `main` 与 tag；GitHub Actions `AAP Release` 自动打包校验并发布 Release 资产。
4. 本机激活与核对：`aap update --client all`（或 `--source local --version v<version> --client all`），随后执行 `aap doctor` 核对 CLI 垫片、`updates/current/mcp` 热重载指针、扩展重载、Native Host 固定路径与客户端配置；回滚执行 `aap update rollback`。

## 服务端本机不可变发行分步规范

1. 确定目标 40 位小写 Git SHA，并确认该 SHA 就是打包检出的 `HEAD` 且工作区干净；`packRelease` 会拒绝不符或脏的检出。
2. 先在干净检出完成构建（`build`），再打包。发行只包含 `dist`、`packages/*/dist`、`packages/*/package.json`、`migrations`、`package.json` 与 `pnpm-lock.yaml`。
3. `release pack --sha <SHA>`。已存在的发行目录不会被覆盖，重复打包会直接报错。
4. `release verify --sha <SHA>`。逐文件核对清单、SHA-256、固定 `@aap/core`、`@aap/sdk` 编译产物、依赖锁与共享运行根。
5. 优雅停机：`stop`，等待服务退出，避免在途 Worker 被强杀。
6. `release activate --sha <SHA>`。它会先校验再原子写 `.local/releases/active.json`，保留 `previousSha` 并追加 `history.jsonl`。
7. `start` 后核对：`GET /api/v1/version` 返回的 `release` 必须等于目标 SHA，`GET /api/v1/health` 返回 `ok: true`；再在同一真实 Trace 上复验候选改善与回归项。
8. 回滚：`stop` → `release rollback` → `start`。回滚只移动受控指针，不改数据库、在途工单或已交付产物；回滚前先对账已受理的外部动作。
9. 把基线、候选、线上 SHA、环境、实际检查、未验项追加到 [发布与验收历史](../../../docs/history/releases.md)，并更新受影响的文档。

## 验证命令

```text
pythonw.exe scripts/windows.pyw release pack --sha <40位提交SHA>
pythonw.exe scripts/windows.pyw release verify --sha <40位提交SHA>
pythonw.exe scripts/windows.pyw release status
pythonw.exe scripts/windows.pyw stop
pythonw.exe scripts/windows.pyw release activate --sha <40位提交SHA>
pythonw.exe scripts/windows.pyw start
pythonw.exe scripts/windows.pyw release rollback
```

- 只读核对发行：`GET /api/v1/version`、`GET /api/v1/health`，或 SDK 的 `getRelease()`。
- Windows 上打包需要 `AAP_RSI_GIT` 与 `AAP_RSI_PYTHONW` 指向绝对路径，Git 通过启动器的 `exec-argv` 隐藏执行。

## 禁止事项与边界红线

- 不得覆盖已存在的发行目录，也不得手工编辑 `release.json`、`active.json` 或 `history.jsonl`。
- 不得把 `.env`、数据目录、模型凭据或用户文件打进发行；发行全程不访问远端。
- 不得用 shell 字符串拼接启动命令，必须走 `pythonw.exe scripts/windows.pyw` 与 `CREATE_NO_WINDOW` 的隐藏链。
- 不得在未停机时切换发行指针，也不得跳过 `verify` 直接 `activate`。
- 回滚不得触碰数据库结构、已交付产物与幂等回执；迁移兼容性由迁移自身的追加规则保证。
- 未知的外部派单回执只做对账，不得为了“恢复”而重发请求。
- ACP 的成片确认、发布与付款仍由 ACP 权威入口处理。
