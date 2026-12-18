// ─────────────────────────────────────────────────────────────────────────
// Catálogo de Conjuntos de Dados.
//   Usuário:  GET /            lista publicados (sem nomes físicos)
//             GET /:slug       detalhe com campos visíveis
//   Admin:    POST /           publica tabela descoberta como dataset
//             PATCH /:id       edita nome/descrição/tags
//             PATCH /:id/fields/:fieldId  label/descrição/oculto/sensível
//             GET /:slug/preview  amostra ao vivo (LIMIT 50, sensíveis mascarados)
//   Admin ou dono do calculado:
//             DELETE /:id      manda para a lixeira (ver trash.ts)
// ─────────────────────────────────────────────────────────────────────────
import { Router } from 'express'
import type { DatasetSummary, DatasetDetail, AdminDatasetField, FieldType } from '@datahub/shared'
import { db, isDbAvailable } from '../../db/pool.js'
import { getConnector } from '../../connectors/registry.js'
import { querySource, discoverColumns } from '../../connectors/pools.js'
import { sampleHttp, inferFields, type HttpEndpoint } from '../../connectors/httpSource.js'
import { requireAuth, audit } from '../auth/middleware.js'
import { accessibleDatasetIds, canQuery } from '../../core/access.js'
import { usageSummary } from '../../core/usage.js'
import { reindexEmbeddings } from '../ai/embeddings.js'
import { trashDataset, datasetDependents, sendTrashError } from './trash.js'
import { camadaDe, slugDeTabela } from '../databricks/publish.js'
import { novoNome, novoNomeFonte, areaDaFonte } from './naming.js'

export const datasetsRouter = Router()

// (Re)indexa o embedding de um dataset em background, sem quebrar a resposta
// HTTP se o modelo falhar. Chamado após publicar/editar metadados.
function reindexInBackground(datasetId: string): void {
  void reindexEmbeddings(datasetId).catch((e) =>
    console.warn(`[embeddings] reindex falhou para ${datasetId}: ${(e as Error).message}`))
}

datasetsRouter.use(requireAuth(), (req, res, next) => {
  if (!isDbAvailable()) return res.status(503).json({ error: 'Banco de metadados indisponível.' })
  next()
})

// Pela delegação do dashia, o catálogo responde como para um não-admin: sem
// nome físico e sem campo oculto. A consulta de lá roda mascarada (ver
// queryRouter), e um campo oculto oferecido no editor falharia ao consultar.
// QUAIS conjuntos aparecem continua sendo pelo papel real (core/access.ts).
function isAdmin(req: { user?: { roles: string[] }; authVia?: string }): boolean {
  return !!req.user?.roles.includes('admin') && req.authVia !== 'dashia'
}

// information_schema.data_type → tipo amigável do catálogo.
function mapType(dataType: string): FieldType {
  const dt = dataType.toLowerCase()
  if (/int|numeric|decimal|double|real|float|money/.test(dt)) return 'number'
  if (/bool/.test(dt)) return 'bool'
  if (/timestamp|datetime|date/.test(dt)) return 'date'
  // MySQL/MariaDB TIME é DURAÇÃO (pode ser negativa / passar de 24h) — não é
  // hora do dia. Tratamos como texto para não quebrar a conversão p/ Parquet.
  if (/time/.test(dt)) return 'text'
  if (/json/.test(dt)) return 'json'
  return 'text'
}

// "Cliente ID" a partir de client_id — label inicial legível para a coluna.
function labelize(column: string): string {
  return column.replace(/[_-]+/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase())
}

const DATASET_COLUMNS = `
  d.id, d.slug, d.name, d.description, d.tags, d.owner_email, d.official,
  d.row_count, d.last_sync_at, d.updated_at, d.kind, d.transform_sql,
  d.connection_id, d.schema_name, d.object_name,
  d.sync_mode, d.incremental_key, d.incremental_key_2, d.sync_cadence, d.sync_since,
  d.sync_since_days, d.dedupe_keys, d.watermark_lag_minutes, d.watermark_lag_values, d.delete_sweep_hours, d.last_delete_sweep_at, d.schedule_id,
  d.databricks_enabled, d.databricks_mode, d.databricks_layer,
  (select count(*) from dataset_fields f where f.dataset_id = d.id and not f.hidden) as field_count`

