// Smoke da carga completa pela identidade e do tempo limite por fonte. Roda sem
// banco: as decisões são funções puras.
//
// Por que existe (23/12/2026): erp.financial_receivable_titles (18 GB) não tem
// índice em created/modified e o dono do banco não permite criar. A carga
// completa passou a ler pela identidade (id), e os marcadores de modified e
// created saem das linhas lidas. Errar o marcador para cima PERDE as linhas
// editadas durante a carga (que dura horas) sem erro nenhum; errar para baixo
// só relê um pouco. Por isso o teto na hora de início.
//
// Uso: npm run identity-load:smoke --workspace apps/api
import { literalDoPiso, maiorQue, marcadorDaCargaPorIdentidade } from '../modules/sync/ingest.js'
import { statementTimeoutMs } from '../connectors/pools.js'
import { config } from '../core/config.js'
import type { ConnectorDef } from '../connectors/registry.js'

let failures = 0
function check(name: string, ok: boolean, detail = ''): void {
  console.log(`${ok ? '  ok  ' : ' FALHA'} ${name}${detail ? ` — ${detail}` : ''}`)
  if (!ok) failures++
}

console.log('\n── comparação de valores da chave ──')
check('número: 10 > 9 (não como texto)', maiorQue('10', '9', false))
check('número: 9 não > 10', !maiorQue('9', '10', false))
check('data: texto ordena certo', maiorQue('2026-12-23 10:00:00', '2026-12-23 09:59:59', true))
check('data: ano vence mês', maiorQue('2027-01-01 00:00:00', '2026-12-31 23:59:59', true))

console.log('\n── marcador de data: menor entre maior visto e início ──')
const inicio = '2026-12-23 01:00:00'
check('maior visto antes do início → maior visto',
  marcadorDaCargaPorIdentidade('2026-12-22 18:00:00', inicio, true) === '2026-12-22 18:00:00')
check('linha editada durante a carga → teto no início',
  marcadorDaCargaPorIdentidade('2026-12-23 04:30:00', inicio, true) === inicio)
check('nenhum valor visto → início (não deixa vazio, senão vira outra carga completa)',
  marcadorDaCargaPorIdentidade(null, inicio, true) === inicio)
check('sem hora da fonte → maior visto',
  marcadorDaCargaPorIdentidade('2026-12-22 18:00:00', null, true) === '2026-12-22 18:00:00')
check('nada de nada → null', marcadorDaCargaPorIdentidade(null, null, true) === null)

console.log('\n── marcador numérico: maior visto, sem teto de hora ──')
check('numérico ignora a hora', marcadorDaCargaPorIdentidade('987654', inicio, false) === '987654')

console.log('\n── piso como literal (vai cru no WHERE da fonte) ──')
check('data simples', literalDoPiso('2023-01-01') === "'2023-01-01'")
check('data e hora', literalDoPiso('2026-12-22 10:30:00') === "'2026-12-22 10:30:00'")
check('número', literalDoPiso('123456') === '123456')
check('aspas recusadas', literalDoPiso("2023-01-01' or 1=1 --") === null)
check('texto livre recusado', literalDoPiso('ontem') === null)

console.log('\n── tempo limite por fonte ──')
const erp: ConnectorDef = { id: 'erp-smoke', name: 'ERP', kind: 'postgres', envPrefix: 'DB_SMOKE_ERP' }
// Nome montado em tempo de execução: escrito por extenso, o env:smoke o leria
// como variável de produção sem mapeamento no compose.
const VAR = `${erp.envPrefix}_STATEMENT_TIMEOUT_MS`
delete process.env[VAR]
check('sem variável própria → global', statementTimeoutMs(erp) === config.sources.statementTimeoutMs)
process.env[VAR] = '900000'
check('variável própria vence o global', statementTimeoutMs(erp) === 900_000)
process.env[VAR] = 'abc'
check('valor inválido → global', statementTimeoutMs(erp) === config.sources.statementTimeoutMs)
process.env[VAR] = '0'
check('zero → global (zero no PG seria SEM teto)', statementTimeoutMs(erp) === config.sources.statementTimeoutMs)
delete process.env[VAR]
const gerenciada: ConnectorDef = { id: 'g', name: 'G', kind: 'postgres' }
check('conexão sem prefixo → global', statementTimeoutMs(gerenciada) === config.sources.statementTimeoutMs)

console.log(failures ? `\n${failures} falha(s)` : '\ntudo ok')
process.exit(failures ? 1 : 0)
