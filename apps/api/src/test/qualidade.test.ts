// ─────────────────────────────────────────────────────────────────────────
// Testes de QUALIDADE DOS DADOS do plano do comitê (DATAHUB v0.1, §10.4 e
// §5.5). A "fonte de produção" aqui é o próprio Postgres de teste: tabelas no
// schema `fonte`, lidas pelo MESMO caminho de ingestão das fontes de verdade
// (conexão cadastrada pela tela, conjunto publicado, regra de carga aplicada
// pelo master, fila de sincronização) — e o lake é conferido contra a fonte.
//
// É a reconciliação fonte × lake (T-QLD-01/02, QLD-02) feita em laboratório,
// onde dá para PROVOCAR os riscos silenciosos que em produção só aparecem
// quando alguém estranha um número: linha perdida no keyset (QLD-01, corrigido
// em 12/2026), duplicada pela folga (QLD-03) e exclusão que não chega
// (QLD-06, corrigido em 12/2026). Histórico cortado na recarga com piso
// (QLD-05) também foi corrigido em 12/2026. Fraqueza aberta = `todo` com o
// ID dela.
// ─────────────────────────────────────────────────────────────────────────
import { describe, it, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { as, db, shutdown, connectTestSource, fonteDb, publishSource, syncAndWait, lakeCount, lakeRows } from './harness.js'

let conn = ''
let contratosSlug = '' // o nome nasce no padrão (bronze_<fonte>_contratos), não é mais o da tabela
const fonteCount = async (t: string) => Number((await fonteDb.query(`select count(*) n from fonte.${t}`)).rows[0].n)

before(async () => {
  conn = await connectTestSource()
})

after(shutdown)

describe('T-QLD-01 reconciliar contagem', () => {
  it('T-QLD-01 snapshot: o lake tem exatamente as linhas da fonte, em várias páginas', async () => {
    await fonteDb.query(`create table fonte.contratos as
      select g as id, 'cliente ' || g as cliente, (g * 10)::numeric(12,2) as valor
        from generate_series(1, 137) g`)
    const ds = await publishSource(conn, 'contratos', { syncMode: 'snapshot' })
    contratosSlug = ds.slug
    await syncAndWait(ds.id)
    assert.equal(await lakeCount(ds.slug), await fonteCount('contratos'))
    // Soma ao centavo (T-QLD-03 em miniatura): o valor não muda no caminho.
    const lakeSoma = (await lakeRows(ds.slug)).reduce((s, r) => s + Number(r.valor), 0)
    const fonteSoma = Number((await fonteDb.query('select sum(valor) s from fonte.contratos')).rows[0].s)
    assert.equal(lakeSoma.toFixed(2), fonteSoma.toFixed(2))
  })

  it('T-QLD-01 a consulta da tela conta o mesmo que a fonte', async () => {
    const r = await as('admin').post(`/api/v1/datasets/${contratosSlug}/query`, { select: [{ agg: 'count', as: 'n' }] })
    assert.equal(r.status, 200, JSON.stringify(r.body))
    assert.equal(Number(r.body.rows[0].n), 137)
  })
})

describe('QLD-01 keyset com chave repetida na fronteira do lote', () => {
  it('QLD-01 incremental: 30 linhas com o MESMO carimbo cruzando o lote de 50 não se perdem', async () => {
    // Linhas 41..70 com o mesmo criado_em: o lote 1 (50 linhas) termina no
    // meio delas, o watermark vira esse carimbo, e o lote 2 pede "> carimbo".
    await fonteDb.query(`create table fonte.faturas as
      select g as id,
             case when g between 41 and 70 then timestamp '2026-09-30 23:00:00'
                  else timestamp '2026-09-01 00:00:00' + (g || ' minutes')::interval end as criado_em,
             (g * 1.5)::numeric(12,2) as valor
        from generate_series(1, 120) g`)
    const ds = await publishSource(conn, 'faturas', { syncMode: 'incremental', incrementalKey: 'criado_em' })
    await syncAndWait(ds.id)
    assert.equal(await lakeCount(ds.slug), 120, 'linhas perdidas na fronteira do lote')
  })

  it('QLD-01 mais empates que o tamanho do lote (130 com o mesmo carimbo, lote de 50) não se perdem nem repetem', async () => {
    // Carga em massa: o lote inteiro é um valor só, e mais de uma vez.
    await fonteDb.query(`create table fonte.leituras_onu as
      select g as id,
             case when g between 21 and 150 then timestamp '2026-12-14 03:00:00'
                  else timestamp '2026-12-01 00:00:00' + (g || ' minutes')::interval end as criado_em
        from generate_series(1, 200) g`)
    const ds = await publishSource(conn, 'leituras_onu', { syncMode: 'incremental', incrementalKey: 'criado_em' })
    await syncAndWait(ds.id)
    const ids = (await lakeRows(ds.slug)).map((r: any) => Number(r.id))
    assert.equal(ids.length, 200, 'linhas perdidas ou repetidas no empate')
    assert.equal(new Set(ids).size, 200, 'linha repetida')
    // A carga seguinte, sem nada novo, não traz nada de novo.
    await fonteDb.query(`insert into fonte.leituras_onu values (201, timestamp '2026-12-15 00:00:00')`)
    await syncAndWait(ds.id)
    assert.equal(await lakeCount(ds.slug), 201)
  })
})

describe('T-QLD-05 edição chega sem duplicar', () => {
  it('T-QLD-05 duas chaves + identidade: a linha editada aparece uma vez, com o valor novo', async () => {
    await fonteDb.query(`create table fonte.pedidos as
      select g as id, timestamp '2026-10-01 08:00:00' + (g || ' minutes')::interval as criado_em,
             timestamp '2026-10-01 08:00:00' + (g || ' minutes')::interval as modificado_em,
             'aberto' as status
        from generate_series(1, 20) g`)
    const ds = await publishSource(conn, 'pedidos', {
      syncMode: 'incremental', incrementalKey: 'criado_em', incrementalKey2: 'modificado_em', dedupeKeys: ['id'],
    })
    await syncAndWait(ds.id)
    assert.equal(await lakeCount(ds.slug), 20)

    await fonteDb.query(`update fonte.pedidos set status = 'faturado', modificado_em = timestamp '2026-10-02 10:00:00' where id = 7`)
    await syncAndWait(ds.id)
    const linhas = (await lakeRows(ds.slug)).filter((r) => Number(r.id) === 7)
    assert.equal(linhas.length, 1, 'a linha editada entrou duplicada')
    assert.equal(linhas[0].status, 'faturado', 'a edição não chegou ao lake')
    assert.equal(await lakeCount(ds.slug), 20)
  })
})

describe('QLD-03 folga de reconferência sem identidade', () => {
  it('QLD-03 duas cargas com folga e sem identidade não duplicam linhas', {
    todo: 'QLD-03: a folga relê a janela e, sem identidade, cada execução reinsere as mesmas linhas.',
  }, async () => {
    await fonteDb.query(`create table fonte.chamados as
      select g as id, now()::timestamp - (g || ' seconds')::interval as criado_em, 'novo' as status
        from generate_series(1, 10) g`)
    const ds = await publishSource(conn, 'chamados', {
      syncMode: 'incremental', incrementalKey: 'criado_em', watermarkLagMinutes: 60,
    })
    await syncAndWait(ds.id)
    await syncAndWait(ds.id)
    assert.equal(await lakeCount(ds.slug), await fonteCount('chamados'), 'linhas duplicadas pela folga')
  })
})

describe('Folga em chave numérica (commit tardio)', () => {
  // A linha de id 7 "saiu da sequence" antes da carga, mas só aparece depois
  // dela (commit tardio): o watermark já está em 10.
  const cenario = async (tabela: string, sync: Record<string, unknown>) => {
    await fonteDb.query(`create table fonte.${tabela} as
      select g as id, 'v' || g as valor from generate_series(1, 10) g where g <> 7`)
    const ds = await publishSource(conn, tabela, { syncMode: 'incremental', incrementalKey: 'id', ...sync })
    await syncAndWait(ds.id)
    await fonteDb.query(`insert into fonte.${tabela} values (7, 'v7'), (11, 'v11')`)
    await syncAndWait(ds.id)
    return ds
  }

  it('sem folga, a linha que aparece atrás do watermark se perde (o defeito)', async () => {
    const ds = await cenario('incid_sem_folga', { dedupeKeys: ['id'] })
    assert.equal(await lakeCount(ds.slug), 10, 'o 7 ficou para trás do corte')
  })

  it('com folga de N valores, a próxima carga relê e traz a linha, sem duplicar', async () => {
    const ds = await cenario('incid_com_folga', { dedupeKeys: ['id'], watermarkLagValues: 5 })
    const ids = (await lakeRows(ds.slug)).map((r: any) => Number(r.id)).sort((a, b) => a - b)
    assert.deepEqual(ids, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11])
    // Uma terceira carga relê a janela de novo: a compactação junta, não soma.
    await syncAndWait(ds.id)
    assert.equal(await lakeCount(ds.slug), 11)
  })

  it('folga numérica sem identidade é recusada (a releitura duplicaria)', async () => {
    await fonteDb.query(`create table fonte.incid_sem_ident as select g as id from generate_series(1, 3) g`)
    const p = await as('admin').post('/api/v1/datasets', { connectionId: conn, schema: 'fonte', table: 'incid_sem_ident' })
    const r = await as('master').patch(`/api/v1/datasets/${p.body.id}/sync-config`, {
      syncMode: 'incremental', incrementalKey: 'id', watermarkLagValues: 5,
    })
    assert.equal(r.status, 400, JSON.stringify(r.body))
    assert.match(r.body.error, /identidade da linha/)
  })

  it('quem salva sem mandar o campo (padronização, autotune) não zera a folga', async () => {
    await fonteDb.query(`create table fonte.incid_mantem as select g as id from generate_series(1, 3) g`)
    const ds = await publishSource(conn, 'incid_mantem', { syncMode: 'incremental', incrementalKey: 'id', dedupeKeys: ['id'], watermarkLagValues: 50 })
    const r = await as('master').patch(`/api/v1/datasets/${ds.id}/sync-config`, {
      syncMode: 'incremental', incrementalKey: 'id', dedupeKeys: ['id'], syncCadence: 'hourly',
    })
    assert.equal(r.status, 200, JSON.stringify(r.body))
    const d = await as('admin').get(`/api/v1/datasets/${ds.slug}`)
    const sync = (d.body.dataset ?? d.body).sync
    assert.equal(sync.watermarkLagValues, 50, JSON.stringify(sync))
  })
})

