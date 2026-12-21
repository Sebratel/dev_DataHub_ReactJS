// ─────────────────────────────────────────────────────────────────────────
// Conciliação fonte × lake — as REGRAS, sem banco nem rede.
//
// A pergunta que a conciliação responde (D-QLD-3, R4 de 30/10/2026): o número
// no lake é o número da fonte? A resposta só presta se as duas contagens
// olharem para a MESMA população de linhas, e é aqui que isso se decide:
//
//   • o limite de cima é o watermark da última carga (menos a folga, que a
//     próxima carga ainda relê). Uma linha criada depois disso está na fonte e
//     ainda não no lake — e isso não é defeito, é o próximo ciclo;
//   • o limite de baixo é o piso da carga, quando há: o que é mais antigo não
//     vem para o lake POR REGRA. E, no conjunto grande, a janela dos últimos N
//     dias, para não varrer o histórico de uma tabela de 15,9 milhões;
//   • quando a chave é de data, a comparação é POR DIA. É o que transforma
//     "faltam 20 linhas" em "faltam 20 linhas no dia 14/09" — e um dia que não
//     bate aponta direto para a causa (ex.: lote com o mesmo carimbo na
//     fronteira da carga, QLD-01).
//
// Separado do resto para ser testado sem fonte nenhuma (dev/qualitySmoke.ts).
// ─────────────────────────────────────────────────────────────────────────
import type { ReconcileBand, ReconcileDay } from '@datahub/shared'

export interface PlanField { key: string; sourceColumn: string; type: string }

export interface PlanDataset {
  kind: string
  /** 'postgres' | 'mysql' | 'http' | … — null se a conexão sumiu. */
  connectorKind: string | null
  syncMode: string
  incrementalKey: string | null
  incrementalKey2: string | null
  dedupeKeys: string[]
  watermark: string | null
  watermarkLagMinutes: number
  /** Folga em chave numérica (valores), só com identidade — ver ingest.laggedNumeric. */
  watermarkLagValues?: number
  syncSince: string | null
  syncSinceDays: number | null
  lastFullReloadAt: Date | null
  rowCount: number | null
  fields: PlanField[]
}

export interface PlanRules { smallMaxRows: number; largeMinRows: number; largeWindowDays: number }

export interface PlanColumn { key: string; column: string }

export type Plan =
  | { ok: false; reason: string }
  | {
    ok: true
    band: ReconcileBand
    method: 'per-day' | 'total'
    /** Chave que separa por dia (per-day) ou limita o total (incremental numérico). */
    keyField: (PlanColumn & { isDate: boolean }) | null
    sumField: PlanColumn | null
    /** Limite de baixo (inclusivo). null = sem limite. */
    lower: string | null
    /** O piso relativo de uma carga anterior à marca de recarga: o limite de
     *  baixo sai do próprio lake (menor valor da chave). */
    lowerFromLake: boolean
    /** Limite de cima (inclusivo). null = sem limite (snapshot). */
    upper: string | null
    /** Colunas cujo vazio, juntas, deixam a linha fora do lake para sempre. */
    lostCheck: PlanColumn[] | null
    /** Identidade configurada (incremental com compactação): conferida como
     *  única na fonte. null = não há identidade a conferir. */
    identity: PlanColumn[] | null
    notes: string[]
  }

const SQL_KINDS = new Set(['postgres', 'mysql'])
// Data abaixo disto não é data: é o "0000-00-00" do MySQL, que no lake vira
// vazio. Fica fora dos DOIS lados, senão todo conjunto com esse lixo na fonte
// acusaria uma diferença que não é perda de linha.
export const MENOR_DATA = '1900-01-01 00:00:00.000'

/** Dias sem nova tentativa depois de uma correção automática (autofix.ts). */
export const AUTOFIX_COOLDOWN_DAYS = 7

export function bandOf(rowCount: number | null, r: PlanRules): ReconcileBand {
  const n = Number(rowCount ?? 0)
  if (n <= r.smallMaxRows) return 'small'
  if (n >= r.largeMinRows) return 'large'
  return 'medium'
}

