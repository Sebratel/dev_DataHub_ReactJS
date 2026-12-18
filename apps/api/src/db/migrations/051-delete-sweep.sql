-- Linha apagada na fonte (QLD-06, 12/2026).
--
-- A carga incremental traz o que é novo ou editado, mas não fica sabendo de
-- exclusão: o apagado continua no lake para sempre e infla as contagens
-- (contract_service_tags +49, financial_receipt_titles +29 em 12/2026). Até
-- aqui, só a recarga completa resolvia — e ela relê a tabela inteira.
--
-- A varredura de exclusões lê da fonte SÓ a coluna da identidade (um índice,
-- normalmente a chave primária) e tira do lake as identidades que não existem
-- mais lá. Desligada por padrão: liga-se por conjunto, com o intervalo mínimo
-- entre duas varreduras, porque ela lê todas as chaves da tabela.
alter table datasets add column if not exists delete_sweep_hours int not null default 0;
alter table datasets drop constraint if exists datasets_delete_sweep_hours_range;
alter table datasets add constraint datasets_delete_sweep_hours_range
  check (delete_sweep_hours between 0 and 720);
alter table datasets add column if not exists last_delete_sweep_at timestamptz;
-- Quantas linhas a varredura tirou do lake nesta carga (null = não varreu).
alter table sync_runs add column if not exists deleted_rows bigint;
