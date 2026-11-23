-- RSI v8 治理闭环持久层（M7 / Wave 1B）。
-- 只追加：不改动 001..016，不改既有表结构与历史数据；三张表全部可在旧版
-- Worker 仍在运行时安全创建（零停机 Expand 阶段）。
--
-- 1. rsi_stage_transitions：阶段状态跃迁的**不可变账本**（P1-9）。此前阶段状态
--    只有 rsi_stages.state 这一个「当前值」，历史跃迁与原因没有任何留档，事后无法
--    回答「这一行是何时、因为什么、由哪个评测回执推进的」。本表只追加，任何
--    UPDATE / DELETE / TRUNCATE 都由触发器直接报错，历史不会被静默改写。
-- 2. optimizer_proposals：元提案审计结果与人工审批落库（P1-5）。审计此前只在 HTTP
--    响应里返回裁决，不落库就无法追溯「谁在何时批准了哪一份权重/档位调整」。
-- 3. optimizer_schedule_state：多轨调度轮转的持久状态（P1-4）。轮转此前只存在于
--    单次请求内的纯函数入参，跨 tick 无持久基线，实际总是回到固定顺序的首位。
--
-- 触发器写法与 013_auto_release_policies.sql 的 append-only 审计保持一致。

CREATE TABLE IF NOT EXISTS rsi_stage_transitions (
  id bigserial PRIMARY KEY,
  stage text NOT NULL,
  from_state text,
  to_state text NOT NULL,
  reason text NOT NULL DEFAULT '',
  review_id text,
  candidate_sha text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_rsi_stage_transitions_stage_created
  ON rsi_stage_transitions (stage, created_at DESC);

-- 只追加：任何历史跃迁都不允许被静默改写或删除。
CREATE OR REPLACE FUNCTION rsi_stage_transitions_append_only() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'rsi_stage_transitions 只追加不可篡改，禁止 % 操作', TG_OP;
END;
$$;

CREATE TRIGGER rsi_stage_transitions_append_only
  BEFORE UPDATE OR DELETE ON rsi_stage_transitions
  FOR EACH ROW EXECUTE FUNCTION rsi_stage_transitions_append_only();

CREATE TRIGGER rsi_stage_transitions_append_only_truncate
  BEFORE TRUNCATE ON rsi_stage_transitions
  FOR EACH STATEMENT EXECUTE FUNCTION rsi_stage_transitions_append_only();

-- 元提案审计与人工审批。proposal_digest 是提案载荷的规范化摘要：同一 proposal_id
-- 一旦以不同载荷登记即为冲突，审计历史不可覆盖。
CREATE TABLE IF NOT EXISTS optimizer_proposals (
  proposal_id text PRIMARY KEY,
  proposal_digest text NOT NULL,
  kind text NOT NULL,
  payload jsonb NOT NULL,
  verdict text NOT NULL CHECK (verdict IN ('accepted', 'rejected')),
  requires_human_approval boolean NOT NULL,
  reasons jsonb NOT NULL DEFAULT '[]'::jsonb,
  approved boolean NOT NULL DEFAULT false,
  approver text,
  approved_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_optimizer_proposals_created
  ON optimizer_proposals (created_at DESC);

-- 多轨调度轮转状态。last_scheduled_round 是**全局单调**轮次（不是每轨自增计数），
-- 只有跨轨可比的轮次才能表达「最久未被调度者优先」的严格轮转。
CREATE TABLE IF NOT EXISTS optimizer_schedule_state (
  track text PRIMARY KEY,
  last_scheduled_round bigint NOT NULL DEFAULT 0,
  total_scheduled bigint NOT NULL DEFAULT 0,
  updated_at timestamptz NOT NULL DEFAULT now()
);
