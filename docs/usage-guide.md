# AAP 使用指南（CLI-First & Agent 接入）

[项目首页](../README.md) · [项目知识库](README.md) · [CLI 命令速查](cli.md) · [操作手册](operations.md)

AAP 是面向个人开发者与多 Agent 协作的 **CLI-First 任务自动化内核**：PostgreSQL 作为唯一状态真相源，多 Worker 并发领单执行，所有控制面与业务操作统一通过 `@aap/sdk` 与 `aap` CLI 完成，并在终端内实时渲染任务状态 DAG。

---

## 1. 环境准备（首次部署）

需要本机具备：
- **Node.js `26.13.1–26.x`** 与 **pnpm `11.22.0`**
- **Python 3.9+**（跨平台无控制台服务监督器 `scripts/windows.pyw` 使用）
- **PostgreSQL 16+**（可用已有实例，也可用项目隔离的便携实例）

### 1.1 安装依赖与构建

```bash
pnpm install --ignore-scripts
pnpm build
```

> 若全局 npm 源指向私有镜像并遇到依赖 404，可显式指定官方源：`pnpm install --ignore-scripts --registry=https://registry.npmjs.org/`。

### 1.2 配置 `.env` 与 `aap.service.json`

参考 [.env.example](../.env.example) 在仓库根目录创建 `.env`（已被 `.gitignore` 忽略）：

```dotenv
AAP_DATABASE_URL=postgresql://aap:your_password@127.0.0.1:55473/aap
AAP_TEST_DATABASE_URL=postgresql://aap:your_password@127.0.0.1:55473/aap_test
AAP_PORT=8786
AAP_DATA_DIR=.local/data
AAP_EXECUTION_BACKEND=local
LC_ALL=C
```

> **macOS 提示**：保留 `LC_ALL=C` 可避免本机 PostgreSQL 启动时报 `postmaster became multithreaded during startup`。

如果希望由 AAP 监督器自动启停**项目专属便携 PostgreSQL**（不占用系统默认 5432 端口），初始化数据目录并创建仓库根目录 `aap.service.json`（同样被 `.gitignore` 忽略）：

```bash
# 1. 初始化隔离库（以 Homebrew PostgreSQL 为例）
mkdir -p .local .local/data
LC_ALL=C initdb -D .local/postgres -U postgres --auth=trust --encoding=UTF8 --locale=C
LC_ALL=C pg_ctl -D .local/postgres -l .local/postgres-init.log -o "-h 127.0.0.1 -p 55473 -k ''" start
psql -h 127.0.0.1 -p 55473 -U postgres -d postgres -c "CREATE ROLE aap WITH LOGIN SUPERUSER PASSWORD 'your_password';"
createdb -h 127.0.0.1 -p 55473 -U postgres -O aap aap
createdb -h 127.0.0.1 -p 55473 -U postgres -O aap aap_test
pg_ctl -D .local/postgres stop -m fast
```

```json
{
  "defaults": {
    "nodePath": "/path/to/node-v26.13.1/bin/node",
    "pgBinDir": "/opt/homebrew/bin",
    "pgDataDir": ".local/postgres",
    "postgresMode": "portable"
  }
}
```

若使用外部已运行的 PostgreSQL，将 `postgresMode` 设为 `"external"`（Linux/macOS 默认值）即可。

---

## 2. 启动与停止服务

```bash
# 预检配置（端口、连接池预算、Node 与 PG 路径）
pnpm aap service check-config --json

# 一键启动（按需拉起便携 PG → 执行全部迁移 → 启动 API 与 Worker → 等待健康就绪）
pnpm aap service start

# 优雅停止（等待 Worker 排水完成、进程退出、实例锁释放）
pnpm aap service stop
```

常用健康与运行态检查：

```bash
pnpm aap health          # 健康探针与迁移完整性
pnpm aap worker list     # 在线 Worker 心跳与并发占用
pnpm aap observability   # 任务分布与数据库连接池水位
```

运行日志统一在 `.local/` 下：`launcher.log`、`api.log`、`worker.log`、`postgres.log`。

---

## 3. 核心任务闭环（5 步上手）

### 第 1 步：发现工作流与输入 Schema

```bash
pnpm aap workflow list
pnpm aap workflow show local.jsonl-summary.v1
```

默认内置开启的工作流：
- `local.jsonl-summary.v1`：本地 JSONL 解析、汇总、落盘交付（零外部模型依赖，适合冒烟与联调）。
- `agent.lead-orchestrate.v1`：树状主从多任务编排（拆分子任务、共享上下文、审批休眠恢复、级联重跑）。

### 第 2 步：派单

```bash
# 异步派单（立刻返回 taskId 与幂等键）
pnpm aap task submit \
  --workflow local.jsonl-summary.v1 \
  --title "日志汇总示例" \
  --input '{"lines":["{\"status\":\"ok\",\"ms\":12}","{\"status\":\"ok\",\"ms\":18}"]}'

# 同步等待到终态（review / delivered / failed / rejected）
pnpm aap task submit \
  --workflow local.jsonl-summary.v1 \
  --title "同步等待示例" \
  --input '{"lines":["{\"a\":1}"]}' \
  --wait --timeout-ms 60000
```