function toSummary(row: Record<string, unknown>, admin: boolean): DatasetSummary {
  return {
    id: String(row.id),
    slug: String(row.slug),
    name: String(row.name),
    description: String(row.description ?? ''),
    kind: (row.kind === 'derived' ? 'derived' : 'source'),
    official: !!row.official,
    tags: (row.tags as string[]) ?? [],
    ownerEmail: (row.owner_email as string) ?? null,
    fieldCount: Number(row.field_count) || 0,
    rowCount: row.row_count === null ? null : Number(row.row_count),
    lastSyncAt: row.last_sync_at ? String(row.last_sync_at) : null,
    updatedAt: String(row.updated_at),
    // Nomes físicos só para admin — o usuário nunca vê schema/tabela.
    ...(admin ? {
      source: {
        connectionId: String(row.connection_id),
        // Rótulo legível da origem. Derivados gravam o placeholder 'lake' em
        // connection_id (migration 007) e não têm conexão nenhuma para nomear.
        connectionName: row.kind === 'derived'
          ? 'Calculado sobre o lake'
          : getConnector(String(row.connection_id))?.name ?? String(row.connection_id),
        schema: String(row.schema_name),
        table: String(row.object_name),
      },
      sync: {
        mode: String(row.sync_mode) as 'live' | 'snapshot' | 'incremental',
        incrementalKey: (row.incremental_key as string) ?? null,
        incrementalKey2: (row.incremental_key_2 as string) ?? null,
        cadence: String(row.sync_cadence ?? 'daily') as 'daily' | 'hourly' | 'manual' | 'cascade' | 'schedule',
        since: (row.sync_since as string) ?? null,
        sinceDays: row.sync_since_days === null || row.sync_since_days === undefined
          ? null : Number(row.sync_since_days),
        dedupeKeys: (row.dedupe_keys as string[]) ?? [],
        watermarkLagMinutes: Number(row.watermark_lag_minutes ?? 0),
        watermarkLagValues: Number(row.watermark_lag_values ?? 0),
        deleteSweepHours: Number(row.delete_sweep_hours ?? 0),
        lastDeleteSweepAt: row.last_delete_sweep_at ? new Date(row.last_delete_sweep_at as string).toISOString() : null,
        scheduleId: (row.schedule_id as string) ?? null,
      },
      databricks: {
        enabled: !!row.databricks_enabled,
        mode: String(row.databricks_mode ?? 'SNAPSHOT') as 'SNAPSHOT' | 'INCREMENTAL',
        layer: (row.databricks_layer as 'bronze' | 'prata' | 'ouro' | null) ?? null,
        effectiveLayer: camadaDe(
          String(row.kind), (row.databricks_layer as string | null) ?? null, String(row.slug),
        ) as 'bronze' | 'prata' | 'ouro',
        table: slugDeTabela(String(row.slug)),
      },
    } : {}),
  }
}

// ─── Leitura (qualquer usuário do tenant) ──────────────────────
datasetsRouter.get('/', async (req, res) => {
  const rows = (await db.query(
    `select ${DATASET_COLUMNS} from datasets d
      join tenants t on t.id = d.tenant_id
     where t.slug = $1 order by d.name`,
    [req.user!.tenant],
  )).rows
  // Escopo de acesso: o usuário só vê os conjuntos a que tem acesso.
  const allowed = await accessibleDatasetIds(req.user!)
  const visible = rows.filter((r) => allowed.has(String(r.id)))
  res.json({ datasets: visible.map((r) => toSummary(r, isAdmin(req))) })
})

datasetsRouter.get('/:slug', async (req, res) => {
  const row = (await db.query(
    `select ${DATASET_COLUMNS} from datasets d
      join tenants t on t.id = d.tenant_id
     where t.slug = $1 and d.slug = $2`,
    [req.user!.tenant, req.params.slug],
  )).rows[0]
  if (!row) return res.status(404).json({ error: 'Conjunto de dados não encontrado.' })

  // Acesso ao detalhe: mesma regra da consulta.
  if (!(await canQuery(req.user!, String(row.id)))) {
    return res.status(403).json({ error: 'Você não tem acesso a este conjunto de dados.' })
  }

  const admin = isAdmin(req)
  // Campos ocultos só vão para admins (para poderem reexibi-los na edição).
  const fields = (await db.query(
    `select id, key, label, description, type, hidden, sensitive, sort_order
       from dataset_fields where dataset_id = $1 ${admin ? '' : 'and not hidden'}
      order by sort_order, key`,
    [row.id],
  )).rows.map((f): AdminDatasetField => ({
    id: String(f.id), key: String(f.key), label: String(f.label),
    description: (f.description as string) ?? null, type: f.type as FieldType,
    hidden: !!f.hidden, sensitive: !!f.sensitive, sortOrder: Number(f.sort_order),
  }))

  // SQL do derivado: editores/admins veem (para poder editar).
  const canEditSql = req.user!.roles.some((r) => r === 'admin' || r === 'editor')
  const detail: DatasetDetail = {
    ...toSummary(row, admin),
    fields,
    ...(row.kind === 'derived' && canEditSql ? { transformSql: (row.transform_sql as string) ?? null } : {}),
  }
  res.json({ dataset: detail })
})

