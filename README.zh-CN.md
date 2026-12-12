# AAP — Personal Agent 物理外骨骼（Agent Automation Platform）

> 面向任意 Personal Agent 的跨宿主**物理外骨骼与确定性执行外挂** — 真实登录态浏览器操作、原生桌面软件控制、零模型确定性配方回放与副作用幂等安全护栏。

[English README](README.md) · [使用指南](docs/usage-guide.md) · [项目知识库](docs/README.md) · [CLI 手册](docs/cli.md) · [现行架构](docs/architecture.md) · [安全说明](SECURITY.md) · [贡献指南](CONTRIBUTING.md) · [更新日志](CHANGELOG.md) · [行为准则](CODE_OF_CONDUCT.md)

---

## 核心特性

支持 **Claude Code、Claude Desktop、Codex、Cursor、Windsurf、VS Code、Antigravity、Pi、OMP** 等任意 MCP 客户端：

- **零常驻后台服务、零数据库守护、零根运行时依赖**：空闲态常驻后台进程为 `0`，数据完全留在本机 `~/.local/share/aap/`。
- **超低上下文税 + 零断连热重载**：统一入口 [mcp/hub.mjs](mcp/hub.mjs) 仅暴露 10 个核心工具（`< 5KB` Schema），由 [mcp/supervisor.mjs](mcp/supervisor.mjs) 托管实现不断线热切与异常自动回滚。
- **L0 / L1 零 API Key 开箱即用**：只读提取、红框视觉验收、确定性批处理宏与零模型配方回放无需配置任何子模型凭据。
- **可选 L2 自治子模型（标准 Anthropic Messages API 兼容）**：直接支持 `ANTHROPIC_API_KEY` / `ANTHROPIC_BASE_URL` / `AAP_GATEWAY_URL` / `AAP_MODEL` 环境变量或 `local.json`，兼容官方 Anthropic API、OpenRouter、LiteLLM 及任意自建代理。
- **真实 Chrome 登录态配对 + Header Profile 隔离管理**：通过 MV3 扩展 + Native Messaging Host 复用你本机已登录 Chrome Profile；任务页收敛在独立 `AAP` 分组并带状态外置自动清理，手动看页与 MCP 任务 Header 物理隔离。
- **安全护栏与人机接力**：支持 `dryRun` 写预演、授权点位白名单写锁、操作幂等账本、桌面敏感窗口保护与人工接管即时熔断（`Ctrl+Alt+F12`）。

---

## 快速安装

### 环境要求

- **Node.js `>= 22.18.0`**（依赖原生 `node:sqlite` 与内置 TypeScript 支持）
- **Chrome / Chromium**（可选，用于 Browser Use）
- **Windows 额外需要**：Python 3（`pythonw.exe`，保证后台无黑框执行）

### 先在空目录试用 CLI

