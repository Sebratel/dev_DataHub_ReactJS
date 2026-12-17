// ─────────────────────────────────────────────────────────────────────────
// Padronização da regra de atualização.
//
//   GET  /datasets/auto-incremental          diagnostica TODOS   (admin)
//   GET  /datasets/:id/auto-incremental      diagnostica um      (admin)
//   POST /datasets/auto-incremental/apply    aplica em lote      (admin MASTER)
//   GET  /datasets/:id/source-columns        colunas novas/sumidas na fonte (admin)
//   POST /datasets/:id/reconcile-fields      casa os campos com a fonte
//                                            (admin MASTER em conjunto de fonte)
//   POST /datasets/:id/reload                relê a fonte inteira, uma vez
//                                            (admin MASTER em conjunto de fonte)
//   POST /datasets/reload                    o mesmo, para vários de uma vez
//                                            (admin MASTER)
//   GET  /datasets/sync-queue                o que está rodando e o que espera
//   POST /datasets/sync-queue/cancel         tira da fila quem ainda não começou
//   GET  /datasets/sync-rules                a regra em vigor de cada conjunto,
//                                            numa tabela só (admin)
//
// O apply NUNCA inventa: ele recalcula o plano no servidor e grava o que o
// plano disser. O front manda quais conjuntos aplicar, não o que gravar —
// assim uma tela desatualizada não consegue escrever uma configuração que o
// diagnóstico atual não sustentaria.
// ─────────────────────────────────────────────────────────────────────────
import { Router } from 'express'
import type { Request, Response, NextFunction } from 'express'
import { db, isDbAvailable } from '../../db/pool.js'
import { requireAuth, audit } from '../auth/middleware.js'
import { planAll, planFor } from './autotune.js'
import { enqueueSync, pendingSyncs, cancelPending, resumeDataset } from './ingest.js'
import { applySyncConfig } from './syncConfig.js'
import { reconcileFields } from './reconcileFields.js'
import { requireMasterOnSource } from './masterGuard.js'
import { getConnector } from '../../connectors/registry.js'
import { discoverColumns } from '../../connectors/pools.js'

export const autotuneRouter = Router()

function requireDb(_req: Request, res: Response, next: NextFunction): void {
  if (!isDbAvailable()) { res.status(503).json({ error: 'Banco de metadados indisponível.' }); return }
  next()
}
const adminOnly = [requireAuth({ role: 'admin' }), requireDb]
// O DIAGNÓSTICO fica com admin de propósito: é leitura pura do catálogo e não
// muda nada. Um admin conseguir estudar o que precisa mudar — e levar isso
// pronto ao master — vale mais do que esconder a tela dele.
// Já o APPLY é master: ele só mexe em conjuntos de FONTE (planAll exclui os
// calculados), então a exigência é incondicional, sem olhar dataset a dataset.
const masterOnly = [requireAuth({ role: 'master' }), requireDb]
const masterOnSource = [...adminOnly, requireMasterOnSource]

// Mensagem crua do Postgres não ajuda quem está na tela — e vaza nome de
// constraint e de coluna para o cliente. Traduz o que sabemos nomear e mantém
// o resto como veio (melhor um texto técnico do que nenhum).
function legivel(e: Error): string {
  const m = e.message
  if (m.includes('datasets_schedule_pairing_check')) {
    return 'Falha ao trocar a cadência de um conjunto que segue um agendamento nomeado. ' +
      'Isto é um defeito do servidor, não da sua seleção — avise quem mantém o Data Hub.'
  }
  if (m.includes('datasets_key2_needs_dedupe')) {
    return 'A 2ª chave incremental exige identidade da linha definida.'
  }
  if (m.includes('violates check constraint')) {
    return `O banco recusou a gravação por uma regra de consistência (${m.split('"')[1] ?? 'desconhecida'}).`
  }
  return m
}

autotuneRouter.get('/auto-incremental', ...adminOnly, async (req, res) => {
  try {
    res.json({ plans: await planAll(req.user!.tenant) })
  } catch (e) {
    res.status(400).json({ error: (e as Error).message })
  }
})

autotuneRouter.get('/:id/auto-incremental', ...adminOnly, async (req, res) => {
  try {
    res.json({ plan: await planFor(req.params.id) })
  } catch (e) {
    res.status(400).json({ error: (e as Error).message })
  }
})

