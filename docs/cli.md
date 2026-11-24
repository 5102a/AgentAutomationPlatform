# AAP CLI-First 命令行手册

[知识库入口](README.md) · [现行架构](architecture.md) · [操作手册](operations.md) · [SDK 接口](../packages/sdk/src/index.ts)

AAP 采用 **SDK 为核心、CLI 为薄接入层** 的清晰分层设计：

- **程序接入（核心）**：[`@aap/sdk`](../packages/sdk/src/index.ts) 封装全部 HTTP 控制面、工作流发现、派单、审批、上下文、策略、并发档位、开发轨道、集成批次与 SSE 事件流。
- **命令行接入（CLI-First）**：[`src/cli/index.ts`](../src/cli/index.ts) 作为面向终端、脚本与外部 Agent 的统一命令行入口（`aap`），**所有业务与控制面命令一律通过 `@aap/sdk` 调用**，本机进程与不可变发版命令通过 `scripts/windows.pyw` 无控制台隐藏链执行。

任何外部系统既可以直接依赖 `@aap/sdk` 编程接入，也可以直接通过 `aap <命令> --json` 以命令行方式无侵入接入，两者语义完全同源。

## 安装与调用方式

仓库内开发态与已构建态均可通过以下方式调用：

```text
pnpm aap --help
node --env-file-if-exists=.env dist/cli/index.js status
```

不可变发行包（`.local/releases/<sha>/`）同样自带编译后的 `dist/cli/index.js` 与 `bin: { "aap": "./dist/cli/index.js" }`，支持与线上版本严格对齐。

## 全局选项与退出码

| 选项 / 环境变量 | 说明 |
| --- | --- |
| `--api <url>` / `AAP_API_URL` | AAP API 地址，默认 `http://127.0.0.1:${AAP_PORT:-8786}` |
| `--ops-token <token>` / `AAP_OPS_TOKEN` | 高危运维写接口凭据（`x-aap-ops-token`） |
| `--json` | 输出纯 JSON（机器解析与 Agent 自动化推荐） |
| `-h, --help` | 打印帮助信息 |

稳定退出码契约：

| 退出码 | 含义 |
| --- | --- |
| `0` | 执行成功 |
| `2` | 参数或用法错误 |
| `3` | API 4xx 业务/权限/校验/冲突错误 |
| `4` | API 5xx / 503 未装配错误 |
| `5` | 网络错误或本机 AAP 服务不可达 |
| `1` | 其它未归类错误 |

## 全量命令速查

### 1. 平台状态与工作流发现

```text
aap status [--json]
aap health [--json]
aap version [--json]
aap observability [--json]
aap workbench [--json]
aap workflow list [--json]
aap workflow show <workflowId> [--json]
```

### 2. 任务全生命周期

```text
aap task list [--status queued|running|review|delivered|failed|rejected] [--workflow <id>] [--json]
aap task get <taskId> [--json]
aap task submit --workflow <id> --title <标题> (--input <json> | --input-file <path|->) [--goal <json>] [--idempotency-key <uuid>] [--wait] [--json]
aap task tree <taskId> [--json]
aap task trace <taskId> [--max-depth N] [--max-nodes N] [--json]
aap task routing <taskId> --project <projectId> [--json]
aap task rerun-plan <taskId> [--from-version N] [--json]
aap task rerun <taskId> [--from-version N] [--json]
aap task replan <taskId> [--version N] [--input <json> | --input-file <path>] [--goal <json>] [--json]
aap task decide <taskId> --decision accept|reject [--version N] [--sha256 <hex>] [--json]
aap task auto-release <taskId> [--ops-token <token>] [--json]
aap task preview <taskId> [--version N] [--out <filePath>] [--json]
aap task watch <taskId> [--after N] [--no-reconnect] [--until-terminal] [--json]
```

