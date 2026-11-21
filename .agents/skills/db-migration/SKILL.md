---
name: db-migration
description: 需要改变持久结构时加载，覆盖只追加迁移、版本登记、摘要核对、数据兼容与验证顺序。
---

# 数据库迁移（db-migration）

## 触发条件

- 需要新增表、列、索引、约束或回填数据。
- 需要核对 `schema_migrations` 摘要、排查「数据库迁移 N 摘要冲突」。
- 任务契约、租约、账本或评测结构发生变化，需要同步持久层。

只改查询、不改结构的重构不要新建迁移。

## 权威源码入口

| 事项 | 权威入口 |
| --- | --- |
| 迁移执行、摘要与版本登记 | [迁移入口](../../../src/postgres/migrate.ts)：`files` 数组、SHA-256、咨询锁 |
| 迁移目录与写法示例 | [最新迁移](../../../migrations/008_goal_specs.sql)、[初始迁移](../../../migrations/001_tasks.sql) |
| 持久化读写与事务边界 | [任务仓储](../../../src/postgres/tasks.ts)、[账本](../../../src/postgres/ledger.ts) |
| 迁移不可变契约 | [工程 Harness 与上下文地图](../../../docs/harness.md) |
| 数据库回归 | [PostgreSQL 测试](../../../tests/postgres.test.ts) |
| 本机迁移与启动入口 | [Windows 启动器](../../../scripts/windows.pyw)、[服务入口](../../../src/server/main.ts) |

## 分步操作规范

1. 新建文件 `migrations/00N_<主题>.sql`，序号连续递增，不复用、不跳号。
2. 在 [迁移入口](../../../src/postgres/migrate.ts) 的 `files` 数组**末尾**登记文件名。数组下标加一即版本号，顺序与版本绑定。
3. 迁移内容在单个事务内执行并持有 `pg_advisory_xact_lock(92614001)`；不要写 `BEGIN`/`COMMIT`，也不要使用 `CREATE INDEX CONCURRENTLY` 等会破坏事务的语句。
4. 摘要按 LF 归一后计算 SHA-256，因此行尾差异不影响结果；除行尾外的任何字节改动都会让启动报「数据库迁移 N 摘要冲突」。
5. 兼容既有数据与在途任务：先加列或加表并回填，再切换读取路径；删除、重命名或收紧约束留给后续版本。
6. 同步修改仓储代码、SDK 类型与回归测试。旧版本计划、旧租约与历史事件必须仍可读。
7. 只在隔离库验证：`AAP_TEST_DATABASE_URL` 指向独立测试库，且不得与 `AAP_DATABASE_URL` 同库。生产库只通过正式 `migrate` 入口升级。
8. 更新受影响的文档（架构、操作手册、Harness），并按[工作方法](../../../docs/agent-workflow.md)留下可复现回执。

## 验证命令

```text
pnpm check
pythonw.exe scripts/windows.pyw test
pythonw.exe scripts/windows.pyw docs-check
pythonw.exe scripts/windows.pyw start
```

- `test` 会跑核心与真实 PostgreSQL 回归，需显式的 `AAP_TEST_DATABASE_URL`。
- 启动时先执行 `migrate`，再起服务；`GET /api/v1/health` 依赖 `schema_migrations` 已就绪。
- 摘要核对可对比 `schema_migrations` 中该版本的 `sha256` 与文件实际摘要。

## 禁止事项与边界红线

- 已应用的迁移文件不可修改、重命名、删除或重排。
- 不得在数组中间插入文件名，否则后续版本号整体偏移，既有数据库立即冲突。
- 不得在迁移中写入凭据、生产数据、用户数据或触发外部副作用。
- 不得绕过迁移在运行时用代码改结构，也不得手工修改 `schema_migrations`。
- 不得直接连接生产库做试验性变更或回滚。
- 结构变更与在途任务的兼容性是硬要求：不兼容的收紧必须拆成多次迁移。
