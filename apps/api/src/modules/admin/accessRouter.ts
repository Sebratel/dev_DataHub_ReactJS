// ─────────────────────────────────────────────────────────────────────────
// Administração de acessos (Sprint 8). Montado em /api/v1/admin.
//   Usuários (admin):      GET  /users               lista com papéis
//                          PATCH /users/:email/role  define papel (admin|editor|viewer)
//   Admin master (MASTER): GET    /masters            lista as duas origens
//                          POST   /masters            concede
//                          DELETE /masters/:email     revoga
//     Separado de /users/:email/role de propósito: aquela rota é administrada
//     por 'admin', e 'admin' nao e fronteira entre administradores (qualquer
//     admin concede 'admin' a si mesmo por ela). Master so se concede a master.
//   Times (admin):         GET/POST /teams · PATCH/DELETE /teams/:id
//                          GET/POST /teams/:id/members · DELETE /teams/:id/members/:email
//   Concessões (admin ou DONO do conjunto):
//                          GET  /datasets/:slug/grants
//                          PATCH /datasets/:slug/visibility   (tenant|private)
//                          POST /datasets/:slug/grants        (time OU e-mail + canExport)
//                          PATCH /datasets/:slug/grants/:id   (canExport)
//                          DELETE /datasets/:slug/grants/:id
//   Em lote (admin):       POST /datasets/grants/bulk       (N conjuntos, time OU e-mail)
//                          POST /datasets/visibility/bulk   (N conjuntos, tenant|private)
// ─────────────────────────────────────────────────────────────────────────
import { Router } from 'express'
import type { Request, Response } from 'express'
import { db, isDbAvailable } from '../../db/pool.js'
import { requireAuth, audit, invalidateTokenCache } from '../auth/middleware.js'
import { listMasterAdmins, grantMaster, revokeMaster } from '../auth/masterAdmins.js'
import { publishBlocked, PUBLICAR_SO_ADMIN } from '../../core/access.js'

export const accessRouter = Router()

accessRouter.use(requireAuth(), (req, res, next) => {
  if (!isDbAvailable()) return res.status(503).json({ error: 'Banco de metadados indisponível.' })
  next()
})

// Exportado para o smoke de permissões: 'master' NUNCA pode entrar aqui. Esta
// rota é operada por qualquer admin — um master concedível por ela seria
// auto-concedível, e a trava das fontes deixaria de significar alguma coisa.
export const ROLES = ['admin', 'editor', 'viewer'] as const
const adminOnly = requireAuth({ role: 'admin' })
const masterOnly = requireAuth({ role: 'master' })

async function tenantId(slug: string): Promise<string> {
  return String((await db.query('select id from tenants where slug = $1', [slug])).rows[0]?.id)
}

function slugify(name: string): string {
  return name.normalize('NFD').replace(/[̀-ͯ]/g, '')
    .toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'time'
}

// ─── Auditoria (admin) ─────────────────────────────────────────
// Lê audit_logs do tenant com filtros simples por ação (prefixo) e usuário.
accessRouter.get('/audit', adminOnly, async (req, res) => {
  const limit = Math.min(300, Math.max(1, Number(req.query.limit) || 100))
  const action = String(req.query.action || '').trim()
  const user = String(req.query.user || '').trim().toLowerCase()
  const rows = (await db.query(
    `select id, user_email, action, resource_type, resource_id, detail, ip, created_at
       from audit_logs
      where tenant_id = (select id from tenants where slug = $1)
        and ($2 = '' or action like $2 || '%')
        and ($3 = '' or lower(user_email) like '%' || $3 || '%')
      order by created_at desc limit $4`,
    [req.user!.tenant, action, user, limit],
  )).rows
  res.json({
    logs: rows.map((r) => ({
      id: String(r.id),
      userEmail: r.user_email ?? null,
      action: String(r.action),
      resourceType: r.resource_type ?? null,
      resourceId: r.resource_id ?? null,
      detail: r.detail ?? null,
      ip: r.ip ?? null,
      createdAt: String(r.created_at),
    })),
  })
})

