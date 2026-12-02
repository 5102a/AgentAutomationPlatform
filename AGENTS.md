# Agent 开发指南

始终用中文沟通。先读 [项目知识库](docs/README.md) 和要修改的模块入口，定位所有调用方后再改。

## 接手顺序

1. 从[原始意图](docs/history/original-plan.md)和[当前路线](docs/roadmap.md)确认目标、非目标和验收边界。
2. 用[工程 Harness 与上下文地图](docs/harness.md)按任务类型确定读取顺序、模块边界和验证命令；需要更细的模块归属时看[架构与代码入口](docs/architecture.md)，并检查线上 SHA 与工作区是否一致。
3. 按[操作手册](docs/operations.md)执行，依据[工作方法](docs/agent-workflow.md)留下可复现回执和最新状态。更新受影响的文档，运行 `docs-check` 与 `harness-check`。

## 工程入口

- `packages/core/src/index.ts` 导出任务规划、`WorkQueue` 和 `ExecutionBackend`。核心只依赖运行时标准库。
- `packages/sdk/src/index.ts` 是程序接入核心入口。先用 `listWorkflows()` 读可用工作流和输入 Schema，派单时保存幂等键，之后按任务 ID 读快照和事件。
- `src/cli/index.ts` 是 CLI-First 薄接入层（`pnpm aap` / `bin.aap`）。控制面与业务命令只经 `@aap/sdk` 调用（含 `aap status --watch` 终端实时状态 DAG 观测），本机进程与发版命令经 `scripts/windows.pyw` 无控制台隐藏链转发；详见 [CLI 手册](docs/cli.md)。
- `src/server` 做装配与 HTTP 边界校验。`src/postgres` 负责状态和租约。mv（已移除） 只负责 ACP 的只读素材、渲染与技术验收。
- 新执行器实现 `ExecutionBackend`，在服务入口配置。Herdr 协议、管道和子进程细节留在 `src/execution`。执行输出通过 Worker 提交，由任务版本和租约决定能否采纳。

## 仓库级 Skills 索引

高频工程作业已固化为可被 AI 直接加载的 Skill。进入对应任务前先读该 Skill，再按其中点名的源码入口动手。

| 作业 | Skill | 适用场景 |
| --- | --- | --- |
| 新增工作流 | [add-workflow](.agents/skills/add-workflow/SKILL.md) | 注册工作流、输入 Schema、步骤能力与产物验收 |
| MCP 开发与实机回归 | [mcp-and-benchmark](.agents/skills/mcp-and-benchmark/SKILL.md) | Browser/Computer MCP 开发、热重载、隐藏链与 65+24 Benchmark |
| 发版与回滚 | [release-and-rollback](.agents/skills/release-and-rollback/SKILL.md) | 统一 GitHub Releases 热更新发版、本机不可变发行、激活与回滚 |
| 数据库迁移 | [db-migration](.agents/skills/db-migration/SKILL.md) | 只追加迁移、版本登记、摘要冲突与数据兼容 |

## Agent-First 同步迭代清单（Definition of Done）

整个项目以 **Agent-First（AI Agent 为第一公民）** 方式维护与迭代。任何功能改动若未同步更新上下游契约、Skill、打包或门禁，对消费方 Agent 即等同于信息漂移。每次迭代必须同步收口：

1. **源码与测试同步**：改动逻辑时同步补充或更新对应单测/端到端回归（MCP 侧跑 `pnpm run test:mcp-unit`）。
2. **打包与热更新同步**：新增共享文件或运行时模块时，同步核对 [scripts/aap-bundle.mjs](scripts/aap-bundle.mjs) 白名单与 `updates/current/*` 固定指针路径，保证已连接 MCP 无感热切。区分**本机热切生效**与**正式发版**：改完 MCP / 扩展 / Native Host 且验收通过后，可直接执行本机可回滚热切（`aap update --source local --only mcp,extension,native-host --json`；全量用 `aap update --source local --client all --json`），由 `update-engine` 自动同步固定目录并向在线扩展发 `POST /reload`，不推远端、不碰服务端/DB，不要让用户手工去扩展页点击刷新；正式打 tag / 推远端 / 切换服务端发行仍遵循 [release-and-rollback](.agents/skills/release-and-rollback/SKILL.md)。
3. **对外契约与 Skill 同步**：新增或变更 CLI 命令（含 `--json` 输出结构）、MCP 公开工具或运维入口时，同步更新 [skills/aap/SKILL.md](skills/aap/SKILL.md)、[docs/cli.md](docs/cli.md) 及对应 `.agents/skills/*`。
4. **静态门禁收口**：交付前必须通过 `pnpm run build && pnpm run check && pnpm run check:docs && pnpm run check:harness`（`check:harness` 自动拦截文档断链、打包遗漏与产品 Skill 工具名漂移）。

## 三端适配

- 新功能和实验在设计时列出 Windows、Linux、macOS 的预期能力、平台依赖和验收方式。需要图形桌面、特定浏览器或系统组件时，明确写出前置条件。
- Core、SDK、工作流和 MCP 的对外契约保持一致。路径、进程启停、文件权限和浏览器主机注册等系统差异交给宿主适配层。
- 在受影响平台验证同一条用户流程及其失败恢复、进程和产物清理。分别记录实机、模拟和待验证状态。单端实验可以先验证假设，对外声明的支持范围以各端验收结果为准。参考[服务启停验证](docs/operations.md#平台配置与启停回执)和 [MCP 平台入口](mcp/README.md#aap-browser-use)。

## 验证与迭代

- Windows 后台命令用 `pythonw.exe scripts/windows.pyw` 或经验证的等效隐藏入口。检查整条子进程链。Node 设 `windowsHide: true`，原生命令用绝对程序路径及参数列表，保留 `PATHEXT`、`ComSpec` 和 System32。禁止弹出后台控制台及改变用户终端配置。
- `build` 编译两个包与服务端及 CLI。`test` 跑核心、CLI DAG 和真实 PostgreSQL 测试。数据库测试使用显式的 `AAP_TEST_DATABASE_URL`。
- `docs-check` 校验文档链接；`harness-check` 运行 [scripts/check-harness.mjs](scripts/check-harness.mjs)，静态核对文档入口、Skills frontmatter、依赖红线（core 零第三方依赖）与迁移登记。两者任一报错都先修复再交付，回归见 [tests/harness.test.ts](tests/harness.test.ts)。
- 自改进从一条真实 Trace 选一个可验证的问题。对基线创建隔离工作树，保留补丁和测试结果。实际提交、迁移、付费、发布与授权各自遵循所在领域的决定规则。
- 本项目的交付验收只影响平台自己的任务（前端工作台已移除，观测入口是 `aap status`）。ACP 的成片确认、发布和付款由 ACP 的权威入口处理。
