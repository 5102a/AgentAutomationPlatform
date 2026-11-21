ALTER TABLE plans ADD COLUMN goal jsonb CHECK (goal IS NULL OR jsonb_typeof(goal) = 'object');
ALTER TABLE rsi_stages ADD COLUMN goal jsonb CHECK (goal IS NULL OR jsonb_typeof(goal) = 'object');
