# AAP MCP 目录

每个服务放在一个独立子目录。`mcp.json` 登记名称、说明、入口和可选的支持平台。省略名称时使用目录名。当前入口为 Node.js stdio 服务。各 MCP 独立锁定依赖，安装时使用自己的 `package-lock.json`。

```text
aap mcp list
aap mcp install aap_browser_use
aap mcp install aap_browser_use --client codex
aap mcp install aap_browser_use --client all
aap mcp config aap_browser_use
aap mcp serve aap_browser_use
```

- `list` 列出登记服务，可加 `--json`。
- `install` 可传多个名称，或用 `--all`。省略 `--client` 时只准备服务依赖。指定客户端时也写入其用户 MCP 配置。支持 `codex`、`claude`、`pi`、`omp`、`kimi`、`antigravity`、`dsh`。传 `all` 会处理已找到的客户端配置。修改前备份文件，已有独立同名配置会报错。
- `config` 输出可直接粘贴的 stdio 连接配置。Windows 配置使用 `pythonw.exe` 转发 stdio。先运行 `install` 准备依赖。
- `serve` 让已准备好的服务使用当前进程的 stdin 和 stdout，供 Agent 作为 MCP 命令直接启动。
- 从源码仓库可用 `pnpm aap ...`。不可变发行中的 CLI 从同一 AAP 宿主仓库读取此目录，也可通过绝对路径 `AAP_MCP_ROOT` 指定可信目录。

## AAP Browser Use

MCP 服务标识为 `aap_browser_use`，源码在 [browser_task](browser_task/mcp.json)。旧 CLI 名称 `browser_task` 可用作兼容别名。重新安装会迁移 AAP 管理的客户端注册。

支持 Windows、macOS 与 Linux，按不同浏览器使用场景提供 **4 个职责互斥的工具**（避免把简单读取或截图都塞进重型多步循环）：

| 工具 | 内部子模型 | 典型耗时 | 适用场景 | 使用边界 |
| --- | --- | --- | --- | --- |
| `browser_profiles` | 无 | `< 50ms` | 查询已登记的 Chrome Profile、显示名、默认项与实时在线状态 | 纯只读，不打开网页、不改配置 |
| `browser_extract` | 无 | `~0.6s` | 单页只读提取标题、正文文本与 CSS 选择器结果（可复用登录态） | 严格只读，不做点击/填表交互、不截图 |
| `browser_inspect` | 无 | `~0.7s` | UI 验收、按 CSS 选择器/坐标绘制编号 Bug 标注并输出无损 PNG 截图 | 单页视觉检查与标注，不做多步交互 |
| `browser_task` | 有（默认 `deepseek-v4.1-flash`） | `~6–20s` | 多步自治操作（填表/筛选/跳转/跨页排查/自动巡检并标注 Bug） | 简单读取用 `browser_extract`，确定性标注截图用 `browser_inspect` |

所有工具在已配对 Chrome Profile 下均将任务标签页收敛到 **`AAP` 蓝色标签分组**，任务完成后自动关闭自己打开的标签页（不触碰用户现有页面；传 `keepOpen: true` 可保留）。`browser_task` 支持按任务复杂度自动预判超时预算 + 活进度看门狗，并返回毫秒级耗时拆解 `timings`。模型默认通过本机 AsterGate（`http://127.0.0.1:18082/v1/messages`）调用 DeepSeek V4.1 Flash，也可在 `local.json` 中通过可选字段 `gatewayUrl`、`model`、`modelRoute` 覆盖。

`browser_task` 会并行准备模型连接和起始页，在独立 Chrome 或 Stagehand 配对会话中将首屏快照交给模型。同页已知目标可批量执行，导航或动作批次成功后会返回新快照。跨页操作使用当前页面的 ID，独立浏览器遇到异步内容时也可按页面状态等待。`modelRequests`、`usage` 与 `timings` 可用于对比往返次数、token 和耗时。前台任务完成后会立即清理，想继续查看可设 `keepOpen: true`。

运行配置默认放在用户目录下的 `~/.local/share/aap/mcp/browser_task/local.json`，也可用 `AAP_BROWSER_TASK_CONFIG` 指定。参考 [配置示例](browser_task/local.example.json)：
- **Windows**：需要配置 `pythonw`（用于经 `stdio.pyw` 隐藏控制台启动子进程）。
- **macOS / Linux**：无需 `pythonw`；若省略 `chromeExecutable` 与 `claudeExecutable`，服务会自动探测本机 Chrome/Chromium 与 `claude` 路径。