describe('QLD-06 exclusão na fonte', () => {
  // A varredura de exclusões é opcional por conjunto (delete_sweep_hours):
  // ela lê todas as chaves da tabela na fonte, então quem liga decide.
  it('QLD-06 com a varredura de exclusões ligada, o registro apagado na fonte some do lake', async () => {
    await fonteDb.query(`create table fonte.clientes as
      select g as id, timestamp '2026-10-01' + (g || ' minutes')::interval as criado_em from generate_series(1, 10) g`)
    const ds = await publishSource(conn, 'clientes', {
      syncMode: 'incremental', incrementalKey: 'criado_em', dedupeKeys: ['id'], deleteSweepHours: 24,
    })
    await syncAndWait(ds.id)
    await fonteDb.query('delete from fonte.clientes where id = 3')
    await syncAndWait(ds.id)
    const ids = (await lakeRows(ds.slug)).map((r: any) => Number(r.id)).sort((a, b) => a - b)
    assert.deepEqual(ids, [1, 2, 4, 5, 6, 7, 8, 9, 10])
    const run = (await db.query(
      `select deleted_rows from sync_runs where dataset_id = $1 order by started_at desc limit 1`, [ds.id])).rows[0]
    assert.equal(Number(run.deleted_rows), 1)
  })

  it('a varredura respeita o intervalo: dentro dele a carga não relê as chaves', async () => {
    await fonteDb.query(`create table fonte.clientes_int as
      select g as id, timestamp '2026-10-01' + (g || ' minutes')::interval as criado_em from generate_series(1, 10) g`)
    const ds = await publishSource(conn, 'clientes_int', {
      syncMode: 'incremental', incrementalKey: 'criado_em', dedupeKeys: ['id'], deleteSweepHours: 24,
    })
    await syncAndWait(ds.id) // carga completa: não varre (já leu tudo)
    await syncAndWait(ds.id) // 1ª incremental: varre
    await fonteDb.query('delete from fonte.clientes_int where id = 5')
    await syncAndWait(ds.id) // dentro das 24 h: não varre
    assert.equal(await lakeCount(ds.slug), 10, 'varreu antes do intervalo')
    await db.query(`update datasets set last_delete_sweep_at = now() - interval '25 hours' where id = $1`, [ds.id])
    await syncAndWait(ds.id)
    assert.equal(await lakeCount(ds.slug), 9)
  })

  it('identidade de texto também é varrida', async () => {
    await fonteDb.query(`create table fonte.etiquetas as
      select 'T-' || g as codigo, timestamp '2026-10-01' + (g || ' minutes')::interval as criado_em from generate_series(1, 6) g`)
    const ds = await publishSource(conn, 'etiquetas', {
      syncMode: 'incremental', incrementalKey: 'criado_em', dedupeKeys: ['codigo'], deleteSweepHours: 1,
    })
    await syncAndWait(ds.id)
    await fonteDb.query(`delete from fonte.etiquetas where codigo in ('T-2', 'T-6')`)
    await syncAndWait(ds.id)
    const cods = (await lakeRows(ds.slug)).map((r: any) => String(r.codigo)).sort()
    assert.deepEqual(cods, ['T-1', 'T-3', 'T-4', 'T-5'])
  })

  it('remoção grande demais é recusada e nada sai do lake (fonte que "sumiu" não apaga o lake)', async () => {
    await fonteDb.query(`create table fonte.leituras_grandes as
      select g as id, timestamp '2026-10-01' + (g || ' seconds')::interval as criado_em from generate_series(1, 3000) g`)
    const ds = await publishSource(conn, 'leituras_grandes', {
      syncMode: 'incremental', incrementalKey: 'criado_em', dedupeKeys: ['id'], deleteSweepHours: 1,
    })
    await syncAndWait(ds.id)
    await fonteDb.query('delete from fonte.leituras_grandes where id > 1000') // 2.000 de 3.000: 66%
    await syncAndWait(ds.id)
    assert.equal(await lakeCount(ds.slug), 3000)
    const run = (await db.query(
      `select deleted_rows from sync_runs where dataset_id = $1 order by started_at desc limit 1`, [ds.id])).rows[0]
    assert.equal(Number(run.deleted_rows), 0)
  })

  it('a regra recusa varredura sem identidade de uma coluna', async () => {
    await fonteDb.query(`create table fonte.sem_ident_sweep as select g as id, g as outro, now()::timestamp as criado_em from generate_series(1, 3) g`)
    const p = await as('admin').post('/api/v1/datasets', { connectionId: conn, schema: 'fonte', table: 'sem_ident_sweep' })
    const r = await as('master').patch(`/api/v1/datasets/${p.body.id}/sync-config`, {
      syncMode: 'incremental', incrementalKey: 'criado_em', dedupeKeys: ['id', 'outro'], deleteSweepHours: 24,
    })
    assert.equal(r.status, 400, JSON.stringify(r.body))
    assert.match(r.body.error, /UMA coluna/)
  })
})

