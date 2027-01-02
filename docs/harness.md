# 工程 Harness 与上下文地图

[知识库入口](README.md) · [控制分区与风险路由](control-partition.md) · [现行架构](architecture.md) · [Agent 工作方法](agent-workflow.md) · [操作手册](operations.md)

本页定义 AAP 仓库的静态架构红线、按任务类型的读取地图与必须通过的验收命令。所有红线均由 [scripts/check-harness.mjs](../scripts/check-harness.mjs)、[scripts/check-meta-gate.mjs](../scripts/check-meta-gate.mjs) 与 [scripts/check-docs.mjs](../scripts/check-docs.mjs) 在 CI 与本地强制执行。

## 一、五条不可逾越的架构简洁性红线

1. **依赖红线**：根 [package.json](../package.json) 严禁引入 `pg`、`fastify`、`@fastify/static`、ORM 或向量库且运行时 `dependencies = 0`；[mcp/shared/](../mcp/shared/) 与 [src/cli/](../src/cli/) 只允许 `node:*` 标准库或相对导入。
2. **有状态面红线**：权威嵌入式数据库仅限 [mcp/shared/state-kernel.mjs](../mcp/shared/state-kernel.mjs) 单文件 `node:sqlite` WAL 且建表数 `<= 5`；严禁重引入重型服务端或数据库迁移目录。
3. **AI 上下文税红线**：[skills/aap/SKILL.md](../skills/aap/SKILL.md) 体积 `<= 12 KB`，且必须覆盖当前全部公开 MCP 工具与 CLI 命令域（防上下游漂移）。
4. **薄 CLI 规模棘轮**：[src/cli/](../src/cli/) 生产代码总行数 `<= 3,800` 行，严禁重造服务端编排或本地记忆库。
5. **打包同步与零常驻红线**：[scripts/aap-bundle.mjs](../scripts/aap-bundle.mjs) 必须同步包含 `mcp/hub.mjs`、`mcp/supervisor.mjs`、`mcp/shared`、`mcp/catalog.mjs`、`mcp/clients.mjs`；空闲态常驻后台进程为 `0`。

## 二、按任务类型快速导航

| 任务类型 | 先读这些文件 | 必跑验证命令 |
| --- | --- | --- |
| 改动 Browser Use / Computer Use MCP | [mcp-and-benchmark](../.agents/skills/mcp-and-benchmark/SKILL.md)、[mcp/README.md](../mcp/README.md)、[browser-use-spec.md](browser-use-spec.md)、[computer-use-spec.md](computer-use-spec.md) | `pnpm run test:mcp-unit`、`pnpm run test:browser-mcp`、`pnpm run test:computer-mcp` |
| 改动共享可靠性或状态内核 | [mcp/shared/state-kernel.mjs](../mcp/shared/state-kernel.mjs)、[mcp/shared/cross-process-lease.mjs](../mcp/shared/cross-process-lease.mjs)、[mcp/shared/atomic-fs.mjs](../mcp/shared/atomic-fs.mjs)、[mcp/hub.mjs](../mcp/hub.mjs) | `pnpm run test:mcp-unit`、`pnpm run check:harness` |
| 改动极简 CLI / 热更新 / 体检 | [src/cli/index.ts](../src/cli/index.ts)、[src/cli/update-engine.ts](../src/cli/update-engine.ts)、[src/cli/commands/doctor.ts](../src/cli/commands/doctor.ts) | `pnpm run build && pnpm run check && pnpm test` |
| 正式发版、本机热切或回滚 | [release-and-rollback](../.agents/skills/release-and-rollback/SKILL.md)、[scripts/aap-bundle.mjs](../scripts/aap-bundle.mjs) | `pnpm run check:docs && pnpm run check:harness && pnpm test` |
| 改动 Windows 无黑框隐藏链 | [scripts/windows.pyw](../scripts/windows.pyw)、[mcp/stdio.pyw](../mcp/stdio.pyw)、[tests/windows-tree.test.ts](../tests/windows-tree.test.ts) | `pnpm test`（含 `windows-tree.test.ts`） |