// ─── Usuários ──────────────────────────────────────────────────
accessRouter.get('/users', adminOnly, async (req, res) => {
  const rows = (await db.query(
    `select u.email, u.name, u.picture, u.last_login_at,
            string_agg(r.name, ',' order by r.name) as roles
       from users u
       left join user_roles ur on ur.user_id = u.id
       left join roles r on r.id = ur.role_id
      where u.tenant_id = (select id from tenants where slug = $1)
      group by u.id order by u.name`,
    [req.user!.tenant],
  )).rows
  res.json({
    users: rows.map((u) => ({
      email: u.email, name: u.name, picture: u.picture ?? null,
      lastLoginAt: u.last_login_at ? String(u.last_login_at) : null,
      // string_agg (e não array_agg): roda igual no Postgres e no MariaDB
      roles: u.roles ? String(u.roles).split(',') : [],
    })),
  })
})

accessRouter.patch('/users/:email/role', adminOnly, async (req, res) => {
  const role = String(req.body?.role ?? '')
  if (!ROLES.includes(role as never)) {
    return res.status(400).json({ error: `role deve ser um de: ${ROLES.join(', ')}.` })
  }
  const tid = await tenantId(req.user!.tenant)
  const user = (await db.query(
    'select id from users where email = $1 and tenant_id = $2', [req.params.email, tid],
  )).rows[0]
  if (!user) return res.status(404).json({ error: 'Usuário não encontrado.' })
  const client = await db.connect()
  try {
    await client.query('begin')
    await client.query('delete from user_roles where user_id = $1', [user.id])
    await client.query(
      `insert into user_roles (user_id, role_id)
       select $1, r.id from roles r where r.tenant_id = $2 and r.name = $3`,
      [user.id, tid, role],
    )
    await client.query('commit')
  } catch (e) {
    await client.query('rollback'); throw e
  } finally { client.release() }
  // O papel fica no cache de sessão (5 min por token). Sem descartá-lo, um
  // admin REBAIXADO seguia admin por até 5 minutos — o mesmo motivo pelo qual
  // conceder/revogar master já invalida o cache.
  invalidateTokenCache(req.params.email)
  await audit(req, 'access.user.role', { type: 'user', id: req.params.email }, { role })
  res.json({ ok: true })
})

// ─── Times ─────────────────────────────────────────────────────
accessRouter.get('/teams', adminOnly, async (req, res) => {
  const rows = (await db.query(
    `select tm.id, tm.slug, tm.name, tm.description,
            (select count(*) from team_members m where m.team_id = tm.id) as member_count
       from teams tm where tm.tenant_id = (select id from tenants where slug = $1)
      order by tm.name`,
    [req.user!.tenant],
  )).rows
  res.json({
    teams: rows.map((t) => ({
      id: String(t.id), slug: t.slug, name: t.name, description: t.description,
      memberCount: Number(t.member_count) || 0,
    })),
  })
})

accessRouter.post('/teams', adminOnly, async (req, res) => {
  const name = String(req.body?.name ?? '').trim()
  if (!name) return res.status(400).json({ error: 'Informe o nome do time.' })
  const tid = await tenantId(req.user!.tenant)
  const taken = new Set(
    (await db.query('select slug from teams where tenant_id = $1', [tid])).rows.map((r) => r.slug),
  )
  const base = slugify(name)
  let slug = base
  for (let i = 2; taken.has(slug); i++) slug = `${base}-${i}`
  const row = (await db.query(
    `insert into teams (tenant_id, slug, name, description) values ($1, $2, $3, $4) returning id`,
    [tid, slug, name, String(req.body?.description ?? '')],
  )).rows[0]
  await audit(req, 'access.team.create', { type: 'team', id: slug })
  res.status(201).json({ id: row.id, slug })
})

accessRouter.patch('/teams/:id', adminOnly, async (req, res) => {
  const { name, description } = req.body ?? {}
  const row = (await db.query(
    `update teams set name = coalesce($2, name), description = coalesce($3, description),
                      updated_at = now()
      where id = $1 and tenant_id = (select id from tenants where slug = $4) returning slug`,
    [req.params.id, name ?? null, description ?? null, req.user!.tenant],
  )).rows[0]
  if (!row) return res.status(404).json({ error: 'Time não encontrado.' })
  await audit(req, 'access.team.update', { type: 'team', id: row.slug })
  res.json({ ok: true })
})

