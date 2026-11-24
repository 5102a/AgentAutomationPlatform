# Agent 自动化平台

AAP 是通用任务自动化平台，提供持久派单、领域执行、Trace、验收和隔离自迭代。ACP 短片和非 ACP 的 JSONL 汇总是两条已验证的工作流。

[使用指南](docs/usage-guide.md) · [项目知识库](docs/README.md) · [CLI 命令行手册](docs/cli.md) · [工程 Harness 与上下文地图](docs/harness.md) · [Agent 开发指南](AGENTS.md) · [原始方案与评审](docs/history/original-plan.md) · [当前架构](docs/architecture.md) · [操作手册](docs/operations.md) · [发布及验收证据](docs/history/releases.md)

## 本机启动

默认工作台地址为 http://127.0.0.1:8786。Windows、Linux 和 macOS 共用 [AAP CLI 启停命令](docs/cli.md#6-本机服务生命周期发版与备份)。Windows 也可双击 `scripts/windows.pyw` 启动已有构建，后台进程全链无窗口。宿主日志写入 `.local`。

准备 Node.js 26.13.1–26.x、pnpm 11.22.0、Python 3.9 及以上和 PostgreSQL 18，按 `.env.example` 配置 `.env`。短片工作流另需 FFmpeg、ffprobe 和确认过的 ACP 母片。用 `pnpm install --frozen-lockfile --ignore-scripts` 安装依赖。首次启动前构建，Windows 上使用隐藏的 Python 入口构建。

```text
pnpm aap service check-config --json
pnpm aap service start
pnpm aap service stop
```

