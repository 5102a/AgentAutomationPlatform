# AAP — Agent Automation Platform

[English](README.md) · **简体中文**

AAP 是个人 AI 智能体的物理外骨骼，通过 MCP 操作浏览器和原生桌面应用，Browser Use 与 Computer Use 并重。可以先离线试用 CLI，再决定接入哪些客户端、浏览器配置和系统权限。

[安全说明](SECURITY.md) · [贡献指南](CONTRIBUTING.md) · [更新日志](CHANGELOG.md) · [行为准则](CODE_OF_CONDUCT.md)

[现行架构](docs/architecture.md) · [使用指南](docs/usage-guide.md) · [CLI 手册](docs/cli.md) · [项目知识库](docs/README.md)

## 核心特性

- 支持 Claude Code、Claude Desktop、Codex、Cursor、Windsurf、VS Code、Antigravity、Pi 和 OMP 等客户端。[统一入口](mcp/hub.mjs)提供 10 个工具，工具定义合计不到 5 KB。[Supervisor](mcp/supervisor.mjs) 在切换工作进程时维持 stdio 连接。
- 无需独立数据库服务或常驻系统服务，根包无运行时依赖。客户端按需启动 AAP，已连接的 MCP 会话可能保持进程运行。
- 页面检查、确定性批处理和配方回放无需额外模型。自治任务可选用兼容 Anthropic Messages API 的服务。
- 通过 MV3 扩展和 Native Messaging Host 配对 Chrome。AAP 将任务标签分组并清理临时标签，同一浏览器配置下的分组共享账号权限。

## 能力面

- **Browser Use**（`aap_browser_use`）：通过已配对 MV3 浏览器插件操作真实登录态 Chrome；未配对时使用隔离无头会话。
- **Computer Use**（`aap_computer_use`）：原生桌面控制，与 Browser Use 同等重要。macOS 为第一优先平台；Windows 保持稳健可用的无黑框基线；Linux 桌面未实现。
- **浏览器插件**（配合 Browser Use）：MV3 扩展 [`mcp/browser_task/stagehand-extension/`](mcp/browser_task/stagehand-extension/)（AAP Stagehand Runtime）经 Native Messaging Host 配对，把真实登录态 Chrome 标签页以 CDP 暴露给 `aap_browser_use`，同时提供配对面板、Header Profile 与接口 Mock 配置；未配对时 Browser Use 可走隔离无头路径。

## 快速安装

### 环境要求

需要 Node.js 22.18.0 或更高版本以及 `tar`。先确认 Node 版本。

```sh
node --version
```

### 先在空目录试用 CLI

打开未设置其他 AAP 路径变量的新终端，进入空目录。按终端类型选择一条命令，用单独的临时目录存放 SQLite 数据库。

**Bash**

```bash
AAP_DATA_DIR="$(mktemp -d)" && export AAP_DATA_DIR && echo "$AAP_DATA_DIR"
```

**PowerShell**

```powershell
$env:AAP_DATA_DIR = (New-Item -ItemType Directory -Path (Join-Path ([IO.Path]::GetTempPath()) ([guid]::NewGuid().ToString()))).FullName
$env:AAP_DATA_DIR
```

