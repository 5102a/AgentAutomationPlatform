CREATE TABLE tasks (
    id uuid PRIMARY KEY,
    title text NOT NULL,
    workflow text NOT NULL,
    source_ref text NOT NULL,
    request_hash text NOT NULL,
    version int NOT NULL DEFAULT 1,
    status text NOT NULL DEFAULT 'queued'
        CHECK (status IN ('queued','running','review','delivered','rejected','failed')),
    event_seq int NOT NULL DEFAULT 0,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE TABLE plans (
    task_id uuid NOT NULL REFERENCES tasks(id),
    version int NOT NULL,
    target_seconds smallint NOT NULL CHECK (target_seconds BETWEEN 20 AND 35),
    input jsonb NOT NULL,
    PRIMARY KEY (task_id, version)
);

CREATE TABLE steps (
    id uuid PRIMARY KEY,
    task_id uuid NOT NULL,
    version int NOT NULL,
    key text NOT NULL,
    capability text NOT NULL,
    position smallint NOT NULL,
    status text NOT NULL DEFAULT 'queued'
        CHECK (status IN ('queued','running','done','failed','superseded')),
    attempt int NOT NULL DEFAULT 0,
    lease_until timestamptz,
    output jsonb,
    error text,
    UNIQUE (task_id, version, key),
    FOREIGN KEY (task_id, version) REFERENCES plans(task_id, version)
);

CREATE TABLE dependencies (
    step_id uuid NOT NULL REFERENCES steps(id),
    upstream_id uuid NOT NULL REFERENCES steps(id),
    PRIMARY KEY (step_id, upstream_id),
    CHECK (step_id <> upstream_id)
);

CREATE TABLE task_events (
    task_id uuid NOT NULL REFERENCES tasks(id),
    seq int NOT NULL,
    version int NOT NULL,
    kind text NOT NULL,
    data jsonb NOT NULL,
    at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (task_id, seq)
);

CREATE INDEX tasks_runnable ON tasks(created_at, id) WHERE status IN ('queued', 'running');
CREATE INDEX tasks_recent ON tasks(updated_at DESC);