accessRouter.delete('/teams/:id', adminOnly, async (req, res) => {
  const row = (await db.query(
    `delete from teams where id = $1 and tenant_id = (select id from tenants where slug = $2) returning slug`,
    [req.params.id, req.user!.tenant],
  )).rows[0]
  if (!row) return res.status(404).json({ error: 'Time não encontrado.' })
  await audit(req, 'access.team.delete', { type: 'team', id: row.slug })
  res.json({ ok: true })
})

// Garante que o time pertence ao tenant; devolve o id ou null.
async function teamInTenant(teamId: string, tenant: string): Promise<string | null> {
  const r = (await db.query(
    'select id from teams where id = $1 and tenant_id = (select id from tenants where slug = $2)',
    [teamId, tenant],
  )).rows[0]
  return r ? String(r.id) : null
}

accessRouter.get('/teams/:id/members', adminOnly, async (req, res) => {
  if (!(await teamInTenant(req.params.id, req.user!.tenant))) {
    return res.status(404).json({ error: 'Time não encontrado.' })
  }
  const rows = (await db.query(
    `select m.user_email, u.name from team_members m
       left join users u on u.email = m.user_email
      where m.team_id = $1 order by m.user_email`,
    [req.params.id],
  )).rows
  res.json({ members: rows.map((m) => ({ email: m.user_email, name: m.name ?? null })) })
})

accessRouter.post('/teams/:id/members', adminOnly, async (req, res) => {
  if (!(await teamInTenant(req.params.id, req.user!.tenant))) {
    return res.status(404).json({ error: 'Time não encontrado.' })
  }
  const email = String(req.body?.email ?? '').trim().toLowerCase()
  if (!email.includes('@')) return res.status(400).json({ error: 'Informe um e-mail válido.' })
  await db.query(
    `insert into team_members (team_id, user_email) values ($1, $2) on conflict do nothing`,
    [req.params.id, email],
  )
  await audit(req, 'access.team.member.add', { type: 'team', id: req.params.id }, { email })
  res.status(201).json({ ok: true })
})

accessRouter.delete('/teams/:id/members/:email', adminOnly, async (req, res) => {
  if (!(await teamInTenant(req.params.id, req.user!.tenant))) {
    return res.status(404).json({ error: 'Time não encontrado.' })
  }
  await db.query(
    'delete from team_members where team_id = $1 and user_email = $2',
    [req.params.id, req.params.email.toLowerCase()],
  )
  await audit(req, 'access.team.member.remove', { type: 'team', id: req.params.id }, { email: req.params.email })
  res.json({ ok: true })
})

// ─── Concessões de dataset (admin OU dono do conjunto) ─────────
// Resolve o dataset por slug no tenant e checa se o usuário pode gerenciá-lo.
async function findManageableDataset(req: Request): Promise<{ id: string; slug: string } | null> {
  const row = (await db.query(
    `select d.id, d.slug, d.owner_email from datasets d
       join tenants t on t.id = d.tenant_id
      where t.slug = $1 and d.slug = $2`,
    [req.user!.tenant, req.params.slug],
  )).rows[0]
  if (!row) return null
  const admin = req.user!.roles.includes('admin')
  if (!admin && row.owner_email !== req.user!.email) return null
  return { id: String(row.id), slug: String(row.slug) }
}

function requireManageable(handler: (req: Request, res: Response, ds: { id: string; slug: string }) => Promise<unknown>) {
  return async (req: Request, res: Response) => {
    const ds = await findManageableDataset(req)
    if (!ds) return res.status(404).json({ error: 'Conjunto não encontrado (ou você não pode gerenciá-lo).' })
    await handler(req, res, ds)
  }
}