// Aplica os planos dos conjuntos enviados. `scheduleId` é opcional: quando
// vem, os conjuntos cujo plano recomenda cadência de MINUTOS passam a seguir
// aquele agendamento; os demais recebem a cadência que o plano indicar
// (hora em hora), porque cadência de minutos em chave sem índice é justamente
// o que este diagnóstico existe para evitar.
autotuneRouter.post('/auto-incremental/apply', ...masterOnly, async (req, res) => {
  const ids = Array.isArray(req.body?.datasetIds) ? (req.body.datasetIds as unknown[]).map(String) : []
  if (!ids.length) return res.status(400).json({ error: 'Selecione ao menos um conjunto.' })
  const scheduleId = req.body?.scheduleId ? String(req.body.scheduleId) : null

  if (scheduleId) {
    const ok = (await db.query(
      `select s.id from sync_schedules s join tenants t on t.id = s.tenant_id where t.slug = $1 and s.id = $2`,
      [req.user!.tenant, scheduleId],
    )).rows[0]
    if (!ok) return res.status(404).json({ error: 'Agendamento não encontrado.' })
  }

  // Nome de cada conjunto ANTES de tentar gravar. Sem isto, uma falha antes do
  // planFor reportava o UUID no lugar do nome, e quem lia o erro tinha de
  // cruzar ids à mão para saber o que falhou — num lote de dezenas, inviável.
  const nomes = new Map<string, string>(
    (await db.query(
      `select d.id, d.name from datasets d join tenants t on t.id = d.tenant_id
        where d.id = any($1::uuid[]) and t.slug = $2`,
      [ids, req.user!.tenant],
    )).rows.map((r) => [String(r.id), String(r.name)]),
  )
  const nomeDe = (id: string) => nomes.get(id) ?? id

  const results: { datasetId: string; slug: string; name: string; ok: boolean; cadence?: string; error?: string; detached?: boolean }[] = []
  for (const id of ids) {
    try {
      // Confere o tenant aqui: o plano não filtra por tenant, e um id vindo de
      // fora não pode alcançar conjunto de outro inquilino.
      if (!nomes.has(id)) {
        results.push({ datasetId: id, slug: id, name: id, ok: false, error: 'Conjunto não encontrado.' })
        continue
      }

      const plan = await planFor(id)
      if (!plan.proposed) {
        results.push({
          datasetId: id, slug: plan.slug, name: plan.name, ok: false,
          error: plan.blocker ?? 'Sem proposta para este conjunto.',
        })
        continue
      }
      const minutes = plan.proposed.cadence === 'schedule' && !!scheduleId
      const r = await applySyncConfig(id, {
        syncMode: plan.proposed.mode,
        incrementalKey: plan.proposed.incrementalKey,
        incrementalKey2: plan.proposed.incrementalKey2,
        dedupeKeys: plan.proposed.dedupeKeys,
        watermarkLagMinutes: plan.proposed.watermarkLagMinutes,
        // Com agendamento escolhido, a cadência vem do assign logo abaixo —
        // mandar 'schedule' aqui seria recusado (esta rota só aceita as três
        // cadências de relógio fixo), e mandar 'hourly' antes do assign
        // deixaria o conjunto uma janela inteira na cadência errada se o
        // assign falhasse. Não mexer na cadência é o estado seguro.
        syncCadence: minutes ? null : (plan.proposed.cadence === 'schedule' ? 'hourly' : plan.proposed.cadence),
      })
      if (minutes) {
        await db.query(
          `update datasets set sync_cadence = 'schedule', schedule_id = $2, updated_at = now() where id = $1`,
          [id, scheduleId],
        )
      }
      results.push({
        datasetId: id, slug: r.slug, name: plan.name, ok: true,
        cadence: minutes ? 'schedule' : plan.proposed.cadence,
        detached: r.detachedFromSchedule && !minutes,
      })
    } catch (e) {
      results.push({ datasetId: id, slug: nomeDe(id), name: nomeDe(id), ok: false, error: legivel(e as Error) })
    }
  }

  const applied = results.filter((r) => r.ok).length
  await audit(req, 'datasets.auto-incremental', { type: 'dataset', id: `${applied} conjunto(s)` },
    { requested: ids.length, applied, scheduleId })
  // O status HTTP precisa contar a verdade. Respondendo 200 a um lote
  // integralmente recusado, qualquer cliente que confie no status — inclusive
  // a nossa própria tela — mostra sucesso e o administrador sai achando que
  // aplicou. Foi exatamente o que aconteceu com um lote de 44 conjuntos.
  //   200 = tudo aplicou · 207 = parcial · 422 = nada aplicou
  const status = applied === ids.length ? 200 : applied > 0 ? 207 : 422
  res.status(status).json({ applied, requested: ids.length, results })
})

