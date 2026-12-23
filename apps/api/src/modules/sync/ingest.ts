// ─────────────────────────────────────────────────────────────────────────
// Ingestão generalista fonte → lake (Parquet). Regras de carga (docs §9.1):
//   • UMA sincronização por vez em todo o hub (fila sequencial global);
//   • lotes de SYNC_BATCH_SIZE com pausa de SYNC_BATCH_PAUSE_MS entre eles;
//   • incremental por watermark (keyset — nunca OFFSET em modo incremental);
//   • SELECT simples de colunas, sem regra de negócio (guard read-only).
// O lote vai para JSONL temporário; no fim, o DuckDB converte para Parquet.
// ─────────────────────────────────────────────────────────────────────────
import { createWriteStream, unlinkSync, existsSync, renameSync, statSync, openSync, readSync, closeSync } from 'node:fs'
import { createGzip } from 'node:zlib'
import { join } from 'node:path'
import { config } from '../../core/config.js'
import { db } from '../../db/pool.js'
import { getConnector } from '../../connectors/registry.js'
import { querySource } from '../../connectors/pools.js'
import { fetchHttpPages, type HttpEndpoint, type HttpPagination, type PageMetric } from '../../connectors/httpSource.js'
import {
  datasetDir, parquetGlob, clearParquet, dirBytes, uploadToGcs, listParquet, stagingDir,
  partEmEscrita, concluiParte, descartaParte,
} from '../../core/lake.js'
import { duckQuery } from '../query/duck.js'
import { materializeDerived, referencedSlugs } from '../transform/derive.js'
import { recencyExpression, type RecencyKey } from './recency.js'
import { publicarDataset } from '../databricks/publish.js'
import { notifyDataset } from '../alerts/notify.js'
import { errorText, onSourceFailure, onSourceSuccess } from './sourceOutage.js'
import { sweepDue, sweepDeleted, sweepIneligible } from './deleteSweep.js'

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

// O disjuntor olha UMA passada, não o total da execução.
//
// Numa carga completa com duas chaves o motor lê a tabela DUAS vezes (uma por
// `created`, outra por `modified`) e as duas somam. Uma tabela de 15,9 milhões
// fecha ~31,7 milhões de leituras legítimas, e estourava um teto de 30 milhões
// dimensionado para "a maior tabela + folga". Por passada, uma carga em fuga
// (ilimitada) continua sendo pega e uma carga legítima passa.
export function excedeTeto(lidasNaPassada: number, maxRows: number): boolean {
  return maxRows > 0 && lidasNaPassada > maxRows
}

// Folga em chave NUMÉRICA: rebobina o corte N valores (watermark_lag_values).
//
// É o par da folga em minutos para chave de data. No Postgres o id sai da
// sequence quando a transação começa, e a linha só aparece no commit: uma carga
// que roda nesse intervalo lê ids maiores, avança o watermark, e a linha de id
// menor — que aparece depois — nunca mais é lida (assignment_incidents, 12/2026).
//
// Só rebobina com identidade da linha: a releitura traz de novo linhas que já
// estão no lake, e é a compactação por identidade que as junta. Watermark que
// não é número inteiro seguro passa intacto — rebobinar um texto, ou um número
// que o double arredonda, apontaria o corte para lugar nenhum.
export function laggedNumeric(mark: string, lagValues: number, temIdentidade: boolean): string {
  if (!lagValues || lagValues < 0 || !temIdentidade) return mark
  const s = String(mark).trim()
  if (!/^-?\d+$/.test(s)) return mark
  const v = Number(s)
  if (!Number.isSafeInteger(v)) return mark
  return String(v - lagValues)
}

// Data no formato que as FONTES entendem: 'AAAA-MM-DD HH:MM:SS.mmm' em hora
// LOCAL, sem sufixo de fuso.
//
// `toISOString()` não serve para isto, e o motivo é traiçoeiro: ele devolve UTC
// com `Z`, e tanto o Postgres quanto o MySQL IGNORAM o `Z` ao comparar com uma
// coluna `timestamp`/`datetime` — leem o horário como se já fosse local. Num
// fuso -03 isso joga o corte 3 horas no FUTURO, e todas as linhas criadas nesse
// intervalo deixam de ser lidas, sem erro nenhum.
export function timestampLocal(d: Date): string {
  const p = (n: number, casas = 2) => String(n).padStart(casas, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ` +
    `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${p(d.getMilliseconds(), 3)}`
}

// Watermark gravado ANTES da correção de fuso: veio de `toISOString()` e está
// em UTC ('...T18:10:35.684Z'), portanto 3 horas à frente do que a coluna
// contém. Enquanto ficar assim, o conjunto não lê mais nada até o relógio real
// alcançá-lo. Reescreve para hora local na leitura; a gravação do fim da
// execução já sai no formato novo, então cada conjunto se acerta numa execução.
const ISO_COM_FUSO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:?\d{2})$/
export function normalizaWatermark(mark: string | null): string | null {
  if (mark == null || !ISO_COM_FUSO.test(mark)) return mark
  const t = new Date(mark)
  return Number.isNaN(t.getTime()) ? mark : timestampLocal(t)
}

// ── Carga completa pela identidade (ver runSync) ─────────────────────────
/** a > b, como número (chave numérica) ou como texto de data AAAA-MM-DD hh:mm:ss. */
export function maiorQue(a: string, b: string, ehData: boolean): boolean {
  if (!ehData) {
    const x = Number(a)
    const y = Number(b)
    if (Number.isFinite(x) && Number.isFinite(y)) return x > y
  }
  return a > b
}

/**
 * Marcador de uma chave depois de ler a tabela inteira pela identidade.
 * Data: o MENOR entre o maior valor visto e a hora da fonte no início da
 * leitura — linha editada durante a leitura (que leva horas) volta na
 * incremental seguinte, em vez de ficar atrás do corte. Sem nenhum valor
 * visto, a hora do início: marcador vazio faria a próxima execução ser outra
 * carga completa. Número: o maior visto (hora não se compara com número).
 */
export function marcadorDaCargaPorIdentidade(
  maiorVisto: string | null, inicioNaFonte: string | null, ehData: boolean,
): string | null {
  if (!ehData) return maiorVisto
  if (maiorVisto == null) return inicioNaFonte
  if (inicioNaFonte == null) return maiorVisto
  return maiorVisto < inicioNaFonte ? maiorVisto : inicioNaFonte
}

/**
 * Piso ("publicar a partir de") como literal SQL para a fonte, ou null quando
 * não tem forma segura — aí a carga segue o caminho antigo. Só data
 * (AAAA-MM-DD[ hh:mm[:ss]]) ou número: nada que possa fechar aspas.
 */
export function literalDoPiso(floor: string): string | null {
  const t = floor.trim()
  if (/^\d{4}-\d{2}-\d{2}([ T]\d{2}:\d{2}(:\d{2}(\.\d{1,6})?)?)?$/.test(t)) return `'${t}'`
  if (/^-?\d+(\.\d+)?$/.test(t)) return t
  return null
}

/** Hora da FONTE (relógio e fuso da sessão de lá), no formato dos marcadores. */
async function horaDaFonte(connectionId: string, kind: string): Promise<string | null> {
  try {
    const sql = kind === 'mysql'
      ? `select date_format(now(), '%Y-%m-%d %H:%i:%s') as t`
      : `select to_char(localtimestamp, 'YYYY-MM-DD HH24:MI:SS') as t`
    const { rows } = await querySource(connectionId, sql)
    return rows[0]?.t != null ? String(rows[0].t) : null
  } catch (e) {
    console.warn(`[sync] hora da fonte ${connectionId} indisponível: ${(e as Error).message}`)
    return null
  }
}

// Progresso ao vivo: grava o parcial em sync_runs.rows a cada lote. O painel de
// sync já lê essa coluna a cada 2s, então o contador sobe na tela em vez de
// ficar em 0 até o fim. Não-fatal: um erro aqui não derruba a sincronização.
async function reportProgress(runId: string, rows: number): Promise<void> {
  try {
    await db.query(`update sync_runs set rows = $2 where id = $1`, [runId, rows])
  } catch { /* progresso é best-effort */ }
}

// Grava as métricas de chamada da API (Fase 2 — observabilidade). Best-effort:
// falha aqui não afeta a sincronização. endpoint = caminho estável (p/ agrupar).
async function flushApiMetrics(slug: string, connectionId: string, endpoint: string, metrics: PageMetric[]): Promise<void> {
  if (!metrics.length) return
  try {
    for (const m of metrics) {
      await db.query(
        `insert into api_call_metrics (dataset_slug, connection_id, endpoint, status, ok, duration_ms, rows, bytes, error)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [slug, connectionId, endpoint, m.status, m.status >= 200 && m.status < 400, m.ms, m.rows, m.bytes,
         m.status >= 400 ? `HTTP ${m.status}` : null],
      )
    }
  } catch (e) {
    console.warn(`[api-metrics] falha ao gravar métricas de ${slug}: ${(e as Error).message}`)
  }
}

