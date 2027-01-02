# AAP 使用指南（Personal Agent 外骨骼接入与日常运维）

[项目首页](../README.md) · [项目知识库](README.md) · [CLI 命令速查](cli.md) · [操作手册](operations.md)

AAP 是面向任意 Personal Agent（Claude Code、Codex、T3 Code、Pi、OMP、Antigravity 等）的**跨宿主物理外骨骼**：无需启动后台服务或 PostgreSQL，开箱即用真实登录态浏览器操作（配合 MV3 浏览器插件配对）、原生桌面控制（Computer Use 以 macOS 为第一优先平台）、零模型确定性配方回放与副作用安全护栏；Browser Use 与 Computer Use 同等重要。

---

## 1. 环境准备与一键接入

本机需具备 **Node.js `>=22.18.0`**（Windows 后台无黑框执行链另需 `pythonw.exe`）。

### 从首次调用到接入

先按[免注册试用步骤](../README.zh-CN.md)核对 CLI 版本并查询策略。完整安装会写入本地快照，默认注册检测到的客户端。仅试用时优先使用独立平台包。跳过 MCP 注册时，Release 安装脚本读取环境变量 `AAP_CLIENT=none`，源码安装使用 `pnpm run setup --client none`。两者仍可能更新 Skill 链接、切换运行组件和重载扩展。

- CLI 负责版本、更新和诊断。Release 标签标识整组组件，每个组件保留自己的版本。核对清单中的 `release`、标签指向的提交与 `gitSha`，再逐项检查版本和摘要。
- MCP 通过 stdio 向宿主提供工具。适配新客户端时先用 `aap mcp config aap` 查看配置，保留命令、参数和工作目录。用测试配置完成初始化和 `tools/list`，重启后再核对。Skill 提供调用说明，安装它不会授权工具执行。
- 启用 AAP 扩展的 Profile 首次连接本机多 Profile Native Host 时自动配对，加载目录为 `updates/extensions/stagehand/current`。已登录页面拥有账户权限。桌面输入和截图需要独立授权，macOS 需按能力授予辅助功能或屏幕录制权限。Linux 桌面需可用图形会话，Windows 后台执行需 Python 3 的 pythonw。
- 数据默认位于 `~/.local/share/aap/`，可用 `AAP_DATA_DIR` 覆盖。状态库、轨迹、截图、配对文件及客户端配置可能包含敏感内容。配置模型前先确认哪些页面或桌面内容允许发往模型端点。

报告故障时附操作系统、Node 版本、发行标签、组件版本、最小复现、预期与实际结果、退出码和脱敏错误。校验失败先停止激活，重新核对同一发行页的清单和包。升级失败先读 `aap version --json` 确认活动快照，再决定是否回滚。不要公开令牌、私有地址、原始轨迹或完整配置。安全问题按[安全报告渠道](../SECURITY.md)处理。

### 方式一：终端一键安装（免克隆）

```bash
# macOS / Linux
curl -fsSL https://raw.githubusercontent.com/5102a/AgentAutomationPlatform/main/scripts/install.sh | bash
```

```powershell
# Windows (PowerShell)
irm https://raw.githubusercontent.com/5102a/AgentAutomationPlatform/main/scripts/install.ps1 | iex
```

### 方式二：从源码一键引导

```bash
pnpm install --frozen-lockfile --ignore-scripts
pnpm run setup
```

### 选择适合你的 MCP 接入形态

1. **统一精简 Hub（推荐，低上下文税：10 核心工具 / `<5KB` Schema，浏览器统一走 L2 `browser_task` + `browser_headers`）**：
   ```bash
   aap mcp install aap --client claude
   # 也支持 claude-desktop / codex / cursor / windsurf / vscode / antigravity / pi / omp / all
   ```
2. **独立双肢体 MCP（`aap_browser_use` + `aap_computer_use`）**：
   ```bash
   aap mcp install --all --client all
   ```

两种形态默认均由 [mcp/supervisor.mjs](../mcp/supervisor.mjs) 托管：热更新升级期间 **stdio 永不断连**，新版本异常时自动回切上一稳定版。

---

## 2. 四阶工具路由（从轻到重）

1. **L0 只读直看（<1s / 0 模型）**：`browser_profiles`、`browser_extract`、`browser_inspect`、`desktop_windows`、`desktop_inspect`。
2. **L1 确定性批处理与配方（<2s / 0 模型）**：`browser_batch`、`desktop_batch`、`desktop_act`，配合 `aap recipe` 沉淀高频流程。
3. **L2 受控视觉/DOM 探索**：`browser_task`、`desktop_task`。
4. **L3 人机协同与黑匣子**：`browser_guide`、`desktop_guide`、`browser_trace`、`desktop_trace`、`aap_resume`。

---

## 3. 日常运维速查

```bash
# 查看全组件版本与激活快照
aap version --json

# 体检 + 僵死锁回收 + 磁盘配额滚动 GC + 扩展自动重载
aap doctor --fix --gc --json

# 跨端 Trace 列表与按版本成功率/失败聚类分析
aap trace list --json
aap trace analyze --by-version --json

# 确定性配方与安全拦截策略管理（托管于 ~/.local/share/aap/state/aap.db）
aap recipe list --json
aap recipe compile-from-trace <traceId> --name <recipeName> --json
aap recipe policies --json

# 无感热更新与一键回滚
aap update --client all --json
aap update rollback --json
```