/** Mesmo formato do ingest: 'AAAA-MM-DD HH:MM:SS.mmm' em hora LOCAL. */
export function timestampLocal(d: Date): string {
  const p = (n: number, casas = 2) => String(n).padStart(casas, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ` +
    `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${p(d.getMilliseconds(), 3)}`
}

/**
 * Lê um carimbo da fonte como hora LOCAL. Aceita 'AAAA-MM-DD', com hora e
 * fração, com espaço ou 'T' — e IGNORA um sufixo de fuso ('-03', 'Z').
 *
 * Ignorar o fuso é deliberado, não descuido: a sessão da fonte já está no fuso
 * local (pools.ts), então o texto antes do sufixo É a hora local; e o lake faz
 * igual ao converter (Apêndice A.2 da v0.4). Já `new Date('AAAA-MM-DD')`
 * leria meia-noite em UTC — 21 h do dia anterior aqui — e cortaria um dia
 * inteiro da comparação.
 */
export function parseLocal(s: string): Date | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?)?/.exec(String(s).trim())
  if (!m) return null
  const [, y, mo, d, h = '0', mi = '0', se = '0', frac = '0'] = m
  const t = new Date(+y, +mo - 1, +d, +h, +mi, +se, Math.floor(Number(`0.${frac}`) * 1000))
  return Number.isNaN(t.getTime()) ? null : t
}

function inicioDoDia(d: Date): Date {
  const x = new Date(d)
  x.setHours(0, 0, 0, 0)
  return x
}

// O maior de dois limites de baixo. As datas estão todas no formato
// 'AAAA-MM-DD…', então a ordem do texto é a ordem do tempo.
function maior(a: string | null, b: string | null): string | null {
  if (a == null) return b
  if (b == null) return a
  return a >= b ? a : b
}

/** Por que um conjunto fica fora da conciliação — null se pode entrar. */
export function ineligibleReason(d: Pick<PlanDataset, 'kind' | 'connectorKind' | 'syncMode' | 'fields' | 'incrementalKey'>): string | null {
  if (d.kind === 'derived') return 'Conjunto calculado: não lê de fonte. A conferência é a dos conjuntos que ele usa.'
  if (d.syncMode === 'live') return 'Modo ao vivo: não há cópia no lake para conferir.'
  if (!d.connectorKind) return 'A conexão deste conjunto não existe mais.'
  if (!SQL_KINDS.has(d.connectorKind)) {
    return `Fonte ${d.connectorKind}: a conciliação compara por SQL e vale só para Postgres e MySQL/MariaDB.`
  }
  if (!d.fields.length) return 'Sem campos publicados.'
  if (d.syncMode === 'incremental' && d.incrementalKey) {
    const f = d.fields.find((x) => x.key === d.incrementalKey)
    if (f && f.type !== 'date' && f.type !== 'number') {
      return 'Chave incremental de texto: a ordem do texto muda entre a fonte e o lake, e não dá ' +
        'para delimitar as duas contagens no mesmo ponto.'
    }
  }
  return null
}

// O que somar. Só campo que NÃO muda depois de criado: somar um valor editável
// acusaria diferença em toda edição feita entre a carga e a conferência — e,
// num conjunto que só acrescenta, em toda edição da história. A identidade
// numérica serve de soma de controle: se uma linha some ou dobra, a soma muda.
function campoDeSoma(d: PlanDataset): PlanColumn | null {
  const num = (k: string | null | undefined) => {
    const f = k ? d.fields.find((x) => x.key === k) : undefined
    return f && f.type === 'number' ? { key: f.key, column: f.sourceColumn } : null
  }
  for (const k of d.dedupeKeys) { const c = num(k); if (c) return c }
  const id = d.fields.find((x) => x.type === 'number' && x.key.toLowerCase() === 'id')
  if (id) return { key: id.key, column: id.sourceColumn }
  return num(d.incrementalKey)
}

export function planReconcile(d: PlanDataset, r: PlanRules, now: Date = new Date()): Plan {
  const motivo = ineligibleReason(d)
  if (motivo) return { ok: false, reason: motivo }

  const band = bandOf(d.rowCount, r)
  const sumField = campoDeSoma(d)
  const notes: string[] = []
  if (!sumField) notes.push('Só contagem: o conjunto não tem identidade numérica para servir de soma de controle.')

  const key1 = d.syncMode === 'incremental' && d.incrementalKey
    ? d.fields.find((x) => x.key === d.incrementalKey) ?? null
    : null

  // Snapshot (ou incremental sem chave, que o ingest trata como snapshot): a
  // carga relê a tabela inteira, então a comparação é a tabela inteira. Sem
  // chave de data, não há como separar por dia.
  if (!key1) {
    notes.push('Snapshot: compara a tabela inteira, sem separar por dia — o conjunto não tem chave de data.')
    return {
      ok: true, band, method: 'total', keyField: null, sumField,
      lower: null, lowerFromLake: false, upper: null, lostCheck: null, identity: null, notes,
    }
  }

  // A identidade só pesa no incremental: é por ela que a compactação decide
  // que duas linhas são a MESMA. Se ela não é única na fonte, linhas
  // diferentes viram uma no lake (QLD-04). Campo que sumiu do catálogo não
  // entra — a conferência seria de uma coluna que não existe.
  const identityCols = d.dedupeKeys
    .map((k) => d.fields.find((x) => x.key === k))
    .filter((f): f is PlanField => !!f)
    .map((f) => ({ key: f.key, column: f.sourceColumn }))
  const identity = identityCols.length && identityCols.length === d.dedupeKeys.length ? identityCols : null

  const isDate = key1.type === 'date'
  const keyField = { key: key1.key, column: key1.sourceColumn, isDate }
  const key2 = d.incrementalKey2 ? d.fields.find((x) => x.key === d.incrementalKey2) ?? null : null
  // Sem as duas chaves, a linha não entra por passada nenhuma: o keyset só
  // avança sobre valores não nulos. Com uma chave só, basta ela estar vazia.
  const lostCheck = [keyField, ...(key2 ? [{ key: key2.key, column: key2.sourceColumn }] : [])]
    .map(({ key, column }) => ({ key, column }))

  // ── Limite de cima: o watermark da carga que acabou de rodar ──────────
  // Sem folga, o próprio texto do watermark: a fonte o compara do jeito que
  // a carga comparou, e o lake o converte do jeito que converteu a coluna.
  let upper = d.watermark
  const lag = Number(d.watermarkLagMinutes || 0)
  if (upper != null && isDate && lag > 0) {
    const t = parseLocal(upper)
    if (t) {
      upper = timestampLocal(new Date(t.getTime() - lag * 60_000))
      notes.push(`Os últimos ${lag} min ficam de fora: é a folga que a próxima carga ainda relê.`)
    }
  }

  if (!isDate) {
    // A próxima carga relê os últimos N valores: o que está nessa faixa ainda
    // pode chegar (commit tardio), então fica fora dos DOIS lados, como a folga
    // em minutos faz na chave de data.
    const lagV = Number(d.watermarkLagValues || 0)
    if (upper != null && lagV > 0 && d.dedupeKeys.length && /^-?\d+$/.test(String(upper).trim())) {
      const v = Number(String(upper).trim())
      if (Number.isSafeInteger(v)) {
        upper = String(v - lagV)
        notes.push(`Os últimos ${lagV.toLocaleString('pt-BR')} valores da chave ficam de fora: é a folga que a próxima carga ainda relê.`)
      }
    }
    notes.push('Chave incremental numérica: compara o total até o último valor carregado, sem separar por dia.')
    return {
      ok: true, band, method: 'total', keyField, sumField,
      lower: null, lowerFromLake: false, upper, lostCheck, identity, notes,
    }
  }

  // ── Limite de baixo ───────────────────────────────────────────────────
  let lower: string | null = MENOR_DATA
  let lowerFromLake = false
  if (d.syncSince) {
    lower = maior(lower, String(d.syncSince))
    notes.push(`A partir do piso de carga (${String(d.syncSince).slice(0, 10)}): o que é mais antigo não vem para o lake por regra.`)
  } else if (d.syncSinceDays != null) {
    if (d.lastFullReloadAt) {
      // O piso relativo é resolvido no começo da carga completa; a marca de
      // recarga é gravada no FIM dela. Usar a marca põe o limite alguns minutos
      // DEPOIS do piso real — e um limite mais apertado, aplicado igual nos
      // dois lados, nunca acusa diferença que não existe.
      const piso = new Date(d.lastFullReloadAt.getTime() - Number(d.syncSinceDays) * 86_400_000)
      lower = maior(lower, timestampLocal(piso))
    } else {
      lowerFromLake = true
    }
    notes.push(`Piso relativo de ${d.syncSinceDays} dia(s): compara a partir da primeira data que a carga trouxe.`)
  }
  if (band === 'large') {
    const janela = inicioDoDia(new Date(now.getTime() - r.largeWindowDays * 86_400_000))
    lower = maior(lower, timestampLocal(janela))
    notes.push(`Conjunto grande: confere os últimos ${r.largeWindowDays} dias, para não varrer o histórico inteiro na fonte.`)
  }

  return { ok: true, band, method: 'per-day', keyField, sumField, lower, lowerFromLake, upper, lostCheck, identity, notes }
}

// ── SQL ──────────────────────────────────────────────────────────────────
export type Dialect = 'postgres' | 'mysql'

export function quoteFor(dialect: Dialect): (s: string) => string {
  return dialect === 'mysql'
    ? (s: string) => '`' + String(s).replace(/`/g, '') + '`'
    : (s: string) => '"' + String(s).replace(/"/g, '') + '"'
}

type Bounds = { lower: string | null; upper: string | null }

// Os limites da comparação na FONTE, com os placeholders do dialeto. A mesma
// função monta o WHERE de todas as consultas da conferência: contagem e
// identidade olham exatamente a mesma população de linhas.
function sourceWhere(
  dialect: Dialect, plan: { keyField: PlanColumn | null } & Bounds, extra: string[] = [],
): { where: string; params: string[] } {
  const q = quoteFor(dialect)
  const params: string[] = []
  const ph = () => (dialect === 'mysql' ? '?' : `$${params.length}`)
  const where: string[] = []
  if (plan.keyField) {
    const k = q(plan.keyField.column)
    where.push(`${k} is not null`)
    if (plan.lower != null) { params.push(plan.lower); where.push(`${k} >= ${ph()}`) }
    if (plan.upper != null) { params.push(plan.upper); where.push(`${k} <= ${ph()}`) }
  }
  where.push(...extra)
  return { where: where.length ? ` where ${where.join(' and ')}` : '', params }
}

/** Consulta de contagem (e soma) na FONTE. Placeholders do dialeto. */
export function sourceCountSql(
  dialect: Dialect, from: string, plan: { method: 'per-day' | 'total'; keyField: PlanColumn | null; sumField: PlanColumn | null } & Bounds,
): { sql: string; params: string[] } {
  const q = quoteFor(dialect)
  const { where: w, params } = sourceWhere(dialect, plan)
  const s = plan.sumField ? `, sum(${q(plan.sumField.column)}) as s` : ''
  if (plan.method === 'per-day' && plan.keyField) {
    return { sql: `select cast(${q(plan.keyField.column)} as date) as d, count(*) as n${s} from ${from}${w} group by 1`, params }
  }
  return { sql: `select count(*) as n${s} from ${from}${w}`, params }
}

/**
 * Linhas a mais do que identidades distintas, na mesma janela da contagem.
 * Só identidades preenchidas: a vazia é outra verificação (pós-carga, no
 * lake). O "distinct" de várias colunas muda de sintaxe entre os dialetos:
 * o Postgres compara a linha (a, b); o MySQL aceita a lista direto.
 */
export function sourceDupIdentitySql(
  dialect: Dialect, from: string, plan: { keyField: PlanColumn | null } & Bounds, identity: PlanColumn[],
): { sql: string; params: string[] } {
  const q = quoteFor(dialect)
  const cols = identity.map((c) => q(c.column))
  const { where, params } = sourceWhere(dialect, plan, cols.map((c) => `${c} is not null`))
  const distinto = cols.length === 1 ? cols[0] : dialect === 'mysql' ? cols.join(', ') : `(${cols.join(', ')})`
  return { sql: `select count(*) - count(distinct ${distinto}) as dup from ${from}${where}`, params }
}

/**
 * Identidade VAZIA na fonte, na mesma janela da contagem: quantas linhas têm
 * alguma coluna da identidade vazia (n) e em quantas identidades distintas
 * elas caem (g). A compactação particiona pela identidade, e o "partition by"
 * trata vazio como valor igual a vazio — então essas n linhas viram g no lake,
 * e n - g somem a cada compactação. A recarga completa compacta igual: não
 * resolve. O "distinct" agrupa vazios do mesmo jeito nos dois dialetos, por
 * isso g é exato também com identidade de várias colunas.
 *
 * Separado de sourceDupIdentitySql, que conta só identidades preenchidas: as
 * duas causas pedem a mesma correção (identidade única e sempre preenchida),
 * mas a tela e o alerta precisam dizer qual das duas aconteceu.
 */
export function sourceEmptyIdentitySql(
  dialect: Dialect, from: string, plan: { keyField: PlanColumn | null } & Bounds, identity: PlanColumn[],
): { sql: string; params: string[] } {
  const q = quoteFor(dialect)
  const cols = identity.map((c) => q(c.column))
  const algumaVazia = `(${cols.map((c) => `${c} is null`).join(' or ')})`
  const { where, params } = sourceWhere(dialect, plan, [algumaVazia])
  // O Postgres reaproveita $1, $2 na subconsulta; o MySQL (?) precisa dos
  // parâmetros de novo, na mesma ordem.
  const todos = dialect === 'mysql' ? [...params, ...params] : params
  return {
    sql: `select count(*) as n, (select count(*) from (select distinct ${cols.join(', ')} from ${from}${where}) x) as g ` +
      `from ${from}${where}`,
    params: todos,
  }
}

/** Linhas que a identidade vazia faz sumir na compactação (n - g, nunca negativo). */
export function emptyIdentityLoss(n: number, g: number): number {
  return n > 0 ? Math.max(n - Math.max(g, 1), 0) : 0
}

/** Linhas que a carga nunca traz: todas as chaves incrementais vazias. */
export function sourceLostSql(dialect: Dialect, from: string, lost: PlanColumn[]): string {
  const q = quoteFor(dialect)
  return `select count(*) as n from ${from} where ${lost.map((c) => `${q(c.column)} is null`).join(' and ')}`
}

const sqlit = (s: string) => `'${String(s).replace(/'/g, "''")}'`
const ident = (s: string) => `"${String(s).replace(/"/g, '""')}"`