// Cancelamento COOPERATIVO: a carga em andamento verifica este sinal entre os
// lotes e para de forma limpa (descarta o temporário, mantém os dados antigos).
// Só uma carga roda por vez (fila sequencial), então basta rastrear a atual.
const cancelRequested = new Set<string>()
let runningDatasetId: string | null = null
class SyncCancelled extends Error {
  constructor() { super('Sincronização cancelada pelo usuário.'); this.name = 'SyncCancelled' }
}
// Pede para parar. Retorna true se havia uma carga em andamento para o dataset.
export function requestCancel(datasetId: string): boolean {
  if (runningDatasetId !== datasetId) return false
  cancelRequested.add(datasetId)
  return true
}

// JSON.stringify seguro para valores vindos dos drivers (BigInt, Date).
function jsonLine(row: Record<string, unknown>): string {
  return JSON.stringify(row, (_k, v) => {
    if (typeof v === 'bigint') return v <= Number.MAX_SAFE_INTEGER ? Number(v) : v.toString()
    return v
  })
}

// Fecha execuções que ficaram penduradas em 'running'.
//
// Um run só sai de 'running' quando o código chega ao fim — sucesso ou erro. Se
// o PROCESSO morre no meio (deploy, restart do container, falta de memória),
// ninguém atualiza a linha e ela fica 'running' para sempre. O estrago é maior
// do que uma linha feia no histórico:
//
//   • a tela do conjunto passa a mostrar "Sincronizando…" eternamente, e o
//     botão de sincronizar fica desabilitado — o conjunto parece travado;
//   • a fila de sincronização conta essas linhas como "rodando agora", o que
//     contradiz a regra de UMA por vez e mostra tempos absurdos (um run de
//     agosto aparece com "1384h" de duração).
//
// No BOOT não há execução em andamento por definição: o processo acabou de
// subir e a fila está vazia. Então toda linha em 'running' neste instante é
// órfã, e pode ser fechada com segurança. Mesmo espírito do cleanStaging().
export async function closeOrphanRuns(): Promise<number> {
  const r = await db.query(
    `update sync_runs set status = 'error', finished_at = now(),
            error = coalesce(error, 'Interrompida: o servidor reiniciou durante a execução ' ||
                                    '(deploy, restart do container ou falta de memória). ' ||
                                    'Os dados anteriores do conjunto continuam intactos.')
      where status = 'running'`,
  )
  return r.rowCount ?? 0
}

// Quantas falhas seguidas até o agendador parar de tentar sozinho.
//
// Três, e não uma: erro transitório (rede oscilando, fonte reiniciando, tempo
// esgotado num pico) se resolve na tentativa seguinte, e pausar no primeiro
// tropeço criaria trabalho manual onde não havia problema. Três seguidas já não
// é azar — é um erro que vai se repetir igual, e insistir só custa leitura na
// produção.
const FALHAS_ATE_PAUSAR = 3

async function registraFalha(
  datasetId: string, slug: string, erro: string, connectionId: string | null,
): Promise<void> {
  try {
    // Fonte inalcançável (conexão recusada, host fora, banco reiniciando) não
    // conta para a pausa: entra em espera por conexão — ver sourceOutage.ts e o
    // incidente de 17/11.
    if (await onSourceFailure({ id: datasetId, slug, connectionId }, erro)) return
    const r = (await db.query(
      `update datasets set sync_failures = sync_failures + 1, updated_at = now()
        where id = $1 returning sync_failures`,
      [datasetId],
    )).rows[0]
    const falhas = Number(r?.sync_failures ?? 0)
    if (falhas < FALHAS_ATE_PAUSAR) return

    const motivo =
      `Pausado automaticamente após ${falhas} falhas seguidas. Último erro: ${erro.slice(0, 300)} — ` +
      'insistir num erro que se repete só custa leitura na fonte de produção. Resolva a causa e use ' +
      '"Sincronizar agora" para retomar (qualquer ação manual reativa o agendamento).'
    const pausou = (await db.query(
      `update datasets set sync_paused_reason = $2 where id = $1 and sync_paused_reason is null`,
      [datasetId, motivo],
    )).rowCount
    console.warn(`[sync] ${slug}: PAUSADO após ${falhas} falhas seguidas.`)
    // Só na PASSAGEM para pausado: daí em diante o agendador nem tenta, e quem
    // descobria a pausa era quem estranhava o número horas depois (MON-03).
    if (pausou) {
      void notifyDataset(datasetId, {
        key: `sync:paused:${datasetId}`,
        kind: 'sync-paused',
        title: `Carga pausada: ${slug}`,
        lines: [
          `Pausada depois de ${falhas} falhas seguidas; o agendador não tenta mais sozinho.`,
          `Último erro: ${erro.slice(0, 300)}`,
          'Resolva a causa e use "Sincronizar agora" no conjunto para retomar.',
        ],
      })
    }
  } catch (e) {
    // Best-effort: não pode transformar uma falha de carga em duas.
    console.warn(`[sync] falha ao registrar erro de ${slug}: ${(e as Error).message}`)
  }
}

// Retoma um conjunto pausado. Chamado por toda ação HUMANA explícita — quem foi
// lá e mandou rodar acredita que o motivo mudou, e a máquina não deve discordar.
export async function resumeDataset(datasetId: string): Promise<void> {
  await db.query(
    `update datasets set sync_failures = 0, sync_paused_reason = null, updated_at = now()
      where id = $1 and sync_paused_reason is not null`,
    [datasetId],
  )
}

// Fila sequencial global — dois datasets jamais sincronizam ao mesmo tempo,
// nem em fontes diferentes (prioridade absoluta: não pesar na produção).
let queue: Promise<unknown> = Promise.resolve()

// Quem está ESPERANDO na fila. A fila em si é uma cadeia de promessas, que não
// dá para inspecionar — e sem esta lista não havia como responder "mandei
// recarregar 12 conjuntos, e agora?": o que já rodou aparece no histórico de
// cada um, mas o que ainda vai rodar não aparecia em lugar nenhum.
const aguardando: string[] = []
// Pedidos de cancelamento de quem AINDA não começou. A fila é uma cadeia de
// promessas: não dá para arrancar um elo dela, então o elo roda e consulta isto
// para desistir sem trabalho nenhum.
const canceladas = new Set<string>()

export function pendingSyncs(): string[] {
  return [...aguardando]
}

/** O conjunto que está carregando agora (null = fila parada). Para a tela de saúde. */
export function currentSync(): string | null {
  return runningDatasetId
}

// ── Onde este conjunto está na fila ──────────────────────────────────────
// Existe por um motivo concreto: quem clica em "Sincronizar agora" com a fila
// ocupada não via NADA acontecer. A tela deduz "está rodando" das linhas de
// sync_runs, e quem ESPERA ainda não tem linha nenhuma — a linha só nasce
// quando a carga começa. Então o botão continuava habilitado, e as pessoas
// clicavam de novo, e de novo.
//
// A fila já se defendia (enqueueSync recusa quem já está nela), mas o silêncio
// fazia parecer que o clique não tinha funcionado.
//
// Decisão PURA, separada do estado do módulo, para poder ser testada sem
// rodar carga nenhuma (ver dev/queueStateSmoke.ts).
export interface SyncQueueState {
  /** 'running' = é este que está carregando agora. */
  state: 'running' | 'queued' | 'idle'
  /** Posição entre os que ESPERAM, começando em 1. null fora da espera. */
  position: number | null
  /** Quantos conjuntos esperam na fila inteira (não só este). */
  waiting: number
  /** Há carga em andamento — deste conjunto ou de qualquer outro. */
  busy: boolean
}

