-- 上游重交精准重跑与共享资源写序仲裁锁（M2 / v11b）。
-- 只追加：不改动 001..010 及既有表结构。
-- 重跑计划本身完全由 task_dependencies 的版本绑定推导，不落新表；
-- 这里只登记共享资源的写序锁，按 resource_key 粒度、按 (owner_task_id, owner_version)
-- 记录当前持有者，并以 lease_until 表达租约，过期即视为无人持有。

CREATE TABLE shared_resource_locks (
  resource_key text PRIMARY KEY CHECK (length(resource_key) BETWEEN 1 AND 200),
  owner_task_id uuid NOT NULL,
  owner_version int NOT NULL CHECK (owner_version >= 1),
  lease_until timestamptz NOT NULL,
  acquired_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

-- 持有者索引用于按任务回读自身持锁情况与清理，不承担互斥语义。
CREATE INDEX idx_shared_resource_locks_owner
  ON shared_resource_locks(owner_task_id, owner_version);