accessRouter.get('/datasets/:slug/grants', requireManageable(async (req, res, ds) => {
  const visibility = (await db.query('select visibility from datasets where id = $1', [ds.id])).rows[0]?.visibility
  const rows = (await db.query(
    `select g.id, g.team_id, g.grantee_email, g.can_export, g.created_at, tm.name as team_name
       from dataset_grants g left join teams tm on tm.id = g.team_id
      where g.dataset_id = $1 order by g.created_at`,
    [ds.id],
  )).rows
  // Times disponíveis para conceder (o dono, mesmo não-admin, precisa da lista).
  const teams = (await db.query(
    `select id, name from teams where tenant_id = (select id from tenants where slug = $1) order by name`,
    [req.user!.tenant],
  )).rows.map((t) => ({ id: String(t.id), name: String(t.name) }))
  res.json({
    visibility,
    teams,
    grants: rows.map((g) => ({
      id: String(g.id),
      teamId: g.team_id ? String(g.team_id) : null,
      teamName: g.team_name ?? null,
      email: g.grantee_email ?? null,
      canExport: !!g.can_export,
      createdAt: String(g.created_at),
    })),
  })
}))

accessRouter.patch('/datasets/:slug/visibility', requireManageable(async (req, res, ds) => {
  const visibility = String(req.body?.visibility ?? '')
  if (!['tenant', 'private'].includes(visibility)) {
    return res.status(400).json({ error: "visibility deve ser 'tenant' ou 'private'." })
  }
  // D-DSP-1: o dono restringe o próprio conjunto; abrir para a empresa é de admin.
  const antes = (await db.query('select visibility from datasets where id = $1', [ds.id])).rows[0]?.visibility
  if (publishBlocked(req.user!, antes, visibility)) return res.status(403).json({ error: PUBLICAR_SO_ADMIN })
  await db.query('update datasets set visibility = $2, updated_at = now() where id = $1', [ds.id, visibility])
  await audit(req, 'access.dataset.visibility', { type: 'dataset', id: ds.slug }, { from: antes ?? null, visibility })
  res.json({ ok: true })
}))

accessRouter.post('/datasets/:slug/grants', requireManageable(async (req, res, ds) => {
  const { teamId, email, canExport } = req.body ?? {}
  const hasTeam = !!teamId
  const hasEmail = !!email
  if (hasTeam === hasEmail) {
    return res.status(400).json({ error: 'Informe exatamente um: teamId OU email.' })
  }
  if (hasTeam && !(await teamInTenant(String(teamId), req.user!.tenant))) {
    return res.status(400).json({ error: 'Time não encontrado neste tenant.' })
  }
  const exportFlag = canExport !== false // padrão: pode exportar
  // Índices únicos PARCIAIS exigem inferência com o mesmo WHERE (não dá para
  // usar ON CONFLICT ON CONSTRAINT com índice parcial).
  const target = hasTeam
    ? { col: 'team_id', val: String(teamId), conflict: '(dataset_id, team_id) where team_id is not null' }
    : { col: 'grantee_email', val: String(email).trim().toLowerCase(), conflict: '(dataset_id, grantee_email) where grantee_email is not null' }
  const row = (await db.query(
    `insert into dataset_grants (dataset_id, ${target.col}, can_export, created_by)
     values ($1, $2, $3, $4)
     on conflict ${target.conflict}
       do update set can_export = excluded.can_export
     returning id`,
    [ds.id, target.val, exportFlag, req.user!.email],
  )).rows[0]
  await audit(req, 'access.dataset.grant', { type: 'dataset', id: ds.slug },
    { teamId: teamId ?? null, email: email ?? null, canExport: exportFlag })
  res.status(201).json({ id: row.id })
}))

accessRouter.patch('/datasets/:slug/grants/:id', requireManageable(async (req, res, ds) => {
  const canExport = req.body?.canExport
  if (typeof canExport !== 'boolean') return res.status(400).json({ error: 'canExport (boolean) é obrigatório.' })
  const row = (await db.query(
    'update dataset_grants set can_export = $3 where id = $1 and dataset_id = $2 returning id',
    [req.params.id, ds.id, canExport],
  )).rows[0]
  if (!row) return res.status(404).json({ error: 'Concessão não encontrada.' })
  await audit(req, 'access.dataset.grant.update', { type: 'dataset', id: ds.slug }, { canExport })
  res.json({ ok: true })
}))

