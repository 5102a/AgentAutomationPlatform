# 操作手册

[知识库入口](README.md) · [现行架构](architecture.md) · [CLI 手册](cli.md) · [Agent 工作方法](agent-workflow.md)

## 在新的本机环境启动

AAP 无需启动任何后台常驻服务或数据库。准备 Node.js `>=22.18.0`、pnpm（Windows 另需 `pythonw.exe` 保证后台无黑框）：

```text
pnpm install --frozen-lockfile --ignore-scripts
pnpm run setup
```

或分步执行：

```text
pnpm run build
pnpm aap update --source local --client all --json
pnpm aap doctor --fix --gc --json
```

如需以低上下文税单一入口接入 Claude Code / Codex：

```text
aap mcp install aap --client all --json
```

## 本机热切与正式发版

### 1. 日常开发本机热切（不推远端、秒级生效、随时可回滚）

- 仅改 MCP / 扩展 / Native Host：
  ```text
  aap update --source local --only mcp,extension,native-host --json
  ```
- 同时改了 CLI 或产品 Skill：
  ```text
  pnpm run build
  aap update --source local --client all --json
  ```
- 核对与清理：`aap doctor --fix --gc --json`；异常时执行 `aap update rollback --json`。

### 2. 正式 GitHub Releases 发版

完整流程见 [.agents/skills/release-and-rollback/SKILL.md](../.agents/skills/release-and-rollback/SKILL.md)：
1. 同步更新受影响组件版本（[package.json](../package.json)、`mcp/*/mcp.json`、`stagehand-extension/manifest.json`、`skills/aap/skill.json`）；
2. 通过全量静态门禁与测试：`pnpm run build && pnpm run check && pnpm run check:docs && pnpm run check:harness && pnpm test && pnpm run test:mcp-unit`；
3. 提交、打带注释 tag `v<version>` 并推送 `main` 与 tag，由 [.github/workflows/release.yml](../.github/workflows/release.yml) 自动打包校验发布。

## 数据目录、零运维自愈与隐私边界

所有运行态数据集中托管于 `~/.local/share/aap/`（可通过 `AAP_DATA_DIR` / `AAP_UPDATE_HOME` 覆写）：

- `state/aap.db`：单文件 SQLite WAL 状态内核（≤ 5 表：`operations`、`approvals`、`recipes`、`policy_rules`、`kv_meta`）。坏库时自动隔离为 `.corrupt.<ts>` 并重建。
- `leases/`：OS 跨进程文件租约锁，异常断电或进程强杀后按 `bootBucket`/死 PID 自动回收。
- `updates/`：不可变快照（自动裁剪仅留最近 5 个）、`current/*` 固定指针、`state.json`（双版本信封 + `.last-good` 备份）。
- `mcp/browser_task/` 与 `mcp/computer_use/`：脱敏 Trace、截图与录屏，内置 6h 滚动 GC 与 `aap doctor --gc` 配额回收。
- **永不外泄/不导出项**：`stagehand-native-*.json` 配对密钥、真实 Chrome `user-data` 登录态、本地 `.env`。

## 平台配置与验证回执

| 平台 | 运行前置 | 隐藏执行与隔离方式 | 当前验证状态 |
| --- | --- | --- | --- |
| Windows | Node `>=22.18.0`、Chrome、`pythonw.exe`、`.NET`（按需编译 `aap-desktop-helper.exe`） | [scripts/windows.pyw](../scripts/windows.pyw) + [mcp/stdio.pyw](../mcp/stdio.pyw) + `windowsHide: true` + Win32 Job Object | 实机验证（全量单测、Browser Benchmark、热切重载与 `windows-tree.test.ts` 通过） |
| macOS | Node `>=22.18.0`、Chrome、辅助功能与录屏权限；正式发布包自带预编译 `aap-desktop-helper`（`darwin-arm64` / `darwin-x64`），无需 Rust 工具链 | 原生 POSIX 进程组隔离 + `~/Applications/AAP Desktop Helper.app` 内的 `aap-desktop-helper` | 协议层单测、CI macOS job（`cargo test` / `cargo build --release` / App Bundle 签名 / `test:computer-mcp` 无 TCC 路径 / darwin installer 用例）与真机验收基线（smoke、指标、12 题最小题集，需 TCC 手动）通过，见 [macOS 真机验收基线](computer-use-spec.md#macos-真机验收基线) |
| Linux | Node `>=22.18.0`、Chrome / 隔离无头浏览器、X11/Wayland 桌面工具 | 原生 POSIX 进程组隔离 | 协议层与无头路径单测已覆盖，桌面真机按需补验 |
