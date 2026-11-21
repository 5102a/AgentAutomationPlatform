# 操作手册

[知识库入口](README.md) · [当前架构](architecture.md) · [Agent 工作方法](agent-workflow.md)

## 在新的本机环境启动

1. 按 [package.json](../package.json) 安装 Node.js 26.13.1–26.x 和 pnpm 11.22.0，用锁文件安装依赖。准备本机 PostgreSQL。项目的开发环境使用 PostgreSQL 18。准备 FFmpeg、FFprobe 和已经确认的 ACP 母片后可启用短片工作流。
2. 根据 [.env.example](../.env.example) 创建本机 `.env`。数据库只在回环地址监听；默认工作台地址为 `http://127.0.0.1:8786`。仅运行非 ACP 任务时省略 `AAP_ACP_RUN_ROOT`。需要 Herdr 或 T3 时再配置对应本机入口。模型、凭据和真实媒体由各自环境提供。
3. 安装依赖使用 `pnpm install --frozen-lockfile --ignore-scripts`。在 Windows 通过项目约定的无控制台入口执行。已经有构建和配置时，可以双击 [Windows 启动器](../scripts/windows.pyw)。

```text
pythonw.exe scripts/windows.pyw build
pythonw.exe scripts/windows.pyw start
pythonw.exe scripts/windows.pyw stop
```

Windows 后台执行须沿完整进程链保持隐藏。Agent 调用 `pythonw.exe` 时传绝对路径和独立参数，Node 子进程使用 `windowsHide: true`，由 Python 使用 `CREATE_NO_WINDOW` 启动控制台程序。保持标准 `PATHEXT`、`ComSpec` 和 System32 的 PATH。启动器只管理本项目子进程，外部 PostgreSQL 由环境自行维护。状态日志见 `.local/launcher.log`、`.local/api.log`、`.local/worker.log` 和 `.local/rsi.log`。

## 用工作台或 SDK 执行普通任务

工作台支持派单、查 Trace、预览交付物和验收。工作区的「新建通用目标任务」使用工作流发现，并提交独立的目标、验收条件与约束。线上能力看发行状态。

程序先发现工作流，再按其输入 Schema 处理参数。下面是隔离测试或有授权的本地任务示例：

```ts
import { randomUUID } from 'node:crypto';
import { createClient } from '@aap/sdk';

const aap = createClient({ baseUrl: 'http://127.0.0.1:8786' });
const workflows = await aap.listWorkflows();
const workflow = workflows.find(item => item.id === 'local.jsonl-summary.v1');
if (!workflow) throw new Error('当前环境未启用 JSONL 工作流');

const requestId = randomUUID();
const { id } = await aap.createTask({
  workflow: workflow.id,
  title: '检查交接记录',
  input: { lines: ['{"team":"A"}', '{"team":"B"}'] },
}, requestId);
const task = await aap.getTask(id);
const stream = aap.eventsUrl(id, task.cursor);
```

重试保留原请求幂等键。查询任务用 `GET /api/v1/tasks/:id`，事件使用 `GET /api/v1/tasks/:id/events?after=<cursor>`。支持用 `Last-Event-ID` 断线续读。提交交付决定前绑定当前版本和对应产物 SHA。已上线的版本、路线图、候选分别看 `GET /api/v1/version`、`GET /api/v1/aap/roadmap`、`GET /api/v1/aap/improvements`。

## 运行和恢复 RSI

- 开启 `AAP_RSI_ENABLED=1` 时使用已登记的 Trace 规则。设置 `AAP_RSI_CONTINUOUS=0` 可暂停持续迭代。T3 配置见 [.env.example](../.env.example)。配置值应使用经核验的实际本机路径及 provider。
- 工作区版本支持 `AAP_RSI_GOAL_FILE`，文件提供目标、可选约束和选题 ID 优先级。工单保存派单时的目标与可信评测检查项。
- 对在途任务先看工单、T3 会话或运行 ID 与数据库账本。已进入 `dispatching` 或结果未知时先查原请求。确认同一执行回执后恢复，不补发一条新的请求来替换未知结果。
- `approved` 对应独立验收通过。部署从已验收的候选另行走发行流程。

## 验证

```text
pythonw.exe scripts/windows.pyw test
pythonw.exe scripts/windows.pyw browser-test
pythonw.exe scripts/windows.pyw docs-check
pythonw.exe scripts/windows.pyw harness-check
```

`test` 与 [package.json 的 test 清单](../package.json)一致。数据库测试通过 `AAP_TEST_DATABASE_URL` 使用独立测试库。浏览器验收需 `AAP_CHROME`、已构建 UI 和用于试点的 ACP 测试素材。测试产物用隔离路径。迁移按顺序校验已应用脚本的哈希，任何结构改动追加新迁移。

`harness-check` 运行[工程护栏脚本](../scripts/check-harness.mjs)，静态核对文档入口与库内链接、Skills frontmatter、core 与 UIG 的依赖红线，以及迁移序号和登记一致性。它只读仓库且零外部依赖，可用 `node scripts/check-harness.mjs --root <工作树副本>` 单独执行；回归用例见[harness 测试](../tests/harness.test.ts)。违规项以非 0 退出码返回并逐条列出，先修好再提交。

## 发布与回滚

1. 确定目标 Git SHA、当前活动 SHA 和受授权的发布范围。用干净的构建检出打包。生产验证前记录同一条 Trace 的基线。
2. 打包和校验。发布包固定运行产物、依赖锁和 SDK/Core 包，运行配置和用户数据在包外。
3. 优雅停止本项目服务，激活已校验发行后再启动。确认 `/api/v1/version` 与 `/api/v1/health` 上的 SHA 匹配。在同一真实 Trace 上复验候选改善及回归项。
4. 需要回滚时优雅停机并切回前一已验证的发行。回滚命令切发行指针，数据库迁移、领域操作和用户数据有各自的兼容与恢复要求。先对账已经受理的动作。

```text
pythonw.exe scripts/windows.pyw release pack --sha <完整提交SHA>
pythonw.exe scripts/windows.pyw release verify --sha <完整提交SHA>
pythonw.exe scripts/windows.pyw stop
pythonw.exe scripts/windows.pyw release activate --sha <完整提交SHA>
pythonw.exe scripts/windows.pyw start
pythonw.exe scripts/windows.pyw release status
```

回滚使用同样的停机、切换、启动顺序，切换步骤改为 `release rollback`。批准与发行记录加到[验收历史](history/releases.md)。

[心跳回放](evidence/replay/verify-live-sse.mjs)和[预览回放](evidence/replay/verify-live-preview.mjs)只读访问本机生产 API，绑定真实任务 ID、游标和发行 SHA，结果写到指定路径。参数与调用方式见[回放说明](evidence/replay/README.md)。

## 备份与迁移到新环境

通过[备份程序](../scripts/aap-backup.mjs)导出一致的 PostgreSQL 快照、受确认产物与文件清单。运行环境需要对应 PostgreSQL 工具，必要时用 `AAP_PG_BIN` 指定。恢复前把 `AAP_RESTORE_DATABASE_URL` 指向隔离的空目标数据库，并使用新的产物目录。数据库和产物恢复到相同快照后核对清单摘要、版本和任务状态。

```text
pythonw.exe scripts/windows.pyw backup --out <新备份目录>
pythonw.exe scripts/windows.pyw restore --from <备份目录> --artifacts <隔离产物目录>
```

迁移到新主机时携带仓库、经授权的备份和所需本机配置。库内的设计、命令和回执可独立阅读。实时数据库、原始媒体、凭据以及 T3 会话目录继续由各自系统维护。