浏览器配对令牌和网关凭据源都在用户目录，由配置引用。令牌路径可为相对于本地配置的路径。已运行的 CLI 会话需重连 MCP 才会使用新地址。

Stagehand MCP facade 源自 Browserbase 的固定提交 `9a5b63d18b1d2fab7e118332324f85567fc5e8b7`，本目录保留了原许可证和本机启动、光标、窗口保留的适配。[许可证](browser_task/stagehand/LICENSE)

校验目录、配置与配对绑定可运行 `node --test mcp/catalog.test.mjs mcp/browser_task/stagehand-profile.test.mjs mcp/browser_task/platform.test.mjs mcp/browser_task/stagehand-native.test.mjs`。

### 已有 Chrome Profile 的一次配对（Windows / macOS / Linux，支持多 Profile）

在仓库根目录运行 `node mcp/browser_task/setup-stagehand-native.mjs ai`（或 `--all` / 多个 Provider 名称以启用多 Profile 模式）。此命令在当前用户下登记 Chrome Native Messaging 主机（Windows 编译无控制台启动器并写注册表，macOS / Linux 生成 `launcher.sh` 并写入 Chrome `NativeMessagingHosts/com.aap.stagehand.json`），并在本地配置将选中 Provider 设为 `stagehand-native`。在每个目标 Profile 打开 Chrome 扩展管理页（`chrome://extensions`），开启开发者模式并加载 [stagehand-extension](browser_task/stagehand-extension/manifest.json) 所在目录，然后点 **AAP Stagehand Runtime** 图标，选择当前 Profile 对应的 Provider 并点一次「允许」。

Chrome 和 AAP 分别保存配对凭据。之后正常打开已配对的 Chrome Profile，MCP 读取本机绑定并通过 Native Messaging 使用 Stagehand 3.7.4 控制任务新开的标签页。返回结果中的 `browserSession.transport` 为 `stagehand-native`。此路径只需 AAP Stagehand Runtime 扩展，不依赖 Playwright 扩展。

管理已配对的 Profile 可直接点扩展图标查看总览并点击「取消授权 / 更换」，或运行管理脚本：
```text
node mcp/browser_task/manage-stagehand-native.mjs list
node mcp/browser_task/manage-stagehand-native.mjs unpair <providerName|--all>
node mcp/browser_task/manage-stagehand-native.mjs reassign <providerName> "<Profile N>"
```

### 旧版 Playwright 扩展接入

用 Playwright 扩展管理页提供的 Profile 专属令牌，保存在 AAP 用户目录的 `secrets/` 下。令牌只由本机 Provider 读取。配置 `browserProviders` 中的 `name`、`profileDirectoryName`、`tokenFile` 和 `origins`。可用 `default: true` 让未匹配站点也优先使用这个已配对的 Profile。令牌失效时需要重新配对。

准备服务依赖后，在仓库根目录运行 `node mcp/browser_task/pair.mjs ai`。在 `ai` Profile 出现 Playwright 扩展的授权页时，对 `AAP Stagehand 配对 (ai)` 点一次「允许」。配对命令会再用已登记的令牌自动连一次，验证成功后在令牌旁写入 `.stagehand.json` 绑定记录。原令牌保留在用户目录，绑定记录保存 Profile 和令牌指纹。

此后该 Provider 用 Stagehand 3.7.4 处理任务，Playwright 扩展负责连接该 Profile、保留登录态和分配任务标签页。自动连接沿用已验证的令牌，后续服务启动时从磁盘读取绑定。更换 Profile 或令牌后重新运行配对命令。未配对 Stagehand 的 Provider 使用现有 Playwright 路径。独立浏览器继续用 Stagehand 4.4。任务结果中的 `browserSession.engine` 与 `stagehandVersion` 标明是否命中 Stagehand 配对。

[Playwright 配对说明](https://github.com/microsoft/playwright/blob/main/packages/extension/README.md) · [Stagehand 浏览器接入](https://docs.stagehand.dev/v4/configuration/browser#connecting-over-cdp)
