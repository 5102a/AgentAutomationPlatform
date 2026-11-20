CREATE TABLE rsi_stages (
  stage text PRIMARY KEY,
  state text NOT NULL DEFAULT 'queued',
  base_sha text NOT NULL,
  trace jsonb NOT NULL,
  project_id text,
  thread_id text,
  candidate_sha text,
  evidence jsonb,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (state IN ('queued','dispatching','running','evaluating','review','approved','rejected','blocked'))
);
