// ─────────────────────────────────────────────────────────────────────────
// Delegação do dashia: o servidor dos Painéis lê conjuntos em nome de quem
// está logado lá, com a permissão desta pessoa aqui. O contrato é o que o
// dashia assina em server/datahubDelegation.mjs.
//
// Uso: npm run test:it --workspace apps/api   (precisa do Postgres local)
// ─────────────────────────────────────────────────────────────────────────
import { describe, it, before, after, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { createHmac, randomUUID } from 'node:crypto'
import { seedDataset, shutdown, baseUrl, as, USERS } from './harness.js'

const SEGREDO = 'segredo-dos-paineis-so-de-teste-com-32-caracteres-ou-mais'

const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url')
const chaveDerivada = (segredo = SEGREDO) =>
  createHmac('sha256', segredo).update('dashia-delegacao-v1').digest()

function assinar(payload: Record<string, unknown>, chave: string | Buffer = chaveDerivada()): string {
  const data = `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64(payload)}`
  return `${data}.${createHmac('sha256', chave).update(data).digest('base64url')}`
}

function delegacao(email: string, over: Record<string, unknown> = {}, chave?: string | Buffer): string {
  const now = Math.floor(Date.now() / 1000)
  return assinar({
    iss: 'dashia', aud: 'data-hub', sub: email, email, name: 'Pessoa do dashia',
    iat: now, exp: now + 180, jti: randomUUID(), ...over,
  }, chave)
}

async function chamar(method: string, path: string, bearer: string, body?: unknown) {
  const r = await fetch(`${baseUrl}${path}`, {
    method,
    headers: { Authorization: `Bearer ${bearer}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  })
  const text = await r.text()
  let json: any = null
  try { json = JSON.parse(text) } catch { json = text }
  return { status: r.status, body: json }
}

before(async () => {
  process.env.DASHIA_SSO_SECRET = SEGREDO
  await seedDataset({
    slug: 'teste-dlg-aberto',
    objectName: 'tb_fisica_dlg',
    fields: [
      { key: 'id', type: 'number' }, { key: 'cidade' }, { key: 'cpf', sensitive: true },
      { key: 'interno', hidden: true },
    ],
    rowsSql: `select * from (values (1, 'Itapira', '111.111.111-11', 'x'), (2, 'Mogi', '222.222.222-22', 'y'),
      (3, 'Itapira', '333.333.333-33', 'z')) t(id, cidade, cpf, interno)`,
  })
  await seedDataset({
    slug: 'teste-dlg-privado',
    visibility: 'private',
    owner: 'editor2',
    fields: [{ key: 'id', type: 'number' }, { key: 'nome' }],
    rowsSql: `select * from (values (1, 'a'), (2, 'b')) t(id, nome)`,
  })
  const g = await as('editor2').post('/api/v1/admin/datasets/teste-dlg-privado/grants', { email: USERS.viewer2, canExport: false })
  assert.equal(g.status, 201)
})

afterEach(() => { process.env.DASHIA_SSO_SECRET = SEGREDO })
after(async () => { process.env.DASHIA_SSO_SECRET = ''; await shutdown() })

describe('delegação do dashia', () => {
  it('DLG-01 viewer: o catálogo e a consulta seguem a permissão dele', async () => {
    const t = delegacao(USERS.viewer)
    const lista = await chamar('GET', '/api/v1/datasets', t)
    assert.equal(lista.status, 200)
    const slugs = (lista.body.datasets as Array<{ slug: string }>).map((d) => d.slug)
    assert.ok(slugs.includes('teste-dlg-aberto'))
    assert.ok(!slugs.includes('teste-dlg-privado'), 'o privado não pode aparecer para quem não tem acesso')

    const q = await chamar('POST', '/api/v1/datasets/teste-dlg-aberto/query', t, {
      select: ['cidade', { field: 'id', agg: 'count', as: 'n' }], groupBy: ['cidade'], orderBy: [{ field: 'cidade', dir: 'asc' }],
    })
    assert.equal(q.status, 200)
    assert.deepEqual(q.body.rows.map((r: any) => [r.cidade, Number(r.n)]), [['Itapira', 2], ['Mogi', 1]])

    assert.equal((await chamar('POST', '/api/v1/datasets/teste-dlg-privado/query', t, {})).status, 403)
    assert.equal((await chamar('GET', '/api/v1/datasets/teste-dlg-privado', t)).status, 403)
  })

  it('DLG-02 quem tem concessão no privado lê pela delegação', async () => {
    const t = delegacao(USERS.viewer2)
    const q = await chamar('POST', '/api/v1/datasets/teste-dlg-privado/query', t, { select: ['id'] })
    assert.equal(q.status, 200)
    assert.equal(q.body.rows.length, 2)
  })

  it('DLG-03 admin pela delegação: sensível mascarado, sem oculto e sem nome físico', async () => {
    const t = delegacao(USERS.admin)
    const det = await chamar('GET', '/api/v1/datasets/teste-dlg-aberto', t)
    assert.equal(det.status, 200)
    const campos = (det.body.dataset.fields as Array<{ key: string }>).map((f) => f.key)
    assert.ok(!campos.includes('interno'), 'campo oculto não vai pela delegação')
    assert.ok(!JSON.stringify(det.body).includes('tb_fisica_dlg'), 'detalhe vaza o objeto físico')
    const lista = await chamar('GET', '/api/v1/datasets', t)
    assert.ok(!JSON.stringify(lista.body).includes('tb_fisica_dlg'), 'lista vaza o objeto físico')
    // O admin continua vendo o privado: o acesso é o papel real dele.
    assert.ok((lista.body.datasets as Array<{ slug: string }>).some((d) => d.slug === 'teste-dlg-privado'))

    const q = await chamar('POST', '/api/v1/datasets/teste-dlg-aberto/query', t, { select: ['cpf'], orderBy: [{ field: 'id', dir: 'asc' }] })
    assert.equal(q.status, 200)
    assert.ok(!JSON.stringify(q.body.rows).includes('111.111.111-11'), 'sensível sem máscara pela delegação')

    // A mesma consulta pela sessão normal do admin continua sem máscara.
    const direto = await as('admin').post('/api/v1/datasets/teste-dlg-aberto/query', { select: ['cpf'], orderBy: [{ field: 'id', dir: 'asc' }] })
    assert.equal(direto.status, 200)
    assert.ok(JSON.stringify(direto.body.rows).includes('111.111.111-11'))
  })

  it('DLG-04 rota fora da lista: 403, mesmo para admin', async () => {
    const t = delegacao(USERS.admin)
    for (const [method, path] of [
      ['GET', '/api/v1/datasets/teste-dlg-aberto/usage'],
      ['GET', '/api/v1/datasets/sync-rules'],
      ['GET', '/api/v1/datasets/naming'],
      ['GET', '/api/v1/notebooks'],
      ['GET', '/api/v1/admin/users'],
      ['POST', '/api/v1/datasets/teste-dlg-aberto/export'],
      ['PATCH', '/api/v1/datasets/qualquer'],
      ['POST', '/api/v1/dashia/sso-token'],
    ] as const) {
      const r = await chamar(method, path, t, method === 'GET' ? undefined : {})
      assert.equal(r.status, 403, `${method} ${path} deveria ser recusado, veio ${r.status}`)
      assert.equal(r.body.code, 'DASHIA_ROUTE', `${method} ${path}`)
    }
  })

  it('DLG-05 token fora do contrato: 401', async () => {
    const now = Math.floor(Date.now() / 1000)
    const casos: Array<[string, string]> = [
      ['segredo cru, sem derivar', delegacao(USERS.viewer, {}, SEGREDO)],
      ['outro segredo', delegacao(USERS.viewer, {}, chaveDerivada('outro-segredo-com-32-caracteres-ou-mais-aqui'))],
      ['iss trocado', delegacao(USERS.viewer, { iss: 'data-hub' })],
      ['aud trocado', delegacao(USERS.viewer, { aud: 'dashia' })],
      ['vencido', delegacao(USERS.viewer, { iat: now - 400, exp: now - 100 })],
      ['validade longa demais', delegacao(USERS.viewer, { exp: now + 3600 })],
      ['sem iat', delegacao(USERS.viewer, { iat: undefined })],
      ['domínio de fora', delegacao(USERS.externo)],
      ['alg none', `${b64({ alg: 'none', typ: 'JWT' })}.${b64({ iss: 'dashia', aud: 'data-hub', email: USERS.viewer, iat: now, exp: now + 60 })}.`],
    ]
    for (const [nome, t] of casos) {
      const r = await chamar('GET', '/api/v1/datasets', t)
      assert.equal(r.status, 401, `${nome}: esperava 401, veio ${r.status}`)
    }
  })

  it('DLG-06 o token de lançamento dos Painéis não vale como delegação', async () => {
    // É o que o Data Hub assina para abrir o dashia: segredo cru, iss/aud ao contrário.
    const now = Math.floor(Date.now() / 1000)
    const lancamento = assinar({
      iss: 'data-hub', aud: 'dashia', sub: USERS.viewer, email: USERS.viewer, via: 'hub', iat: now, exp: now + 300, jti: randomUUID(),
    }, SEGREDO)
    assert.equal((await chamar('GET', '/api/v1/datasets', lancamento)).status, 401)
    // E um token com iss/aud da delegação mas assinado com o segredo cru também não.
    assert.equal((await chamar('GET', '/api/v1/datasets', delegacao(USERS.viewer, {}, SEGREDO))).status, 401)
  })

  it('DLG-07 sem DASHIA_SSO_SECRET a delegação fica desligada', async () => {
    const t = delegacao(USERS.viewer)
    process.env.DASHIA_SSO_SECRET = ''
    // Token novo (o anterior pode estar no cache de sessão de 5 min).
    const novo = delegacao(USERS.viewer, { jti: randomUUID() })
    assert.equal((await chamar('GET', '/api/v1/datasets', novo)).status, 401)
    process.env.DASHIA_SSO_SECRET = SEGREDO
    assert.equal((await chamar('GET', '/api/v1/datasets', t)).status, 200)
  })
})