type LakeKey = (PlanColumn & { isDate: boolean }) | null

// Os limites da comparação no LAKE — o espelho de sourceWhere: contagem e
// diagnóstico olham a mesma população de linhas.
function lakeWhere(plan: { keyField: LakeKey } & Bounds, extra: string[] = []): string {
  const where: string[] = []
  if (plan.keyField) {
    const k = ident(plan.keyField.key)
    const lit = (v: string) => (plan.keyField!.isDate ? `cast(${sqlit(v)} as timestamp)` : `cast(${sqlit(v)} as double)`)
    where.push(`${k} is not null`)
    if (plan.lower != null) where.push(`${k} >= ${lit(plan.lower)}`)
    if (plan.upper != null) where.push(`${k} <= ${lit(plan.upper)}`)
  }
  where.push(...extra)
  return where.length ? ` where ${where.join(' and ')}` : ''
}

/** A mesma contagem no LAKE (DuckDB), pelos nomes expostos (key). */
export function lakeCountSql(
  glob: string, plan: { method: 'per-day' | 'total'; keyField: LakeKey; sumField: PlanColumn | null } & Bounds,
): string {
  const src = `read_parquet(${sqlit(glob)})`
  const s = plan.sumField ? `, sum(${ident(plan.sumField.key)}) as s` : ''
  const w = lakeWhere(plan)
  if (plan.method === 'per-day' && plan.keyField) {
    return `select cast(${ident(plan.keyField.key)} as date) as d, count(*) as n${s} from ${src}${w} group by 1`
  }
  return `select count(*) as n${s} from ${src}${w}`
}

