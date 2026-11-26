ALTER TABLE tasks ADD COLUMN IF NOT EXISTS archived_at timestamptz;

CREATE INDEX IF NOT EXISTS tasks_archived_at ON tasks(archived_at) WHERE archived_at IS NOT NULL;
