-- The stage's authoritative work order id is fixed by the backend and kept
-- stable for already persisted ledgers and existing T3 activity. A real trace
-- may additionally carry an independent dedupe key so restarts never dispatch a
-- second work order for the same trace.
ALTER TABLE rsi_stages ADD COLUMN work_order text;
ALTER TABLE rsi_stages ADD COLUMN dedupe_key text;
ALTER TABLE rsi_stages ADD COLUMN review_id text;

-- Independent evaluation attempts for the real-trace self-improvement loop.
-- One row per evaluation attempt, bound to a stable work order, baseline and
-- candidate SHA. A failed attempt is archived; retrying the same binding creates
-- a new attempt instead of overwriting history.
CREATE TABLE rsi_reviews (
  id text PRIMARY KEY CHECK (length(id) BETWEEN 1 AND 400),
  stage text NOT NULL CHECK (length(stage) BETWEEN 1 AND 200),
  work_order text NOT NULL CHECK (length(work_order) BETWEEN 1 AND 400),
  recipe text NOT NULL CHECK (length(recipe) BETWEEN 1 AND 200),
  evaluator text NOT NULL CHECK (length(evaluator) BETWEEN 1 AND 200),
  state text NOT NULL DEFAULT 'running'
    CHECK (state IN ('running', 'failed', 'passed')),
  base_sha text NOT NULL CHECK (base_sha ~ '^[0-9a-f]{40}$'),
  candidate_sha text NOT NULL CHECK (candidate_sha ~ '^[0-9a-f]{40}$'),
  attempt integer NOT NULL CHECK (attempt >= 1),
  checks jsonb CHECK (checks IS NULL OR jsonb_typeof(checks) = 'object'),
  receipt jsonb CHECK (receipt IS NULL OR jsonb_typeof(receipt) = 'object'),
  reason text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE rsi_stages ADD CONSTRAINT rsi_stages_review_id_fkey
  FOREIGN KEY (review_id) REFERENCES rsi_reviews(id) ON DELETE RESTRICT;

CREATE UNIQUE INDEX rsi_reviews_binding_attempt
  ON rsi_reviews(stage, work_order, base_sha, candidate_sha, attempt);
CREATE UNIQUE INDEX rsi_reviews_one_running
  ON rsi_reviews(stage, work_order, base_sha, candidate_sha) WHERE state = 'running';
CREATE INDEX rsi_reviews_stage ON rsi_reviews(stage, created_at);