/**
 * Linhas repetidas no LAKE pelas colunas dadas (identidade ou, sem ela, o
 * campo da soma — quase sempre o id), na mesma janela da contagem. Só lê as
 * colunas da chave: num Parquet (colunar) é uma fração de ler o conjunto.
 */
export function lakeDupSql(glob: string, plan: { keyField: LakeKey } & Bounds, keys: string[]): string {
  const src = `read_parquet(${sqlit(glob)})`
  const cols = keys.map(ident)
  const w = lakeWhere(plan, cols.map((c) => `${c} is not null`))
  return `select count(*) - (select count(*) from (select distinct ${cols.join(', ')} from ${src}${w})) as dup from ${src}${w}`
}

// ── Diagnóstico ──────────────────────────────────────────────────────────
// Divergiu — por quê, e o que conserta? Conferir de novo nunca conserta: sem
// dizer a causa, "Conciliar agora" devolvia o mesmo número e parecia não
// fazer nada. A causa sai do sinal da diferença e das repetidas no lake.
export interface DiagnosisInput {
  syncMode: string
  sourceRows: number
  lakeRows: number
  /** Repetidas no lake (null = não deu para medir: sem identidade nem soma). */
  lakeDup: number | null
  /** Por qual chave as repetidas foram contadas, para a frase. */
  dupBy: string | null
  hasIdentity: boolean
  keyField: string | null
  /** Linhas da fonte com as chaves de carga vazias: nunca entram (0 = nenhuma). */
  lostRows?: number
  /** Nomes das chaves de carga, para a frase das que nunca entram. */
  lostKeys?: string | null
  /** Identidade PREENCHIDA repetida na fonte: linhas a mais que identidades. */
  dupIdentity?: number
  /** Linhas que a identidade VAZIA faz sumir na compactação. */
  emptyIdentityLoss?: number
  /** Nome da identidade, para as frases de identidade. */
  identityBy?: string | null
  /** Fora as causas de cima, total, dias e soma de controle bateram. */
  otherwiseMatch?: boolean
  /** A varredura de exclusões (QLD-06) atende os requisitos deste conjunto. */
  sweepEligible?: boolean
  /** A varredura de exclusões já está ligada (delete_sweep_hours > 0). */
  sweepOn?: boolean
}

