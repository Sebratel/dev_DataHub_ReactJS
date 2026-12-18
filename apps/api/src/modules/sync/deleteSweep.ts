// ─────────────────────────────────────────────────────────────────────────
// Varredura de exclusões: tira do lake a linha que foi APAGADA na fonte
// (QLD-06, 12/2026).
//
// A carga incremental traz o que é novo ou editado e não fica sabendo de
// exclusão. O apagado continua no lake e infla as contagens — em 12/2026,
// contract_service_tags tinha +49 e financial_receipt_titles +29. Até aqui só
// a recarga completa resolvia, e ela relê a tabela INTEIRA, todas as colunas.
//
// A varredura lê da fonte apenas a coluna da identidade (normalmente a chave
// primária: um índice, sem tocar na tabela) e remove do lake as identidades
// que não existem mais lá. Roda dentro da carga, na fila — uma consulta por
// vez na produção, como todo o resto —, e no máximo a cada N horas por
// conjunto (delete_sweep_hours; 0 = desligada).
//
// Por que é seguro rodar depois da carga: tudo o que está no lake foi lido da
// fonte em algum momento. Uma identidade do lake que a fonte não devolve mais
// só pode ter sido apagada. A linha criada depois da leitura das chaves ainda
// não está no lake — não há o que remover por engano.
//
// O que ela NÃO faz:
//   • identidade de várias colunas ou de data: fica de fora (a regra recusa);
//   • linha do lake com identidade vazia: não dá para saber se existe na
//     fonte, então fica;
//   • remoção grande demais: uma fonte que de repente devolve poucas chaves
//     (tabela recriada, permissão retirada, consulta apontando para outro
//     lugar) apagaria o lake. Acima do limite a varredura RECUSA e avisa —
//     a decisão volta para uma pessoa.
// ─────────────────────────────────────────────────────────────────────────
import { createWriteStream, existsSync, renameSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { duckQuery } from '../query/duck.js'
import { parquetGlob, clearParquet } from '../../core/lake.js'

/** Acima disto (fração do lake E número de linhas), a varredura recusa. */
export const SWEEP_MAX_FRACTION = 0.1
export const SWEEP_MAX_ROWS_SEM_CONFERIR = 1000

/** Chegou a hora de varrer? 0 horas = desligada. */
export function sweepDue(hours: number, lastAt: Date | null, now: Date = new Date()): boolean {
  if (!hours || hours <= 0) return false
  if (!lastAt) return true
  return now.getTime() - lastAt.getTime() >= hours * 3_600_000
}

/**
 * A remoção é plausível? Uma exclusão de verdade é pouca coisa perto do
 * conjunto. Remover mais de 10% do lake (e mais de 1.000 linhas, para não
 * travar tabela pequena) é sinal de que a leitura das chaves veio errada.
 */
export function sweepPlausible(lakeRows: number, removed: number): boolean {
  if (removed <= SWEEP_MAX_ROWS_SEM_CONFERIR) return true
  return removed <= lakeRows * SWEEP_MAX_FRACTION
}

/** Por que um conjunto não pode ter varredura — null se pode. */
export function sweepIneligible(
  syncMode: string, dedupeKeys: string[], fields: { key: string; type: string }[],
): string | null {
  if (syncMode !== 'incremental') {
    return 'A varredura de exclusões é do modo incremental: o snapshot já relê a tabela inteira a cada carga.'
  }
  if (dedupeKeys.length !== 1) {
    return 'A varredura de exclusões precisa de uma identidade de UMA coluna (normalmente o id).'
  }
  const f = fields.find((x) => x.key === dedupeKeys[0])
  if (!f || (f.type !== 'number' && f.type !== 'text')) {
    return 'A identidade precisa ser um campo numérico ou de texto para a varredura de exclusões.'
  }
  return null
}

const ident = (s: string) => `"${String(s).replace(/"/g, '""')}"`
const sqlit = (s: string) => `'${String(s).replace(/'/g, "''")}'`

export interface SweepInput {
  runId: string
  dir: string
  /** Lê um lote de chaves da fonte, em ordem, depois de `after` (null = do começo). */
  readKeys: (after: string | null) => Promise<unknown[]>
  /** Nome da identidade no lake e o tipo do campo. */
  key: string
  type: 'number' | 'text'
  batchSize: number
  pauseMs?: number
  checkCancel?: () => void
}

export interface SweepResult {
  /** Chaves lidas da fonte. */
  sourceKeys: number
  /** Linhas tiradas do lake (0 também quando recusou). */
  removed: number
  /** Arquivo novo do lake, quando houve remoção (para o envio ao GCS). */
  final: string | null
  /** Motivo, quando a varredura achou remoção mas não a fez. */
  refused: string | null
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

export async function sweepDeleted(s: SweepInput): Promise<SweepResult> {
  // Extensão fora do glob *.parquet: nenhuma leitura do conjunto vê os
  // arquivos de trabalho desta varredura.
  const keysFile = join(s.dir, `sweep-keys-${s.runId}.jsonl.tmp`).replace(/\\/g, '/')
  const tmp = join(s.dir, `sweep-${s.runId}.tmp`).replace(/\\/g, '/')
  try {
    // ── 1. As chaves da fonte, em lotes keyset (nunca OFFSET) ────────────
    const out = createWriteStream(keysFile)
    const escreve = (line: string) => new Promise<void>((res, rej) => out.write(line, (e) => (e ? rej(e) : res())))
    let after: string | null = null
    let sourceKeys = 0
    try {
      for (;;) {
        const lote = await s.readKeys(after)
        for (const v of lote) {
          if (v == null) continue
          await escreve(JSON.stringify({ v: s.type === 'number' ? Number(v) : String(v) }) + '\n')
        }
        sourceKeys += lote.length
        s.checkCancel?.()
        if (lote.length < s.batchSize) break
        const ultimo = lote[lote.length - 1]
        // Lote cheio que não avança: a chave não é única/ordenável o bastante.
        if (ultimo == null || String(ultimo) === after) {
          throw new Error('Varredura de exclusões: a leitura das chaves da fonte não avançou entre lotes.')
        }
        after = String(ultimo)
        if (s.pauseMs) await sleep(s.pauseMs)
      }
    } finally {
      await new Promise<void>((res) => out.end(() => res()))
    }

    // ── 2. O que o lake tem e a fonte não ────────────────────────────────
    const glob = parquetGlob(s.dir)
    const k = ident(s.key)
    const tipo = s.type === 'number' ? 'DOUBLE' : 'VARCHAR'
    const fonte = `(select distinct v from read_json(${sqlit(keysFile)}, columns={'v': '${tipo}'}, format='newline_delimited'))`
    // Sem nenhuma chave na fonte, o read_json de um arquivo vazio não sabe o
    // formato; e "a fonte não tem nada" é exatamente o caso que o limite de
    // plausibilidade existe para segurar.
    const lakeRows = Number((await duckQuery(`select count(*) as n from read_parquet('${glob}')`)).rows[0]?.n ?? 0)
    const removed = sourceKeys === 0
      ? Number((await duckQuery(`select count(*) as n from read_parquet('${glob}') where ${k} is not null`)).rows[0]?.n ?? 0)
      : Number((await duckQuery(
        `select count(*) as n from read_parquet('${glob}') l
          where l.${k} is not null and l.${k} not in ${fonte}`)).rows[0]?.n ?? 0)
    if (!removed) return { sourceKeys, removed: 0, final: null, refused: null }
    if (sourceKeys === 0 || !sweepPlausible(lakeRows, removed)) {
      return {
        sourceKeys, removed: 0, final: null,
        refused: `a fonte devolveu ${sourceKeys.toLocaleString('pt-BR')} chave(s) e a varredura removeria ` +
          `${removed.toLocaleString('pt-BR')} de ${lakeRows.toLocaleString('pt-BR')} linha(s) do lake — ` +
          'mais do que uma exclusão normal. Nada foi removido: confira a fonte e, se estiver certo, use a recarga completa.',
      }
    }

    // ── 3. Regrava sem as apagadas ───────────────────────────────────────
    // Mesma ordem da compactação: o arquivo novo entra ANTES de as partes
    // antigas saírem. Uma queda no meio deixa linha a mais, nunca a menos.
    await duckQuery(
      `copy (select * from read_parquet('${glob}') l where l.${k} is null or l.${k} in ${fonte})
         to '${tmp}' (format parquet, compression zstd)`,
    )
    const final = join(s.dir, `part-swept-${s.runId}.parquet`)
    renameSync(tmp, final)
    clearParquet(s.dir, final)
    return { sourceKeys, removed, final, refused: null }
  } finally {
    for (const f of [keysFile, tmp]) if (existsSync(f)) unlinkSync(f)
  }
}
