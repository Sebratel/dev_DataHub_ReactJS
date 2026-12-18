// ─────────────────────────────────────────────────────────────────────────
// Regra ÚNICA de gravação da configuração de sincronização de um conjunto.
//
// Existem dois caminhos que gravam isto: a tela do conjunto (um por vez) e a
// padronização em lote (dezenas de uma vez). As validações aqui são sutis —
// quando zerar o watermark, por que a 2ª chave exige identidade, qual piso
// anula qual — e duas cópias delas divergiriam na primeira correção feita só
// de um lado. Os dois caminhos chamam esta função.
//
// Lança Error com a mensagem pronta para o usuário; quem chama devolve 400.
// ─────────────────────────────────────────────────────────────────────────
import { db } from '../../db/pool.js'
import { sweepIneligible } from './deleteSweep.js'

export interface SyncConfigInput {
  syncMode: 'live' | 'snapshot' | 'incremental'
  incrementalKey?: string | null
  incrementalKey2?: string | null
  syncCadence?: 'daily' | 'hourly' | 'manual' | null
  /** Passa a seguir este agendamento nomeado. Alternativa à `syncCadence`:
   *  a frequência é UMA escolha na tela, e as duas juntas são recusadas. */
  scheduleId?: string | null
  syncSince?: string | null
  syncSinceDays?: number | string | null
  dedupeKeys?: unknown
  watermarkLagMinutes?: number | string | null
  /** Folga em chave numérica, em valores. Ausente (undefined) = mantém a atual:
   *  quem chama sem conhecer o campo (padronização, autotune) não o zera. */
  watermarkLagValues?: number | string | null
  /** Varredura de exclusões: a cada quantas horas, no máximo (0 = desligada).
   *  Ausente (undefined) = mantém a atual, para quem chama sem conhecer o campo. */
  deleteSweepHours?: number | string | null
}

export interface SyncConfigResult {
  slug: string
  /** Campos efetivamente gravados — vai para a auditoria. */
  applied: {
    syncMode: string; incrementalKey: string | null; incrementalKey2: string | null
    syncCadence: string | null; scheduleId: string | null; since: string | null; sinceDays: number | null
    dedupe: string[]; lag: number; lagValues: number | null; deleteSweepHours: number | null
  }
  /** true quando a mudança invalidou o progresso e a próxima carga recomeça. */
  watermarkReset: boolean
  /** true quando o conjunto DEIXOU de seguir um agendamento nomeado. Quem
   *  chama precisa dizer isso na tela: é uma consequência real de pedir
   *  cadência fixa, e some sem aviso se ninguém contar. */
  detachedFromSchedule: boolean
}

