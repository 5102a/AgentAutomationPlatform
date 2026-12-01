---
name: add-workflow
description: 新增或扩展 AAP 工作流时加载，覆盖注册、输入 Schema、步骤能力、边界校验与验证命令。
---

# 新增工作流（add-workflow）

## 触发条件

- 需要让平台承接一种新的业务交付，或为既有领域增加一条步骤链。
- 需要让新执行能力出现在 `GET /api/v1/workflows` 与 SDK 的 `listWorkflows()` 中。
- 需要补输入 Schema、验收步骤、产物格式或执行能力。

只改文档、样式或工作台展示时不要加载本 Skill。

## 权威源码入口

下表链接均从本文件所在目录出发，指向仓库内的真实文件。

| 事项 | 权威入口 |
| --- | --- |
| 工作流注册、请求校验、SSE 与预览 | [HTTP 边界](../../../src/server/http.ts) 的 `createApi`：`workflows` 数组、`RegisteredWorkflow`、`POST /api/v1/tasks` |
| 服务装配与环境开关 | [服务入口](../../../src/server/main.ts)：`capabilities` Map、`AAP_EXECUTION_BACKEND` |
| 请求、目标与决定 Schema | [请求契约](../../../src/contracts.ts)：`submitBody`、`goalBody`、`decisionBody` |
| 可直接照搬的最小实现 | JSONL 工作流（已移除）：`jsonlWorkflow()`、`jsonlCapabilities()` |
| 步骤计划与执行接口 | [核心导出](../../../packages/core/src/index.ts)、[步骤规划](../../../packages/core/src/plan.ts) |
| 持久化计划与验收步骤 | [任务仓储](../../../src/postgres/tasks.ts)：`Workflow`、`addPlan` |
| 产物命名与扩展名 | [产物工具](../../../src/artifacts.ts)：`artifactName`、`artifactExtension` |
| 声明式组合工作流与分权原语 | [组合编译](../../../src/delivery/composition.ts)（`upstreamProjection` / `pathGuard` / `requireP0Evidence` / `needsRuntimeSlot` / `redteam`）、[产品分权工作流](../../../workflows/product-delivery.json) |
| 任务类型路线与红线 | [工程 Harness 与上下文地图](../../../docs/harness.md) |

## 分步操作规范

1. 定义 `Workflow`：`key` 全局唯一，`steps` 用 `StepSpec`（`key`、`capability`、`needs`）描述，`deliveryStep` 必须等于计划末尾步骤的 `key`，否则 `addPlan` 直接报错。
2. 为每个 `capability` 实现执行函数，输入是 `Claim`，输出是可序列化的 `JsonObject`；产物写入 `artifactDir` 并返回 `artifactId`、`sha256`、`bytes` 等可核对字段。
3. 在 `createApi` 的 `workflows` 数组登记 `RegisteredWorkflow`：`title`、`inputSchema`（typebox）、`flow`、`accepts`，必要时提供 `prepare` 冻结服务端事实（如母片引用）。注册表按 `flow.key` 去重，重复会抛错。
4. 执行能力在 [服务入口](../../../src/server/main.ts) 组装进 `capabilities` Map；本地后端用 `localBackend`，Herdr 用 `herdrBackend`。外部协议细节留在 `src/execution`。
5. 领域校验只写在所选工作流一侧：`accepts` 与 Worker 内的复核必须一致，HTTP 边界不复制业务规则。派单要求合法 `Idempotency-Key`，重试沿用原键。
6. 若交付物不是 `.mp4`，同步 [产物工具](../../../src/artifacts.ts) 的 `artifactExtension` 与预览路由的 Content-Type，避免预览读到错误扩展名。
7. CLI 与 SDK 通过发现接口自动获得新工作流：`aap workflow list` / `aap workflow show <id>` 直接可见，不需要改 CLI（前端工作台已移除，不要再假设它存在）。
8. 用隔离数据库补回归：正常派单、幂等重放、产物 SHA 验收、失败重试。独立评测由监督进程执行，开发 Agent 不自行提交。

## 验证命令

```text
pnpm check
pythonw.exe scripts/windows.pyw build
pythonw.exe scripts/windows.pyw test
pythonw.exe scripts/windows.pyw docs-check
```

- `test` 需要 `AAP_TEST_DATABASE_URL` 指向独立测试库。
- 只读核对：`GET /api/v1/workflows` 应列出新工作流的 id 与 `inputSchema`；`GET /api/v1/health` 应返回 `ok: true`。

## 禁止事项与边界红线

- 不得改动既有工作流的 `key`、步骤 `key` 或输入语义；已持久化的计划版本必须仍可执行。
- 不得把验收步骤前置或插入 `deliveryStep` 之后，`planSteps` 的依赖顺序不可绕过。
- 不得绕开 `PgTasks` 直接写库，也不得新增通用 shell、公网写入或删除 Trace 的入口。
- 不得让 CLI 或 SDK 绕开 `@aap/sdk` 直接构造 HTTP 请求、导入 `src/` 源码或 `pg`、`fastify`（`tests/cli.test.ts` 有静态守卫）。
- 不得在候选或迁移中写入凭据、用户数据或生产环境配置。
- ACP 的成片确认、发布与付款仍由 ACP 权威入口处理，平台侧只到本地交付与验收。
