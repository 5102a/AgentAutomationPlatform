-- Version-bound cross-task dependencies.
-- A downstream task/plan version may only run after each upstream plan version
-- has been formally delivered at exactly that version. Replanning an upstream
-- creates a new version, so old bindings stay blocked until the caller rebinds
-- with PgTasks.bind or passes upstreams through PgTasks.replan.
CREATE TABLE task_dependencies (
    task_id uuid NOT NULL,
    version int NOT NULL,
    upstream_id uuid NOT NULL,
    upstream_version int NOT NULL,
    PRIMARY KEY (task_id, version, upstream_id),
    FOREIGN KEY (task_id, version) REFERENCES plans(task_id, version) ON DELETE CASCADE,
    FOREIGN KEY (upstream_id, upstream_version) REFERENCES plans(task_id, version) ON DELETE RESTRICT,
    CHECK (task_id <> upstream_id)
);

CREATE INDEX task_dependencies_upstream
    ON task_dependencies(upstream_id, upstream_version);

-- Dynamic delegation receipts. One stable idempotency key maps to one child
-- task; the request fingerprint lets replays detect conflicting parameters.
CREATE TABLE task_delegations (
    idempotency_key text PRIMARY KEY CHECK (length(idempotency_key) BETWEEN 1 AND 200),
    parent_task_id uuid NOT NULL REFERENCES tasks(id),
    parent_version int NOT NULL,
    parent_step_id uuid NOT NULL REFERENCES steps(id),
    parent_attempt int NOT NULL,
    child_task_id uuid NOT NULL UNIQUE REFERENCES tasks(id),
    request jsonb NOT NULL CHECK (jsonb_typeof(request) = 'object'),
    created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE INDEX task_delegations_parent
    ON task_delegations(parent_task_id, created_at, idempotency_key);
