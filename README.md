# Agent 自动化平台

本机任务工作台。首个流程用 ACP 已确认的整片，生成一条可预览、可验收的短片。派单后，选段、剪辑和技术验收分别作为持久任务执行。短片通过技术检查后进入人工验收。

## 本机启动

本机试点访问 http://127.0.0.1:8786。双击 `scripts/windows.pyw` 可启动已有构建。脚本用隐藏进程启动项目的服务，日志写入 `.local`。已有项目 PostgreSQL 启用口令认证，只在回环地址监听。

从干净工作区准备 Node.js 26 LTS、pnpm 11.22、PostgreSQL 18、FFmpeg 与 ffprobe。按 `.env.example` 配置 `.env`，将 ACP 运行路径设为包含人工确认回执与整句选段的整片目录。安装 `pnpm install --frozen-lockfile --ignore-scripts`。首次打开前通过 Python 的无控制台入口构建。

```text
pythonw.exe scripts/windows.pyw build
pythonw.exe scripts/windows.pyw start
pythonw.exe scripts/windows.pyw stop
```

PostgreSQL 可由外部本机实例提供。当前工作区的便携运行时位于 `.local`，用户数据与编译文件使用独立目录。`stop` 会关闭本启动器管理的进程。

## 模块

| 模块 | 职责 |
| --- | --- |
| `packages/core` | 可独立打包的任务规划、Worker 执行与租约接口。核心只依赖运行时标准库。 |
| `packages/sdk` | 可独立打包的接入客户端与公开类型，供 Node 程序和浏览器使用。 |
| `src/postgres` | 持久调度、事务、历史与回执。计划输入为 JSONB，可以绑定其他领域的任务输入。 |
| `src/mv` | 读取 ACP 冻结版本、选择完整歌词片段、独立渲染与检查。 |
| `src/server` | 本机 API、SSE、HTTP Range 预览与装配。 |
| `apps/uig` | 工作台。独立构建静态产物，业务调用只走 SDK。 |

任务版本与步骤租约在提交时再次核对。旧回执进入 Trace。下游按已完成步骤的 ID 读取固定输入。同一个派单请求 ID 可以安全重试，改计划会创建新版本。单机产物按步骤 ID 原子落盘，验收回执和交付决定都核对实际文件的 SHA-256。技术检查包含时长、画幅、帧率、全片解码和音轨电平，看片与最终决定由人完成。

## 程序接入

`@aap/sdk` 提供派单、读取任务、改计划、验收和事件地址。安装构建后的 SDK 压缩包即可使用。动作重试时沿用原请求 ID。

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

`@aap/core` 提供规划函数、`WorkQueue` 接口与 Worker 循环。替换存储时实现队列接口，新增能力时注册函数。UI 只消费公开 SDK。

## 验证

`test` 运行依赖和选段测试。设置 `AAP_TEST_DATABASE_URL` 指向独立 PostgreSQL 测试库后，同时运行真实数据库并发与迟到回执测试。设置 `AAP_CHROME` 指向本机 Chrome 后，`browser-test` 可用临时浏览器配置和隔离数据库模式验证全流程。浏览器测试需要已构建的 API 与 UIG，并读取 `AAP_ACP_RUN_ROOT` 的真实母片。

```text
pythonw.exe scripts/windows.pyw test
pythonw.exe scripts/windows.pyw browser-test
```

首版是单用户、单机试点。数据库之外的动作仅包含只读母片和本地渲染。后续阶段包含 T3 Code、AsterGate、ACP 付费与发布账本、独立 RSI 发布流程。
