-- 多 Worker 进程注册与公平领单（M4 / v13a）。
-- 只追加：不改动 001..013 及既有表结构、既有表列与历史数据。
--
-- 为什么所有权落在新表而不是给 steps 加列：`steps` 的租约语义
-- （status='running' + lease_until 过期即可回收、attempt 只在真正领取时 +1）
-- 由 src/postgres/tasks.ts 的 claim/renew/finish 独占维护，任何一列被第二方
-- 写入都会让「谁持有这一步」出现两个真相。这里只新建一张**从属**表记录
-- 「某 Step 由哪个 Worker 声明持有」，租约与状态仍只写 steps 的既有列，
-- 因此旧 Worker、旧租约与在途任务全部照旧可读、可继续执行。
--
-- 咨询锁键空间：92614001–92614012 已占用（迁移、RSI、派单、图编辑、预算、
-- 审批等），本模块独占 92614013，子键 1 只用于失联 Worker 的租约回收。

CREATE TABLE worker_heartbeats (
  worker_id text PRIMARY KEY CHECK (length(worker_id) BETWEEN 1 AND 200),
  host text NOT NULL CHECK (length(host) BETWEEN 1 AND 200),
  pid integer NOT NULL CHECK (pid > 0),
  -- 字符串数组：本 Worker 进程实际装配的能力集合。空数组表示不接任何单。
  capabilities jsonb NOT NULL DEFAULT '[]'::jsonb
    CHECK (jsonb_typeof(capabilities) = 'array'),
  max_concurrency integer NOT NULL DEFAULT 1
    CHECK (max_concurrency >= 1 AND max_concurrency <= 64),
  inflight integer NOT NULL DEFAULT 0 CHECK (inflight >= 0),
  -- draining 是粘性状态：普通心跳不得把它改回 active，只能显式 resumeWorker()
  -- 或换一个新的 worker_id 重新注册。
  status text NOT NULL DEFAULT 'active'
    CHECK (status IN ('active', 'draining', 'stopped')),
  release_sha text CHECK (release_sha IS NULL OR length(release_sha) BETWEEN 1 AND 200),
  started_at timestamptz NOT NULL DEFAULT now(),
  last_heartbeat_at timestamptz NOT NULL DEFAULT now(),
  drained_at timestamptz,
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb
    CHECK (jsonb_typeof(metadata) = 'object')
);

-- 存活判定（status + 最近心跳）与运维列表都按这个顺序扫描。
CREATE INDEX idx_worker_heartbeats_status_hb
  ON worker_heartbeats(status, last_heartbeat_at DESC);

-- Worker ↔ Step 的**从属**所有权，不承载租约语义：权威租约仍是 steps.lease_until。
-- 唯一用途是失联 Worker 的租约接管能精确定位「它当时声明持有哪些步骤」，
-- 而无需改写 steps 的结构或猜测。
CREATE TABLE worker_step_leases (
  step_id uuid PRIMARY KEY REFERENCES steps(id) ON DELETE CASCADE,
  worker_id text NOT NULL REFERENCES worker_heartbeats(worker_id) ON DELETE CASCADE,
  attempt int NOT NULL CHECK (attempt >= 1),
  claimed_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE INDEX idx_worker_step_leases_worker
  ON worker_step_leases(worker_id, claimed_at DESC);