## 三、Windows 无控制台执行契约

- 所有 Node 子进程必须设置 `windowsHide: true`，原生程序使用绝对路径与参数数组，禁止经 `cmd.exe` / shell 拼接命令。
- 需要进程树强杀或无黑框代理时走 [scripts/windows.pyw](../scripts/windows.pyw)（`exec-argv` / `media-argv` / `tree-argv`）或 [mcp/stdio.pyw](../mcp/stdio.pyw)。

## 四、仓库级 Skills 索引

| Skill | 路径 | 职责 |
| --- | --- | --- |
| `mcp-and-benchmark` | [.agents/skills/mcp-and-benchmark/SKILL.md](../.agents/skills/mcp-and-benchmark/SKILL.md) | MCP 开发、热重载、无黑框隐藏链与 浏览器和桌面 Benchmark |
| `release-and-rollback` | [.agents/skills/release-and-rollback/SKILL.md](../.agents/skills/release-and-rollback/SKILL.md) | 统一打包、GitHub Releases 发版、本机热切与回滚 |

## 五、标准交付验收命令

```text
pnpm run setup:deps
pnpm run verify
```

等价于依次执行：`check:node` → `build` → `check` → `check:docs` → `check:harness` → `test` → `test:mcp-unit`。

PR 用事件中的基线 SHA、头 SHA 和分支短名，从基线提取 Meta-Gate，检查[分支和标题格式](../CONTRIBUTING.md)、新增空白错误、治理路径及断言退化。修改检查器时，基线通过后再用新版本复查同一组输入。普通标题只检查新增的非合并提交，治理前缀仍覆盖合并提交。主线推送和标签不追溯命名。提交后可在工作分支运行以下命令复现（按实际远端替换 `origin`）。

```bash
node scripts/check-meta-gate.mjs --base origin/main --head HEAD --branch "$(git branch --show-current)"
```

仅传 `--base` 时检查本地工作区，含未跟踪文件。默认单测复用 TypeScript 解析 CLI 与共享底座的声明命名及直接子进程调用。资源归属、异常恢复和敏感信息处理需结合专项测试与人工审查。

### 测试清单

在 `package.json` 的对应 Node 测试命令中逐一登记相对路径。Harness 递归核对 `*.test.*` 和 `*.spec.*` 的 JS、TS 文件（含 m/c 前缀），忽略依赖、构建输出、Git 和本地数据目录。漏列、重复、路径失效或误将手工套件加入默认入口都会失败。扫描只比较文件名，不执行发现的文件。

| 类别 | 入口与范围 |
| --- | --- |
| 默认 | `pnpm test` 覆盖 CLI、Harness、Trace 和更新，`pnpm run test:mcp-unit` 包含模拟页面导航及 MCP 单测。两项都由 `verify` 执行。MCP 单测并行文件数上限为 4，避免大量并发启动挤占模拟 Helper 的响应时间。 |
| 平台限定 | 默认清单保留 `tests/windows-tree.test.ts` 及 `tests/update.test.ts` 的 Windows 垫片用例。非 Windows 跳过相应场景。Windows 需要 pythonw 和 cmd。 |
| 手工浏览器 | `test:browser-mcp` 单列 browser-task.e2e，需独立配对环境。 |
| 手工桌面 | `test:computer-mcp` 单列 computer-task.e2e、windows-helper、video-recorder 与 macos-helper，需独占可用的图形桌面及相应系统组件；macOS CI 设 `AAP_MACOS_SKIP_UI=1` 仅跑无 TCC 路径，真机 smoke/指标/题集见 [macOS 真机验收基线](computer-use-spec.md#macos-真机验收基线)。 |

新增实机用例先审查资源和权限，再同时登记手工入口与 Harness 手工清单。不要把探测到的文件直接送入测试运行器。