// Colunas da fonte × campos publicados de UM conjunto — o que a página do
// conjunto mostra em "Colunas novas na fonte". Leitura pura (admin): o
// /:id/auto-incremental também devolve isso, mas analisa índices e a regra de
// atualização inteira, pesado demais para um botão.
autotuneRouter.get('/:id/source-columns', ...adminOnly, async (req, res) => {
  const ds = (await db.query(
    `select d.id, d.kind, d.connection_id, d.schema_name, d.object_name,
            case when d.source_config is null then 0 else 1 end as http
       from datasets d join tenants t on t.id = d.tenant_id
      where t.slug = $1 and d.id = $2`,
    [req.user!.tenant, req.params.id],
  )).rows[0]
  if (!ds) return res.status(404).json({ error: 'Conjunto de dados não encontrado.' })
  if (ds.kind === 'derived' || Number(ds.http)) {
    return res.status(400).json({ error: 'Só conjunto de fonte de banco tem colunas na origem para conferir.' })
  }
  const publicadas = new Set((await db.query(
    'select source_column from dataset_fields where dataset_id = $1', [ds.id],
  )).rows.map((r) => String(r.source_column)))
  let cols: { name: string; dataType: string }[]
  try {
    cols = await discoverColumns(String(ds.connection_id), String(ds.schema_name), String(ds.object_name))
  } catch (e) {
    return res.status(502).json({ error: `Não consegui ler as colunas na fonte: ${(e as Error).message}` })
  }
  const existentes = new Set(cols.map((c) => c.name))
  res.json({
    novas: cols.filter((c) => !publicadas.has(c.name)).map((c) => ({ name: c.name, dataType: c.dataType })),
    sumidas: [...publicadas].filter((n) => !existentes.has(n)),
  })
})

// Reconcilia os campos publicados com as colunas que a fonte tem hoje: remove
// os que apontam para coluna inexistente (a causa de "column ... does not
// exist" em toda execução) e, se pedido, publica colunas novas.
//
// Exige confirmação explícita do que fazer — `removeMissing` e `addColumns`
// vêm do corpo. Reconciliar sozinho seria apagar campo de alguém sem perguntar.
autotuneRouter.post('/:id/reconcile-fields', ...masterOnSource, async (req, res) => {
  try {
    const removeMissing = req.body?.removeMissing === true
    const addColumns = Array.isArray(req.body?.addColumns)
      ? (req.body.addColumns as unknown[]).map(String) : []
    if (!removeMissing && !addColumns.length) {
      return res.status(400).json({ error: 'Nada a fazer: informe removeMissing e/ou addColumns.' })
    }
    const r = await reconcileFields(req.params.id, { removeMissing, addColumns })
    await audit(req, 'datasets.reconcile-fields', { type: 'dataset', id: req.params.id },
      { removed: r.removed.map((x) => x.sourceColumn), added: r.added.map((x) => x.sourceColumn), cleared: r.clearedConfig })
    res.json(r)
  } catch (e) {
    res.status(400).json({ error: (e as Error).message })
  }
})

