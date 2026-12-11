// ─────────────────────────────────────────────────────────────────────────
// Compartilhar em lote: o catálogo marca N conjuntos e dá o mesmo acesso a
// todos — time, pessoa ou a empresa inteira. Rotas:
//   POST /api/v1/admin/datasets/grants/bulk
//   POST /api/v1/admin/datasets/visibility/bulk
//
// Uso: npm run test:it --workspace apps/api   (precisa do Postgres local)
// ─────────────────────────────────────────────────────────────────────────
import { describe, it, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { seedDataset, shutdown, as, db, USERS } from './harness.js'

const GRANTS = '/api/v1/admin/datasets/grants/bulk'
const VIS = '/api/v1/admin/datasets/visibility/bulk'
const campos = [{ key: 'id', type: 'number' as const }, { key: 'nome' }]
const linhas = `select * from (values (1, 'a'), (2, 'b')) t(id, nome)`

const ids: Record<string, string> = {}

async function slugsVisiveis(who: 'viewer' | 'viewer2'): Promise<string[]> {
  const r = await as(who).get('/api/v1/datasets')
  assert.equal(r.status, 200)
  return (r.body.datasets as Array<{ slug: string }>).map((d) => d.slug)
}

async function grantsDe(slug: string) {
  const r = await as('admin').get(`/api/v1/admin/datasets/${slug}/grants`)
  assert.equal(r.status, 200)
  return r.body as { visibility: string; grants: Array<{ teamId: string | null; email: string | null; canExport: boolean }> }
}

before(async () => {
  for (const slug of ['teste-lote-a', 'teste-lote-b', 'teste-lote-c']) {
    ids[slug] = await seedDataset({ slug, visibility: 'private', fields: campos, rowsSql: linhas })
  }
  ids['teste-lote-aberto'] = await seedDataset({ slug: 'teste-lote-aberto', visibility: 'tenant', fields: campos, rowsSql: linhas })
})

after(shutdown)

describe('compartilhar em lote', () => {
  it('LOT-01 pessoa: concede nos restritos e pula o que já é da empresa', async () => {
    assert.ok(!(await slugsVisiveis('viewer2')).includes('teste-lote-a'))
    const r = await as('admin').post(GRANTS, {
      datasetIds: [ids['teste-lote-a'], ids['teste-lote-b'], ids['teste-lote-aberto']],
      email: ` ${USERS.viewer2.toUpperCase()} `,
      canExport: true,
    })
    assert.equal(r.status, 200, JSON.stringify(r.body))
    assert.deepEqual(r.body, { ok: true, granted: 2, alreadyOpen: 1, notFound: 0 })

    const vistos = await slugsVisiveis('viewer2')
    assert.ok(vistos.includes('teste-lote-a') && vistos.includes('teste-lote-b'))
    assert.ok(!vistos.includes('teste-lote-c'), 'o que não foi marcado continua fechado')
    assert.equal((await grantsDe('teste-lote-aberto')).grants.length, 0, 'aberto à empresa não recebe concessão')
  })

  it('LOT-02 repetir não duplica: só atualiza o "pode exportar"', async () => {
    const r = await as('admin').post(GRANTS, {
      datasetIds: [ids['teste-lote-a']], email: USERS.viewer2, canExport: false,
    })
    assert.equal(r.status, 200)
    const g = (await grantsDe('teste-lote-a')).grants.filter((x) => x.email === USERS.viewer2)
    assert.equal(g.length, 1)
    assert.equal(g[0].canExport, false)
  })

  it('LOT-03 time: quem está no time passa a ver', async () => {
    const t = await as('admin').post('/api/v1/admin/teams', { name: 'Time do lote' })
    assert.equal(t.status, 201, JSON.stringify(t.body))
    const teamId = String(t.body.id)
    assert.equal((await as('admin').post(`/api/v1/admin/teams/${teamId}/members`, { email: USERS.viewer })).status, 201)

    const r = await as('admin').post(GRANTS, { datasetIds: [ids['teste-lote-b'], ids['teste-lote-c']], teamId })
    assert.equal(r.status, 200, JSON.stringify(r.body))
    assert.equal(r.body.granted, 2)
    const vistos = await slugsVisiveis('viewer')
    assert.ok(vistos.includes('teste-lote-b') && vistos.includes('teste-lote-c'))
    const g = (await grantsDe('teste-lote-c')).grants
    assert.ok(g.some((x) => x.teamId === teamId && x.canExport), 'sem canExport, o padrão é poder exportar')
  })

  it('LOT-04 só admin: editor e viewer recebem 403 e nada muda', async () => {
    for (const who of ['editor', 'viewer'] as const) {
      const g = await as(who).post(GRANTS, { datasetIds: [ids['teste-lote-c']], email: USERS[who] })
      assert.equal(g.status, 403, `${who} em grants`)
      const v = await as(who).post(VIS, { datasetIds: [ids['teste-lote-c']], visibility: 'tenant' })
      assert.equal(v.status, 403, `${who} em visibility`)
    }
    assert.equal((await grantsDe('teste-lote-c')).visibility, 'private')
  })

  it('LOT-05 entrada inválida dá 400, não 500', async () => {
    const a = as('admin')
    assert.equal((await a.post(GRANTS, { datasetIds: [], email: USERS.viewer })).status, 400)
    assert.equal((await a.post(GRANTS, { datasetIds: ['nao-e-uuid'], email: USERS.viewer })).status, 400)
    assert.equal((await a.post(GRANTS, { datasetIds: [ids['teste-lote-a']] })).status, 400)
    assert.equal((await a.post(GRANTS, { datasetIds: [ids['teste-lote-a']], email: USERS.viewer, teamId: ids['teste-lote-a'] })).status, 400)
    assert.equal((await a.post(GRANTS, { datasetIds: [ids['teste-lote-a']], email: 'sem-arroba' })).status, 400)
    assert.equal((await a.post(GRANTS, { datasetIds: [ids['teste-lote-a']], teamId: ids['teste-lote-a'] })).status, 400,
      'time de outro id não existe')
    assert.equal((await a.post(VIS, { datasetIds: [ids['teste-lote-a']], visibility: 'publico' })).status, 400)
  })

  it('LOT-06 id que não existe é contado, não derruba o lote', async () => {
    const r = await as('admin').post(GRANTS, {
      datasetIds: [ids['teste-lote-a'], '00000000-0000-4000-8000-000000000000'], email: USERS.editor2,
    })
    assert.equal(r.status, 200)
    assert.equal(r.body.granted, 1)
    assert.equal(r.body.notFound, 1)
  })

  it('LOT-07 toda a empresa: publica o lote e deixa trilha por conjunto', async () => {
    const r = await as('admin').post(VIS, {
      datasetIds: [ids['teste-lote-b'], ids['teste-lote-c'], ids['teste-lote-aberto']], visibility: 'tenant',
    })
    assert.equal(r.status, 200, JSON.stringify(r.body))
    assert.deepEqual(r.body, { ok: true, changed: 2, unchanged: 1, notFound: 0 })
    assert.ok((await slugsVisiveis('viewer2')).includes('teste-lote-c'))

    const trilha = (await db.query(
      `select resource_id, detail from audit_logs where action = 'access.dataset.visibility'
          and resource_id in ('teste-lote-b', 'teste-lote-c', 'teste-lote-aberto') order by resource_id`,
    )).rows
    assert.deepEqual(trilha.map((x) => x.resource_id), ['teste-lote-b', 'teste-lote-c'])
    assert.equal(trilha[0].detail.bulk, true)
    assert.equal(trilha[0].detail.from, 'private')

    const concessoes = (await db.query(
      `select count(*)::int as n from audit_logs where action = 'access.dataset.grant' and resource_id = 'teste-lote-a'`,
    )).rows[0].n
    assert.ok(concessoes >= 3, 'cada concessão em lote fica na trilha do próprio conjunto')
  })
})