export async function applySyncConfig(datasetId: string, input: SyncConfigInput): Promise<SyncConfigResult> {
  const { syncMode, incrementalKey, incrementalKey2, syncCadence, syncSince, syncSinceDays, dedupeKeys, watermarkLagMinutes } = input
  const scheduleId = input.scheduleId ? String(input.scheduleId) : null

  if (!['live', 'snapshot', 'incremental'].includes(syncMode)) {
    throw new Error('syncMode deve ser live, snapshot ou incremental.')
  }
  if (syncCadence != null && !['daily', 'hourly', 'manual'].includes(syncCadence)) {
    throw new Error('syncCadence deve ser daily, hourly ou manual.')
  }
  if (scheduleId && syncCadence != null) {
    throw new Error('Escolha uma frequência só: cadência fixa OU agendamento.')
  }
  // O agendamento precisa ser do MESMO inquilino do conjunto. O formato é
  // conferido antes: um id malformado chegaria ao Postgres como erro de cast,
  // com texto técnico, em vez de "não encontrado".
  if (scheduleId) {
    const doTenant = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(scheduleId)
      && (await db.query(
        `select 1 from sync_schedules s join datasets d on d.tenant_id = s.tenant_id
          where d.id = $1 and s.id = $2`, [datasetId, scheduleId],
      )).rowCount
    if (!doTenant) throw new Error('Agendamento não encontrado.')
  }

  const incremental = syncMode === 'incremental'
  const fieldRows = (await db.query(
    `select key, type from dataset_fields where dataset_id = $1`, [datasetId],
  )).rows.map((r) => ({ key: String(r.key), type: String(r.type) }))
  const known = new Set(fieldRows.map((r) => r.key))

  // Fora do incremental, tudo que é incremental zera — não fica configuração
  // órfã descrevendo um comportamento que o modo atual não executa.
  const key1 = incremental ? String(incrementalKey ?? '') : ''
  const key2 = incremental && incrementalKey2 ? String(incrementalKey2) : ''
  const dedupe: string[] = incremental && Array.isArray(dedupeKeys)
    ? [...new Set((dedupeKeys as unknown[]).map(String).filter(Boolean))] : []

  if (incremental && !known.has(key1)) throw new Error('incrementalKey precisa ser um campo do dataset.')
  if (key2 && !known.has(key2)) throw new Error('A 2ª chave incremental precisa ser um campo do dataset.')
  if (key2 && key2 === key1) throw new Error('A 2ª chave precisa ser diferente da primeira.')
  const unknownDedupe = dedupe.filter((k) => !known.has(k))
  if (unknownDedupe.length) throw new Error(`Identidade da linha inválida: ${unknownDedupe.join(', ')}.`)
  // Mesma regra da constraint do banco, dita em português: sem identidade, duas
  // passadas trazem a mesma linha duas vezes e nada as junta depois.
  if (key2 && !dedupe.length) {
    throw new Error(
      'Para usar duas chaves é preciso definir a identidade da linha (ex.: id) — ' +
      'sem ela, a linha que foi criada E editada entraria duplicada no lake.',
    )
  }

  // "Ponto de partida": data FIXA ou RELATIVA (últimos N dias), nunca as duas.
  const since = incremental && syncSince != null && String(syncSince).trim() !== ''
    ? String(syncSince).trim() : null
  const sinceDays = incremental && syncSinceDays != null && String(syncSinceDays).trim() !== ''
    ? Number(syncSinceDays) : null
  if (sinceDays != null && (!Number.isInteger(sinceDays) || sinceDays < 1 || sinceDays > 3650)) {
    throw new Error('O piso relativo deve ser um número inteiro de dias, entre 1 e 3650.')
  }
  if (since != null && sinceDays != null) throw new Error('Escolha um piso só: data fixa OU últimos N dias.')
  const lag = incremental && watermarkLagMinutes != null ? Number(watermarkLagMinutes) : 0
  if (!Number.isInteger(lag) || lag < 0 || lag > 10080) {
    throw new Error('A folga de reconferência deve ser de 0 a 10080 minutos (7 dias).')
  }

  // Varredura de exclusões: undefined mantém a gravada, mas só enquanto a regra
  // continuar cabendo nela — trocar a identidade por duas colunas, ou sair do
  // incremental, desliga em vez de recusar quem nem mandou o campo.
  const sweepIn = input.deleteSweepHours
  const sweepPedida = sweepIn === undefined ? null
    : sweepIn == null || String(sweepIn).trim() === '' ? 0 : Number(sweepIn)
  if (sweepPedida != null && (!Number.isInteger(sweepPedida) || sweepPedida < 0 || sweepPedida > 720)) {
    throw new Error('A varredura de exclusões deve ser um número inteiro de horas, de 0 (desligada) a 720.')
  }
  const sweepMotivo = sweepIneligible(syncMode, dedupe, fieldRows)
  if (sweepPedida && sweepMotivo) throw new Error(sweepMotivo)
  const deleteSweepHours: number | null = sweepMotivo ? 0 : sweepPedida

  const current = (await db.query(
    `select sync_mode, sync_since, sync_since_days, incremental_key, incremental_key_2, schedule_id, watermark_lag_values
       from datasets where id = $1`, [datasetId],
  )).rows[0]
  if (!current) throw new Error('Conjunto de dados não encontrado.')
  // Folga numérica: undefined mantém a gravada; fora do incremental, zera.
  const lagValuesIn = input.watermarkLagValues
  // Sem identidade a folga numérica não vale (o ingest não rebobina): quem
  // não mandou o campo e tirou a identidade tem a folga zerada, não recusada.
  const lagValues: number | null = !incremental ? 0
    : lagValuesIn === undefined ? (dedupe.length ? null : 0)
      : lagValuesIn == null || String(lagValuesIn).trim() === '' ? 0 : Number(lagValuesIn)
  if (lagValues != null && (!Number.isInteger(lagValues) || lagValues < 0 || lagValues > 1_000_000)) {
    throw new Error('A folga em chave numérica deve ser um número inteiro de 0 a 1.000.000 valores.')
  }
  if (lagValues != null && lagValues > 0 && !dedupe.length) {
    throw new Error('A folga em chave numérica relê linhas que já estão no lake: defina a identidade da linha ' +
      'primeiro, senão elas entram duas vezes.')
  }
  // Zera o watermark (força recarga do zero) quando o MODO muda OU quando o piso
  // muda — em ambos os casos, o que o dataset contém foi redefinido. Mudar só a
  // cadência preserva o progresso incremental.
  const modeChanged = current.sync_mode !== syncMode
  const sinceChanged = (current.sync_since ?? null) !== since
    || (current.sync_since_days ?? null) !== sinceDays
  const resetAll = modeChanged || sinceChanged
  // Trocar a CHAVE também invalida o watermark dela: o valor guardado é o maior
  // da coluna ANTIGA e, aplicado à nova, pularia tudo que estiver atrás dele.
  const reset1 = resetAll || (current.incremental_key ?? null) !== (key1 || null)
  const reset2 = resetAll || (current.incremental_key_2 ?? null) !== (key2 || null)

  const row = (await db.query(
    // schedule_id CAI JUNTO quando a cadência muda. A constraint
    // datasets_schedule_pairing_check exige que `sync_cadence = 'schedule'` e
    // `schedule_id is not null` andem juntos; esta rota só grava cadências de
    // relógio fixo (daily/hourly/manual), então deixar o schedule_id antigo
    // produz exatamente o par proibido — cadência 'hourly' com agendamento
    // preenchido — e o Postgres recusa a linha inteira.
    //
    // Era invisível enquanto a única porta era a tela do conjunto, que evita
    // reenviar a cadência quando o conjunto segue um agendamento. A
    // padronização em lote não tem como evitar: ela justamente TIRA conjuntos
    // do agendamento diário para colocá-los em outra cadência. Resultado: 100%
    // do lote recusado pelo banco.
    //
    // Sair do agendamento é o comportamento correto aqui, e não um efeito
    // colateral: pedir cadência fixa a um conjunto que segue agendamento é
    // pedir para ele parar de seguir o agendamento.
    //
    // O caminho inverso ($12) grava o par inteiro na mesma linha, que é o que
    // a constraint pede. Antes, entrar num agendamento só existia em outra
    // tela (Agendamentos/assign), e a frequência de um conjunto era a única
    // parte da regra que não se mudava na página dele.
    `update datasets set
       sync_mode = $2, incremental_key = $3, incremental_key_2 = $4,
       sync_cadence = case when $12::uuid is not null then 'schedule' else coalesce($5, sync_cadence) end,
       schedule_id = case when $12::uuid is not null then $12::uuid
                          when $5 is null then schedule_id else null end,
       sync_since = $6, sync_since_days = $7,
       dedupe_keys = $8, watermark_lag_minutes = $9,
       watermark_lag_values = coalesce($13::int, watermark_lag_values),
       delete_sweep_hours = coalesce($14::int, delete_sweep_hours),
       -- Salvar a configuração é ação humana: retoma um conjunto pausado por
       -- falhas seguidas, porque quem mexeu na regra espera que ela seja tentada.
       sync_failures = 0, sync_paused_reason = null,
       watermark   = case when $10 then null else watermark end,
       watermark_2 = case when $11 then null else watermark_2 end,
       updated_at = now()
     where id = $1 returning slug`,
    [datasetId, syncMode, key1 || null, key2 || null,
     syncCadence ?? null, since, sinceDays, dedupe, lag, reset1, reset2, scheduleId, lagValues, deleteSweepHours],
  )).rows[0]

  return {
    slug: String(row.slug),
    applied: {
      syncMode, incrementalKey: key1 || null, incrementalKey2: key2 || null,
      syncCadence: scheduleId ? 'schedule' : syncCadence ?? null, scheduleId, since, sinceDays, dedupe, lag, lagValues, deleteSweepHours,
    },
    watermarkReset: reset1 || reset2,
    detachedFromSchedule: syncCadence != null && current.schedule_id != null,
  }
}