// Recarga completa: zera o watermark e enfileira. A próxima execução relê a
// fonte inteira e SUBSTITUI o que está no lake (replaceParts).
//
// Existe porque não havia caminho seguro para isso. As alternativas pela tela
// eram armadilhas:
//   • definir um piso ("últimos N dias") zera o watermark, sim — mas a carga
//     seguinte substitui as partes antigas, então o conjunto fica só com N dias
//     e o resto do histórico É PERDIDO;
//   • trocar para snapshot e voltar para incremental relê a tabela DUAS vezes
//     (a volta zera o watermark de novo).
//
// Aqui é uma leitura só, o modo não muda, e o conjunto termina com o watermark
// correto — continuando incremental a partir dali.
autotuneRouter.post('/:id/reload', ...masterOnSource, async (req, res) => {
  const ds = (await db.query(
    `select d.slug, d.sync_mode from datasets d join tenants t on t.id = d.tenant_id
      where d.id = $1 and t.slug = $2`,
    [req.params.id, req.user!.tenant],
  )).rows[0]
  if (!ds) return res.status(404).json({ error: 'Conjunto de dados não encontrado.' })
  if (String(ds.sync_mode) === 'live') {
    return res.status(400).json({ error: 'Conjunto em modo "ao vivo" não usa o lake — não há o que recarregar.' })
  }

  await db.query(
    `update datasets set watermark = null, watermark_2 = null, updated_at = now() where id = $1`,
    [req.params.id],
  )
  await resumeDataset(req.params.id) // ação humana explícita retoma o agendamento
  void enqueueSync(req.params.id) // fila sequencial: nunca roda em paralelo
  await audit(req, 'datasets.reload', { type: 'dataset', id: String(ds.slug) })
  res.status(202).json({ queued: true })
})

// Recarga em LOTE. Consertar o histórico de dezenas de conjuntos um clique por
// vez é o tipo de tarefa que se abandona no meio — e abandonada pela metade é
// pior que não começada, porque ninguém lembra onde parou.
//
// Enfileira na ordem recebida (a tela manda do menor para o maior) e devolve na
// hora: a fila é sequencial, então as cargas acontecem uma após a outra sem
// segurar a requisição. O que volta é o que foi ACEITO na fila, não o que já
// terminou — acompanhar é pelo histórico de cada conjunto.
autotuneRouter.post('/reload', ...masterOnly, async (req, res) => {
  const ids = Array.isArray(req.body?.datasetIds) ? (req.body.datasetIds as unknown[]).map(String) : []
  if (!ids.length) return res.status(400).json({ error: 'Selecione ao menos um conjunto.' })

  const elegiveis = new Map<string, string>(
    (await db.query(
      `select d.id, d.name from datasets d join tenants t on t.id = d.tenant_id
        where d.id = any($1::uuid[]) and t.slug = $2
          and d.kind <> 'derived' and d.sync_mode <> 'live'`,
      [ids, req.user!.tenant],
    )).rows.map((r) => [String(r.id), String(r.name)]),
  )

  const results: { datasetId: string; name: string; ok: boolean; error?: string }[] = []
  for (const id of ids) {
    const nome = elegiveis.get(id)
    if (!nome) {
      results.push({
        datasetId: id, name: id, ok: false,
        error: 'Conjunto não encontrado, calculado, ou em modo "ao vivo" (não usa o lake).',
      })
      continue
    }
    try {
      // Zerar o watermark é o que faz a próxima carga ser COMPLETA e substituir
      // o que está no lake (replaceParts). O modo não muda: segue incremental
      // a partir da carga seguinte.
      await db.query(
        `update datasets set watermark = null, watermark_2 = null, updated_at = now() where id = $1`,
        [id],
      )
      await resumeDataset(id) // ação humana explícita retoma o agendamento
      void enqueueSync(id)
      results.push({ datasetId: id, name: nome, ok: true })
    } catch (e) {
      results.push({ datasetId: id, name: nome, ok: false, error: (e as Error).message })
    }
  }

  const queued = results.filter((r) => r.ok).length
  await audit(req, 'datasets.reload-batch', { type: 'dataset', id: `${queued} conjunto(s)` },
    { requested: ids.length, queued })
  const status = queued === ids.length ? 202 : queued > 0 ? 207 : 422
  res.status(status).json({ queued, requested: ids.length, results })
})

