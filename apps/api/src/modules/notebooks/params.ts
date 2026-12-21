// ─────────────────────────────────────────────────────────────────────────
// Filtros do notebook: `:nome` no SQL, valor escolhido na barra do topo.
//
// O valor NUNCA entra no texto do SQL. Cada `:nome` vira `cast(? as tipo)` e o
// valor vai separado para o DuckDB, na lista de parâmetros. Assim um texto
// como `x' or 1=1 --` é só um texto, e o SQL que a validação pela árvore
// confere é o mesmo que roda.
//
// O `cast` explícito é necessário: o DuckDB não converte VARCHAR sozinho
// numa comparação com data ou número, e o navegador manda tudo como texto.
//
// Texto é `cast(? as string)`, NÃO `as varchar`: o tradutor do Postgres
// (pgCompat) reescreve `cast(x as varchar)` num CASE que repete o x três
// vezes, e cada `?` virava três — a contagem de valores deixava de bater
// (CI de 21/12). `string` é sinônimo de varchar no DuckDB e passa intacto.
// conferePlaceholders() segura a próxima reescrita do mesmo tipo.
//
// Valor vazio vira NULL do tipo certo. É o que permite o "todos":
//   where (:plano is null or plano = :plano)
// ─────────────────────────────────────────────────────────────────────────
import {
  notebookParamMarks, NOTEBOOK_PARAM_NAME, NOTEBOOK_MAX_PARAMS,
  type NotebookParam, type NotebookParamBinding, type NotebookParamType,
} from '@datahub/shared'

const TIPOS: Record<NotebookParamType, string> = { text: 'string', number: 'double', date: 'date' }
const MAX_TEXTO = 500
const MAX_ESCOLHAS = 500

function valorDoTipo(name: string, type: NotebookParamType, bruto: unknown): string | number | null {
  if (bruto === null || bruto === undefined) return null
  const s = String(bruto).trim()
  if (!s) return null
  if (type === 'number') {
    const t = s.replace(/\s/g, '').replace(',', '.')
    if (!/^-?\d+(\.\d+)?$/.test(t)) throw new Error(`O filtro :${name} espera um número; veio "${s.slice(0, 40)}".`)
    return Number(t)
  }
  if (type === 'date') {
    const ok = /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(`${s}T00:00:00Z`))
    if (!ok) throw new Error(`O filtro :${name} espera uma data AAAA-MM-DD; veio "${s.slice(0, 40)}".`)
    return s
  }
  if (s.length > MAX_TEXTO) throw new Error(`O filtro :${name} passou de ${MAX_TEXTO} caracteres.`)
  return s
}

/**
 * Troca cada `:nome` por `cast(? as tipo)` e devolve os valores na ordem dos
 * `?`. Filtro citado no SQL e não definido no notebook é erro com o nome dele:
 * sem isto o DuckDB responderia "erro de sintaxe perto de :".
 */
export function aplicaParametros(
  sql: string, binds: Record<string, NotebookParamBinding> | undefined,
): { sql: string; values: unknown[] } {
  const marcas = notebookParamMarks(sql)
  if (!marcas.length) return { sql, values: [] }

  const values: unknown[] = []
  let out = ''
  let pos = 0
  for (const m of marcas) {
    const b = binds?.[m.name]
    if (!b) {
      throw new Error(
        `O filtro :${m.name} não existe neste notebook. Crie um filtro com esse nome em "Filtros" ou tire o :${m.name} do SQL.`,
      )
    }
    const tipo = TIPOS[b.type]
    if (!tipo) throw new Error(`Tipo de filtro inválido em :${m.name}.`)
    const brutos = Array.isArray(b.value) ? b.value : [b.value]
    const lista = (b.multiple ? brutos : brutos.slice(0, 1))
      .slice(0, MAX_ESCOLHAS)
      .map((v) => valorDoTipo(m.name, b.type, v))
      .filter((v): v is string | number => v !== null)

    let trecho: string
    if (!lista.length) trecho = `cast(null as ${tipo})`
    else {
      trecho = lista.map(() => `cast(? as ${tipo})`).join(', ')
      values.push(...lista)
    }
    out += sql.slice(pos, m.start) + trecho
    pos = m.end
  }
  out += sql.slice(pos)
  return { sql: out, values }
}

/**
 * Quantos `?` o SQL FINAL tem fora de texto e comentário. Tem que ser igual ao
 * número de valores: se alguma etapa entre aplicaParametros e o motor
 * duplicar ou engolir um `?`, o erro sai aqui, dizendo o que houve, e não como
 * "Values were not provided" do DuckDB.
 */