export function queueStateOf(
  datasetId: string, esperando: readonly string[], rodando: string | null,
): SyncQueueState {
  const i = esperando.indexOf(datasetId)
  return {
    state: rodando === datasetId ? 'running' : i >= 0 ? 'queued' : 'idle',
    position: i >= 0 ? i + 1 : null,
    waiting: esperando.length,
    busy: rodando !== null,
  }
}

export function syncQueueState(datasetId: string): SyncQueueState {
  return queueStateOf(datasetId, aguardando, runningDatasetId)
}

// Tira da fila quem ainda não começou. Sem `ids`, esvazia a fila inteira.
// Não toca em quem JÁ está rodando — para isso existe o cancelamento
// cooperativo (requestCancel), que interrompe entre os lotes.
export function cancelPending(ids?: string[]): string[] {
  const alvo = ids?.length ? ids : [...aguardando]
  const removidos: string[] = []
  for (const id of alvo) {
    const i = aguardando.indexOf(id)
    if (i >= 0) { aguardando.splice(i, 1); canceladas.add(id); removidos.push(id) }
  }
  return removidos
}

// ── Depois da carga, ainda DENTRO da fila ────────────────────────────────
// A conciliação fonte × lake (quality/reconcile.ts) precisa conferir a fonte
// logo depois de uma carga do mesmo conjunto, e sem que nenhuma outra carga
// rode no meio — por dois motivos: a comparação só é justa contra um lake
// recém-atualizado, e a regra de uma consulta por vez na produção vale também
// para ela. O jeito de garantir as duas coisas é rodar no mesmo elo da fila.
//
// É um gancho, e não um import, para a fila não depender da conciliação:
// quem precisa registra (setAfterSync) e é chamado com o desfecho da carga.
export interface SyncOutcome { ok: boolean; result: string }
type AfterSync = (datasetId: string, outcome: SyncOutcome) => Promise<void>
let afterSync: AfterSync | null = null
export function setAfterSync(fn: AfterSync | null): void { afterSync = fn }

async function chamaAfterSync(datasetId: string, outcome: SyncOutcome): Promise<void> {
  if (!afterSync) return
  // Nunca derruba a fila: um erro aqui não pode virar "a carga falhou".
  try { await afterSync(datasetId, outcome) } catch (e) {
    console.warn(`[sync] pós-carga de ${datasetId} falhou: ${(e as Error).message}`)
  }
}

// `visited` evita ciclo infinito quando A cascateia para B e B (por engano)
// cascateia de volta para A — cada slug só dispara cascata uma vez por corrida.
//
// `depoisDaAtual`: para quem precisa de uma carga que COMECE depois do pedido
// (a conciliação). Se o conjunto está rodando agora, entra mais uma atrás —
// a que roda leu a fonte antes do pedido. Já esperando na fila, não duplica:
// essa ainda vai começar depois.
export function enqueueSync(
  datasetId: string, visited: Set<string> = new Set(), opts: { depoisDaAtual?: boolean } = {},
): Promise<string> {
  // JÁ na fila ou rodando: não entra de novo. Sem esta trava a fila se
  // multiplica sozinha, por dois caminhos independentes:
  //
  //   • o agendador roda a cada minuto e decide pelo `last_sync_at`, que só
  //     avança no FIM de uma execução bem-sucedida. Enquanto um conjunto espera
  //     numa fila longa, ele continua "vencido" e é enfileirado de novo a cada
  //     minuto — uma recarga de 3h rendia dezenas de cópias do mesmo conjunto;
  //   • a cascata enfileira cada calculado uma vez por FONTE que termina. Dez
  //     fontes sincronizando põem o mesmo calculado dez vezes na fila.
  //
  // O efeito não era só visual: cada cópia relê a tabela inteira de novo,
  // ocupando horas de fila para chegar ao mesmo resultado.
  if (aguardando.includes(datasetId) || (runningDatasetId === datasetId && !opts.depoisDaAtual)) {
    return Promise.resolve('já estava na fila')
  }
  aguardando.push(datasetId)
  const job = queue.then(async () => {
    // Sai da espera no instante em que COMEÇA a rodar — daí em diante quem
    // conta a história é o sync_run, com status 'running'.
    const i = aguardando.indexOf(datasetId)
    if (i >= 0) aguardando.splice(i, 1)
    // Tirado da fila enquanto esperava: desiste sem tocar na fonte.
    if (canceladas.delete(datasetId)) {
      console.log(`[sync] ${datasetId}: retirado da fila antes de começar.`)
      await chamaAfterSync(datasetId, { ok: false, result: 'retirado da fila' })
      return 'retirado da fila'
    }
    let result: string
    try {
      result = await runSync(datasetId)
    } catch (e) {
      await chamaAfterSync(datasetId, { ok: false, result: (e as Error).message })
      throw e
    }
    await chamaAfterSync(datasetId, { ok: result !== 'cancelado', result })
    return result
  }).catch((e) => {
    const i = aguardando.indexOf(datasetId)
    if (i >= 0) aguardando.splice(i, 1)
    console.error(`[sync] falha: ${(e as Error).message}`)
    return `erro: ${(e as Error).message}`
  })
  queue = job

  // A cascata dispara DEPOIS que `job` resolve, fora da cadeia atribuída a
  // `queue`. Isto é o que evita o deadlock: se estivesse dentro da mesma
  // cadeia, um dependente tentando se enfileirar na MESMA fila que ainda não
  // terminou de resolver ficaria esperando por si mesmo para sempre.
  void job.then((result) => {
    if (typeof result === 'string' && !result.startsWith('erro:')) {
      void cascadeToDependents(datasetId, visited).catch((e) =>
        console.warn(`[sync] cascata a partir de ${datasetId} falhou: ${(e as Error).message}`))
    }
  })

  return job as Promise<string>
}

// Depois de UM dataset (fonte ou derivado) sincronizar com sucesso, recalcula
// na hora qualquer derivado com cadência 'cascade' que o referencie no
// transform_sql — em vez de esperar o próximo tick de hora/dia bater.
//
// O corte de ciclo (visited) precisa acontecer ANTES de enfileirar o
// dependente, não depois: checar só no início desta função (depois que o
// dependente já rodou) deixava um ciclo A->B->A executar A DUAS vezes antes de
// perceber a repetição na segunda chamada. Checando aqui, o segundo caminho
// nunca chega a chamar enqueueSync — para uma iteração mais cedo.
async function cascadeToDependents(datasetId: string, visited: Set<string>): Promise<void> {
  const ds = (await db.query(`select slug, tenant_id from datasets where id = $1`, [datasetId])).rows[0]
  if (!ds) return
  const slug = String(ds.slug)
  visited.add(slug) // o próprio dataset que acabou de rodar entra no conjunto

  const rows = (await db.query(
    `select id, slug, transform_sql from datasets
      where tenant_id = $1 and kind = 'derived' and sync_cadence = 'cascade'`,
    [ds.tenant_id],
  )).rows
  const dependents = rows.filter((r) => referencedSlugs(String(r.transform_sql ?? ''), [slug]).includes(slug))
  for (const dep of dependents) {
    const depSlug = String(dep.slug)
    if (visited.has(depSlug)) {
      console.warn(`[sync] cascata interrompida: ciclo de dependência envolvendo "${depSlug}".`)
      continue
    }
    console.log(`[sync] cascata: "${slug}" atualizou -> recalculando "${depSlug}".`)
    await enqueueSync(String(dep.id), visited)
  }
}

// Compactar vale a pena? Duas perguntas baratas antes de um trabalho caro.
//
// A compactação lê TODAS as colunas do conjunto, recomprime e regrava. Num
// agendamento de 5 em 5 minutos isso é o conjunto inteiro reescrito até 288
// vezes por dia — e na maioria das vezes o lote trouxe só linhas NOVAS, sem
// nenhuma identidade repetida para colapsar. Reescrever ali é gastar disco,
// CPU e I/O do servidor para chegar exatamente ao mesmo conteúdo.
//
// Compacta quando:
//   • existe identidade repetida (houve edição, ou as duas passadas trouxeram
//     a mesma linha) — aí a compactação é o que mantém o dado correto; ou
//   • o conjunto passou do teto de arquivos: sem isso, pular a compactação
//     trocaria um problema pelo outro — 288 Parquets pequenos por dia deixam
//     TODA leitura do conjunto mais lenta, para sempre.
//
// A sondagem lê só as colunas de identidade. Num Parquet (colunar) isso é uma
// fração do custo de reescrever o conjunto: é por isso que perguntar antes sai
// mais barato que fazer sempre.
async function compactionNeeded(
  dir: string, dedupeKeys: string[], parts: number,
): Promise<{ needed: boolean; why: string }> {
  if (parts > config.sync.compactMaxParts) {
    return { needed: true, why: `${parts} arquivos (teto: ${config.sync.compactMaxParts})` }
  }
  const ident = (s: string) => `"${String(s).replace(/"/g, '""')}"`
  const group = dedupeKeys.map(ident).join(', ')
  const { rows } = await duckQuery(
    `select 1 as dup from read_parquet('${parquetGlob(dir)}')
      group by ${group} having count(*) > 1 limit 1`,
  )
  return rows.length
    ? { needed: true, why: 'há identidade repetida para colapsar' }
    : { needed: false, why: 'nenhuma identidade repetida' }
}

