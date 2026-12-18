-- Folga de reconferência em chave NUMÉRICA (12/2026). Par da
-- migrations/050-watermark-lag-values.sql, onde está a explicação.
ALTER TABLE datasets ADD COLUMN IF NOT EXISTS watermark_lag_values INT NOT NULL DEFAULT 0;
ALTER TABLE datasets DROP CONSTRAINT IF EXISTS datasets_watermark_lag_values_range;
ALTER TABLE datasets ADD CONSTRAINT datasets_watermark_lag_values_range
  CHECK (watermark_lag_values BETWEEN 0 AND 1000000);
