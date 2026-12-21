// ─────────────────────────────────────────────────────────────────────────
// Filtros do notebook (21/12/2026): `:nome` no SQL, valor escolhido na barra
// do topo, como os widgets do Databricks. O valor vai separado do SQL para o
// motor; a definição fica salva no notebook; a IA cria notebook com filtro.
//
// Uso: npm run test:it --workspace apps/api   (precisa do Postgres local)
// ─────────────────────────────────────────────────────────────────────────
import { describe, it, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { as, db, shutdown, seedDataset, USERS } from './harness.js'

type Tools = typeof import('../modules/ai/tools.js')
let executeTool: Tools['executeTool']
const usuario = (who: 'admin' | 'viewer') => ({
  email: USERS[who], name: who, roles: [who], tenant: 'sebratel', master: false, masterConfigured: true,
}) as never

before(async () => {
  ;({ executeTool } = await import('../modules/ai/tools.js'))
  await seedDataset({
    slug: 'planos-filtro',
    fields: [
      { key: 'id', type: 'number' }, { key: 'plano' }, { key: 'instalado', type: 'date' },
      { key: 'valor', type: 'number' },
    ],
    rowsSql: `select * from (values
      (1, 'TOP 500', date '2025-01-10', 99.9),
      (2, 'PME 400', date '2025-03-01', 281.0),
      (3, 'TOP 1G', date '2024-12-01', 129.9),
      (4, 'TOP 500', date '2025-06-15', 99.9)
    ) t(id, plano, instalado, valor)`,
  })
})
after(shutdown)

const run = (sql: string, params?: Record<string, unknown>) =>
  as('viewer').post('/api/v1/notebooks/run', { sql, ...(params ? { params } : {}) })
const ids = (r: { body: { rows: { id: unknown }[] } }) => r.body.rows.map((x) => Number(x.id))

describe('Execução de célula com filtro', () => {
  it('escolha única filtra; vazio vira NULL e o padrão "todos" traz tudo', async () => {
    const sql = 'select id from planos_filtro where (:plano is null or plano = :plano) order by id'
    const um = await run(sql, { plano: { type: 'text', value: 'TOP 500' } })
    assert.equal(um.status, 200, JSON.stringify(um.body))
    assert.deepEqual(ids(um), [1, 4])
    const todos = await run(sql, { plano: { type: 'text', value: '' } })
    assert.deepEqual(ids(todos), [1, 2, 3, 4])
  })

  it('várias escolhas entram em in (...)', async () => {
    const r = await run('select id from planos_filtro where plano in (:planos) order by id',
      { planos: { type: 'text', multiple: true, value: ['PME 400', 'TOP 1G'] } })
    assert.equal(r.status, 200, JSON.stringify(r.body))
    assert.deepEqual(ids(r), [2, 3])
  })

  it('data e número são convertidos no tipo (vírgula decimal aceita)', async () => {
    const r = await run('select id from planos_filtro where instalado between :de and :ate and valor >= :min order by id', {
      de: { type: 'date', value: '2025-01-01' }, ate: { type: 'date', value: '2025-12-31' },
      min: { type: 'number', value: '100,5' },
    })
    assert.equal(r.status, 200, JSON.stringify(r.body))
    assert.deepEqual(ids(r), [2])
  })

  it('o valor nunca vira SQL: aspa e comentário são só texto', async () => {
    const r = await run('select id from planos_filtro where plano = :plano',
      { plano: { type: 'text', value: "x' or 1=1 --" } })
    assert.equal(r.status, 200, JSON.stringify(r.body))
    assert.deepEqual(ids(r), [])
  })

  it('conversão (::), texto e comentário com dois-pontos não são filtro', async () => {
    const r = await run(`select id::int as id, 'a :plano' as s from planos_filtro -- :nada
      where id = 1`)
    assert.equal(r.status, 200, JSON.stringify(r.body))
    assert.equal(r.body.rows[0].s, 'a :plano')
  })

  it('filtro citado e não definido: erro com o nome dele', async () => {
    const r = await run('select id from planos_filtro where plano = :plano')
    assert.equal(r.status, 400)
    assert.match(r.body.error, /:plano não existe/)
  })

  it('número inválido é recusado antes de rodar', async () => {
    const r = await run('select id from planos_filtro where valor > :min', { min: { type: 'number', value: '1; drop' } })
    assert.equal(r.status, 400)
    assert.match(r.body.error, /espera um número/)
  })

  it('o export usa o mesmo filtro', async () => {
    const r = await as('admin').post('/api/v1/notebooks/export', {
      sql: 'select id, plano from planos_filtro where plano = :plano order by id',
      params: { plano: { type: 'text', value: 'PME 400' } },
    })
    assert.equal(r.status, 200, JSON.stringify(r.body))
    const linhas = String(r.body).trim().split(/\r?\n/)
    assert.equal(linhas.length, 2, String(r.body))
    assert.match(linhas[1], /PME 400/)
  })

  it('célula com filtro não materializa', async () => {
    const r = await as('editor').post('/api/v1/notebooks/materialize', {
      name: 'Com filtro', sql: 'select * from planos_filtro where plano = :plano',
    })
    assert.equal(r.status, 400)
    assert.match(r.body.error, /usa filtro/)
  })
})

describe('Definição dos filtros no notebook', () => {
  it('cria, salva e devolve a definição limpa', async () => {
    const c = await as('viewer').post('/api/v1/notebooks', { name: 'Filtro teste' })
    assert.equal(c.status, 201, JSON.stringify(c.body))
    const slug = c.body.notebook.slug
    const put = await as('viewer').put(`/api/v1/notebooks/${slug}`, {
      params: [
        { name: ':Plano', label: 'Plano', type: 'text', optionsSql: 'select distinct plano from planos_filtro order by 1' },
        { name: 'de', type: 'date', default: '2025-01-01' },
      ],
    })
    assert.equal(put.status, 200, JSON.stringify(put.body))
    const nb = (await as('viewer').get(`/api/v1/notebooks/${slug}`)).body.notebook
    const params = typeof nb.params === 'string' ? JSON.parse(nb.params) : nb.params
    assert.deepEqual(params.map((p: { name: string }) => p.name), ['plano', 'de'])
    assert.equal(params[1].default, '2025-01-01')
  })

  it('nome repetido, nome inválido e padrão fora do tipo são recusados', async () => {
    const slug = (await as('viewer').post('/api/v1/notebooks', { name: 'Filtro ruim' })).body.notebook.slug
    const put = (params: unknown) => as('viewer').put(`/api/v1/notebooks/${slug}`, { params })
    assert.equal((await put([{ name: 'a', type: 'text' }, { name: 'a', type: 'text' }])).status, 400)
    assert.equal((await put([{ name: 'cidade-uf', type: 'text' }])).status, 400)
    assert.equal((await put([{ name: 'de', type: 'date', default: '31/12/2025' }])).status, 400)
  })
})

describe('create_notebook com filtros (IA)', () => {
  it('salva os filtros e confere as células com o valor padrão', async () => {
    const r = await executeTool('create_notebook', {
      name: 'Clientes por plano (filtro)',
      cells: [
        { kind: 'markdown', source: 'Escolha o plano no topo.' },
        { kind: 'sql', source: 'select id, plano from planos_filtro where (:plano is null or plano = :plano) order by id' },
      ],
      params: [{ name: 'plano', label: 'Plano', type: 'text', optionsSql: 'select distinct plano from planos_filtro order by 1' }],
    }, usuario('viewer'))
    assert.equal(r.isError, undefined, r.content)
    const nb = (await db.query(`select params from notebooks where slug = 'clientes-por-plano-filtro'`)).rows[0]
    const params = typeof nb.params === 'string' ? JSON.parse(nb.params) : nb.params
    assert.equal(params[0].name, 'plano')
    assert.match(r.content, /"filtros":\["Plano"\]/)
  })

  it('filtro usado e não declarado, ou declarado e não usado: nada é salvo', async () => {
    const semDeclarar = await executeTool('create_notebook', {
      name: 'Sem declarar', cells: [{ kind: 'sql', source: 'select * from planos_filtro where plano = :plano' }],
    }, usuario('viewer'))
    assert.equal(semDeclarar.isError, true)
    assert.match(semDeclarar.content, /:plano não existe/)

    const semUso = await executeTool('create_notebook', {
      name: 'Sem uso', cells: [{ kind: 'sql', source: 'select * from planos_filtro' }],
      params: [{ name: 'cidade', type: 'text' }],
    }, usuario('viewer'))
    assert.equal(semUso.isError, true)
    assert.match(semUso.content, /sem uso/)
    assert.equal(Number((await db.query(`select count(*) as n from notebooks where slug in ('sem-declarar', 'sem-uso')`)).rows[0].n), 0)
  })
})
