-- ─────────────────────────────────────────────────────────────────────────
-- Resposta da IA que sobrevive a sair da tela (pedido de 04/12/2026).
--
-- A resposta só era gravada no FIM. Quem saía da página no meio voltava e
-- achava a pergunta sem resposta — parecia que o assistente tinha parado.
-- Agora a mensagem da IA nasce no começo, em 'running', com o andamento
-- (trace) gravado passo a passo; termina em 'done' ou 'error'. Mensagem
-- antiga não tem estado: vale 'done'.
-- ─────────────────────────────────────────────────────────────────────────
alter table messages add column status text not null default 'done'
  check (status in ('running', 'done', 'error'));