// Uso do conjunto nos últimos 30 dias (MON-01 / D-DSP-2): quantas pessoas e
// tokens, por onde, e o último acesso. Só para admin e dono — quem usa o quê é
// informação sobre pessoas, não sobre o dado.
datasetsRouter.get('/:slug/usage', async (req, res) => {
  const row = (await db.query(
    `select d.id, d.owner_email from datasets d join tenants t on t.id = d.tenant_id
      where t.slug = $1 and d.slug = $2`,
    [req.user!.tenant, req.params.slug],
  )).rows[0]
  if (!row) return res.status(404).json({ error: 'Conjunto de dados não encontrado.' })
  if (!isAdmin(req) && row.owner_email !== req.user!.email) {
    return res.status(403).json({ error: 'Só o dono do conjunto ou um administrador vê o uso.' })
  }
  res.json(await usageSummary(req.user!.tenant, 'dataset', String(row.id)))
})

// ─── Administração ─────────────────────────────────────────────
// Publica uma tabela descoberta como Conjunto de Dados, importando os campos.
datasetsRouter.post('/', requireAuth({ role: 'admin' }), async (req, res) => {
  const { connectionId, schema, table, name, description } = req.body ?? {}
  if (!connectionId || !schema || !table) {
    return res.status(400).json({ error: 'connectionId, schema e table são obrigatórios.' })
  }
  if (!getConnector(String(connectionId))) {
    return res.status(400).json({ error: `Fonte desconhecida: ${connectionId}` })
  }

  let columns
  try {
    columns = await discoverColumns(String(connectionId), String(schema), String(table))
  } catch (e) {
    return res.status(400).json({ error: `Falha ao ler colunas da fonte: ${(e as Error).message}` })
  }
  if (!columns.length) return res.status(400).json({ error: 'Tabela sem colunas visíveis (ou inexistente).' })

  // Fonte fica fiel ao banco (naming.ts): nome técnico e de exibição = nome da
  // tabela, para uma query copiada do banco rodar aqui sem ajuste.
  const displayName = String(name || table)
  const client = await db.connect()
  try {
    await client.query('begin')
    const tenant = (await client.query('select id from tenants where slug = $1', [req.user!.tenant])).rows[0]
    const slug = await novoNomeFonte(client, String(tenant.id), String(table))

    const ds = (await client.query(
      `insert into datasets (tenant_id, connection_id, schema_name, object_name, slug, name, description, owner_email)
       values ($1, $2, $3, $4, $5, $6, $7, $8) returning id`,
      [tenant.id, connectionId, schema, table, slug, displayName, String(description || ''), req.user!.email],
    )).rows[0]

    for (const [i, col] of columns.entries()) {
      await client.query(
        `insert into dataset_fields (dataset_id, source_column, key, label, type, sort_order)
         values ($1, $2, $3, $4, $5, $6)`,
        [ds.id, col.name, col.name, labelize(col.name), mapType(col.dataType), i],
      )
    }
    await client.query('commit')
    await audit(req, 'datasets.publish', { type: 'dataset', id: slug }, { connectionId, schema, table })
    reindexInBackground(String(ds.id)) // catálogo semântico: novo dataset → novo embedding
    res.status(201).json({ id: ds.id, slug })
  } catch (e) {
    await client.query('rollback')
    const msg = (e as Error).message
    if (msg.includes('datasets_tenant_id_connection_id_schema_name_object_name_key')) {
      return res.status(409).json({ error: 'Esta tabela já foi publicada como conjunto de dados.' })
    }
    res.status(500).json({ error: msg })
  } finally {
    client.release()
  }
})

