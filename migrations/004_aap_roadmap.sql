CREATE TABLE roadmap_phases (
  phase_no integer PRIMARY KEY CHECK (phase_no BETWEEN 1 AND 8),
  title text NOT NULL,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'running', 'failed', 'passed')),
  base_sha text,
  candidate_sha text,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE roadmap_attempts (
  id text PRIMARY KEY CHECK (length(id) BETWEEN 1 AND 200),
  phase_no integer NOT NULL REFERENCES roadmap_phases(phase_no) ON DELETE RESTRICT,
  status text NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'failed', 'passed')),
  base_sha text NOT NULL,
  candidate_sha text,
  thread_id text,
  checks jsonb CHECK (checks IS NULL OR jsonb_typeof(checks) = 'object'),
  reason text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX roadmap_attempts_one_running
  ON roadmap_attempts(phase_no) WHERE status = 'running';
CREATE INDEX roadmap_attempts_phase ON roadmap_attempts(phase_no, created_at);

INSERT INTO roadmap_phases (phase_no, title) VALUES
  (1, '任务清单持久化'),
  (2, '任务内核'),
  (3, '执行适配'),
  (4, '权限与预算'),
  (5, 'Trace 自迭代'),
  (6, '业务交付'),
  (7, 'SDK 与观测'),
  (8, '发布总验收')
ON CONFLICT (phase_no) DO NOTHING;
