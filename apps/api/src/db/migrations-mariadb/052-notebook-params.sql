-- Filtros do notebook. Par da migrations/052-notebook-params.sql, onde está a
-- explicação.
ALTER TABLE notebooks ADD COLUMN IF NOT EXISTS params JSON NOT NULL DEFAULT '[]';