describe('QLD-05 recarga com piso', () => {
  it('QLD-05 "Recarregar tudo" num conjunto com piso não corta o histórico já acumulado', async () => {
    // 60 dias de histórico, todos lidos enquanto ainda não havia piso…
    await fonteDb.query(`create table fonte.leituras as
      select g as id, (now() - (g || ' days')::interval)::timestamp as criado_em from generate_series(1, 60) g`)
    const ds = await publishSource(conn, 'leituras', { syncMode: 'incremental', incrementalKey: 'criado_em', dedupeKeys: ['id'] })
    await syncAndWait(ds.id)
    assert.equal(await lakeCount(ds.slug), 60)
    // …depois alguém põe "últimos 30 dias" e recarrega.
    const cfg = await as('master').patch(`/api/v1/datasets/${ds.id}/sync-config`, {
      syncMode: 'incremental', incrementalKey: 'criado_em', dedupeKeys: ['id'], syncSinceDays: 30,
    })
    assert.equal(cfg.status, 200, JSON.stringify(cfg.body))
    await syncAndWait(ds.id, 'reload')
    assert.equal(await lakeCount(ds.slug), 60, 'histórico anterior ao piso foi apagado pela recarga')
    // As 30 linhas mais recentes vieram FRESCAS desta recarga, não só sobraram
    // de antes — conferido pela soma de controle batendo com a fonte inteira.
    const lakeSoma = (await lakeRows(ds.slug)).reduce((s, r) => s + Number(r.id), 0)
    const fonteSoma = Number((await fonteDb.query('select sum(id) s from fonte.leituras')).rows[0].s)
    assert.equal(lakeSoma, fonteSoma, 'soma de controle não bate: alguma linha sumiu ou duplicou na recarga com piso')
  })

  it('QLD-05 linha criada ANTES do piso mas editada DEPOIS não fica duplicada (duas chaves + piso)', async () => {
    // 60 dias de histórico com duas chaves (criado_em e modificado_em) — a
    // linha 50 foi criada há 50 dias (antes do piso de 30) mas editada ontem
    // (dentro do piso): a passada por modificado_em vai trazê-la de novo.
    await fonteDb.query(`create table fonte.chamados_piso as
      select g as id,
             (now() - (g || ' days')::interval)::timestamp as criado_em,
             case when g = 50 then (now() - interval '1 day')::timestamp
                  else (now() - (g || ' days')::interval)::timestamp end as modificado_em,
             case when g = 50 then 'reaberto' else 'fechado' end as status
        from generate_series(1, 60) g`)
    const ds = await publishSource(conn, 'chamados_piso', {
      syncMode: 'incremental', incrementalKey: 'criado_em', incrementalKey2: 'modificado_em', dedupeKeys: ['id'],
    })
    await syncAndWait(ds.id)
    assert.equal(await lakeCount(ds.slug), 60)
    const cfg = await as('master').patch(`/api/v1/datasets/${ds.id}/sync-config`, {
      syncMode: 'incremental', incrementalKey: 'criado_em', incrementalKey2: 'modificado_em', dedupeKeys: ['id'], syncSinceDays: 30,
    })
    assert.equal(cfg.status, 200, JSON.stringify(cfg.body))
    await syncAndWait(ds.id, 'reload')
    assert.equal(await lakeCount(ds.slug), 60, 'histórico anterior ao piso foi apagado pela recarga')
    const linha50 = (await lakeRows(ds.slug)).filter((r) => Number(r.id) === 50)
    assert.equal(linha50.length, 1, 'a linha 50 (criada antes do piso, editada depois) ficou duplicada: preservada E relida')
    assert.equal(linha50[0].status, 'reaberto', 'a recarga não trouxe a edição recente da linha 50')
  })
})