// Publica um dataset a partir de uma API (conexão HTTP). Puxa uma amostra,
// infere os campos e cria o conjunto com o endpoint/paginação em source_config.
datasetsRouter.post('/http', requireAuth({ role: 'admin' }), async (req, res) => {
  const { connectionId, name, path, query, recordsPath, pagination, description } = req.body ?? {}
  const def = getConnector(String(connectionId))
  if (!def || def.kind !== 'http') return res.status(400).json({ error: 'Selecione uma conexão HTTP válida.' })
  if (!path) return res.status(400).json({ error: 'Informe o caminho do endpoint (ex.: /clientes).' })

  const ep: HttpEndpoint = {
    baseUrl: def.http?.baseUrl ?? '',
    path: String(path),
    query: query && typeof query === 'object' ? (query as Record<string, string>) : undefined,
    recordsPath: recordsPath ? String(recordsPath) : undefined,
    auth: { header: def.http?.authHeader, scheme: def.http?.authScheme, token: def.http?.token },
    pagination: pagination ?? { style: 'none' },
  }
  let sample
  try {
    sample = await sampleHttp(ep, { timeoutMs: 15_000 })
  } catch (e) {
    return res.status(400).json({ error: `Falha ao consultar a API: ${(e as Error).message}` })
  }
  if (!sample.length) return res.status(400).json({ error: 'A API não retornou registros — confira o caminho e o "recordsPath".' })
  const fields = inferFields(sample)
  const displayName = String(name || 'API')
  const sourceConfig = JSON.stringify({
    path: String(path), query: ep.query ?? null, recordsPath: ep.recordsPath ?? null, pagination: ep.pagination,
  })

  const client = await db.connect()
  try {
    await client.query('begin')
    const tenant = (await client.query('select id from tenants where slug = $1', [req.user!.tenant])).rows[0]
    const slug = await novoNome(client, String(tenant.id), {
      camada: 'bronze', area: areaDaFonte(String(connectionId)), nome: displayName,
    })

    const ds = (await client.query(
      `insert into datasets (tenant_id, connection_id, schema_name, object_name, slug, name, description,
                             owner_email, sync_mode, source_config)
       values ($1, $2, 'api', $3, $4, $5, $6, $7, 'snapshot', $8) returning id`,
      [tenant.id, connectionId, String(path), slug, displayName, String(description || ''), req.user!.email, sourceConfig],
    )).rows[0]
    for (const [i, f] of fields.entries()) {
      await client.query(
        `insert into dataset_fields (dataset_id, source_column, key, label, type, sort_order)
         values ($1, $2, $3, $4, $5, $6)`,
        [ds.id, f.key, f.key, labelize(f.key), f.type, i],
      )
    }
    await client.query('commit')
    await audit(req, 'datasets.publish.http', { type: 'dataset', id: slug }, { connectionId, path })
    reindexInBackground(String(ds.id))
    res.status(201).json({ id: ds.id, slug, fields: fields.length })
  } catch (e) {
    await client.query('rollback')
    const msg = (e as Error).message
    if (msg.includes('datasets_tenant_id_connection_id_schema_name_object_name_key')) {
      return res.status(409).json({ error: 'Este endpoint já foi publicado como conjunto de dados.' })
    }
    res.status(500).json({ error: msg })
  } finally {
    client.release()
  }
})

// Força a (re)indexação semântica de TODO o catálogo (só o que mudou é
// recomputado). Útil após ajustes de rótulos/campos ou para popular a 1ª vez.
datasetsRouter.post('/reindex-embeddings', requireAuth({ role: 'admin' }), async (req, res) => {
  const updated = await reindexEmbeddings()
  await audit(req, 'datasets.reindex-embeddings', { type: 'tenant', id: req.user!.tenant }, { updated })
  res.json({ ok: true, updated })
})

// Edita metadados. Admin edita qualquer conjunto; o DONO edita os derivados
// dele (nome/descrição/tags). O selo "oficial" é exclusivo de admin.
datasetsRouter.patch('/:id', async (req, res) => {
  const { name, description, tags, official } = req.body ?? {}
  const admin = isAdmin(req)
  const ds = (await db.query(
    `select d.id, d.slug, d.kind, d.owner_email from datasets d
       join tenants t on t.id = d.tenant_id
      where t.slug = $1 and d.id = $2`,
    [req.user!.tenant, req.params.id],
  )).rows[0]
  if (!ds) return res.status(404).json({ error: 'Conjunto de dados não encontrado.' })
  const isDerivedOwner = ds.kind === 'derived' && ds.owner_email === req.user!.email
  if (!admin && !isDerivedOwner) {
    return res.status(403).json({ error: 'Você não pode editar este conjunto de dados.' })
  }
  if (official != null && !admin) {
    return res.status(403).json({ error: 'Apenas administradores podem marcar um conjunto como oficial.' })
  }
  const row = (await db.query(
    `update datasets set
       name = coalesce($2, name),
       description = coalesce($3, description),
       tags = coalesce($4, tags),
       official = coalesce($5, official),
       updated_at = now()
     where id = $1 returning slug`,
    [ds.id, name ?? null, description ?? null, Array.isArray(tags) ? tags : null,
     typeof official === 'boolean' ? official : null],
  )).rows[0]
  await audit(req, 'datasets.update', { type: 'dataset', id: row.slug },
    official != null ? { official } : undefined)
  reindexInBackground(String(ds.id)) // nome/descrição/tags mudaram → embedding desatualizou
  res.json({ ok: true })
})

