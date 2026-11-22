-- dev_tracks / integration_batches 默认列表排序索引（全景架构优化 Wave 2B，迁移 016）。
--
-- 修复 Review 1 F-04（P0 性能悬崖）：`PgDevTracks.listTracks` / `listIntegrations`
-- 在不带筛选条件时用
--     ORDER BY updated_at DESC, created_at DESC LIMIT $n
-- 取「最近更新的 N 条」。015 只建了 `(status, updated_at DESC)` 与
-- `(base_sha, created_at DESC)` 两条**前缀受限**的索引，无筛选的全表默认排序
-- 只能退化成 Seq Scan + Sort：表一大就变成全表扫描再排序，O(n log n) 且随行数线性
-- 变慢。这两条索引正是为默认排序提供有序扫描路径，让 LIMIT N 只读前 N 行。
--
-- 只追加（Expand），回滚兼容代价为零：
--   * 不建表、不加列、不改约束，只对 015 已存在的两张表**新增索引**；
--   * 既有 `idx_dev_tracks_status_updated` / `idx_integration_batches_status_updated`
--     与 `idx_*_base` 原样保留、互不替代：带 state/baseSha 筛选的查询仍走前缀索引，
--     「按状态列表」与「默认列表」各走各的最优路径，任何一条都能独立回滚；
--   * 旧版进程在迁移后照常读写，索引对读路径只增收益、不改语义。
--
-- 为什么用普通 `CREATE INDEX` 而不是 `CONCURRENTLY`：`src/postgres/migrate.ts`
-- 把全部迁移包在**单个事务**里执行，`CONCURRENTLY` 不能在事务块内运行，会直接报错
-- （`check-migration-safety.mjs` 也把它列为必拦项）。代价是建索引期间对这两张表持
-- SHARE 锁、阻塞并发写入；两张表目前是 015 之后才上线的新表，行数有限，构建窗口
-- 可忽略，且不会阻塞任何 001..014 的既有表。若未来这两张表增长到建索引会明显停顿，
-- 再另起一份迁移改走「事务外 CONCURRENTLY」的独立路径，而不是改这一份。
--
-- `IF NOT EXISTS` 提供幂等：即便索引已因人工运维提前建好（同名同定义），本迁移
-- 也不会报错；配合 `schema_migrations` 的版本登记，重复执行 `migrate()` 完全无副作用。
-- 索引名沿用 015 的 `idx_<表>_<语义>` 约定。

CREATE INDEX IF NOT EXISTS idx_dev_tracks_updated_created
  ON dev_tracks (updated_at DESC, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_integration_batches_updated_created
  ON integration_batches (updated_at DESC, created_at DESC);