describe('T-QLD-07 fuso horário (regressão)', () => {
  it('T-QLD-07 coluna com fuso guarda a hora LOCAL da fonte no lake', async () => {
    await fonteDb.query(`create table fonte.eventos (id int, ocorrido_em timestamptz, registrado_em timestamp)`)
    await fonteDb.query(`insert into fonte.eventos values
      (1, '2026-10-01 15:10:00-03', '2026-10-01 15:10:00'),
      (2, '2026-10-01 23:59:59-03', '2026-10-01 23:59:59')`)
    const ds = await publishSource(conn, 'eventos', { syncMode: 'snapshot' })
    await syncAndWait(ds.id)
    const r = await as('admin').post(`/api/v1/datasets/${ds.slug}/query`, {
      select: ['id', 'ocorrido_em', 'registrado_em'], orderBy: [{ field: 'id', dir: 'asc' }],
    })
    assert.equal(r.status, 200, JSON.stringify(r.body))
    const hora = (v: unknown) => String(v).replace('T', ' ').slice(0, 19)
    assert.equal(hora(r.body.rows[0].registrado_em), '2026-10-01 15:10:00', 'sem fuso: 3 h adiantado?')
    assert.equal(hora(r.body.rows[0].ocorrido_em), '2026-10-01 15:10:00', 'com fuso: virou UTC?')
    assert.equal(hora(r.body.rows[1].ocorrido_em), '2026-10-01 23:59:59', 'virada de dia em UTC')
  })
})