const n = (v: number) => v.toLocaleString('pt-BR')

/**
 * Causas de configuração da fonte — nem todas ficam resolvidas pela recarga
 * completa. A chave de carga vazia É trazida pela recarga completa (ela lê
 * essas linhas à parte, numa passada só sem cursor); a identidade vazia ou
 * repetida NÃO é, porque a compactação continua colapsando pela mesma
 * identidade mesmo depois de reler a fonte inteira. Antes desta função o
 * diagnóstico olhava só o sinal da diferença e mandava "recarregar" sem
 * diferenciar os dois casos — e com total, dias e soma iguais dizia que "os
 * dias ou a soma não batem", o que não era verdade. Devolve as frases e
 * quantas linhas a menos no lake elas explicam.
 */
function causasDeConfiguracao(d: DiagnosisInput): { frases: string[]; explicaFaltando: number } {
  const frases: string[] = []
  let explicaFaltando = 0
  const lost = d.lostRows ?? 0
  const dup = d.dupIdentity ?? 0
  const vazia = d.emptyIdentityLoss ?? 0
  if (lost > 0) {
    explicaFaltando += lost
    frases.push(`${n(lost)} linha(s) da fonte têm ${d.lostKeys ?? 'a chave de carga'} vazio(s) e nunca entram na carga ` +
      'incremental: a passada avança só sobre chave preenchida. A recarga completa também lê essas linhas à parte e ' +
      'as traz de volta ao lake. Para não depender da recarga, prefira uma chave sempre preenchida (por exemplo, o id ' +
      'como 1ª chave e a data de alteração como 2ª), em Padronizar atualização.')
  }
  if (vazia > 0) {
    explicaFaltando += vazia
    frases.push(`A identidade (${d.identityBy ?? 'da linha'}) está vazia em parte das linhas da fonte, e a compactação trata ` +
      `todas as vazias como a mesma linha: ${n(vazia)} linha(s) somem a cada compactação, também na recarga completa. ` +
      'Para resolver, a identidade tem de ser uma coluna sempre preenchida e única (normalmente o id).')
  }
  if (dup > 0) {
    explicaFaltando += dup
    frases.push(`A identidade (${d.identityBy ?? 'da linha'}) se repete na fonte: ${n(dup)} linha(s) a mais que identidades ` +
      'distintas, e a compactação guarda só uma de cada — também na recarga completa. Para resolver, a identidade tem de ' +
      'ser única (normalmente o id, ou a combinação de colunas que identifica a linha).')
  }
  return { frases, explicaFaltando }
}