从 [v0.1.117](https://github.com/5102a/AgentAutomationPlatform/releases/tag/v0.1.117) 下载 `release-manifest.json` 和 `components.cli.asset` 指定的压缩包，放入刚才的空目录。组件单独编号，该发行版的 CLI 为 `0.1.117`。换版时同步替换标签和压缩包名。

先确认下载来源可信，大小和 SHA-256 校验依赖清单本身可信。逐行执行，任一步失败就停止。

```sh
node -e "const fs=require('node:fs'), c=require('node:crypto'), m=require('./release-manifest.json'), a=m.components.cli, b=fs.readFileSync(a.asset); if(m.release===process.argv[1] && b.length===a.bytes && c.createHash('sha256').update(b).digest('hex')===a.sha256) console.log(a.asset, a.version); else throw Error('Release mismatch')" v0.1.117
tar -xzf aap-platform-0.1.117.tar.gz
node dist/cli/index.js version --json
node dist/cli/index.js recipe policies --json
```

预期 `cli.version` 与清单一致，策略查询返回 `ok: true` 和 `policies` 数组。查询会初始化本地存储，无需模型密钥、浏览器配对或桌面权限。此步骤只验证独立 CLI。安装前先关闭试用终端，之后可以仅清理本次创建的两个目录。

### 安装 AAP

CLI 管理组件，MCP 向客户端提供工具，Skill 提供使用说明。完整安装可能下载依赖、切换活动组件、链接 Skill、重载扩展并注册检测到的客户端。请在新终端中先审阅安装脚本。仅跳过客户端注册时，发行版脚本读取环境变量 `AAP_CLIENT=none`，源码安装使用 `pnpm run setup --client none`。其他安装动作仍会执行。

完整安装需联网，使用 Node.js 随附的 npm。以下两个入口会直接执行远端脚本，先查看 [Bash 脚本](scripts/install.sh)或 [PowerShell 脚本](scripts/install.ps1)。

**macOS 或 Linux 发行版**

```bash
curl -fsSL https://raw.githubusercontent.com/5102a/AgentAutomationPlatform/main/scripts/install.sh | bash
```

**Windows PowerShell**

```powershell
irm https://raw.githubusercontent.com/5102a/AgentAutomationPlatform/main/scripts/install.ps1 | iex
```

**源码安装** · 使用 Git 和 [package.json](package.json) 指定的 pnpm 版本。

```bash
git clone https://github.com/5102a/AgentAutomationPlatform.git
cd AgentAutomationPlatform
pnpm install --frozen-lockfile --ignore-scripts
pnpm run setup
```

源码安装会构建 CLI、准备 MCP 运行环境、激活本地快照并执行 `aap doctor`。若找不到 `aap`，将安装器提示的 bin 目录加入 `PATH`，默认目录为 `~/.local/share/aap/updates/bin`。

### 接入客户端

先用 `aap mcp config aap` 查看 stdio 配置。下方安装命令按需选用，会写入客户端设置。支持 `claude`、`claude-desktop`、`codex`、`cursor`、`windsurf`、`vscode`、`antigravity`、`pi`、`omp` 或 `all`。

`--all` 选择默认服务，目前为统一入口。`--client all` 指定检测到的所有客户端。分拆服务需要显式指定服务名，先用 `aap mcp list --json` 核对平台支持情况。

```bash
aap mcp config aap
aap mcp install aap --client claude
aap mcp install aap --client cursor
aap mcp install aap --client vscode
aap mcp install --all --client all
aap mcp install aap_browser_use --client codex
aap mcp install aap_computer_use --client codex
```

## 按需配置

### 工具与模型访问

下表同时列出统一入口和分拆服务中的工具。统一入口可用 `aap_discover` 查询浏览器配置、标签页和窗口。需要直接提取页面或执行浏览器批处理时，注册 `aap_browser_use`。需要 `desktop_windows` 和 `desktop_act` 时，注册 `aap_computer_use`。

| 层级 | 工具示例 | 用途 |
| --- | --- | --- |
| L0 | `browser_profiles`、`browser_extract`、`browser_inspect`、`desktop_inspect` | 读取 DOM、检查无障碍信息或获取标注截图 |
| L1 | `browser_batch`、`desktop_batch`、`aap_recipe`、`browser_headers` | 执行确定性步骤、回放配方和管理请求头 |
| L2 | `browser_task`、`desktop_task` | 执行多步任务，可选模型规划、会话复用、模拟路由和视觉检查 |
| L3 | `aap_guide`、`browser_guide`、`desktop_guide`、`aap_resume`、`aap_trace` | 引导人工操作、恢复审批流程和查看轨迹 |

L0 和 L1 无需模型密钥。浏览器操作仍需配置可用的浏览器，桌面操作需要原生辅助程序和相应系统权限。

### 可选模型配置

自治任务可能将页面文字或截图发给配置的模型服务，并产生费用。先确认哪些数据允许发送。兼容 Anthropic Messages 的端点使用 `/v1/messages`，按需选择一种认证方式，通过安全渠道注入凭据。以下 Bash 示例使用占位符。

**Anthropic**

```bash
export ANTHROPIC_API_KEY="<api-key>"
```

**兼容网关** · 使用服务商提供的模型标识。OpenRouter、LiteLLM 或自建网关需要提供兼容端点。

```bash
export AAP_GATEWAY_URL="https://gateway.example/v1/messages"
export AAP_GATEWAY_AUTH_TOKEN="<gateway-token>"
export AAP_MODEL="<model-id>"
```

也可设置 `ANTHROPIC_BASE_URL`，或使用 `~/.local/share/aap/mcp/{browser_task,computer_use}/` 下的 `local.json`。参见 [.env.example](.env.example)、[浏览器配置](mcp/browser_task/local.example.json)和[桌面配置](mcp/computer_use/local.example.json)。

### 按需配对 Chrome

测试请使用专用浏览器配置。无头浏览器也可能保留登录状态。配对已登录的配置会让任务访问该账号会话。Native Host 安装脚本会为当前系统用户注册浏览器集成。完整安装后，使用默认路径时可在 Bash 中执行以下命令。

```bash
node ~/.local/share/aap/updates/current/mcp/browser_task/setup-stagehand-native.mjs --init
```

已有构建产物时，也可在源码根目录执行 `node scripts/setup.mjs --pair-chrome --skip-build`，这会同时运行完整安装。在 Chrome 打开 `chrome://extensions`，启用开发者模式，点击**加载已解压的扩展程序**，选择 `~/.local/share/aap/updates/extensions/stagehand/current`。每个新扩展实例在首次连接时自动配对。通过 `aap_discover(topic="profiles")` 选择对应的 Provider。取消授权后，不再自动配对该实例。AAP 不对 HTTP(S) 导航和下载设置域名名单，浏览器权限和 CORS 继续生效。手动请求头规则用于普通标签页，任务请求使用 `laneHeaders`。

## 平台支持

浏览器任务需要 Chrome 或 Chromium。无头配置和已配对配置需要分别设置。桌面操作需要可交互的图形会话。

| 平台 | 桌面支持 |
| --- | --- |
| macOS（第一优先平台） | Rust 原生辅助程序支持无障碍检查和 OCR。按 macOS 提示为实际调用应用授予控制所需的辅助功能权限和截图所需的屏幕录制权限。 |
| Windows | 使用 `csc.exe` 构建 C# Win32 UI 自动化与 OCR 辅助程序。后台无窗口启动需要包含 `pythonw.exe` 的 Python 3。 |
| Linux | 支持浏览器任务，Linux 桌面控制未实现。 |

在 macOS 上，下面一条命令会把原生 helper 安装为 `~/Applications/AAP Desktop Helper.app` 并进入权限引导：优先使用发布包内的预编译 helper，缺失时用本机 Cargo 构建，失败会给出修复提示。正式安装可在 `~/.local/share/aap/updates/current/mcp/computer_use/` 下运行同一脚本；源码检出从仓库根目录运行，再从实际 MCP 客户端复查。

```bash
node mcp/computer_use/setup-macos.mjs --install --wait
```

## 安全与本地数据

在支持的操作上先用 `dryRun` 预演。AAP 提供审批检查、限定范围的写锁、操作账本和敏感窗口保护。写入结果不明时，先到目标系统核实，再决定是否重试。桌面自动化可用悬浮停止按钮退出，支持快捷键时也可按 `Ctrl+Alt+F12`。

默认数据目录为 `~/.local/share/aap/`，可用 `AAP_DATA_DIR` 覆盖。如设置了 `AAP_UPDATE_HOME`，用它替换示例中的整个 `updates` 目录。即使开启脱敏，也要保护配置、配对文件、浏览器资料、轨迹、截图和录屏。

| 存储原语 | 位置与代码入口 | 职责 |
| --- | --- | --- |
| **单文件 SQLite WAL（≤ 5 表）** | `state/aap.db`（[state-kernel.mjs](mcp/shared/state-kernel.mjs)） | `operations` 副作用幂等账本、`approvals` 重入式 HITL 票据、`recipes` 确定性配方、`policy_rules` 安全规则、`kv_meta` |
| **OS 跨进程文件租约锁** | `leases/`（[cross-process-lease.mjs](mcp/shared/cross-process-lease.mjs)） | 多宿主桌面键鼠/剪贴板互斥、MCP 安装锁（死 PID / 重启自动回收） |
| **双版本信封原子写 JSON** | `updates/state.json`（[atomic-fs.mjs](mcp/shared/atomic-fs.mjs)） | 发版指针与配置，`fsync+rename+.last-good` 防损坏，用于升级和回滚 |
| **分片 Append-Only JSONL + 滚动 GC** | `traces/*.jsonl`（[artifact-gc.mjs](mcp/shared/artifact-gc.mjs)） | 脱敏轨迹、截图与成品录屏，按 TTL/条数/字节硬顶自动滚动清理 |

## 日常 CLI 命令

完整安装后，可查看版本和本地记录。

```bash
aap version --json
aap trace list --json
aap recipe list --json
```

下列命令会变更本地状态，请按需单独执行。修复可能清理过期数据并重载扩展。更新可能修改所有已检测客户端的配置。回滚需要可用快照。

```bash
aap doctor --fix --gc --json
aap update --client all --json
aap update rollback --json
```

**主线恢复机制**　以下说明针对当前 `main`，与前面固定版本的试用包可能有差异。GitHub 更新会核对发行标签、源提交和压缩包摘要。校验不符时立即停止。通过 `aap version --json` 和 `activeUpdate.sources` 查看活动组件来源。发生中断后，下一次更新或回滚会持锁恢复尚未提交的本地切换。若本地激活成功后注册失败，重试前单独检查客户端设置和 Native Host。

## 验证与门禁

```bash
pnpm install --frozen-lockfile --ignore-scripts
pnpm run setup:deps
pnpm run verify
```

`setup:deps` 按锁文件安装两个 MCP 子包并禁用安装脚本。`verify` 依次执行 `check:node`、`build`、`check`、`check:docs`、`check:harness`、`test` 和 `test:mcp-unit`。真实浏览器与桌面 E2E 另行执行，详见[贡献指南](CONTRIBUTING.md)。

一般故障可[提交问题](https://github.com/5102a/AgentAutomationPlatform/issues)，附操作系统、Node 和组件版本、最小复现步骤、退出码和脱敏报错。安全漏洞请按[安全说明](SECURITY.md)私下报告。

## 开源协议

本项目基于 [MIT License](LICENSE) 开源。