// A fila de sincronização, de uma vez só: o que roda agora, o que espera e o
// que acabou de terminar.
//
// Existe porque depois de mandar recarregar uma dúzia de conjuntos não havia
// onde acompanhar: o histórico mora DENTRO da página de cada conjunto, e o que
// ainda nem começou não aparecia em lugar nenhum. Restava abrir conjunto por
// conjunto e adivinhar a ordem.
autotuneRouter.get('/sync-queue', ...adminOnly, async (req, res) => {
  // O KIND viaja junto do nome: na fila convivem conjuntos de FONTE (que leem
  // da produção) e CALCULADOS (que rodam SQL sobre o lake). Eles disputam a
  // mesma fila sequencial, então esconder os calculados faria a fila mentir
  // sobre por que os outros estão esperando — mas sem a distinção visível, é
  // difícil entender o que cada linha está fazendo ali.
  const info = new Map<string, { name: string; kind: string }>(
    (await db.query(
      `select d.id, d.name, d.kind from datasets d join tenants t on t.id = d.tenant_id where t.slug = $1`,
      [req.user!.tenant],
    )).rows.map((r) => [String(r.id), { name: String(r.name), kind: String(r.kind) }]),
  )
  const nomeDeId = (id: string) => info.get(id)?.name ?? id
  const kindDeId = (id: string) => info.get(id)?.kind ?? 'source'

  const rodando = (await db.query(
    `select r.id, r.dataset_id, r.mode, r.rows, r.started_at
       from sync_runs r join datasets d on d.id = r.dataset_id join tenants t on t.id = d.tenant_id
      where r.status = 'running' and t.slug = $1
      order by r.started_at limit 5`,
    [req.user!.tenant],
  )).rows

  const recentes = (await db.query(
    `select r.id, r.dataset_id, r.mode, r.status, r.rows, r.error, r.started_at, r.finished_at
       from sync_runs r join datasets d on d.id = r.dataset_id join tenants t on t.id = d.tenant_id
      where r.status <> 'running' and t.slug = $1
      order by r.finished_at desc nulls last limit 15`,
    [req.user!.tenant],
  )).rows

  // Só os que este inquilino enxerga — a fila em memória é do processo inteiro.
  const esperando = pendingSyncs().filter((id) => info.has(id))

  res.json({
    running: rodando.map((r) => ({
      datasetId: String(r.dataset_id), name: nomeDeId(String(r.dataset_id)),
      kind: kindDeId(String(r.dataset_id)),
      mode: String(r.mode), rows: Number(r.rows ?? 0),
      startedAt: new Date(r.started_at as string).toISOString(),
    })),
    pending: esperando.map((id) => ({ datasetId: id, name: nomeDeId(id), kind: kindDeId(id) })),
    recent: recentes.map((r) => ({
      datasetId: String(r.dataset_id), name: nomeDeId(String(r.dataset_id)),
      kind: kindDeId(String(r.dataset_id)),
      mode: String(r.mode), status: String(r.status), rows: Number(r.rows ?? 0),
      error: (r.error as string | null) ?? null,
      finishedAt: r.finished_at ? new Date(r.finished_at as string).toISOString() : null,
    })),
  })
})