export function diagnose(d: DiagnosisInput): string {
  const dif = d.lakeRows - d.sourceRows
  if (d.syncMode === 'incremental') {
    const { frases, explicaFaltando } = causasDeConfiguracao(d)
    if (frases.length) {
      if (d.otherwiseMatch) {
        frases.push('Fora isso, total, dias e soma de controle batem.')
      } else if (dif < 0 && -dif <= explicaFaltando) {
        frases.push(`Isso explica as ${n(-dif)} linha(s) a menos no lake.`)
      } else {
        // Sobrou diferença que as causas de cima não explicam: ela tem a sua
        // própria causa, e para essa parte o diagnóstico de sempre vale.
        const resto = diagnoseCarga({ ...d, lakeRows: dif < 0 ? d.lakeRows + explicaFaltando : d.lakeRows })
        frases.push(`Além disso: ${resto}`)
      }
      return frases.join(' ')
    }
  }
  return diagnoseCarga(d)
}

/** O diagnóstico pelo sinal da diferença — causas que a recarga conserta. */
function diagnoseCarga(d: DiagnosisInput): string {
  const dif = d.lakeRows - d.sourceRows
  if (d.syncMode !== 'incremental') {
    return 'Conjunto em snapshot: cada carga relê a fonte inteira, então diferença aqui costuma ser movimento ' +
      'na fonte entre o fim da carga e a conferência. Se continuar divergindo, confira de novo fora do horário de pico.'
  }
  const partes: string[] = []
  const dup = d.lakeDup ?? 0
  if (dup > 0) {
    partes.push(`O lake tem ${n(dup)} linha(s) repetida(s) (mesmo ${d.dupBy}).`)
    partes.push(d.hasIdentity
      ? 'A compactação deveria tê-las colapsado; a recarga completa regrava o conjunto sem elas.'
      : 'O conjunto não tem identidade da linha definida, então cada carga que relê a mesma linha a acrescenta ' +
        'de novo. A recarga completa limpa agora; para não voltar, defina a identidade em Padronizar atualização.')
    const resto = dif - dup
    if (resto > 0) partes.push(`Fora as repetidas, sobram ${n(resto)}: provavelmente apagadas na fonte.`)
    return partes.join(' ')
  }
  if (dif > 0) {
    return `O lake tem ${n(dif)} linha(s) que a fonte não tem mais: o mais provável é que tenham sido apagadas lá. ` +
      'A carga incremental traz linhas novas e alteradas, mas não fica sabendo de exclusão. ' +
      'A recarga completa relê a fonte e remove essas linhas.' +
      (d.lakeDup == null ? ' (Não deu para descartar linha repetida: o conjunto não tem identidade nem soma de controle.)' : '') +
      (d.sweepEligible && !d.sweepOn
        ? ` Em vez de depender da recarga: este conjunto já tem identidade de uma coluna (${d.identityBy ?? 'o id'}), ` +
          'então dá para ligar "Remover apagadas na fonte" na regra de atualização dele, e a próxima carga incremental ' +
          'já tira essas linhas sozinha.'
        : '')
  }
  if (dif < 0) {
    return `Faltam ${n(-dif)} linha(s) no lake. Costuma ser linha gravada na fonte com ` +
      `${d.keyField ?? 'a chave de carga'} anterior ao ponto da última carga — o incremental não volta para buscá-la. ` +
      'A recarga completa traz.'
  }
  return 'Mesmo total de linhas, mas os dias ou a soma de controle não batem: linha alterada na fonte que o lake ' +
    'guarda na versão antiga (mudou de dia, por exemplo). A recarga completa corrige.'
}

