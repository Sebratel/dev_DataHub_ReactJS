// ─────────────────────────────────────────────────────────────────────────
// Colunas novas na fonte (16/12/2026): a tabela de origem ganha colunas
// depois da publicação. O conjunto passa a trazê-las sem ser apagado e
// publicado de novo: o admin confere, o master publica, e a recarga preenche
// as linhas que já estavam no lake.
//
// Uso: npm run test:it --workspace apps/api   (precisa do Postgres local)
// ─────────────────────────────────────────────────────────────────────────
import { describe, it, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { as, shutdown, connectTestSource, fonteDb, publishSource, syncAndWait, lakeRows } from './harness.js'

let ds = { id: '', slug: '' }

before(async () => {
  const conn = await connectTestSource()
  await fonteDb.query(`create table fonte.planos_col as
    select g as id, 'plano ' || g as nome, timestamp '2026-12-01' + (g || ' minutes')::interval as alterado_em
      from generate_series(1, 5) g`)
  ds = await publishSource(conn, 'planos_col', {
    syncMode: 'incremental', incrementalKey: 'alterado_em', dedupeKeys: ['id'],
  })
  await syncAndWait(ds.id)
  // A origem ganha duas colunas DEPOIS da publicação e da primeira carga.
  await fonteDb.query(`alter table fonte.planos_col add column velocidade int, add column ativo boolean`)
  await fonteDb.query(`update fonte.planos_col set velocidade = id * 100, ativo = (id % 2 = 0)`)
})
after(shutdown)

describe('Colunas novas na fonte', () => {
  it('o admin vê as colunas que a fonte ganhou; viewer não', async () => {
    const r = await as('admin').get(`/api/v1/datasets/${ds.id}/source-columns`)
    assert.equal(r.status, 200, JSON.stringify(r.body))
    assert.deepEqual(r.body.novas.map((c: { name: string }) => c.name).sort(), ['ativo', 'velocidade'])
    assert.deepEqual(r.body.sumidas, [])
    assert.equal((await as('viewer').get(`/api/v1/datasets/${ds.id}/source-columns`)).status, 403)
  })

  it('só o master publica; o conjunto continua o mesmo (mesmo id e nome)', async () => {
    const corpo = { addColumns: ['velocidade', 'ativo'] }
    assert.equal((await as('admin').post(`/api/v1/datasets/${ds.id}/reconcile-fields`, corpo)).status, 403)
    const r = await as('master').post(`/api/v1/datasets/${ds.id}/reconcile-fields`, corpo)
    assert.equal(r.status, 200, JSON.stringify(r.body))
    assert.deepEqual(r.body.added.map((a: { sourceColumn: string }) => a.sourceColumn).sort(), ['ativo', 'velocidade'])

    const depois = await as('admin').get(`/api/v1/datasets/${ds.id}/source-columns`)
    assert.deepEqual(depois.body.novas, [], 'nada mais a publicar')
    const det = await as('admin').get(`/api/v1/datasets/${ds.slug}`)
    assert.equal(det.body.dataset.id, ds.id)
    assert.ok(det.body.dataset.fields.some((f: { key: string }) => f.key === 'velocidade'))
  })

  it('a recarga completa preenche as colunas novas nas linhas antigas', async () => {
    await syncAndWait(ds.id, 'reload')
    const linhas = await lakeRows(ds.slug, 'id')
    assert.equal(linhas.length, 5)
    assert.equal(Number(linhas[1].velocidade), 200)
    assert.equal(linhas[1].ativo, true)
  })
})