复杂 JSON 建议通过文件或管道传入：

```bash
cat payload.json | pnpm aap task submit \
  --workflow local.jsonl-summary.v1 \
  --title "管道输入示例" \
  --input-file -
```

### 第 3 步：在终端实时观测 Workflow 实例

```bash
# 单次查看按 Workflow 分组的实例总览
pnpm aap status

# 终端实时清屏刷新（默认 1500ms，Ctrl-C 退出）
pnpm aap status --watch
pnpm aap status -w --interval 1000

# 聚焦单棵任务委派树与步骤 DAG
pnpm aap status <taskId> --watch

# 限制为 10 张任务单，并包含已交付任务
pnpm aap status --limit 10 --all
```

图例含义：`●` 运行中、`◉` 待验收、`○` 排队中、`✓` 已完成/已交付、`✗` 失败、`⊘` 已退回。  
总览每张任务单一行，例如 `✓ plan  ● dispatch  ○ collect`。同一任务的多个并行步骤可以同时显示 `●`。指定任务 ID 后可查看详细 DAG，包括分叉、汇聚和上游依赖。

### 第 4 步：处理审批与异常重跑（按需）

```bash
# 查看待我决定（待审批 + 待验收）
pnpm aap inbox

# 批准或驳回人工审批单
pnpm aap approval decide <approvalId> --decision approved --by owner --note "确认执行"

# 调整输入并重规划新版本 / 触发下游级联重跑
pnpm aap task replan <taskId> --input '{"lines":["{\"a\":2}"]}'
pnpm aap task rerun-plan <taskId>
pnpm aap task rerun <taskId>
```

### 第 5 步：预览交付物并验收收口

```bash
# 查看交付产物（二进制产物加 --out <文件路径> 落盘）
pnpm aap task preview <taskId>

# 验收通过或退回（自动绑定当前版本与产物 SHA-256）
pnpm aap task decide <taskId> --decision accept
# 或：pnpm aap task decide <taskId> --decision reject
```

---

## 4. 其他 Agent（Claude Code / Codex / 脚本）接入指南

同一台机器上的外部 Agent **无需访问数据库或读取 `.env`**，只要本机 AAP 服务在运行，直接调用 CLI 即可。

### 4.1 跨目录稳定调用方式

为避免受外部 Agent 的当前工作目录或默认 Node 版本影响，直接用固定路径调用已构建的入口：

```bash
AAP="/path/to/node-v26.13.1/bin/node /path/to/AgentAutomationPlatform/dist/cli/index.js"
$AAP health --json
```

或把上面两行写成 `PATH` 中的一个可执行 wrapper 脚本（例如 `~/.local/bin/aap`），之后任何 Agent 都可直接运行 `aap <命令> --json`。

### 4.2 推荐的 Agent 自动化闭环协议

外部 Agent 调 AAP 时**始终携带 `--json`**，遵循以下 4 步契约：

1. **发现 Schema**：`aap workflow list --json` → `aap workflow show <id> --json`，严格按返回的 `inputSchema` 构造输入。
2. **幂等派单**：显式生成并保存 `--idempotency-key <uuid>`，网络重试时复用同一个 key，避免重复建单：
   ```bash
   aap task submit \
     --workflow local.jsonl-summary.v1 \
     --title "Agent 自动任务" \
     --idempotency-key "$REQ_UUID" \
     --input-file - \
     --wait --timeout-ms 120000 --json
   ```
3. **流式观测（长任务推荐）**：
   - 事件流：`aap task watch <taskId> --until-terminal --json`（每行一个 JSON 事件，NDJSON）
   - 周期快照：`aap status <taskId> --watch --interval 2000 --json`（每行一个含 DAG 的完整快照）
4. **读取结果与收口**：
   - `aap task preview <taskId> --json` 校验产物内容
   - `aap task decide <taskId> --decision accept --json` 完成交付，或 `replan` 重试

### 4.3 退出码与安全边界

| 退出码 | 含义 | Agent 处理建议 |
| --- | --- | --- |
| `0` | 成功 | 解析 stdout JSON |
| `2` | 参数/用法错误 | 修正参数（勿原样重试） |
| `3` | API 4xx（校验/权限/版本冲突） | 读取 stderr JSON `message`，刷新快照后再处理 |
| `4` | API 5xx / 503 能力未装配 | 503 为能力未开启，5xx 可退避重试 |
| `5` | 网络不可达 | 检查本机是否已执行 `aap service start` |