// ── Comparação ───────────────────────────────────────────────────────────
export interface Bucket { day: string; n: number; s: number | null }

/** Linha devolvida por um driver → balde. Data vira 'AAAA-MM-DD'; número, Number. */
export function toBucket(row: Record<string, unknown>): Bucket {
  const d = row.d == null ? '' : String(row.d instanceof Date ? timestampLocal(row.d) : row.d).slice(0, 10)
  const s = row.s == null ? null : Number(row.s)
  return { day: d, n: Number(row.n ?? 0), s: s != null && Number.isFinite(s) ? s : null }
}

// Soma igual? A fonte soma em inteiro/decimal exato; o lake, em DOUBLE.
//
// Inteiro até 2^53 o DOUBLE representa EXATO, e a comparação tem de ser exata:
// a soma das identidades é uma soma de controle, e uma linha trocada (id 100
// no lugar do 101) muda a soma em 1. Uma tolerância relativa "pequena" como
// 1e-9 engoliria essa diferença numa soma de 10^11 — foi o que o smoke pegou.
// Só acima de 2^53 o DOUBLE arredonda, e aí a tolerância absorve o
// arredondamento (relativo 1e-12, muito abaixo do peso de uma linha).
export function sameSum(a: number | null, b: number | null): boolean {
  if (a == null && b == null) return true
  if (a == null || b == null) return (a ?? 0) === 0 && (b ?? 0) === 0
  if (Number.isSafeInteger(a) && Number.isSafeInteger(b)) return a === b
  return Math.abs(a - b) <= Math.max(1e-12 * Math.max(Math.abs(a), Math.abs(b)), 1e-6)
}