// A regra de atualização em vigor de TODOS os conjuntos, numa tabela só.
//
// Existe porque a regra é gravada por três telas (o painel do conjunto, os
// Agendamentos e esta padronização) e nenhuma mostrava o quadro inteiro: para
// saber quem seguia qual agendamento, ou quem ainda estava em snapshot, era
// abrir conjunto por conjunto.
//
// Leitura só do banco do hub — diferente do diagnóstico acima, não consulta o
// catálogo das fontes, então pode ser aberta a qualquer hora sem custo para a
// produção. A última execução vem por subconsulta "limit 1" na chave, que usa
// o índice (dataset_id, started_at desc) em vez de varrer o histórico inteiro
// (antes era LATERAL, que o MariaDB não tem).
autotuneRouter.get('/sync-rules', ...adminOnly, async (req, res) => {
  const rows = (await db.query(
    `select d.id, d.slug, d.name, d.kind, d.connection_id, d.schema_name, d.object_name,
            d.sync_mode, d.incremental_key, d.incremental_key_2, d.dedupe_keys,
            d.watermark_lag_minutes, d.sync_cadence, d.sync_paused_reason, d.row_count,
            s.id as schedule_id, s.name as schedule_name, s.interval_minutes,
            s.start_time, s.end_time, s.weekdays,
            r.status as run_status, r.rows as run_rows, r.started_at as run_started,
            r.finished_at as run_finished, r.error as run_error,
            (select count(*) from sync_runs x
              where x.dataset_id = d.id and x.started_at > now() - interval '24 hours')::int as runs_24h
       from datasets d
       join tenants t on t.id = d.tenant_id
       left join sync_schedules s on s.id = d.schedule_id
       left join sync_runs r on r.id = (
         select x.id from sync_runs x
          where x.dataset_id = d.id order by x.started_at desc limit 1
       )
      where t.slug = $1
      order by d.name`,
    [req.user!.tenant],
  )).rows

  // Rótulo de cada campo, para a tabela dizer "Data de criação" e não
  // "dt_criacao" — é o nome que a pessoa vê no painel do conjunto.
  const rotulos = new Map<string, string>()
  if (rows.length) {
    for (const f of (await db.query(
      `select dataset_id, key, label from dataset_fields where dataset_id = any($1::uuid[])`,
      [rows.map((r) => r.id)],
    )).rows) rotulos.set(`${f.dataset_id}:${f.key}`, String(f.label))
  }
  const rotulo = (id: unknown, key: unknown) =>
    key == null ? null : { key: String(key), label: rotulos.get(`${id}:${key}`) ?? String(key) }
  const iso = (v: unknown) => (v == null ? null : new Date(v as string).toISOString())

  // Calculado não tem fonte: a "conexão" dele é o próprio lake.
  const fonte = (r: Record<string, unknown>) => r.kind !== 'derived'
  res.json({
    datasets: rows.map((r) => ({
      id: String(r.id), slug: String(r.slug), name: String(r.name), kind: String(r.kind),
      connectionName: fonte(r) ? getConnector(String(r.connection_id))?.name ?? String(r.connection_id) : null,
      table: fonte(r) ? `${r.schema_name}.${r.object_name}` : null,
      mode: String(r.sync_mode),
      incrementalKey: rotulo(r.id, r.incremental_key),
      incrementalKey2: rotulo(r.id, r.incremental_key_2),
      dedupeKeys: ((r.dedupe_keys as string[] | null) ?? []).map((k) => rotulo(r.id, k)!),
      watermarkLagMinutes: Number(r.watermark_lag_minutes ?? 0),
      cadence: String(r.sync_cadence),
      schedule: r.schedule_id == null ? null : {
        id: String(r.schedule_id), name: String(r.schedule_name), intervalMinutes: Number(r.interval_minutes),
        startTime: String(r.start_time), endTime: String(r.end_time), weekdays: Number(r.weekdays),
      },
      pausedReason: (r.sync_paused_reason as string | null) ?? null,
      rowCount: r.row_count == null ? null : Number(r.row_count),
      lastRun: r.run_status == null ? null : {
        status: String(r.run_status), rows: Number(r.run_rows ?? 0),
        startedAt: iso(r.run_started), finishedAt: iso(r.run_finished),
        error: r.run_error == null ? null : String(r.run_error).slice(0, 300),
      },
      runs24h: Number(r.runs_24h ?? 0),
    })),
  })
})

// Tira da fila quem ainda NÃO começou. Sem `datasetIds`, esvazia a fila.
//
// É admin, não master: retirar da fila não muda a regra de atualização de
// ninguém — é a mesma natureza de "Parar" uma carga em andamento, que também é
// admin. O que foi retirado volta a ser enfileirado no próximo tick da cadência
// normal, então nada se perde em definitivo.
autotuneRouter.post('/sync-queue/cancel', ...adminOnly, async (req, res) => {
  const ids = Array.isArray(req.body?.datasetIds) ? (req.body.datasetIds as unknown[]).map(String) : []

  // Restringe ao inquilino: a fila em memória é do processo inteiro.
  const doTenant = new Set(
    (await db.query(
      `select d.id from datasets d join tenants t on t.id = d.tenant_id where t.slug = $1`,
      [req.user!.tenant],
    )).rows.map((r) => String(r.id)),
  )
  const alvo = (ids.length ? ids : pendingSyncs()).filter((id) => doTenant.has(id))
  const removidos = cancelPending(alvo)

  await audit(req, 'datasets.sync-queue.cancel', { type: 'dataset', id: `${removidos.length} conjunto(s)` },
    { requested: ids.length || 'todos', removed: removidos.length })
  res.json({ removed: removidos.length })
})
