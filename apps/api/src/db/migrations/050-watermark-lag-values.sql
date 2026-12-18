-- Folga de reconferência em chave NUMÉRICA (12/2026).
--
-- A folga que já existe (watermark_lag_minutes) só vale para chave de data:
-- subtrair minutos de um id não significa nada, e o ingest deixava passar. Só
-- que chave numérica perde linha do mesmo jeito. No Postgres o id sai da
-- sequence quando a transação começa, mas a linha só aparece no commit: se a
-- carga roda nesse intervalo, lê ids maiores, avança o watermark e a linha de
-- id menor, que aparece depois, nunca mais é lida (assignment_incidents,
-- 4 linhas a menos em 17/12/2026).
--
-- watermark_lag_values rebobina o corte N VALORES da chave numérica a cada
-- carga. Exige identidade da linha (dedupe_keys): sem ela, a releitura
-- duplicaria linhas, e a API recusa a combinação.
alter table datasets add column if not exists watermark_lag_values int not null default 0;
alter table datasets drop constraint if exists datasets_watermark_lag_values_range;
alter table datasets add constraint datasets_watermark_lag_values_range
  check (watermark_lag_values between 0 and 1000000);
