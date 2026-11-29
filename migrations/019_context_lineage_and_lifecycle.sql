-- 共享上下文血缘门控、认知类型与失效生命周期（Phase 1）。
-- 只追加：不改动 001..018 及既有表结构。

ALTER TABLE shared_contexts
  ADD COLUMN IF NOT EXISTS kind text NOT NULL DEFAULT 'fact'
    CHECK (kind IN ('fact', 'decision', 'negative_constraint')),
  ADD COLUMN IF NOT EXISTS evidence_lineage jsonb NOT NULL DEFAULT '{}'::jsonb
    CHECK (jsonb_typeof(evidence_lineage) = 'object'),
  ADD COLUMN IF NOT EXISTS superseded_by text,
  ADD COLUMN IF NOT EXISTS superseded_at timestamptz;

CREATE INDEX IF NOT EXISTS idx_shared_contexts_active
  ON shared_contexts(project_id, scope, kind, created_at DESC)
  WHERE superseded_by IS NULL;

CREATE INDEX IF NOT EXISTS idx_shared_contexts_author_active
  ON shared_contexts(author_task_id, created_at DESC)
  WHERE superseded_by IS NULL AND author_task_id IS NOT NULL;
