-- Linha apagada na fonte (QLD-06, 12/2026). Par da
-- migrations/051-delete-sweep.sql, onde está a explicação.
ALTER TABLE datasets ADD COLUMN IF NOT EXISTS delete_sweep_hours INT NOT NULL DEFAULT 0;
ALTER TABLE datasets DROP CONSTRAINT IF EXISTS datasets_delete_sweep_hours_range;
ALTER TABLE datasets ADD CONSTRAINT datasets_delete_sweep_hours_range
  CHECK (delete_sweep_hours BETWEEN 0 AND 720);
ALTER TABLE datasets ADD COLUMN IF NOT EXISTS last_delete_sweep_at DATETIME(6) NULL;
ALTER TABLE sync_runs ADD COLUMN IF NOT EXISTS deleted_rows BIGINT NULL;