accessRouter.delete('/datasets/:slug/grants/:id', requireManageable(async (req, res, ds) => {
  const row = (await db.query(
    'delete from dataset_grants where id = $1 and dataset_id = $2 returning id',
    [req.params.id, ds.id],
  )).rows[0]
  if (!row) return res.status(404).json({ error: 'Concessão não encontrada.' })
  await audit(req, 'access.dataset.grant.revoke', { type: 'dataset', id: ds.slug })
  res.json({ ok: true })
}))

// ─── Concessões EM LOTE (admin) ────────────────────────────────
// O catálogo marca N conjuntos e dá o mesmo acesso a todos de uma vez, como
// "Agendar atualização". Só admin: a seleção em lote só existe para admin na
// tela; o dono segue pelo diálogo de Acessos, um conjunto por vez.
// As rotas têm 3 segmentos (/datasets/grants/bulk), então não colidem com
// /datasets/:slug/grants nem com /datasets/:slug/grants/:id.
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
const LOTE_MAX = 2000

// IDs fora do formato são descartados aqui: um id inválido no `any($::uuid[])`
// derrubaria a consulta inteira com 500, e o front só manda o que foi marcado.
function idsDoLote(req: Request): string[] {
  const raw = Array.isArray(req.body?.datasetIds) ? (req.body.datasetIds as unknown[]) : []
  return [...new Set(raw.map(String).filter((s) => UUID_RE.test(s)))].slice(0, LOTE_MAX)
}

async function conjuntosDoLote(tenant: string, ids: string[]): Promise<Array<{ id: string; slug: string; visibility: string }>> {
  return (await db.query(
    `select d.id, d.slug, d.visibility from datasets d join tenants t on t.id = d.tenant_id
      where t.slug = $1 and d.id = any($2::uuid[])`,
    [tenant, ids],
  )).rows.map((r) => ({ id: String(r.id), slug: String(r.slug), visibility: String(r.visibility) }))
}

// Concede a um time OU a uma pessoa em todos os conjuntos do lote. Conjunto já
// aberto à empresa fica de fora: lá a concessão não muda quem lê (o diálogo de
// Acessos também não concede nesse estado) e a resposta conta quantos eram.
// Quem já tinha a concessão só tem o "pode exportar" atualizado, como no
// POST de um conjunto só.
accessRouter.post('/datasets/grants/bulk', adminOnly, async (req, res) => {
  const ids = idsDoLote(req)
  if (!ids.length) return res.status(400).json({ error: 'Selecione ao menos um conjunto.' })
  const { teamId, email, canExport } = req.body ?? {}
  const hasTeam = !!teamId
  const hasEmail = !!email
  if (hasTeam === hasEmail) {
    return res.status(400).json({ error: 'Informe exatamente um: teamId OU email.' })
  }
  const mail = hasEmail ? String(email).trim().toLowerCase() : ''
  if (hasEmail && !EMAIL_RE.test(mail)) return res.status(400).json({ error: 'E-mail inválido.' })
  const team = hasTeam ? await teamInTenant(String(teamId), req.user!.tenant) : null
  if (hasTeam && !team) return res.status(400).json({ error: 'Time não encontrado neste tenant.' })
  const exportFlag = canExport !== false // padrão: pode exportar

  const achados = await conjuntosDoLote(req.user!.tenant, ids)
  const restritos = achados.filter((d) => d.visibility !== 'tenant')
  if (restritos.length) {
    // Mesma inferência do índice único PARCIAL que o POST de um conjunto usa.
    const target = hasTeam
      ? { col: 'team_id', val: team, conflict: '(dataset_id, team_id) where team_id is not null' }
      : { col: 'grantee_email', val: mail, conflict: '(dataset_id, grantee_email) where grantee_email is not null' }
    // Uma linha de VALUES por conjunto, e não unnest(): o mesmo SQL tem de
    // rodar no MariaDB (D-DSP-4), que não tem unnest — o tradutor converte o
    // on conflict em ON DUPLICATE KEY UPDATE. $1–$3 se repetem em cada linha.
    const linhas = restritos.map((_, i) => `($${i + 4}, $1, $2, $3)`).join(', ')
    await db.query(
      `insert into dataset_grants (dataset_id, ${target.col}, can_export, created_by)
       values ${linhas}
       on conflict ${target.conflict}
         do update set can_export = excluded.can_export`,
      [target.val, exportFlag, req.user!.email, ...restritos.map((d) => d.id)],
    )
    // Trilha por conjunto, com a mesma ação do POST individual: quem procura
    // "quem deu acesso a este conjunto" acha a concessão em lote também.
    for (const d of restritos) {
      await audit(req, 'access.dataset.grant', { type: 'dataset', id: d.slug },
        { teamId: team, email: hasEmail ? mail : null, canExport: exportFlag, bulk: true })
    }
  }
  res.json({
    ok: true,
    granted: restritos.length,
    alreadyOpen: achados.length - restritos.length,
    notFound: ids.length - achados.length,
  })
})