export interface Comparison {
  sourceRows: number
  lakeRows: number
  sourceSum: number | null
  lakeSum: number | null
  daysCompared: number
  diverged: ReconcileDay[]
}

export function compareBuckets(source: Bucket[], lake: Bucket[], withSum: boolean): Comparison {
  const map = new Map<string, { s?: Bucket; l?: Bucket }>()
  for (const b of source) map.set(b.day, { ...(map.get(b.day) ?? {}), s: b })
  for (const b of lake) map.set(b.day, { ...(map.get(b.day) ?? {}), l: b })
  const diverged: ReconcileDay[] = []
  for (const [day, { s, l }] of map) {
    const sn = s?.n ?? 0
    const ln = l?.n ?? 0
    const ss = withSum ? s?.s ?? null : null
    const ls = withSum ? l?.s ?? null : null
    if (sn !== ln || (withSum && !sameSum(ss, ls))) {
      diverged.push({ day, sourceRows: sn, lakeRows: ln, sourceSum: ss, lakeSum: ls })
    }
  }
  diverged.sort((a, b) => (a.day < b.day ? 1 : -1))
  const soma = (bs: Bucket[]) => (withSum ? bs.reduce((t, b) => t + (b.s ?? 0), 0) : null)
  return {
    sourceRows: source.reduce((t, b) => t + b.n, 0),
    lakeRows: lake.reduce((t, b) => t + b.n, 0),
    sourceSum: soma(source),
    lakeSum: soma(lake),
    daysCompared: map.size,
    diverged,
  }
}

/**
 * Bateu? Mesma contagem, mesma soma, nenhum dia diferente, nenhuma linha
 * perdida — e a identidade única na fonte: se não for, linhas diferentes
 * viram uma só no lake, mesmo quando a contagem ainda fecha por acaso.
 */
export function isMatch(c: Comparison, lostRows: number, dupIdentity = 0): boolean {
  return c.sourceRows === c.lakeRows && sameSum(c.sourceSum, c.lakeSum) && c.diverged.length === 0
    && lostRows === 0 && dupIdentity === 0
}