在新终端中进入空目录，先将环境变量 `AAP_DATA_DIR` 设为另一空目录的绝对路径，以隔离 SQLite 数据。从[同一发行页](https://github.com/5102a/AgentAutomationPlatform/releases/tag/v0.1.116)下载 `release-manifest.json` 和 `components.cli.asset` 指定的压缩包。下例固定发行标签 `v0.1.116`，对应的 CLI 版本为 `0.1.115`。换版时按清单替换标签和文件名。先确认来源可信，再逐行执行，任一步失败立即停止。摘要校验依赖清单本身可信。

```sh
node -e "const fs=require('node:fs'), c=require('node:crypto'), m=require('./release-manifest.json'), a=m.components.cli, b=fs.readFileSync(a.asset); if(m.release!==process.argv[1] || b.length!==a.bytes || c.createHash('sha256').update(b).digest('hex')!==a.sha256) throw Error('Release mismatch'); console.log(a.asset, a.version)" v0.1.116
tar -xzf aap-platform-0.1.115.tar.gz
node dist/cli/index.js version --json
node dist/cli/index.js recipe policies --json
```

预期 `cli.version` 与清单一致，策略查询返回 `ok: true` 和 `policies` 数组。查询会初始化本地 SQLite。此流程无需模型密钥、客户端注册、浏览器配对或桌面权限。

下方完整安装默认注册检测到的客户端。只跳过 MCP 注册时，Release 安装脚本使用环境变量 `AAP_CLIENT=none`，源码安装使用 `pnpm run setup --client none`。两者仍可能更新 Skill 链接、切换运行组件和重载扩展。[接入指南](docs/usage-guide.md)说明组件职责、权限与故障报告。

### 方式一：终端一键安装（推荐，基于 GitHub Releases）

**macOS / Linux：**

```bash
curl -fsSL https://raw.githubusercontent.com/5102a/AgentAutomationPlatform/main/scripts/install.sh | bash
```

**Windows (PowerShell)：**

```powershell
irm https://raw.githubusercontent.com/5102a/AgentAutomationPlatform/main/scripts/install.ps1 | iex
```

### 方式二：源码一键安装（开发者推荐）

```bash
git clone https://github.com/5102a/AgentAutomationPlatform.git
cd AgentAutomationPlatform
pnpm install --frozen-lockfile --ignore-scripts
pnpm run setup
```

### 方式三：按客户端注册或导出标准 MCP 配置

支持 `claude`、`claude-desktop`、`codex`、`cursor`、`windsurf`、`vscode`、`antigravity`、`pi`、`omp` 或 `all`：

```bash
# 统一精简单入口（推荐，10 工具 / <5KB Schema）
aap mcp install aap --client claude
aap mcp install aap --client cursor
aap mcp install aap --client vscode

# 独立双肢体入口（aap_browser_use + aap_computer_use）
aap mcp install --all --client all

# 导出标准 MCP stdio JSON 手动粘贴到任意客户端
aap mcp config aap
```

---

## 按需配置

1. **L0 / L1 零配置直接使用**：`browser_extract`、`browser_inspect`、`browser_batch`、`browser_headers`、`desktop_windows`、`desktop_inspect`、`desktop_act`、`desktop_batch`、`aap_recipe`、`aap_trace` 无需任何 API Key 或 `local.json`。
2. **可选配置 L2 自治闭环（`browser_task` / `desktop_task`）**：
   ```bash
   export ANTHROPIC_API_KEY="sk-ant-..."
   # 可选：接入任意 Anthropic Messages API 兼容网关或指定模型
   export AAP_GATEWAY_URL="https://api.anthropic.com/v1/messages"
   export AAP_MODEL="claude-sonnet-4-5"
   ```
   也支持写入 `~/.local/share/aap/mcp/{browser_task,computer_use}/local.json`（参考 [.env.example](.env.example)、[browser_task/local.example.json](mcp/browser_task/local.example.json) 与 [computer_use/local.example.json](mcp/computer_use/local.example.json)）。
3. **可选配对真实登录态 Chrome Profile**：
   ```bash
   node ~/.local/share/aap/updates/current/mcp/browser_task/setup-stagehand-native.mjs --init
   ```
   随后打开 `chrome://extensions` 开启开发者模式 →「加载已解压的扩展程序」→ 选择 `~/.local/share/aap/updates/extensions/stagehand/current`，点击扩展图标即可一键配对。
4. **macOS 桌面控制权限引导**：
   ```bash
   node mcp/computer_use/setup-macos.mjs --wait
   ```

---

## 四原语分治存储架构（`~/.local/share/aap/`）

| 存储原语 | 位置与代码入口 | 职责 |
| --- | --- | --- |
| **单文件 SQLite WAL（≤ 5 表）** | `state/aap.db`（[state-kernel.mjs](mcp/shared/state-kernel.mjs)） | `operations` 副作用幂等账本、`approvals` 重入式 HITL 票据、`recipes` 确定性配方、`policy_rules` 安全规则、`kv_meta` |
| **OS 跨进程文件租约锁** | `leases/`（[cross-process-lease.mjs](mcp/shared/cross-process-lease.mjs)） | 多宿主桌面键鼠/剪贴板互斥、MCP 安装锁（死 PID / 重启自动回收） |
| **双版本信封原子写 JSON** | `updates/state.json`（[atomic-fs.mjs](mcp/shared/atomic-fs.mjs)） | 发版指针与配置，`fsync+rename+.last-good` 防损坏，支持随时升级与热回滚 |
| **分片 Append-Only JSONL + 滚动 GC** | `traces/*.jsonl`（[artifact-gc.mjs](mcp/shared/artifact-gc.mjs)） | 脱敏轨迹、截图与成品录屏，按 TTL/条数/字节硬顶自动滚动清理 |

---

## 验证与门禁

```bash
pnpm install --frozen-lockfile --ignore-scripts
pnpm run setup:deps
pnpm run verify
```

`pnpm run setup:deps` 负责按锁文件安装 `mcp/browser_task` 与 `mcp/computer_use` 依赖（`--ignore-scripts`）；`pnpm run verify` 串联 `check:node`、`build`、`check`、`check:docs`、`check:harness`、`test` 与 `test:mcp-unit` 一键验收。

---

## 开源协议

本项目基于 [MIT License](LICENSE) 开源。
