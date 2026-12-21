// ─────────────────────────────────────────────────────────────────────────
// Filtros do notebook pelo caminho COMPLETO da célula, sem banco:
// aplicaParametros → compileNotebookSql (tradução do Postgres + validação
// pela árvore) → conferePlaceholders → DuckDB.
//
// Existe porque o primeiro push dos filtros (21/12/2026) passou no teste do
// motor e caiu no CI: o pgCompat reescreve `cast(x as varchar)` num CASE que
// repete o x três vezes, e cada `?` virava três. Só o caminho inteiro mostra.
//
//   npm run notebook-params:smoke --workspace apps/api
// ─────────────────────────────────────────────────────────────────────────
import { duckQuery } from '../modules/query/duck.js'
import { compileNotebookSql } from '../modules/transform/derive.js'
import { aplicaParametros, conferePlaceholders } from '../modules/notebooks/params.js'
const base = `with t as (select * from (values (1,'TOP 500',date '2025-01-10',99.9), (2,'PME 400',date '2025-03-01',281.0), (3,'TOP 1G',date '2024-12-01',129.9), (4,'TOP 500',date '2025-06-15',99.9)) v(id, plano, instalado, valor))`
const casos: [string, Record<string, any>, string][] = [
  ['select id from t where (:plano is null or plano = :plano) order by id', { plano: { type: 'text', value: 'TOP 500' } }, '1,4'],
  ['select id from t where (:plano is null or plano = :plano) order by id', { plano: { type: 'text', value: '' } }, '1,2,3,4'],
  ['select id from t where plano in (:planos) order by id', { planos: { type: 'text', multiple: true, value: ['PME 400', 'TOP 1G'] } }, '2,3'],
  ['select id from t where instalado between :de and :ate and valor >= :min order by id', { de: { type: 'date', value: '2025-01-01' }, ate: { type: 'date', value: '2025-12-31' }, min: { type: 'number', value: '100,5' } }, '2'],
  ["select id from t where plano = :plano", { plano: { type: 'text', value: "x' or 1=1 --" } }, ''],
  ["select id::int as id, 'a :plano' as s from t -- :nada\n where id = 1", {}, '1'],
  ['select distinct plano as id from t where (:p is null or plano <> :p) order by 1', { p: { type: 'text', value: 'TOP 1G' } }, 'PME 400,TOP 500'],
]
let falhas = 0
for (const [sql, b, esperado] of casos) {
  const { sql: s, values } = aplicaParametros(`${base} ${sql}`, b)
  const c = await compileNotebookSql(s, [], { admin: true })
  conferePlaceholders(c.sql, values)
  const r = await duckQuery(`select * from (${c.sql}) as __nb limit 10`, values, { adhoc: true })
  const got = r.rows.map((x) => x.id).join(',')
  const ok = got === esperado
  if (!ok) falhas++
  console.log(ok ? 'ok   ' : 'FALHA', JSON.stringify(values), '→', got, ok ? '' : `(esperado ${esperado})`)
}
console.log(falhas ? `${falhas} falha(s)` : 'todos ok')
process.exit(falhas ? 1 : 0)
