-- RSI 双模式试验仓储（v6-B）。
-- 只追加：不改动 001..008，保持 rsi_stages、rsi_reviews 与既有数据完全兼容。
-- 一次试验对应一个顶层预算池（ledger_budgets.account = budget_account），
-- 每次评测尝试作为独立候选行留档，失败不覆盖历史。

CREATE TABLE rsi_experiments (
  id text PRIMARY KEY,
  track text NOT NULL CHECK (track IN ('object', 'meta')),
  mode text NOT NULL CHECK (mode IN ('mode-a', 'mode-b')),
  budget_account text NOT NULL,
  budget_cap_minor bigint NOT NULL CHECK (budget_cap_minor > 0),
  base_sha text NOT NULL,
  baseline0_sha text NOT NULL,
  epoch_id text NOT NULL,
  status text NOT NULL DEFAULT 'running'
    CHECK (status IN ('running', 'paused_stop', 'completed', 'failed', 'revoked')),
  consecutive_failures integer NOT NULL DEFAULT 0 CHECK (consecutive_failures >= 0),
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX rsi_experiments_status ON rsi_experiments(status, updated_at);
CREATE INDEX rsi_experiments_epoch ON rsi_experiments(epoch_id, track);

-- One row per evaluated candidate branch. `manifest` is the pre-registered
-- Change Manifest and must never be fed to the Critic; `calibration` records the
-- post-hoc Predicted vs Observed matrix.
CREATE TABLE rsi_candidates (
  id text PRIMARY KEY,
  experiment_id text NOT NULL REFERENCES rsi_experiments(id) ON DELETE RESTRICT,
  branch_index integer NOT NULL CHECK (branch_index >= 1 AND branch_index <= 2),
  scope_layer text NOT NULL CHECK (scope_layer IN ('general', 'repo-aap')),
  priority_tier text NOT NULL CHECK (priority_tier IN ('P0', 'P1', 'P2', 'P3')),
  base_sha text NOT NULL,
  candidate_sha text,
  manifest jsonb,
  calibration jsonb,
  diff_stats jsonb,
  status text NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued', 'running', 'tier0_failed', 'tier1_failed', 'tier2_running',
      'tier2_failed', 'approved', 'rejected', 'blocked')),
  review_id text REFERENCES rsi_reviews(id) ON DELETE RESTRICT,
  reason text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (experiment_id, branch_index)
);

CREATE INDEX rsi_candidates_experiment ON rsi_candidates(experiment_id, status);
CREATE INDEX rsi_candidates_review ON rsi_candidates(review_id) WHERE review_id IS NOT NULL;

-- Async per-task bench runs. The unique binding lets a restarted supervisor
-- resume exactly one row per (candidate, suite, task, bench version, tier, run).
CREATE TABLE rsi_bench_runs (
  id text PRIMARY KEY,
  experiment_id text NOT NULL REFERENCES rsi_experiments(id) ON DELETE RESTRICT,
  candidate_id text NOT NULL REFERENCES rsi_candidates(id) ON DELETE RESTRICT,
  suite text NOT NULL CHECK (suite IN ('dev', 'anchor', 'holdout', 'ood')),
  task_id text NOT NULL,
  bench_version text NOT NULL,
  compute_tier text NOT NULL CHECK (compute_tier IN ('1.0x', '1.5x')),
  run_index integer NOT NULL CHECK (run_index BETWEEN 1 AND 4),
  status text NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'running', 'completed', 'failed', 'cancelled')),
  passed boolean,
  metrics jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (candidate_id, suite, task_id, bench_version, compute_tier, run_index)
);

CREATE INDEX rsi_bench_runs_candidate ON rsi_bench_runs(candidate_id, suite, status);
CREATE INDEX rsi_bench_runs_experiment ON rsi_bench_runs(experiment_id, suite, status);

-- Per-task baseline cache keyed by (base sha, bench version, model spec, compute
-- tier). Only the two approved compute tiers may be cached.
CREATE TABLE rsi_baseline_cache (
  base_sha text NOT NULL,
  bench_version text NOT NULL,
  model_spec text NOT NULL,
  compute_tier text NOT NULL CHECK (compute_tier IN ('1.0x', '1.5x')),
  suite text NOT NULL CHECK (suite IN ('dev', 'anchor', 'holdout', 'ood')),
  task_id text NOT NULL,
  run_index integer NOT NULL CHECK (run_index BETWEEN 1 AND 4),
  passed boolean NOT NULL,
  metrics jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (base_sha, bench_version, model_spec, compute_tier, suite, task_id, run_index)
);

-- Epochal holdout evaluation budget. Every evaluation attempt, whether it stops
-- early at k=1 or runs all k=3 passes, consumes exactly one unit. A sealed epoch
-- can never be evaluated again; `anchor_comparison` archives the cross-epoch
-- Incumbent vs Baseline_0 anchor comparison at rotation time.
CREATE TABLE rsi_epoch_budgets (
  epoch_id text PRIMARY KEY,
  manifest_sha256 text NOT NULL,
  max_evals integer NOT NULL CHECK (max_evals > 0),
  used_evals integer NOT NULL DEFAULT 0 CHECK (used_evals >= 0 AND used_evals <= max_evals),
  sealed boolean NOT NULL DEFAULT false,
  anchor_comparison jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX rsi_epoch_budgets_sealed ON rsi_epoch_budgets(sealed, updated_at);