Linux 和 macOS 默认连接预先启动的 PostgreSQL。Windows 继续支持 `.local` 下的便携运行时。默认 CLI 停止会等待 Worker 排水、受管进程退出和实例锁释放。外部 PostgreSQL 由其宿主管理。配置和兼容入口见[操作手册](docs/operations.md#在新的本机环境启动)。

## 本机发布与回滚

从干净已构建提交打包一个不可变发行，校验清单和每文件 SHA-256，再切换或回滚。发行只含运行需要的 `dist/`、`migrations/`、固定 `@aap/core`、`@aap/sdk` 编译产物和同一 `pnpm-lock.yaml`，不含 `.env`、数据目录或模型凭据；全程不访问远端，已存在的发行目录不会被覆盖。

```text
pythonw.exe scripts/windows.pyw release pack --sha <40位提交SHA>
pythonw.exe scripts/windows.pyw release verify --sha <40位提交SHA>
pythonw.exe scripts/windows.pyw release activate --sha <40位提交SHA>
pythonw.exe scripts/windows.pyw release rollback
pythonw.exe scripts/windows.pyw release status
```

`activate` 先校验目标发行再原子写 `.local/releases/active.json`，保留旧发行和 `.local/releases/history.jsonl` 审计。`rollback` 只移动该受控指针。`start` 读取并校验活动发行，失败即拒绝启动；没有活动发行时仍启动原默认构建。发行启动会设置 `AAP_RELEASE_SHA`，`GET /api/v1/version` 与 SDK 的 `getRelease()` 返回实际版本 SHA，可用它核对运行的发行。切换与回滚不触碰数据库、用户文件、PostgreSQL 身份和在途工单；未知派单回执仍走既有对账，只有精确会话才结算。第八阶段通过后关闭原路线图派单，持续自迭代使用独立的工单、自动验收和发行记录。

## 模块

| 模块 | 职责 |
| --- | --- |
| `packages/core` | 可独立打包的任务规划、Worker 执行与租约接口。核心只依赖运行时标准库。 |
| `packages/sdk` | 可独立打包的接入客户端与公开类型，供 Node 程序和浏览器使用。 |
| `src/postgres` | 持久调度、事务、历史与回执。计划输入为 JSONB，可以绑定其他领域的任务输入。 |
| `src/mv` | 读取 ACP 冻结版本、选择完整歌词片段、独立渲染与检查。 |
| `src/server` | 本机 API、SSE、HTTP Range 预览与装配。 |
| `src/execution` | 可选的 Herdr 执行适配器。工作台和核心包独立于其协议。 |

任务版本与步骤租约在提交时再次核对。旧回执进入 Trace。下游按已完成步骤的 ID 读取固定输入。同一个派单请求 ID 可以安全重试，改计划会创建新版本。单机产物按步骤 ID 原子落盘，验收回执和交付决定都核对实际文件的 SHA-256。技术检查包含时长、画幅、帧率、全片解码和音轨电平，看片与最终决定由人完成。

## 程序接入

普通任务可提交通用 `goal`，包含 `objective`（目标）、`acceptance`（验收条件）和可选 `constraints`（约束）。目标与任务版本一起保存，写入 Trace，并随步骤租约交给执行器。重规划时省略 `goal` 会沿用原目标。工作台的「新建通用目标任务」可从已注册工作流中选择执行能力。业务输入的校验由所选工作流负责，普通任务的产物验收仍由执行能力和当前工作流负责。

`@aap/sdk` 提供工作流与输入 Schema 发现、派单、读取任务、改计划、验收和事件地址。安装构建后的 SDK 压缩包即可使用。动作重试时沿用原请求 ID。

```ts
import { randomUUID } from 'node:crypto';
import { createClient } from '@aap/sdk';

const client = createClient({ baseUrl: 'http://127.0.0.1:8786' });
const requestId = randomUUID();
const { id } = await client.createTask({
  workflow: 'mv.excerpt.v1',
  title: '短片试剪',
  input: { targetSeconds: 30 },
}, requestId);
const task = await client.getTask(id);
```

`@aap/core` 提供规划函数、`WorkQueue`、`ExecutionBackend` 和 Worker 循环。存储与执行器分别接入对应接口，UIG 只消费公开 SDK。Agent 开发入口见 AGENTS.md。

除任务接口外，SDK 还提供三个只读视图：`getRoadmap()` 读取既有的 `/api/v1/aap/roadmap`（阶段号、状态、Git 基线与当前尝试），`getObservability()` 读取 `/api/v1/observability`（任务状态计数、路线图阶段、工作单/会话/基线关联与最新已知失败的类型），`getRelease()` 读取 `/api/v1/version`（当前实际运行的已验证发行 SHA，无活动发行时为 `null`）。三者都只读。观测视图仅返回状态、关联标识和失败类型。工作台仅用它们渲染一个精简状态区，导航到 `/rsi.html` 查看自迭代阶段。

## 执行后端

默认 `local`。需要 Herdr 时，启动独立的 Herdr Core，将 `AAP_EXECUTION_BACKEND` 设为 `herdr`，并将 `AAP_HERDR_ENDPOINT` 指向 Core 的本机命名管道或 Unix socket。重启 Worker 后生效，Trace 会记录领单时使用的执行器。

Herdr 适配器使用 `machine.exec` 和直接参数列表，结构化输入通过标准输入传递。Worker 继续持有任务租约，Core 管理本地子进程。运行服务和程序接入可以在 Herdr 桌面端关闭时使用。

## 验证

`test` 运行依赖和选段测试。设置 `AAP_TEST_DATABASE_URL` 指向独立 PostgreSQL 测试库后，同时运行真实数据库并发与迟到回执测试。设置 `AAP_CHROME` 指向本机 Chrome 后，`browser-test` 可用临时浏览器配置和隔离数据库模式验证全流程。浏览器测试需要已构建的 API 与 UIG，并读取 `AAP_ACP_RUN_ROOT` 的真实母片。

```text
pythonw.exe scripts/windows.pyw test
pythonw.exe scripts/windows.pyw browser-test
```

当前是单用户、单机试点。ACP 的成片确认、发布和付款由 ACP 权威入口处理。

## 受控自迭代

开启 `AAP_RSI_ENABLED=1` 后，八阶段验收完成即进入持续自迭代。以 PostgreSQL 中真实的 `task.review` Trace 为输入，当前登记 SSE 空闲心跳和任务产物预览缓存两个选题。调度器按登记顺序选取未处理且基线可复现的问题，预览选题从真实送审 Trace 获取产物并探测线上响应头。每个配方对应一个持久工单，保留 Trace 版本与游标、基线、会话、候选和独立评测回执。设置 `AAP_RSI_CONTINUOUS=0` 可暂停持续派单。

可通过 `AAP_RSI_GOAL_FILE` 指定本地主机上的目标配置文件，字段为 `objective`、可选 `constraints` 和按优先级排列的 `topics`。`topics` 使用已登记的选题 ID，例如 `11-sse-heartbeat`、`12-preview-cache`。派单时封存目标与独立评测的验收项，已派工单继续按原快照运行。新增选题时登记对应的 Trace 证据、受控执行范围和独立评测，调度器沿用同一套目标、去重和晋级逻辑。

T3 Code 固定使用 DeepSeek V4.1 Flash，思考强度 High。初稿仅改了允许的文件但内容未通过精确补丁检查时，可对同一工作树、同一 High 会话续派一次修正，按新运行 ID 独立对账。`aap rsi improvements` 与 `@aap/sdk` 的 `listImprovements()` 展示候选、改动和评测（前端工作台已移除）。用同一条 Trace 独立回放基线和候选，只有候选通过全部检查、基线对照检查有效且目标指标确有改进时才自动验收。自动验收绑定候选 SHA 与评测回执。版本发布有独立入口。

自迭代总览现在只有一个入口：`aap rsi status|improvements|roadmap|tracks`。原先前端工作台里的 `apps/uig/src/improvements-view.tsx` 与 `improvements.css` 已随 UIG 移除（归档说明见[Harness 的归档口径](docs/harness.md#十七已移除子系统与归档口径)），如果要重建可视化，从 SDK 的工单快照入手，不要假设旧组件还在。

首次运行需配置 `AAP_RSI_GIT`、`AAP_RSI_T3_EXE`、`AAP_RSI_T3_CLI`（T3 安装目录中的 CLI 脚本）、`AAP_RSI_T3_HOME`、`AAP_RSI_T3_PROVIDER` 和独立的 `AAP_TEST_DATABASE_URL`。构建后沿用 Windows 无控制台启动方式。
