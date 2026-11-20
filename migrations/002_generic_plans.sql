ALTER TABLE plans ADD COLUMN delivery_step text;
UPDATE plans SET delivery_step=input->>'deliveryStep', input=input-'deliveryStep';
ALTER TABLE plans ALTER COLUMN delivery_step SET NOT NULL, DROP COLUMN target_seconds;
ALTER TABLE tasks DROP COLUMN source_ref, DROP COLUMN request_hash;