datasetsRouter.patch('/:id/fields/:fieldId', requireAuth({ role: 'admin' }), async (req, res) => {
  const { label, description, hidden, sensitive } = req.body ?? {}
  const row = (await db.query(
    `update dataset_fields set
       label = coalesce($3, label),
       description = coalesce($4, description),
       hidden = coalesce($5, hidden),
       sensitive = coalesce($6, sensitive)
     where id = $2 and dataset_id = $1 returning key`,
    [req.params.id, req.params.fieldId, label ?? null, description ?? null,
     typeof hidden === 'boolean' ? hidden : null, typeof sensitive === 'boolean' ? sensitive : null],
  )).rows[0]
  if (!row) return res.status(404).json({ error: 'Campo não encontrado.' })
  await audit(req, 'datasets.field.update', { type: 'dataset', id: req.params.id }, { field: row.key, hidden, sensitive })
  res.json({ ok: true })
})

// Excluir manda para a LIXEIRA (D-DSP-3): lista e recusa se houver
// dependentes; sem dependentes, guarda a definição e os Parquet por 30 dias.
// Admin exclui qualquer conjunto; o dono, os calculados não oficiais que criou
// (DSP-07). As regras moram em trash.ts.
datasetsRouter.delete('/:id', async (req, res) => {
  try {
    res.json({ ok: true, ...(await trashDataset(req, req.params.id)) })
  } catch (e) { sendTrashError(res, e) }
})

// O que depende deste conjunto — a tela mostra ANTES de oferecer o botão de
// excluir. Mesma regra de quem gerencia: admin ou dono.
datasetsRouter.get('/:slug/dependents', async (req, res) => {
  const row = (await db.query(
    `select d.id, d.slug, d.owner_email from datasets d join tenants t on t.id = d.tenant_id
      where t.slug = $1 and d.slug = $2`,
    [req.user!.tenant, req.params.slug],
  )).rows[0]
  if (!row) return res.status(404).json({ error: 'Conjunto de dados não encontrado.' })
  if (!isAdmin(req) && row.owner_email !== req.user!.email) {
    return res.status(403).json({ error: 'Só o dono do conjunto ou um administrador vê os dependentes.' })
  }
  res.json({ dependents: await datasetDependents(req.user!.tenant, { id: String(row.id), slug: String(row.slug) }) })
})

// Amostra AO VIVO da fonte (admin, LIMIT 50) — validação na publicação.
// Campos ocultos ficam fora do SELECT; sensíveis voltam mascarados.
datasetsRouter.get('/:slug/preview', requireAuth({ role: 'admin' }), async (req, res) => {
  const ds = (await db.query(
    `select d.* from datasets d join tenants t on t.id = d.tenant_id
     where t.slug = $1 and d.slug = $2`,
    [req.user!.tenant, req.params.slug],
  )).rows[0]
  if (!ds) return res.status(404).json({ error: 'Conjunto de dados não encontrado.' })

  const fields = (await db.query(
    `select source_column, key, sensitive from dataset_fields
      where dataset_id = $1 and not hidden order by sort_order`,
    [ds.id],
  )).rows
  if (!fields.length) return res.status(400).json({ error: 'Nenhum campo visível para pré-visualizar.' })

  const def = getConnector(String(ds.connection_id))
  if (!def) return res.status(400).json({ error: `Fonte desconhecida: ${ds.connection_id}` })
  const q = def.kind === 'mysql'
    ? (s: string) => '`' + s.replace(/`/g, '') + '`'
    : (s: string) => '"' + s.replace(/"/g, '') + '"'
  const cols = fields.map((f) => `${q(f.source_column)} as ${q(f.key)}`).join(', ')
  const sql = `select ${cols} from ${q(ds.schema_name)}.${q(ds.object_name)} limit 50`

  try {
    const { rows } = await querySource(String(ds.connection_id), sql)
    const sensitiveKeys = new Set(fields.filter((f) => f.sensitive).map((f) => f.key as string))
    for (const row of rows) {
      for (const key of sensitiveKeys) if (row[key] != null) row[key] = '•••'
    }
    await audit(req, 'datasets.preview', { type: 'dataset', id: ds.slug })
    res.json({ rows, limited: 50 })
  } catch (e) {
    res.status(400).json({ error: `Falha ao consultar a fonte: ${(e as Error).message}` })
  }
})