安全约束：
- `--api` 必须使用 `127.0.0.1`（`localhost` 会被安全边界直接拒绝返回退出码 `2`）。
- 服务端启用 `AAP_OPS_TOKEN` 时，高危运维写命令（如 `aap rsi approve-proposal`）需传 `--ops-token <token>` 或设置环境变量 `AAP_OPS_TOKEN`。

---

## 5. 启用更多工作流与能力

按需在 `.env` 中开启对应开关，然后执行 `pnpm aap service stop && pnpm aap service start` 生效：

| 能力 | 需要配置的环境变量 | 说明 |
| --- | --- | --- |
| 受控 LLM 摘要 (`local.llm-brief.v1`) | `AAP_LLM_BRIEF_ENABLED=1`（可选 `AAP_LLM_BRIEF_MODEL`） | 经本机回环 LLM Proxy 调用模型生成摘要并校验 |
| 受控隔离编码与评审 (`agent.code-worktree.v1` / `agent.code-review.v1`) | `AAP_CODE_WORKFLOW_ENABLED=1`、`AAP_CODE_REPO_ROOT=<默认仓库>`、`AAP_CODE_ALLOWED_REPOS=<仓库1,仓库2>`、`AAP_CODE_EXECUTOR=claude\|codex`（可选 `AAP_CODE_CLAUDE_BIN` / `AAP_CODE_CODEX_BIN` / `AAP_CODE_MODEL` / `AAP_CODE_ALLOW_DIRTY_BASE=1`） | 支持本机直连 `claude` / `codex`（无需 T3）或 T3 模式；支持派单时通过可选 `repoRoot` 与 `harness` 指定目标仓库和执行器；开启 `AAP_CODE_ALLOW_DIRTY_BASE=1` 时主仓有未提交改动也能按冻结基线建隔离工作树或跑只读评审（评审前后仍严格校验主仓状态未变化）；不自动 push |
| ACP 短片 (`acp.clip.v1`) | `AAP_ACP_RUN_ROOT=<母片目录>`、`AAP_FFMPEG`、`AAP_FFPROBE` | 只读读取母片、渲染并做技术验收 |
| Herdr 后端 | `AAP_EXECUTION_BACKEND=herdr`、`AAP_HERDR_ENDPOINT=<路径>` | 替换默认 `local` 执行器 |

### 5.1 受控隔离编码与只读评审派单示例

启用 `AAP_CODE_WORKFLOW_ENABLED=1` 后，任何外部 Agent 均可直接通过 `aap` 派发只读评审或隔离编码任务：

```bash
# 1. 只读交叉评审（不修改任何文件）
aap task submit \
  --workflow agent.code-review.v1 \
  --title "只读评审最新提交" \
  --idempotency-key "$(uuidgen | tr '[:upper:]' '[:lower:]')" \
  --input '{
    "projectId": "my-project",
    "repoRoot": "/path/to/allowed-repo",
    "baseSha": "<40位基线SHA>",
    "targetCommitSha": "<40位目标SHA>",
    "allowedPaths": ["src/"],
    "harness": "claude-code",
    "checklist": ["只检查正确性与边界条件"]
  }' \
  --wait --timeout-ms 300000 --json

# 2. 受控隔离编码（自动开隔离 worktree，限制允许改动路径，不自动 push）
aap task submit \
  --workflow agent.code-worktree.v1 \
  --title "补齐多语言文案" \
  --idempotency-key "$(uuidgen | tr '[:upper:]' '[:lower:]')" \
  --input '{
    "projectId": "my-project",
    "repoRoot": "/path/to/allowed-repo",
    "worktreeLabel": "i18n-copy",
    "baseRef": "HEAD",
    "allowedPaths": ["apps/web/src/locales/"],
    "verifyChecks": [],
    "harness": "claude-code",
    "prompt": "补齐缺失的英文与中文文案键，并提交到当前隔离分支。"
  }' \
  --wait --timeout-ms 600000 --json
```

---

## 6. 常用验证与排障速查

```bash
# 类型检查、构建、文档与 Harness 静态护栏
pnpm build && pnpm check && pnpm check:docs && pnpm check:harness

# 运行全量测试（需 .env 中已配置 AAP_TEST_DATABASE_URL 且 PG 已运行）
node --env-file=.env --test --test-isolation=none tests/core.test.ts tests/cli.test.ts tests/cli-dag.test.ts tests/postgres.test.ts

# 回收异常退出 Worker 的僵尸租约
pnpm aap worker reap
```

常见报错处理：
- **`AAP 服务端安全边界强制 Host 为 127.0.0.1`**：把 `localhost` 替换为 `127.0.0.1`。
- **macOS 便携 PostgreSQL 启动报 `postmaster became multithreaded during startup`**：在 `.env` 和启动 shell 中设置 `LC_ALL=C`。
- **端口被占用或残留实例锁**：先查 `.local/service/current.json` 与 `.local/launcher.log`，再执行 `pnpm aap service stop`。

完整命令参数见 [CLI 命令行手册](cli.md)，不可变发版与回滚见 [操作手册](operations.md)。