// Reescreve o conjunto de Parquets mantendo, para cada identidade (dedupeKeys),
// apenas a linha MAIS RECENTE — o "upsert" que o lake não tinha. Devolve o
// arquivo final.
//
// A ordem das operações importa: o compactado entra ANTES de as partes antigas
// saírem. O inverso (limpar e depois renomear) abre uma janela em que o conjunto
// fica vazio em disco — uma queda do processo ali perde o dado. Nesta ordem, o
// pior caso de uma queda no meio é o conjunto ficar com linhas repetidas até a
// próxima compactação, que conserta sozinha. Perder dado não conserta.
// A regra de recência mora em ./recency.js — é compartilhada com a
// consolidação do envio ao Databricks. Reexportada aqui para não quebrar quem
// já a importava deste módulo.
export { recencyExpression, type RecencyKey } from './recency.js'

export async function compactLake(
  dir: string, dedupeKeys: string[], recencyKeys: RecencyKey[], runId: string,
): Promise<string> {
  const ident = (s: string) => `"${String(s).replace(/"/g, '""')}"`
  const partition = dedupeKeys.map(ident).join(', ')
  const recency = recencyExpression(recencyKeys)
  // Extensão .tmp de propósito: fica FORA do glob *.parquet, senão o próprio
  // read_parquet desta consulta leria o arquivo que ela ainda está escrevendo.
  const tmp = join(dir, `compact-${runId}.tmp`).replace(/\\/g, '/')
  await duckQuery(
    `copy (
       select * exclude (__rn) from (
         select *, row_number() over (
           partition by ${partition} order by ${recency} desc nulls last
         ) as __rn
         from read_parquet('${parquetGlob(dir)}')
       ) where __rn = 1
     ) to '${tmp}' (format parquet, compression zstd)`,
  )
  const final = join(dir, `part-compacted-${runId}.parquet`)
  renameSync(tmp, final)
  clearParquet(dir, final)
  return final
}

