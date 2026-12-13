# Agent 开发指南

始终用中文沟通。先读 [项目知识库](docs/README.md) 和要修改的模块入口，定位所有调用方后再改。

## 接手顺序

1. 从 [现行架构](docs/architecture.md) 与 [当前路线](docs/roadmap.md) 确认目标、无状态/有状态边界和验收红线。
2. 用 [工程 Harness 与上下文地图](docs/harness.md) 按任务类型确定读取顺序、模块边界和验证命令。
3. 按 [操作手册](docs/operations.md) 与 [工作方法](docs/agent-workflow.md) 留下可复现回执。更新受影响文档后，运行 `pnpm run build && pnpm run check && pnpm run check:docs && pnpm run check:harness`。

## 工程入口

AAP 定位为 **Personal Agent 物理外骨骼（Exoskeleton）**：空闲态零常驻后台服务、零 PostgreSQL / Fastify 依赖。

- `mcp/hub.mjs`：统一精简外骨骼 MCP 入口（纯 `node:*`，10 核心工具 / `<5KB` Schema，浏览器统一暴露 L2 `browser_task` + `browser_headers`，保留桌面外骨骼、配方编译、Web Dry-Run 与安全护栏）。
- `mcp/supervisor.mjs`、`mcp/catalog.mjs`、`mcp/clients.mjs`、`mcp/stdio.pyw`：跨宿主 MCP 零断连热重载监督器、目录发现与多客户端安装器（支持 `aap`、`aap_browser_use`、`aap_computer_use`）。
- `mcp/shared/`：零第三方依赖共享可靠性与四原语存储底座（`aap-paths.mjs` 统一路径解析、`state-kernel.mjs` 单文件 `node:sqlite` WAL ≤5 表、`cross-process-lease.mjs` OS 跨进程文件租约锁、`atomic-fs.mjs` 双版本信封原子写、`artifact-gc.mjs` 滚动 GC、`messages-client.mjs`、`trace-engine.mjs` 全链路统一轨迹与诊断优化引擎、`trace-index.mjs`、`video-encoder.mjs`）。
- `mcp/browser_task/`：真实登录态与隔离无头 Browser Use MCP（含 MV3 Chrome 扩展与 Native Host）。
- `mcp/computer_use/`：Windows / macOS / Linux 原生桌面 Computer Use MCP（含 C# Win Helper）。
- `src/cli/index.ts`：极简本机外骨骼 CLI（`aap mcp|doctor|update|recipe|trace|version`，纯 `node:*` 零外部依赖）；详见 [CLI 手册](docs/cli.md)。
- `scripts/windows.pyw`：Windows 无黑框隐藏执行链（`exec-argv` / `media-argv` / `tree-argv` Win32 Job Object 树强杀）。

## 工程协作与复验

