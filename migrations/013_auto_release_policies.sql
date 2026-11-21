-- 低风险可逆任务分级自动放行策略与不可篡改审计（M3 / v12b）。
-- 只追加：不改动 001..012 及既有表结构与历史数据。
--
-- 硬红线：任何涉及不可逆外部副作用（支付、对外发布、外部权威写）的任务永久豁免
-- 自动放行，仍强制人工审批。该红线由 src/postgres/auto-policy.ts 的
-- isIrreversibleSideEffect 在代码层强制，策略表即使把 enabled 置为 true 也不生效。

CREATE TABLE auto_release_policies (
  workflow text PRIMARY KEY CHECK (length(workflow) BETWEEN 1 AND 200),
  enabled boolean NOT NULL DEFAULT false,
  min_consecutive_passes int NOT NULL
    CHECK (min_consecutive_passes >= 1 AND min_consecutive_passes <= 100),
  max_cost_minor int NOT NULL
    CHECK (max_cost_minor >= 0 AND max_cost_minor <= 2147483647),
  require_clean_verification boolean NOT NULL DEFAULT true,
  emergency_freeze boolean NOT NULL DEFAULT false,
  updated_by text NOT NULL CHECK (length(updated_by) BETWEEN 1 AND 200),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- 单行全局收紧开关：一键熔断必须对尚无策略行的工作流同样立即生效，
-- 因此不能只靠逐行置位 emergency_freeze。id 恒为 1。
CREATE TABLE auto_release_control (
  id smallint PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  global_freeze boolean NOT NULL DEFAULT false,
  freeze_reason text,
  updated_by text NOT NULL CHECK (length(updated_by) BETWEEN 1 AND 200),
  updated_at timestamptz NOT NULL DEFAULT now()
);

INSERT INTO auto_release_control(id, global_freeze, updated_by)
  VALUES (1, false, 'migration:013');

-- 只追加审计：每次自动放行判定（含拒绝）都留痕，任何更新或删除都直接报错。
CREATE TABLE auto_release_audit (
  id text PRIMARY KEY CHECK (length(id) BETWEEN 1 AND 200),
  task_id text NOT NULL CHECK (length(task_id) BETWEEN 1 AND 200),
  task_version int NOT NULL CHECK (task_version >= 1),
  workflow text NOT NULL CHECK (length(workflow) BETWEEN 1 AND 200),
  decision text NOT NULL
    CHECK (decision IN ('auto_approved', 'manual_required', 'blocked_irreversible', 'blocked_frozen')),
  reason text NOT NULL CHECK (length(reason) BETWEEN 1 AND 2000),
  consecutive_passes int NOT NULL DEFAULT 0 CHECK (consecutive_passes >= 0),
  estimated_cost_minor int NOT NULL DEFAULT 0
    CHECK (estimated_cost_minor >= 0 AND estimated_cost_minor <= 2147483647),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX idx_auto_release_audit_task
  ON auto_release_audit(task_id, task_version, created_at DESC);

CREATE FUNCTION auto_release_audit_append_only() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'auto_release_audit 只追加不可篡改，禁止 % 操作', TG_OP;
END;
$$;

CREATE TRIGGER auto_release_audit_append_only
  BEFORE UPDATE OR DELETE ON auto_release_audit
  FOR EACH ROW EXECUTE FUNCTION auto_release_audit_append_only();

CREATE TRIGGER auto_release_audit_append_only_truncate
  BEFORE TRUNCATE ON auto_release_audit
  FOR EACH STATEMENT EXECUTE FUNCTION auto_release_audit_append_only();
