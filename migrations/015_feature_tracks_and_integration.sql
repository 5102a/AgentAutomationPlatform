-- 多版本并行开发仓储与集成批次（M5 / v14b）。
-- 只追加（Expand）：本文件只新建 dev_tracks 与 integration_batches 两张**空表**及其自身索引，
-- 绝不改动 001..014 的任何既有表（不加列、不改约束、不动 tasks / steps / worker_heartbeats）。
-- 因此 v13 发行在迁移提交后可照常读写全部既有表，回滚兼容代价为零行。
--
-- 咨询锁键空间：92614001–92614013 已占用（迁移、RSI、派单、图编辑、账本四域、共享上下文、
-- 审批、共享资源、自动放行、Worker 池）；本模块独占 92614014（双参 (92614014, 1)）。
-- 92614014 在 M4 设计稿里只是「预留」，optimizer-policy.ts 是纯函数、从未取过该锁，
-- 因此不构成两个真相。
--
-- 为什么两张表都不设 append-only 触发器：dev_tracks.status 与 integration_batches.status
-- 天然是状态机，必须允许 UPDATE。这与 013 之后只追加审计表的口径不同，不是遗漏。
-- 需要审计时走既有 task_events 的事件追加，不新建第二套审计表。

CREATE TABLE dev_tracks (
  id                 uuid PRIMARY KEY,
  -- 人可读且稳定的轨道标识；它同时是 worktree 名、预览 schema 名的派生来源。
  track_key          text NOT NULL UNIQUE
                     CHECK (track_key ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$'),
  title              text NOT NULL CHECK (length(title) BETWEEN 1 AND 200),
  -- 需求来源：派单任务 ID 或外部编号。不设外键，避免任务被清理后轨道失去可追溯性。
  requirement_ref    text NOT NULL CHECK (length(requirement_ref) BETWEEN 1 AND 200),
  -- 开发基线：写死 40 位 SHA，绝不允许 'HEAD' 这类可漂移值。
  base_sha           text NOT NULL CHECK (base_sha ~ '^[a-f0-9]{40}$'),
  branch             text NOT NULL CHECK (length(branch) BETWEEN 1 AND 200),
  worktree_path      text NOT NULL CHECK (length(worktree_path) BETWEEN 1 AND 1000),
  status             text NOT NULL DEFAULT 'developing'
                     CHECK (status IN ('developing', 'verifying', 'verified',
                                       'rework_required', 'abandoned', 'integrated')),
  -- 开发版本自身的最新提交；verified 之前允许为空。
  head_sha           text CHECK (head_sha IS NULL OR head_sha ~ '^[a-f0-9]{40}$'),
  -- 改动集快照（仓库相对路径数组），用于与工单 allowedPaths 交叉核对。
  changed_paths      jsonb NOT NULL DEFAULT '[]'::jsonb
                     CHECK (jsonb_typeof(changed_paths) = 'array'),
  -- 只读交叉评审的结论摘要。三个字段必须同时成立才允许进入集成（见 dev-tracks.ts 的准入守卫）。
  review_ready_to_merge boolean NOT NULL DEFAULT false,
  review_p0_count    int NOT NULL DEFAULT 0 CHECK (review_p0_count >= 0),
  review_p1_count    int NOT NULL DEFAULT 0 CHECK (review_p1_count >= 0),
  review_digest      text CHECK (review_digest IS NULL OR review_digest ~ '^[a-f0-9]{64}$'),
  -- 验证配方结果（check / build / docs-check / harness-check 的逐项结论与耗时）。
  verification       jsonb NOT NULL DEFAULT '{}'::jsonb
                     CHECK (jsonb_typeof(verification) = 'object'),
  -- 预览元数据：{ status, port, schema, artifactDir, pid, startedAt, stoppedAt, lastHealth }。
  -- 只描述「上一次已知状态」，权威事实是实际进程与 schema 是否存在（见 track-preview.ts）。
  preview            jsonb
                     CHECK (preview IS NULL OR jsonb_typeof(preview) = 'object'),
  task_id            uuid,
  idempotency_key    text CHECK (idempotency_key IS NULL
                                 OR length(idempotency_key) BETWEEN 1 AND 200),
  created_at         timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at         timestamptz NOT NULL DEFAULT clock_timestamp(),
  verified_at        timestamptz,
  integrated_at      timestamptz,
  -- 状态与时间戳必须自洽：不允许「verified 却没有 verified_at」这种半截状态。
  CONSTRAINT dev_tracks_verified_consistency CHECK (
    (status IN ('verified', 'integrated') AND verified_at IS NOT NULL AND head_sha IS NOT NULL)
    OR status NOT IN ('verified', 'integrated')
  ),
  -- 进入集成前的唯一判据，用数据库约束再钉一次（应用层守卫是第一道，这里是第二道）。
  CONSTRAINT dev_tracks_integrity_requires_clean_review CHECK (
    status <> 'integrated'
    OR (review_ready_to_merge AND review_p0_count = 0)
  )
);

-- 幂等键：同一需求重复创建只返回已有轨道，不产生第二条。
CREATE UNIQUE INDEX idx_dev_tracks_idempotency
  ON dev_tracks(idempotency_key) WHERE idempotency_key IS NOT NULL;
-- 运维列表：按状态分组、最近更新优先。
CREATE INDEX idx_dev_tracks_status_updated
  ON dev_tracks(status, updated_at DESC);
-- 按基线归档：回答「同一基线上有哪些开发版本」。
CREATE INDEX idx_dev_tracks_base
  ON dev_tracks(base_sha, created_at DESC);

CREATE TABLE integration_batches (
  id                 uuid PRIMARY KEY,
  batch_key          text NOT NULL UNIQUE
                     CHECK (batch_key ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$'),
  -- M5 只允许 main；写成 CHECK 而不是注释，避免「以后顺手支持 develop」。
  target_branch      text NOT NULL DEFAULT 'main' CHECK (target_branch = 'main'),
  -- 集成开始时的 main（或上一批次的候选提交）。写死 SHA。
  base_sha           text NOT NULL CHECK (base_sha ~ '^[a-f0-9]{40}$'),
  -- 合流成功后的候选提交；ready_for_release 之前允许为空。
  candidate_sha      text CHECK (candidate_sha IS NULL OR candidate_sha ~ '^[a-f0-9]{40}$'),
  status             text NOT NULL DEFAULT 'pending'
                     CHECK (status IN ('pending', 'gating', 'merging', 'regressing',
                                       'ready_for_release', 'released', 'failed', 'aborted')),
  -- 参与本批次的 dev track（track_key 数组，顺序即期望合流顺序）。
  track_keys         jsonb NOT NULL
                     CHECK (jsonb_typeof(track_keys) = 'array'
                            AND jsonb_array_length(track_keys) >= 1),
  -- 实际合流顺序（写入时已解析为 commit SHA，便于逐位复现）。
  merge_order        jsonb NOT NULL DEFAULT '[]'::jsonb
                     CHECK (jsonb_typeof(merge_order) = 'array'),
  -- 第几次尝试：1 为首次，最多 1 + MAX_REINTEGRATION_ROUNDS = 3。
  attempt            int NOT NULL DEFAULT 1 CHECK (attempt BETWEEN 1 AND 3),
  -- 再整合历史：每轮一条 { round, failedSha, executor, reviewDigest, outcome }。
  reintegration      jsonb NOT NULL DEFAULT '[]'::jsonb
                     CHECK (jsonb_typeof(reintegration) = 'array'),
  -- 全量回归逐项结果：[{ name, command, exitCode, durationMs, failures, skipped }]。
  regressions        jsonb NOT NULL DEFAULT '[]'::jsonb
                     CHECK (jsonb_typeof(regressions) = 'array'),
  last_error         text CHECK (last_error IS NULL OR length(last_error) <= 8000),
  -- 发行元数据：只在 released 之后写，记 { releaseSha, previousSha, channels }。
  release            jsonb CHECK (release IS NULL OR jsonb_typeof(release) = 'object'),
  idempotency_key    text CHECK (idempotency_key IS NULL
                                 OR length(idempotency_key) BETWEEN 1 AND 200),
  created_at         timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at         timestamptz NOT NULL DEFAULT clock_timestamp(),
  ready_at           timestamptz,
  released_at        timestamptz,
  -- ready_for_release / released 必须带候选提交与就绪时间。
  CONSTRAINT integration_batches_ready_consistency CHECK (
    status NOT IN ('ready_for_release', 'released')
    OR (candidate_sha IS NOT NULL AND ready_at IS NOT NULL)
  ),
  CONSTRAINT integration_batches_released_consistency CHECK (
    status <> 'released'
    OR (released_at IS NOT NULL AND release IS NOT NULL)
  )
);

CREATE UNIQUE INDEX idx_integration_batches_idempotency
  ON integration_batches(idempotency_key) WHERE idempotency_key IS NOT NULL;
CREATE INDEX idx_integration_batches_status_updated
  ON integration_batches(status, updated_at DESC);
CREATE INDEX idx_integration_batches_base
  ON integration_batches(base_sha, created_at DESC);