export function conferePlaceholders(sqlFinal: string, values: unknown[]): void {
  let n = 0
  const t = sqlFinal.length
  for (let i = 0; i < t; i++) {
    const ch = sqlFinal[i]
    if (ch === "'") {
      i++
      while (i < t) {
        if (sqlFinal[i] === "'") { if (sqlFinal[i + 1] === "'") { i += 2; continue } break }
        i++
      }
      continue
    }
    if (ch === '"') { i++; while (i < t && sqlFinal[i] !== '"') i++; continue }
    if (ch === '-' && sqlFinal[i + 1] === '-') { while (i < t && sqlFinal[i] !== '\n') i++; continue }
    if (ch === '/' && sqlFinal[i + 1] === '*') { const e = sqlFinal.indexOf('*/', i + 2); i = e < 0 ? t : e + 1; continue }
    if (ch === '?') n++
  }
  if (n !== values.length) {
    throw new Error(
      `Os filtros não puderam ser aplicados: o SQL ficou com ${n} lugar(es) para ${values.length} valor(es). ` +
      'Avise o time de dados (a tradução do SQL mexeu nos filtros).',
    )
  }
}

/** Lê os valores que chegaram no corpo da execução (`params`), sem confiar no formato. */
export function bindsDoCorpo(raw: unknown): Record<string, NotebookParamBinding> {
  const out: Record<string, NotebookParamBinding> = {}
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const name = k.toLowerCase()
    if (!NOTEBOOK_PARAM_NAME.test(name) || !v || typeof v !== 'object') continue
    const b = v as Record<string, unknown>
    const type = b.type === 'number' || b.type === 'date' ? b.type : 'text'
    const value = Array.isArray(b.value) ? b.value.map((x) => (x === null ? '' : String(x)))
      : b.value === null || b.value === undefined ? null : String(b.value)
    out[name] = { type, multiple: b.multiple === true, value }
  }
  return out
}

/** Os valores iniciais de cada filtro — o que a IA usa para conferir as células. */
export function bindsPadrao(params: NotebookParam[]): Record<string, NotebookParamBinding> {
  return Object.fromEntries(params.map((p) => [p.name, {
    type: p.type,
    multiple: !!p.multiple,
    value: p.default === undefined ? null : p.default,
  }]))
}

/**
 * Confere e normaliza a definição dos filtros que vai para o banco. Devolve a
 * lista limpa; erro de formato vira mensagem para quem editou.
 */
export function validaDefinicoes(raw: unknown): NotebookParam[] {
  if (raw === undefined || raw === null) return []
  if (!Array.isArray(raw)) throw new Error('Os filtros do notebook devem ser uma lista.')
  if (raw.length > NOTEBOOK_MAX_PARAMS) throw new Error(`No máximo ${NOTEBOOK_MAX_PARAMS} filtros por notebook.`)
  const vistos = new Set<string>()
  return raw.map((r, i) => {
    const p = (r ?? {}) as Record<string, unknown>
    const name = String(p.name ?? '').trim().replace(/^:/, '').toLowerCase()
    if (!NOTEBOOK_PARAM_NAME.test(name)) {
      throw new Error(`Filtro ${i + 1}: o nome "${name}" deve ter só letras sem acento, números e "_", começando por letra.`)
    }
    if (vistos.has(name)) throw new Error(`Há dois filtros chamados :${name}.`)
    vistos.add(name)
    const type: NotebookParamType = p.type === 'number' || p.type === 'date' ? p.type : 'text'
    const options = Array.isArray(p.options)
      ? [...new Set(p.options.map((o) => String(o ?? '').trim()).filter(Boolean))].slice(0, MAX_ESCOLHAS)
      : []
    const optionsSql = typeof p.optionsSql === 'string' ? p.optionsSql.trim().slice(0, 4000) : ''
    const temLista = options.length > 0 || !!optionsSql
    const multiple = temLista && p.multiple === true
    const label = typeof p.label === 'string' ? p.label.trim().slice(0, 80) : ''
    let def: string | string[] | undefined
    if (Array.isArray(p.default)) {
      const l = p.default.map((d) => String(d ?? '').trim()).filter(Boolean).slice(0, MAX_ESCOLHAS)
      def = multiple ? l : l[0]
    } else if (p.default !== undefined && p.default !== null && String(p.default).trim()) {
      def = multiple ? [String(p.default).trim()] : String(p.default).trim()
    }
    // O padrão tem que valer no tipo: um padrão inválido quebraria o notebook
    // para todo mundo que o abrisse.
    for (const d of Array.isArray(def) ? def : def === undefined ? [] : [def]) valorDoTipo(name, type, d)
    return {
      name, type,
      ...(label ? { label } : {}),
      ...(options.length ? { options } : {}),
      ...(optionsSql ? { optionsSql } : {}),
      ...(multiple ? { multiple } : {}),
      ...(def !== undefined && (!Array.isArray(def) || def.length) ? { default: def } : {}),
    }
  })
}