- 交接时注明任务修订、负责人、基线和当前提交、在制改动及下一步。先查会话再确认文件归属。按需用 `session-coordinator` 交接、`engineering-controls-auditor` 核对工程控制、`quality-assurance-coordinator` 设计验收。
- [通用 Skill 版本清单](.harness/skills.json) 记录已评估的目录 SHA-256。使用时核对来源和指纹，另记实际读取的版本。同名目录不能证明版本或加载状态。缺少实读证据时标为未验证。下表两项是仓内专用 Skill，`skills/aap` 是产品使用指南，均不替代通用 Skill。
- 无需安装通用 Skill，运行 `node scripts/check-harness.mjs` 即可离线检查清单结构和仓内引用。完整验证用 `pnpm run verify`。PR 须通过 Node 22、24、Windows 回归与 `CI Complete`，见[贡献指南](CONTRIBUTING.md#verify-and-submit)。可选自动评审已暂停，保留独立复核。
- 浏览器或 MCP 返回成功只说明工具调用结果。按授权核对目标端状态，写入结果未知时先对账。遇到漏检、误选或返工，用 `skill-evaluator` 复盘，脱敏记录触发方式、版本、预期与实际、证据和复验条件，区分项目、环境、权限与 Skill 问题。

## 仓库级 Skills 索引

高频工程作业已固化为可被 AI 直接加载的 Skill。进入对应任务前先读该 Skill，再按其中点名的源码入口动手。

| 作业 | Skill | 适用场景 |
| --- | --- | --- |
| MCP 开发与实机回归 | [mcp-and-benchmark](.agents/skills/mcp-and-benchmark/SKILL.md) | Browser/Computer MCP 开发、热重载、隐藏链与 65+65 Benchmark |
| 发版与回滚 | [release-and-rollback](.agents/skills/release-and-rollback/SKILL.md) | 统一 GitHub Releases 热更新发版、本机热切激活与一键回滚 |

## Agent-First 同步迭代清单（Definition of Done）

整个项目以 **Agent-First（AI Agent 为第一公民）** 方式维护与迭代。每次迭代必须同步收口：

1. **源码与测试同步**：改动逻辑时同步补充或更新对应单测与端到端回归（`pnpm test`、`pnpm run test:mcp-unit`、`pnpm run test:browser-mcp`、`pnpm run test:computer-mcp`）。
2. **打包与热更新同步**：新增共享文件或运行时模块时，同步核对 [scripts/aap-bundle.mjs](scripts/aap-bundle.mjs) 白名单与 `updates/current/*` 固定指针路径，保证已连接 MCP 无感热切。区分**本机热切生效**与**正式发版**：改完 MCP / 扩展 / Native Host 且验收通过后，可直接执行本机可回滚热切（`aap update --source local --only mcp,extension,native-host --json`；全量用 `aap update --source local --client all --json`），由 `update-engine` 自动同步固定目录并向在线扩展发 `POST /reload`，不要让用户手工去扩展页点击刷新；正式打 tag / 推远端发版遵循 [release-and-rollback](.agents/skills/release-and-rollback/SKILL.md)。
3. **对外契约与 Skill 同步**：新增或变更 CLI 命令（含 `--json` 输出结构）、MCP 公开工具或运维入口时，同步更新 [skills/aap/SKILL.md](skills/aap/SKILL.md)、[docs/cli.md](docs/cli.md) 及对应 `.agents/skills/*`。
4. **静态门禁收口**：交付前必须通过 `pnpm run build && pnpm run check && pnpm run check:docs && pnpm run check:harness`（`check:harness` 自动拦截依赖红线、重引已退役后端、超 5 表、超大 Skill、薄 CLI 超行与文档断链）。

## 三端适配

- 新功能和实验在设计时列出 Windows、Linux、macOS 的预期能力、平台依赖和验收方式。需要图形桌面、特定浏览器或系统组件时，明确写出前置条件。
- MCP 与 CLI 对外契约保持一致；路径、进程启停、文件权限和浏览器主机注册等系统差异交给宿主适配层。
- 在受影响平台验证同一条用户流程及其失败恢复、进程和产物清理。参考 [操作手册](docs/operations.md#平台配置与验证回执) 和 [MCP 平台入口](mcp/README.md#aap-browser-use)。

## 验证与迭代

- Windows 后台命令用 `pythonw.exe scripts/windows.pyw` 或经验证的等效隐藏入口。Node 设 `windowsHide: true`，原生命令用绝对程序路径及参数列表，保留 `PATHEXT`、`ComSpec` 和 System32。禁止弹出后台控制台及改变用户终端配置。
- `build` 编译 `src/cli`；`test` 跑 CLI、Harness、Trace、热更新与 Windows 进程树测试；`test:mcp-unit` 跑共享底座与 MCP 全套单测。
- `check:docs` 校验文档链接与正文路径；`check:harness` 运行 [scripts/check-harness.mjs](scripts/check-harness.mjs)，静态核对外骨骼 5 大红线，回归见 [tests/harness.test.ts](tests/harness.test.ts)。