// Visibilidade em lote. D-DSP-1 continua valendo (abrir para a empresa é de
// admin); a rota já é de admin, e a checagem fica por defesa.
accessRouter.post('/datasets/visibility/bulk', adminOnly, async (req, res) => {
  const ids = idsDoLote(req)
  if (!ids.length) return res.status(400).json({ error: 'Selecione ao menos um conjunto.' })
  const visibility = String(req.body?.visibility ?? '')
  if (!['tenant', 'private'].includes(visibility)) {
    return res.status(400).json({ error: "visibility deve ser 'tenant' ou 'private'." })
  }
  if (publishBlocked(req.user!, null, visibility)) return res.status(403).json({ error: PUBLICAR_SO_ADMIN })

  const achados = await conjuntosDoLote(req.user!.tenant, ids)
  const mudam = achados.filter((d) => d.visibility !== visibility)
  if (mudam.length) {
    await db.query(
      'update datasets set visibility = $2, updated_at = now() where id = any($1::uuid[])',
      [mudam.map((d) => d.id), visibility],
    )
    for (const d of mudam) {
      await audit(req, 'access.dataset.visibility', { type: 'dataset', id: d.slug },
        { from: d.visibility, visibility, bulk: true })
    }
  }
  res.json({
    ok: true,
    changed: mudam.length,
    unchanged: achados.length - mudam.length,
    notFound: ids.length - achados.length,
  })
})

// ─── Admin master ──────────────────────────────────────────────
// Duas origens: o ambiente do servidor (raiz de confiança, não removível pela
// tela) e as concessões feitas aqui. Ver masterAdmins.ts.
accessRouter.get('/masters', masterOnly, async (_req, res) => {
  res.json({ masters: await listMasterAdmins() })
})

accessRouter.post('/masters', masterOnly, async (req, res) => {
  try {
    const email = String(req.body?.email ?? '')
    const note = String(req.body?.note ?? '').slice(0, 200)
    await grantMaster(email, req.user!.email, note)
    // A pessoa pode estar com sessão aberta: sem limpar o cache do token dela,
    // o acesso novo só valeria no próximo ciclo de 5 minutos.
    invalidateTokenCache(email)
    await audit(req, 'access.master.grant', { type: 'user', id: email.toLowerCase() }, { note })
    res.status(201).json({ ok: true })
  } catch (e) {
    res.status(400).json({ error: (e as Error).message })
  }
})

accessRouter.delete('/masters/:email', masterOnly, async (req, res) => {
  try {
    await revokeMaster(req.params.email, req.user!.email)
    // Aqui a limpeza importa mais: sem ela, quem perdeu o acesso continuaria
    // podendo alterar as fontes por até 5 minutos.
    invalidateTokenCache(req.params.email)
    await audit(req, 'access.master.revoke', { type: 'user', id: req.params.email.toLowerCase() })
    res.json({ ok: true })
  } catch (e) {
    res.status(400).json({ error: (e as Error).message })
  }
})