> 说明：`aap task watch --json` 采用 **NDJSON**（每行一个 `TaskEvent` JSON）实时流式输出，`Ctrl-C` 优雅退出返回 `0`；`aap task preview --json` 对 JSON 产物直接输出解析后的 JSON 本体，非 JSON 文本输出 `{ contentType, text }`，二进制产物输出元数据并配合 `--out` 落盘；`aap task submit --wait` 支持 `--timeout-ms N`。

### 3. 决策收件箱、审批与共享上下文

```text
aap inbox [--json]
aap approval list [--status pending|all] [--task <taskId>] [--json]
aap approval decide <approvalId> --decision approved|rejected|cancelled [--by <actor>] [--note <text>] [--json]
aap context list <taskId> --project <projectId> [--scope task|project] [--scope-id <id>] [--key <key>] [--latest-only] [--json]
aap context get <taskId> <contextId> --project <projectId> [--json]
aap context write --scope task|project --scope-id <id> --project <projectId> --key <key> (--payload <json> | --payload-file <path>) [--visibility scoped|project_shared] [--json]
```

### 4. 运行态治理（Worker 池、插件、自动放行、并发配置）

```text
aap worker list [--stale-ms N] [--json]
aap worker drain <workerId> [--json]
aap worker reap [--stale-ms N] [--json]

aap plugin list [--json]

aap policy list [--json]
aap policy set <workflow> --enabled|--disabled --min-passes N --max-cost N --by <actor> [--require-clean|--no-require-clean] [--ops-token <token>] [--json]
aap policy freeze --by <actor> [--reason <text>] [--ops-token <token>] [--json]
aap policy unfreeze --by <actor> [--ops-token <token>] [--json]
aap policy audit [--task <taskId>] [--limit N] [--json]

aap concurrency get [--json]
aap concurrency set (--mode low|medium|high | --config <json> | --config-file <path>) [--json]
aap concurrency resolve <pointId> [--override <json>] [--json]
```

### 5. 并行开发轨道、集成合流与 RSI 治理

```text
aap track list [--status <status>] [--base-sha <sha40>] [--limit N] [--json]
aap track create (--input <json> | --input-file <path>) [--idempotency-key <key>] [--json]
aap track preview-start <trackId> [--keep-schema] [--json]
aap track preview-stop <trackId> [--no-drop-schema] [--json]

aap integration list [--status <status>] [--limit N] [--json]
aap integration create --batch-key <key> --track <trackKey> [--track <trackKey> ...] [--base-sha <sha40>] [--idempotency-key <key>] [--json]

aap rsi status | improvements | roadmap | tracks [--json]
aap rsi audit-proposal (--proposal <json> | --proposal-file <path>) [--json]
aap rsi proposals [--limit N] [--json]
aap rsi record-proposal (--proposal <json> | --proposal-file <path>) [--json]
aap rsi approve-proposal <proposalId> --by <approver> [--ops-token <token>] [--json]
```

### 6. 本机服务生命周期、发版与备份

本机服务命令使用宿主配置。启动器按本次实例的端口与 Worker 身份确认就绪。Windows 从 CLI 到原生子进程沿用隐藏启动链。

```text
aap service start [--no-wait] [--wait-ms N] [--json]
aap service stop [--no-wait] [--wait-ms N] [--json]
aap service build | test | browser-test | docs-check | harness-check | check-config | migrate [--json]
aap release status | pack | verify | activate | rollback | uig-status | uig-pack | uig-verify | uig-activate | uig-rollback [options] [--json]
aap backup --out <dir> [--json]
aap restore --from <dir> --artifacts <dir> [--json]
```

`start --no-wait` 在启动请求获确认后返回。`stop` 默认等排水完成、受管进程退出、实例锁释放，才报告停止成功。`stop --no-wait` 在目标实例确认停止请求后返回。超时、强停或进程残留会在 JSON 回执中区分。Windows 的 `pythonw.exe scripts/windows.pyw stop` 保留提交停止请求后立即返回的行为。
