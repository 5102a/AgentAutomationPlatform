-- 外置共享上下文与一等公民人工审批门禁（v10 Wave 1 / v10a）。
-- 只追加：不改动 001..009 及既有表结构。

CREATE TABLE shared_contexts (
  id text PRIMARY KEY,
  scope text NOT NULL CHECK (scope IN ('task', 'project')),
  scope_id text NOT NULL,
  project_id text NOT NULL,
  key text NOT NULL,
  version int NOT NULL CHECK (version >= 1),
  author_task_id text,
  payload jsonb NOT NULL CHECK (jsonb_typeof(payload) = 'object'),
  visibility text NOT NULL DEFAULT 'scoped'
    CHECK (visibility IN ('scoped', 'project_shared')),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (scope, scope_id, key, version)
);

CREATE INDEX idx_shared_contexts_project
  ON shared_contexts(project_id, scope, created_at DESC);

CREATE INDEX idx_shared_contexts_scope
  ON shared_contexts(scope, scope_id, key, version DESC);

CREATE TABLE approval_requests (
  id text PRIMARY KEY,
  idempotency_key text NOT NULL UNIQUE,
  task_id text NOT NULL,
  task_version int NOT NULL CHECK (task_version >= 1),
  kind text NOT NULL CHECK (kind IN ('external_action', 'budget', 'direction', 'delivery')),
  title text NOT NULL,
  reason text NOT NULL,
  payload jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(payload) = 'object'),
  status text NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'approved', 'rejected', 'cancelled')),
  decision_by text,
  decision_note text,
  decided_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX idx_approval_requests_status
  ON approval_requests(status, created_at ASC);

CREATE INDEX idx_approval_requests_task
  ON approval_requests(task_id, task_version, created_at DESC);
