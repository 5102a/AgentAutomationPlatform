# AAP — Personal Agent 物理外骨骼（Agent Automation Platform）

AAP 是跨宿主的 **Personal Agent 物理外骨骼与确定性执行外挂**（支持 Claude Code、Codex、T3 Code、Pi、OMP、Antigravity 等任意 MCP 客户端）：
- **零常驻后台服务、零第三方运行时依赖**，空闲态常驻后台进程为 `0`；
- 专注主 Agent 无法原生稳定替代的四件事：**真实登录态浏览器操作（Browser Use）**、**原生桌面软件控制（Computer Use）**、**从探索到零模型确定性回放（Recipe + Batch）**、**副作用幂等账本与人机安全护栏**。

[使用指南](docs/usage-guide.md) · [项目知识库](docs/README.md) · [CLI 命令行手册](docs/cli.md) · [工程 Harness 与上下文地图](docs/harness.md) · [Agent 开发指南](AGENTS.md) · [现行架构](docs/architecture.md) · [操作手册](docs/operations.md)

## 快速接入

准备 Node.js `>=26.13.1 <27` 与 pnpm `11.22.0`（Windows 后台无黑框执行链另需 `pythonw.exe`）。

```text
pnpm install --frozen-lockfile --ignore-scripts
pnpm run build
pnpm aap update --source local --client all --json
pnpm aap doctor --fix --gc --json
```

### 两种 MCP 接入形态（均经 `mcp/supervisor.mjs` 无感热重载与崩溃自动回滚）

1. **统一精简单入口（推荐低上下文税，10 工具 / `<4KB` Schema）**：
   ```text
   aap mcp install aap --client claude
   ```
2. **独立双肢体入口（`aap_browser_use` + `aap_computer_use`）**：
   ```text
   aap mcp install --all --client all
   ```

## 四原语分治存储架构

AAP 严格区分**无状态执行平面**（多并发、故障直接强杀重启）与**极小有状态舱壁**（`~/.local/share/aap/`）：

| 存储原语 | 位置与代码入口 | 职责 |
| --- | --- | --- |
| **单文件 SQLite WAL（≤ 5 表）** | `state/aap.db`（[state-kernel.mjs](mcp/shared/state-kernel.mjs)） | `operations` 副作用幂等账本、`approvals` 重入式 HITL 票据、`recipes` 确定性配方、`policy_rules` 安全规则、`kv_meta` |
| **OS 跨进程文件租约锁** | `leases/`（[cross-process-lease.mjs](mcp/shared/cross-process-lease.mjs)） | 多宿主桌面键鼠/剪贴板互斥、MCP 安装锁（死 PID / `bootBucket` 自动回收） |
| **双版本信封原子写 JSON** | `updates/state.json`（[atomic-fs.mjs](mcp/shared/atomic-fs.mjs)） | 发版指针与配置，`fsync+rename+.last-good` 防损坏，支持随时升级与热回滚 |
| **分片 Append-Only JSONL + 滚动 GC** | `traces/*.jsonl`（[artifact-gc.mjs](mcp/shared/artifact-gc.mjs)） | 脱敏轨迹、截图与成品录屏，按 TTL/条数/字节硬顶自动滚动清理 |

## 核心模块

| 模块 | 职责 |
| --- | --- |
| [mcp/hub.mjs](mcp/hub.mjs) | 零第三方依赖统一精简外骨骼 MCP 入口（`aap`），10 核心工具直通全端能力与状态内核 |
| [mcp/supervisor.mjs](mcp/supervisor.mjs) | stdio 永不断连热重载监督器，新版握手失败或短时崩溃自动回切上一稳定版 |
| [mcp/shared/](mcp/shared/) | 零第三方依赖共享可靠性、四原语存储、VLM 客户端与媒体转码底座 |
| [mcp/browser_task/](mcp/browser_task/) | 真实登录态配对 Chrome（MV3 扩展 + Native Host）与隔离无头 Browser Use MCP |
| [mcp/computer_use/](mcp/computer_use/) | Windows / macOS / Linux 原生桌面 Computer Use MCP（含 C# Win Helper） |
| [src/cli/](src/cli/) | 极简纯本机 CLI（`mcp` / `doctor` / `update` / `recipe` / `trace` / `version`），零外部依赖 |
| [scripts/windows.pyw](scripts/windows.pyw) | Windows 无黑框隐藏执行链与 Win32 Job Object 进程树强杀 |

## 验证与门禁

```text
pnpm run build
pnpm run check
pnpm run check:docs
pnpm run check:harness
pnpm test
pnpm run test:mcp-unit
pnpm run test:browser-mcp
pnpm run test:computer-mcp
```