async function runSync(datasetId: string): Promise<string> {
  const ds = (await db.query(
    `select d.*, t.slug as tenant_slug from datasets d
      join tenants t on t.id = d.tenant_id where d.id = $1`,
    [datasetId],
  )).rows[0]
  if (!ds) throw new Error('Dataset não encontrado.')

  // Derivado: não toca em fonte nenhuma — materializa SQL sobre o lake.
  if (ds.kind === 'derived') {
    return materializeDerived({
      id: String(ds.id), slug: String(ds.slug),
      tenantSlug: String(ds.tenant_slug), transformSql: ds.transform_sql as string | null,
    })
  }

  const def = getConnector(String(ds.connection_id))
  if (!def) throw new Error(`Fonte desconhecida: ${ds.connection_id}`)

  const mode = ds.sync_mode === 'incremental' && ds.incremental_key ? 'incremental' : 'snapshot'
  // Incremental SEM watermark NENHUM = recomeço (primeira carga ou modo trocado):
  // é uma carga completa e deve SUBSTITUIR as partes antigas, não acrescentar.
  const replaceParts = mode === 'snapshot' || (ds.watermark == null && ds.watermark_2 == null)
  const run = (await db.query(
    `insert into sync_runs (dataset_id, mode) values ($1, $2) returning id`,
    [datasetId, mode],
  )).rows[0]

  const fields = (await db.query(
    `select source_column, key, type from dataset_fields where dataset_id = $1 order by sort_order`,
    [datasetId],
  )).rows
  // Drivers devolvem BIGINT/NUMERIC como STRING (precisão) — sem coerção o
  // Parquet nasceria VARCHAR e quebraria filtros/agregações numéricas.
  const numericKeys = fields.filter((f) => f.type === 'number').map((f) => String(f.key))
  function coerce(row: Record<string, unknown>): Record<string, unknown> {
    for (const k of numericKeys) {
      const v = row[k]
      if (typeof v === 'string' && v !== '' && !Number.isNaN(Number(v))) row[k] = Number(v)
    }
    return row
  }
  const q = def.kind === 'mysql'
    ? (s: string) => '`' + String(s).replace(/`/g, '') + '`'
    : (s: string) => '"' + String(s).replace(/"/g, '') + '"'
  // SELECT generalista: coluna física → nome exposto (key). Nada de negócio.
  const cols = fields.map((f) => `${q(f.source_column)} as ${q(f.key)}`).join(', ')
  const from = `${q(ds.schema_name)}.${q(ds.object_name)}`

  const dir = datasetDir(String(ds.tenant_slug), String(ds.slug))
  // Staging no volume do lake (disco real), não no /tmp do container.
  // Staging COMPRIMIDO. Medido numa amostra com cara de tabela de ERP: o JSONL
  // cru fica ~91x o tamanho do Parquet final e ~25x o do mesmo JSONL em gzip.
  // Como o arquivo vive do começo ao fim da carga, ele — e não o Parquet — é o
  // que faz o disco subir por horas e desabar quando a carga termina; era o
  // "dente de serra" no gráfico do servidor.
  //
  // O DuckDB lê `.jsonl.gz` com a MESMA chamada read_json (descompressão é
  // transparente), então só o caminho de escrita muda.
  //
  // Nível 1 de propósito: a ingestão já é o gargalo, e a diferença de tamanho
  // entre o nível 1 e o máximo não paga o custo de CPU em milhões de linhas.
  const jsonl = join(stagingDir(), `datahub-sync-${run.id}.jsonl.gz`)
  const arquivo = createWriteStream(jsonl)
  const gzip = createGzip({ level: 1 })
  gzip.pipe(arquivo)
  // Bytes ANTES de comprimir — conferidos contra o rodapé do gzip no fim para
  // detectar arquivo cortado (ver abaixo).
  let bytesCrus = 0
  const write = (line: string) => new Promise<void>((res, rej) => {
    const chunk = line + '\n'
    bytesCrus += Buffer.byteLength(chunk)
    gzip.write(chunk, (e) => (e ? rej(e) : res()))
  })

  let total = 0
  // Custo da compactação desta execução — gravado no run para que "o que está
  // pesando no servidor?" tenha resposta por medição, não por suposição.
  let compacted = false
  let compactMs: number | null = null
  const apiMetrics: PageMetric[] = [] // fontes http: latência/status por chamada
  // Um watermark POR CHAVE: as duas passadas avançam independentes uma da outra
  // (o maior "created" visto não diz nada sobre o maior "modified").
  let newWatermark: string | null = ds.watermark ?? null
  let newWatermark2: string | null = ds.watermark_2 ?? null
  const { batchSize, batchPauseMs, maxRows } = config.sync
  // Disjuntor: aborta antes de a carga em fuga derrubar o servidor.
  //
  // O teto vale POR PASSADA, não pelo total da execução — e a diferença não é
  // detalhe. Numa carga completa com duas chaves, o motor lê a tabela DUAS
  // vezes (uma por `created`, outra por `modified`) e as duas somam. Uma tabela
  // de 15,9 milhões de linhas fecha ~31,7 milhões de LEITURAS, todas
  // legítimas — e estourava um teto de 30 milhões dimensionado para "a maior
  // tabela + folga", porque ninguém contou com a duplicação.
  //
  // O resultado era pior que uma carga recusada: o conjunto entrava em laço.
  // Toda tentativa lia a fonte por horas, abortava no mesmo ponto e recomeçava
  // no ciclo seguinte — 7 varreduras por dia contra o ERP de produção, para
  // nunca concluir.
  //
  // Por passada o disjuntor continua fazendo o que foi feito para fazer: uma
  // carga EM FUGA (OFFSET relendo, keyset que não avança) é ilimitada e estoura
  // igual. Uma carga legítima é limitada a N por passada, e passa. O pior caso
  // fica em 2×SYNC_MAX_ROWS no total, que continua sendo um teto.
  const guardRunaway = (lidasNaPassada: number, passada: string) => {
    if (excedeTeto(lidasNaPassada, maxRows)) {
      throw new Error(
        `Sincronização abortada: a passada por "${passada}" leu mais de ` +
        `${maxRows.toLocaleString('pt-BR')} linhas (SYNC_MAX_ROWS). ` +
        'Numa carga completa cada chave lê a tabela inteira, então o teto precisa caber na MAIOR ' +
        'tabela, não na soma das passadas. Se a tabela realmente tem mais linhas que isso, aumente ' +
        'SYNC_MAX_ROWS; se não tem, a chave não está avançando e a leitura está em fuga.',
      )
    }
  }
  // Checkpoint de cancelamento (entre lotes).
  const checkCancel = () => { if (cancelRequested.has(datasetId)) throw new SyncCancelled() }
  runningDatasetId = datasetId
  // Hoisted para fora do bloco incremental (QLD-05): a recarga completa com
  // piso precisa dele depois, na hora de decidir o que preservar no lake.
  let floor: string | null = null

  try {
    if (def.kind === 'http') {
      // Fonte HTTP (API GET): pagina e escreve cada lote no MESMO JSONL. Reusa
      // disjuntor, cancelamento e progresso. Trata-se como recarga completa.
      const sc = (ds.source_config ?? {}) as Record<string, unknown>
      const ep: HttpEndpoint = {
        baseUrl: def.http?.baseUrl ?? '',
        path: String(sc.path ?? ''),
        query: (sc.query as Record<string, string> | undefined) ?? undefined,
        recordsPath: sc.recordsPath ? String(sc.recordsPath) : undefined,
        auth: { header: def.http?.authHeader, scheme: def.http?.authScheme, token: def.http?.token },
        pagination: (sc.pagination as HttpPagination | undefined) ?? { style: 'none' },
      }
      for await (const batch of fetchHttpPages(ep, { pauseMs: batchPauseMs, timeoutMs: config.sources.statementTimeoutMs }, (m) => apiMetrics.push(m))) {
        for (const row of batch) await write(jsonLine(coerce(row)))
        total += batch.length
        guardRunaway(total, 'paginação da API')
        checkCancel()
        await reportProgress(run.id, total)
      }
    } else if (mode === 'incremental') {
      const ph = def.kind === 'mysql' ? '?' : '$1'

      // Piso da PRIMEIRA carga (sem watermark ainda): data fixa ("publicar a
      // partir de 01/01/2025") ou RELATIVA ("últimos N dias"), esta resolvida
      // agora, a cada execução. A relativa é o que torna "tudo que foi criado
      // ou editado hoje" expressável sem alguém reeditar a data à mão.
      floor = ds.sync_since != null
        ? String(ds.sync_since)
        : ds.sync_since_days != null
          ? timestampLocal(new Date(Date.now() - Number(ds.sync_since_days) * 86_400_000))
          : null

      // A folga numérica relê linhas que já estão no lake: só a identidade
      // (compactação) impede que entrem duas vezes. Sem ela, não rebobina.
      const dedupeAtivo = ((ds.dedupe_keys as string[] | null) ?? []).filter(Boolean).length > 0
      // Folga de reconferência: rebobina o watermark N minutos. Sem ela, uma
      // edição que chega com carimbo ANTERIOR ao watermark (transação longa,
      // relógio da fonte atrasado) fica para trás do corte e some para sempre.
      // Só faz sentido em chave de data — em chave numérica, subtrair minutos
      // não significa nada, então passa direto.
      const lagged = (mark: string, isDate: boolean): string => {
        if (!isDate) return laggedNumeric(mark, Number(ds.watermark_lag_values ?? 0), dedupeAtivo)
        const lag = Number(ds.watermark_lag_minutes ?? 0)
        if (!lag) return mark
        const t = new Date(mark)
        if (Number.isNaN(t.getTime())) return mark
        return timestampLocal(new Date(t.getTime() - lag * 60_000))
      }

      // UMA passada keyset sobre UMA chave: WHERE key {>|>=} $bound ORDER BY key
      // LIMIT n — nunca OFFSET. Escreve no MESMO JSONL das demais (as passadas
      // somam) e devolve o watermark novo da sua chave.
      const keysetPass = async (
        exposedKey: string, storedWatermark: string | null,
        // Quem quer olhar as linhas gravadas (a carga pela identidade tira
        // delas o maior created/modified). Não muda o que a passada faz.
        aoGravar?: (rows: Record<string, unknown>[]) => void,
        // Condição a mais no WHERE (já montada, sem parâmetro): o piso da
        // carga pela identidade. Nunca recebe texto vindo de fora sem passar
        // por literalDoPiso.
        filtro?: string,
      ): Promise<string | null> => {
        const field = fields.find((f) => f.key === exposedKey)
        const keyCol = field?.source_column ?? exposedKey
        const isDate = String(field?.type) === 'date'
        let cursor: { op: '>' | '>='; val: string } | null = storedWatermark != null
          ? { op: '>', val: lagged(storedWatermark, isDate) }
          : floor != null
            ? { op: '>=', val: floor }
            : null
        let last: string | null = null // maior valor visto NESTA passada
        // Contador desta passada, separado do `total` da execução: é ele que o
        // disjuntor olha. O `total` continua somando as duas, porque é quantas
        // linhas foram de fato escritas no staging.
        let lidasNestaPassada = 0
        for (;;) {
          // "is not null" explícito: uma passada keyset só consegue avançar
          // sobre valores não nulos. Sem isto, uma carga sem piso nem watermark
          // traz as linhas de chave NULL no fim da ordenação e grava a string
          // "null" como watermark — e o lote seguinte compara data com o texto
          // 'null'. Linha de chave nula não se perde: ela entra pela OUTRA
          // passada (é exatamente o caso do modified vazio).
          const where = (cursor
            ? `where ${q(keyCol)} is not null and ${q(keyCol)} ${cursor.op} ${ph}`
            : `where ${q(keyCol)} is not null`) + (filtro ? ` and (${filtro})` : '')
          const sql = `select ${cols} from ${from} ${where} order by ${q(keyCol)} limit ${batchSize}`
          const { rows } = await querySource(String(ds.connection_id), sql, cursor ? [cursor.val] : [])
          // Os drivers entregam data como TEXTO (MySQL por `dateStrings`,
          // Postgres pelo override de tipos em pools.ts), então o caminho
          // normal é `String(v)`. O ramo do Date fica como rede de segurança
          // para qualquer driver futuro — e formata em hora LOCAL, nunca com
          // `toISOString()`: em UTC o watermark voltaria a ficar 3h à frente
          // da coluna e o corte pularia linhas em silêncio.
          const texto = (v: unknown) => (v instanceof Date ? timestampLocal(v) : String(v))
          // Empate na fronteira do lote (QLD-01). Um lote CHEIO que termina no
          // meio de um valor repetido da chave (vários registros com o mesmo
          // carimbo, comum em carga em massa) não pode virar "> esse valor": as
          // linhas restantes daquele carimbo seriam puladas, sem erro. Então:
          //   • o lote é gravado SEM o valor da ponta, e o próximo pede ">="
          //     esse valor — ele vem inteiro no lote seguinte;
          //   • se o lote inteiro é um valor só (mais empates que o tamanho do
          //     lote), as linhas dele vêm numa consulta própria ("= valor"), e
          //     o próximo lote pede "> valor".
          // Nos dois casos o cursor avança a cada volta, então a carga converge.
          let escrever = rows
          const anterior = cursor
          if (rows.length === batchSize) {
            const ponta = texto(rows[rows.length - 1][exposedKey])
            let corte = rows.length
            while (corte > 0 && texto(rows[corte - 1][exposedKey]) === ponta) corte--
            if (corte > 0) {
              escrever = rows.slice(0, corte)
              last = texto(rows[corte - 1][exposedKey])
              cursor = { op: '>=', val: ponta }
            } else {
              const { rows: empate } = await querySource(String(ds.connection_id),
                `select ${cols} from ${from} where ${q(keyCol)} = ${ph}`, [ponta])
              escrever = empate
              last = ponta
              cursor = { op: '>', val: ponta }
            }
          } else if (rows.length) {
            last = texto(rows[rows.length - 1][exposedKey])
            cursor = { op: '>', val: last }
          }
          // Trava anti-loop: um lote CHEIO cujo cursor NÃO avançou significa
          // que a chave não está progredindo (valor não extraído, por exemplo)
          // e a carga releria as MESMAS linhas para sempre (foi o que bateu
          // 86,7M e encheu o disco). Aborta com erro claro em vez de fugir.
          if (rows.length === batchSize && anterior && cursor && anterior.op === cursor.op && anterior.val === cursor.val) {
            throw new Error(
              `Sincronização incremental não convergiu: a chave "${exposedKey}" não avançou entre lotes ` +
              `(valor "${cursor.val}" repetido em um lote cheio). Verifique o campo escolhido ou use uma ` +
              'chave única (ex.: id).',
            )
          }
          aoGravar?.(escrever)
          for (const row of escrever) await write(jsonLine(coerce(row)))
          total += escrever.length
          lidasNestaPassada += escrever.length
          guardRunaway(lidasNestaPassada, exposedKey)
          checkCancel()
          await reportProgress(run.id, total) // progresso ao vivo na tela
          if (rows.length < batchSize) break
          await sleep(batchPauseMs) // respiro para a fonte entre lotes
        }
        // A leitura é ascendente e SEM teto, então o último valor visto é o maior
        // da fonte para esta chave — pode virar watermark direto. Sem linha
        // nenhuma, preserva o antigo: a folga não pode fazer o progresso andar
        // para trás.
        return last ?? storedWatermark
      }

      // DUAS passadas, uma por chave — e não um order by greatest(created,
      // modified) na fonte, que não usa índice e viraria varredura completa da
      // tabela a cada lote, contra a produção, a cada 5 minutos. Cada passada
      // ordena pela SUA coluna e continua indexada. Elas se sobrepõem de
      // propósito (linha criada E editada na janela vem nas duas); quem resolve
      // a repetição é a compactação por dedupe_keys, mais abaixo.
      //
      // EXCEÇÃO: carga completa (sem marcador nenhum; com ou sem piso) de conjunto
      // com identidade numérica única (dedupe_keys = [id]). Aí a tabela é lida
      // UMA vez, pela identidade, e os marcadores de cada chave saem das linhas
      // lidas. Motivo (23/12/2026): erp.financial_receivable_titles tem 18 GB e
      // NENHUM índice em created/modified, e o dono do banco não permite criar.
      // Cada lote "order by modified" virava varredura + ordenação da tabela
      // inteira (EXPLAIN: Parallel Seq Scan + Sort) — ~350 lotes × 2 passadas =
      // ~700 varreduras de 18 GB, e cada uma estourava o tempo limite. Pelo id,
      // que é a chave primária, cada lote é uma leitura de índice.
      //
      // O marcador não pode ser simplesmente o maior valor visto: a leitura
      // leva horas, e uma linha JÁ LIDA que for editada no meio teria
      // modified menor que o de outra lida depois — e ficaria para trás do
      // corte. Então o marcador é o menor entre "maior visto" e a hora da FONTE
      // no início da leitura (marcadorDaCargaPorIdentidade). A incremental
      // seguinte relê o que mudou desde o início, e a compactação por
      // identidade resolve a repetição.
      const identidade = ((ds.dedupe_keys as string[] | null) ?? []).filter(Boolean)
      const campoId = identidade.length === 1
        ? fields.find((f) => f.key === identidade[0] && String(f.type) === 'number')
        : undefined
      // Com piso ("alterados desde 2023"), a leitura pela identidade leva o piso
      // como filtro — `modified >= piso or created >= piso`, exatamente a união
      // das duas passadas por data. O Postgres anda pelo índice do id e
      // descarta o que fica abaixo do piso no caminho: sem ordenar nada.
      const piso = floor == null ? null : literalDoPiso(floor)
      const pelaIdentidade = replaceParts && (floor == null || piso != null) && !!campoId &&
        campoId.key !== ds.incremental_key && campoId.key !== ds.incremental_key_2
      if (pelaIdentidade) {
        const inicioNaFonte = await horaDaFonte(String(ds.connection_id), def.kind)
        const chaves = [String(ds.incremental_key), ...(ds.incremental_key_2 ? [String(ds.incremental_key_2)] : [])]
        const ehData = new Map(chaves.map((k) => [k, String(fields.find((f) => f.key === k)?.type) === 'date']))
        const maiores = new Map<string, string>()
        const texto = (v: unknown) => (v instanceof Date ? timestampLocal(v) : String(v))
        const colDe = (k: string) => q(String(fields.find((f) => f.key === k)?.source_column ?? k))
        // + as linhas de chave(s) toda(s) vazia(s), que o caminho antigo lê
        // sem piso na passada de "chave vazia".
        const filtroPiso = piso == null
          ? undefined
          : [...chaves.map((k) => `${colDe(k)} >= ${piso}`), `(${chaves.map((k) => `${colDe(k)} is null`).join(' and ')})`].join(' or ')
        await keysetPass(String(campoId!.key), null, (rows) => {
          for (const row of rows) {
            for (const k of chaves) {
              const v = row[k]
              if (v === null || v === undefined || v === '') continue
              const t = texto(v)
              const atual = maiores.get(k)
              if (atual === undefined || maiorQue(t, atual, ehData.get(k)!)) maiores.set(k, t)
            }
          }
        }, filtroPiso)
        newWatermark = marcadorDaCargaPorIdentidade(maiores.get(chaves[0]) ?? null, inicioNaFonte, ehData.get(chaves[0])!)
        if (ds.incremental_key_2) {
          newWatermark2 = marcadorDaCargaPorIdentidade(maiores.get(chaves[1]) ?? null, inicioNaFonte, ehData.get(chaves[1])!)
        }
        console.info(`[sync] ${ds.slug}: carga completa pela identidade "${campoId!.key}" (marcadores ${newWatermark} / ${newWatermark2 ?? '-'})`)
      } else {
        newWatermark = await keysetPass(String(ds.incremental_key), normalizaWatermark(newWatermark))
        if (ds.incremental_key_2) {
          newWatermark2 = await keysetPass(String(ds.incremental_key_2), normalizaWatermark(newWatermark2))
        }
      }

      // Linha de chave vazia (criado_em E modified nulos, por exemplo): as duas
      // passadas acima excluem "is not null" de propósito (keyset não avança
      // sobre nulo), então o incremental NUNCA traz essa linha — nem na carga
      // normal, nem numa recarga comum. Isso é correto fora da recarga completa
      // (senão a linha reapareceria em todo lote, pois nulo não passa de cursor
      // nenhum). Mas numa recarga completa (replaceParts) o lake é todo
      // reescrito, então é o único momento seguro para também ler, uma vez só
      // e por paginação OFFSET (não há cursor para ordenar), as linhas cuja(s)
      // chave(s) estão vazias — sem isso elas ficam de fora do lake para
      // sempre, mesmo depois de qualquer recarga.
      // A carga pela identidade já leu TODAS as linhas, inclusive as de chave
      // vazia: repetir aqui seria mais uma varredura sem índice.
      if (replaceParts && !pelaIdentidade) {
        const key2Col = ds.incremental_key_2
          ? fields.find((f) => f.key === ds.incremental_key_2)?.source_column ?? ds.incremental_key_2
          : null
        const key1Col = fields.find((f) => f.key === ds.incremental_key)?.source_column ?? ds.incremental_key
        const whereVazia = key2Col
          ? `where ${q(String(key1Col))} is null and ${q(String(key2Col))} is null`
          : `where ${q(String(key1Col))} is null`
        let lidasChaveVazia = 0
        for (let offset = 0; ; offset += batchSize) {
          const sql = `select ${cols} from ${from} ${whereVazia} limit ${batchSize} offset ${offset}`
          const { rows } = await querySource(String(ds.connection_id), sql)
          for (const row of rows) await write(jsonLine(coerce(row)))
          total += rows.length
          lidasChaveVazia += rows.length
          guardRunaway(lidasChaveVazia, 'chave vazia (recarga completa)')
          checkCancel()
          await reportProgress(run.id, total)
          if (rows.length < batchSize) break
          await sleep(batchPauseMs)
        }
      }
    } else {
      // Snapshot paginado. OFFSET SEM ORDER BY pode reler/pular linhas e, com
      // escritas concorrentes, NUNCA convergir — foi o que inflou para 77M e
      // encheu o disco. Ordenamos pela 1ª coluna ordenável: estabiliza a
      // paginação e garante que, ao passar do fim, o loop termine. (Tabela
      // grande: prefira incremental — OFFSET tardio ainda pesa na fonte.)
      const orderCol = fields.find((f) => ['number', 'date', 'text'].includes(String(f.type)))?.source_column
      const orderBy = orderCol ? `order by ${q(orderCol)}` : ''
      for (let offset = 0; ; offset += batchSize) {
        const sql = `select ${cols} from ${from} ${orderBy} limit ${batchSize} offset ${offset}`
        const { rows } = await querySource(String(ds.connection_id), sql)
        for (const row of rows) await write(jsonLine(coerce(row)))
        total += rows.length
        guardRunaway(total, 'snapshot')
        checkCancel()
        await reportProgress(run.id, total)
        if (rows.length < batchSize) break
        await sleep(batchPauseMs)
      }
    }
    // Espera o ARQUIVO terminar, não o gzip: `gzip.end()` só empurra o que
    // falta pelo transform; quem sabe que tudo chegou ao disco é o 'finish' do
    // destino final.
    await new Promise<void>((res, rej) => {
      arquivo.on('finish', () => res())
      arquivo.on('error', rej)
      gzip.on('error', rej)
      gzip.end()
    })

    // O staging está completo? O gzip termina com um rodapé de 8 bytes cujos
    // últimos 4 são o TAMANHO DESCOMPRIMIDO (mod 2^32). Comparando com o que
    // escrevemos, um arquivo cortado no meio — disco cheio, processo morto,
    // volume que sumiu — é pego aqui, com o nome certo.
    //
    // Sem esta conferência, quem aparece depois é um erro de descompressão ou
    // do DuckDB ("maximum_object_size exceeded"), que mandam procurar no lugar
    // errado: a suspeita recai sobre o tamanho de uma linha, e o problema é
    // disco. Já aconteceu.
    if (total > 0) {
      const bytes = statSync(jsonl).size
      if (bytes < 18) { // cabeçalho (10) + rodapé (8) de um gzip vazio
        throw new Error(
          `Arquivo de staging incompleto: ${bytes} bytes, sem nem o rodapé do gzip. ` +
          'A escrita foi interrompida logo no começo — quase sempre falta de espaço em disco.',
        )
      }
      const fd = openSync(jsonl, 'r')
      try {
        const rodape = Buffer.alloc(4)
        readSync(fd, rodape, 0, 4, bytes - 4)
        const declarado = rodape.readUInt32LE(0)
        if (declarado !== (bytesCrus >>> 0)) {
          throw new Error(
            `Arquivo de staging incompleto: escrevemos ${bytesCrus.toLocaleString('pt-BR')} bytes, ` +
            `mas o arquivo fechou com ${declarado.toLocaleString('pt-BR')}. A escrita foi interrompida no ` +
            'meio — quase sempre falta de espaço em disco no volume do lake. Libere espaço e sincronize ' +
            'de novo; o conteúdo antigo do conjunto continua intacto.',
          )
        }
      } finally { closeSync(fd) }
    }

    // JSONL → Parquet (zstd). Snapshot substitui as partes; incremental acrescenta.
    if (total > 0) {
      // Mesma trava do calculado: escreve com sufixo .writing e só renomeia no
      // fim. Três execuções recentes desta plataforma morreram com "o servidor
      // reiniciou durante a execução" — cada uma delas, aqui, deixava para trás
      // um Parquet truncado capaz de derrubar toda leitura do conjunto.
      const parte = partEmEscrita(dir, String(run.id))
      // Schema DECLARADO (não auto-inferido): lemos cada coluna com um tipo
      // seguro e convertemos com try_cast (NULL em vez de erro). Sem isto, o
      // read_json_auto adivinha o tipo e ESTOURA em valores fora do padrão —
      // ex.: coluna MySQL TIME com duração negativa ("-00:00:14"). Datas viram
      // texto e depois try_cast p/ TIMESTAMP; texto/duração ficam preservados.
      const sqlit = (s: string) => `'${String(s).replace(/'/g, "''")}'`
      const ident = (s: string) => `"${String(s).replace(/"/g, '""')}"`
      const readType = (t: string) =>
        t === 'number' ? 'DOUBLE' : t === 'bool' ? 'BOOLEAN' : t === 'json' ? 'JSON' : 'VARCHAR'
      const cols = (fields as { key: string; type: string }[])
        .map((f) => `${sqlit(f.key)}: '${readType(f.type)}'`).join(', ')
      const selectList = (fields as { key: string; type: string }[]).map((f) => {
        const k = ident(f.key)
        if (f.type === 'date') return `try_cast(${k} as TIMESTAMP) as ${k}` // datas/timestamps; TIME/duração vira NULL
        if (f.type === 'json') return `cast(${k} as VARCHAR) as ${k}`
        return k
      }).join(', ')
      // maximum_object_size: teto do DuckDB para UMA linha do JSONL, que aqui é
      // UMA linha da tabela. O padrão dele é 16 MB e derruba a conversão
      // inteira quando alguma linha passa disso — uma tabela de ERP com coluna
      // de texto grande basta. O erro que aparece ("maximum_object_size
      // exceeded") não diz que o problema é UMA linha específica, e manda
      // procurar no lugar errado.
      const src = fields.length
        ? `read_json(${sqlit(jsonl.replace(/\\/g, '/'))}, columns={${cols}}, format='newline_delimited', ` +
          `maximum_object_size=${config.sync.maxJsonObjectBytes})`
        : `read_json_auto('${jsonl.replace(/\\/g, '/')}')` // sem campos: fallback improvável
      try {
        await duckQuery(`copy (select ${selectList || '*'} from ${src}) to '${parte.tmpDuck}' (format parquet, compression zstd)`)
        concluiParte(parte)
      } catch (e) {
        descartaParte(parte)
        throw e
      }
      // QLD-05: com piso configurado, a recarga completa só RELÊ a fonte a
      // partir do piso (de propósito — reler a fonte inteira toda vez que
      // alguém aperta "Recarregar tudo" martelaria a fonte sem necessidade).
      // Antes desta correção, `clearParquet` então apagava TODO o lake e
      // ficava só com o que esta execução leu — o histórico anterior ao piso,
      // que não veio de novo porque o piso não deixa, simplesmente sumia.
      // Agora, antes de limpar, separamos das partes antigas só as linhas que
      // esta execução NÃO relê de jeito nenhum (chave(s) incremental(is)
      // abaixo do piso) e as preservamos num arquivo à parte — o resto
      // (reseletor >= piso) já está coberto pela parte recém-escrita.
      if (replaceParts && floor != null) {
        const piso = floor // const local: `lit` fecha sobre ela, e o `let floor` não narrowa dentro do closure
        const antigos = listParquet(dir).filter((f) => f !== parte.final)
        const key1 = (fields as { key: string; type: string }[]).find((f) => f.key === ds.incremental_key)
        if (antigos.length && key1) {
          const key2 = ds.incremental_key_2
            ? (fields as { key: string; type: string }[]).find((f) => f.key === ds.incremental_key_2)
            : null
          const lit = (t: string) => (t === 'date' ? `cast(${sqlit(piso)} as timestamp)` : `cast(${sqlit(piso)} as double)`)
          const col1 = ident(key1.key)
          const cond2 = key2 ? ` and (${ident(key2.key)} is null or ${ident(key2.key)} < ${lit(key2.type)})` : ''
          const where = `${col1} < ${lit(key1.type)}${cond2}`
          const preservado = partEmEscrita(dir, `${run.id}-piso`)
          try {
            const fonteAntiga = antigos.map((f) => sqlit(f.replace(/\\/g, '/'))).join(', ')
            await duckQuery(
              `copy (select * from read_parquet([${fonteAntiga}]) where ${where}) ` +
              `to '${preservado.tmpDuck}' (format parquet, compression zstd)`,
            )
            concluiParte(preservado)
            clearParquet(dir, [parte.final, preservado.final])
          } catch (e) {
            descartaParte(preservado)
            throw e
          }
        } else {
          clearParquet(dir, parte.final)
        }
      } else if (replaceParts) {
        clearParquet(dir, parte.final)
      }

      // UPSERT no lake. Sem isto, a linha reeditada CONVIVE com a versão antiga
      // (o incremental acrescenta uma parte e nada remove a anterior), e as duas
      // passadas ainda trazem a mesma linha duas vezes de propósito. A
      // compactação é o que transforma "só acrescenta" em "atualiza ou cria".
      const dedupeKeys = ((ds.dedupe_keys as string[] | null) ?? []).filter(Boolean)
      if (mode === 'incremental' && dedupeKeys.length) {
        // Quem vence quando a mesma identidade aparece duas vezes: a data mais
        // recente entre as chaves incrementais — é o "quando o modified for
        // maior que o created, vale o modified". O greatest do DuckDB IGNORA
        // NULL (como o Postgres, ao contrário do MySQL), então o created sozinho
        // já decide quando o modified é vazio, que é a maioria das linhas.
        //
        // O TIPO de cada chave viaja junto: uma 1ª chave numérica (tabela sem
        // coluna de criação) não pode entrar no greatest ao lado de uma data.
        // Ver recencyExpression.
        const tipoDe = new Map(fields.map((f) => [String(f.key), String(f.type)]))
        const recency: RecencyKey[] = [ds.incremental_key, ds.incremental_key_2]
          .filter(Boolean).map(String)
          .map((key) => ({ key, isDate: tipoDe.get(key) === 'date' }))
        const check = await compactionNeeded(dir, dedupeKeys, listParquet(dir).length)
        if (check.needed) {
          const t0 = Date.now()
          const final = await compactLake(dir, dedupeKeys, recency, String(run.id))
          compactMs = Date.now() - t0
          compacted = true
          console.log(`[sync] ${ds.slug}: compactado em ${compactMs} ms (${check.why}).`)
          await uploadToGcs(final, String(ds.tenant_slug), String(ds.slug))
        } else {
          console.log(`[sync] ${ds.slug}: compactação dispensada (${check.why}).`)
          await uploadToGcs(parte.final, String(ds.tenant_slug), String(ds.slug))
        }
      } else {
        await uploadToGcs(parte.final, String(ds.tenant_slug), String(ds.slug))
      }
    }

    // Varredura de exclusões (QLD-06): só na carga incremental que NÃO releu a
    // fonte inteira — a completa já substituiu o lake. Depois da compactação,
    // para comparar com o lake já sem repetidas.
    let deletedRows: number | null = null
    const dedupeKeysSweep = ((ds.dedupe_keys as string[] | null) ?? []).filter(Boolean)
    if (mode === 'incremental' && !replaceParts && listParquet(dir).length
      && sweepDue(Number(ds.delete_sweep_hours ?? 0), ds.last_delete_sweep_at ? new Date(ds.last_delete_sweep_at) : null)
      && !sweepIneligible(mode, dedupeKeysSweep, fields as { key: string; type: string }[])) {
      const f = (fields as { key: string; type: string; source_column: string }[]).find((x) => x.key === dedupeKeysSweep[0])!
      const kc = q(f.source_column)
      const ph = def.kind === 'mysql' ? '?' : '$1'
      const t0 = Date.now()
      const r = await sweepDeleted({
        runId: String(run.id), dir, key: f.key, type: f.type as 'number' | 'text',
        batchSize, pauseMs: batchPauseMs, checkCancel,
        readKeys: async (after) => (await querySource(String(ds.connection_id),
          `select ${kc} as k from ${from} where ${kc} is not null${after != null ? ` and ${kc} > ${ph}` : ''} ` +
          `order by ${kc} limit ${batchSize}`, after != null ? [after] : [])).rows.map((x) => x.k),
      })
      deletedRows = r.removed
      await db.query(`update datasets set last_delete_sweep_at = now() where id = $1`, [datasetId])
      if (r.final) await uploadToGcs(r.final, String(ds.tenant_slug), String(ds.slug))
      console.log(`[sync] ${ds.slug}: varredura de exclusões — ${r.sourceKeys} chave(s) na fonte, ` +
        `${r.removed} linha(s) removida(s) do lake em ${Date.now() - t0} ms.`)
      if (r.refused) {
        console.warn(`[sync] ${ds.slug}: varredura de exclusões recusada — ${r.refused}`)
        void notifyDataset(datasetId, {
          key: `sweep:refused:${datasetId}`,
          kind: 'sweep-refused',
          title: `Varredura de exclusões recusada: ${ds.name}`,
          lines: [`Conjunto ${ds.slug}.`, r.refused],
        })
      }
    }

    // Contagem oficial vem do lake (fonte não é retocada).
    const count = listParquet(dir).length
      ? Number((await duckQuery(`select count(*) as n from read_parquet('${parquetGlob(dir)}')`)).rows[0]?.n ?? 0)
      : 0

    await db.query(
      // last_full_reload_at só avança quando a fonte foi lida INTEIRA
      // (replaceParts) — carga completa, snapshot ou recarga explícita. É o que
      // permite a tela responder "este conjunto ainda precisa ser recarregado?"
      // em vez de só "ele foi afetado?": sem esta marca, o contador de
      // pendentes nunca baixava por mais que se recarregasse.
      `update datasets set row_count = $2, last_sync_at = now(), watermark = $3, watermark_2 = $4,
                          last_full_reload_at = case when $5 then now() else last_full_reload_at end,
                          -- Deu certo: a sequência de falhas acabou.
                          sync_failures = 0, sync_paused_reason = null,
                          updated_at = now() where id = $1`,
      [datasetId, count, newWatermark, newWatermark2, replaceParts],
    )
    // A fonte respondeu: se ela estava em espera por queda, a espera acaba e o
    // "de volta" sai uma vez. Sem await: aviso não segura a fila. Vem ANTES de
    // a carga constar como concluída: quem lê "done" (a tela, o agendador, o
    // teste) não pode ver a fonte ainda em espera — era uma corrida de
    // milissegundos que derrubava o fonteFora.test no MariaDB sob carga.
    void onSourceSuccess({ id: datasetId, connectionId: (ds.connection_id as string | null) ?? null })
      .catch((e) => console.warn(`[sync] aviso de fonte de volta falhou: ${(e as Error).message}`))
    await db.query(
      `update sync_runs set status = 'done', rows = $2, bytes = $3, finished_at = now(),
                           compacted = $4, compact_ms = $5, parts = $6, deleted_rows = $7 where id = $1`,
      [run.id, total, dirBytes(dir), compacted, compactMs, listParquet(dir).length, deletedRows],
    )
    console.log(`[sync] ${ds.slug}: ${mode}, ${total} linha(s) novas, total no lake ${count}.`)
    // Publicação no Databricks: DEPOIS de a sincronização estar fechada no
    // banco, e sem poder desfazê-la. `publicarDataset` não lança — se lançasse,
    // uma indisponibilidade do Databricks viraria "a sincronização falhou", com
    // o dado já íntegro no lake.
    //
    // Sem `await`, e isso é o ponto: a fila de sincronização é SEQUENCIAL e
    // global. Esperar o envio aqui colocaria o próximo conjunto atrás de uma
    // rede que pode estar fora — com 5 retentativas e timeout de 300 s, um
    // Databricks mudo atrasaria a carga de todos os outros em até meia hora.
    // O envio segue por conta própria e se registra sozinho.
    void publicarDataset(datasetId, new Date())
    return `ok: ${total} linha(s)`
  } catch (e) {
    const cancelled = e instanceof SyncCancelled
    // Cancelamento não conta como falha: foi alguém pedindo para parar.
    const erro = errorText(e)
    if (!cancelled) {
      await registraFalha(datasetId, String(ds.slug), erro,
        ds.kind === 'derived' ? null : (ds.connection_id as string | null) ?? null)
    }
    await db.query(
      `update sync_runs set status = $2, rows = $3, error = $4, finished_at = now() where id = $1`,
      [run.id, cancelled ? 'cancelled' : 'error', total, cancelled ? null : erro],
    )
    if (cancelled) {
      // Temporário descartado no finally; Parquet antigo permanece intacto.
      console.log(`[sync] ${ds.slug}: cancelado (${total} linha(s) lidas descartadas).`)
      return 'cancelado'
    }
    throw e
  } finally {
    gzip.destroy()
    arquivo.destroy()
    if (existsSync(jsonl)) unlinkSync(jsonl)
    cancelRequested.delete(datasetId)
    runningDatasetId = null
    // Observabilidade: grava as métricas das chamadas HTTP (mesmo se a carga
    // falhou/foi cancelada — a última chamada, inclusive com erro, é registrada).
    if (def.kind === 'http') {
      await flushApiMetrics(String(ds.slug), String(ds.connection_id), String(ds.object_name), apiMetrics)
    }
  }
}
