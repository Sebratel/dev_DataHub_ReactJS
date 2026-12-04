-- Resposta da IA que sobrevive a sair da tela. Par da
-- migrations/049-ai-message-status.sql, onde está a explicação.
ALTER TABLE messages ADD COLUMN IF NOT EXISTS status VARCHAR(16) NOT NULL DEFAULT 'done';
ALTER TABLE messages ADD CONSTRAINT messages_status_check CHECK (status IN ('running', 'done', 'error'));
