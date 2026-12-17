// Colunas novas na fonte (16/12/2026). A tabela de origem ganhou colunas e o
// conjunto não as publica. Antes, só dava para ver o aviso em Padronizar
// atualização e publicar pela API; quem precisava da coluna acabava apagando o
// conjunto e publicando outro (perdendo acessos, métricas e o que aponta para
// ele). Aqui o admin confere, o master publica e já relê a fonte para preencher
// as linhas que estavam no lake.
import { useState } from 'react'
import { Link } from 'react-router-dom'
import { AlertTriangle, Check, Columns3, Loader2, Plus, RefreshCw } from 'lucide-react'
import clsx from 'clsx'
import type { DatasetDetail } from '@datahub/shared'
import { api } from '@/lib/api'
import { useConfirm } from '@/components/Dialogs'

interface Coluna { name: string; dataType: string }
interface Diferenca { novas: Coluna[]; sumidas: string[] }

const SO_MASTER = 'Somente o administrador master mexe nos campos de uma fonte.'

export default function NewColumnsPanel({ dataset, isMaster, onChanged }: {
  dataset: DatasetDetail
  isMaster: boolean
  onChanged: () => void
}) {
  const confirm = useConfirm()
  const [conferindo, setConferindo] = useState(false)
  const [dif, setDif] = useState<Diferenca | null>(null)
  const [marcadas, setMarcadas] = useState<Set<string>>(new Set())
  const [busy, setBusy] = useState(false)
  const [erro, setErro] = useState<string | null>(null)
  const [publicadas, setPublicadas] = useState<string[] | null>(null)
  const [enfileirado, setEnfileirado] = useState<string | null>(null)

  const incremental = dataset.sync?.mode === 'incremental'

  async function conferir() {
    setConferindo(true)
    setErro(null)
    setPublicadas(null)
    setEnfileirado(null)
    try {
      const r = await api<Diferenca>(`/api/v1/datasets/${dataset.id}/source-columns`)
      setDif(r)
      setMarcadas(new Set(r.novas.map((c) => c.name)))
    } catch (e) {
      setErro(e instanceof Error ? e.message : 'Falha ao conferir as colunas da fonte.')
    } finally {
      setConferindo(false)
    }
  }

  async function publicar() {
    if (!marcadas.size) return
    setBusy(true)
    setErro(null)
    try {
      const r = await api<{ added: { sourceColumn: string }[] }>(
        `/api/v1/datasets/${dataset.id}/reconcile-fields`,
        { method: 'POST', body: JSON.stringify({ addColumns: [...marcadas] }) },
      )
      setPublicadas(r.added.map((a) => a.sourceColumn))
      setDif((d) => d && { ...d, novas: d.novas.filter((c) => !marcadas.has(c.name)) })
      setMarcadas(new Set())
      onChanged()
    } catch (e) {
      setErro(e instanceof Error ? e.message : 'Falha ao publicar as colunas.')
    } finally {
      setBusy(false)
    }
  }

  // Incremental: a carga normal só traz o que mudou, então as linhas que já
  // estão no lake ficariam com as colunas novas vazias. Relê a fonte inteira,
  // uma vez (o mesmo "Recarregar tudo" de Padronizar atualização). Snapshot já
  // relê tudo a cada carga: basta sincronizar.
  async function preencher() {
    if (incremental) {
      const ok = await confirm({
        title: `Recarregar "${dataset.name}"`,
        message:
          `O conjunto será lido INTEIRO da fonte (${(dataset.rowCount ?? 0).toLocaleString('pt-BR')} linhas hoje) ` +
          'e o conteúdo atual do lake será substituído, já com as colunas novas preenchidas.\n\n' +
          'Roda na fila (uma sincronização por vez no hub inteiro). Em tabela grande, prefira fora do ' +
          'horário de pico. Depois disso o conjunto continua incremental, como antes.',
        confirmLabel: 'Recarregar',
      })
      if (!ok) return
    }
    setBusy(true)
    setErro(null)
    try {
      await api(`/api/v1/datasets/${dataset.id}/${incremental ? 'reload' : 'sync'}`, { method: 'POST' })
      setEnfileirado(incremental
        ? 'Recarga completa na fila. Acompanhe no histórico de execuções, logo abaixo.'
        : 'Sincronização na fila. Acompanhe no histórico de execuções, logo abaixo.')
      onChanged()
    } catch (e) {
      setErro(e instanceof Error ? e.message : 'Falha ao enfileirar a carga.')
    } finally {
      setBusy(false)
    }
  }

  const alternar = (nome: string) => setMarcadas((s) => {
    const n = new Set(s)
    if (n.has(nome)) n.delete(nome)
    else n.add(nome)
    return n
  })

  const botao = 'flex h-[28px] items-center gap-1.5 rounded-lg border px-2.5 text-[11.5px] font-medium transition-colors disabled:opacity-50'

  return (
    <div className="mb-3">
      {!dif && (
        <button onClick={() => void conferir()} disabled={conferindo}
          className={clsx(botao, 'border-zinc-200 text-zinc-600 hover:bg-zinc-50 dark:border-zinc-800 dark:text-zinc-300 dark:hover:bg-zinc-800')}>
          {conferindo ? <Loader2 size={12} className="animate-spin" /> : <Columns3 size={12} />}
          Conferir colunas da fonte
        </button>
      )}

      {dif && (
        <div className="space-y-2 rounded-xl border border-zinc-200 bg-white p-3 shadow-card dark:border-zinc-800 dark:bg-zinc-950">
          <div className="flex items-center justify-between gap-2">
            <p className="text-[12px] font-semibold text-zinc-700 dark:text-zinc-200">Colunas da fonte</p>
            <button onClick={() => void conferir()} disabled={conferindo || busy}
              className="flex items-center gap-1 text-[11px] text-zinc-500 hover:text-accent disabled:opacity-50">
              {conferindo ? <Loader2 size={11} className="animate-spin" /> : <RefreshCw size={11} />}
              Conferir de novo
            </button>
          </div>

          {dif.novas.length === 0 && dif.sumidas.length === 0 && !publicadas && (
            <p className="flex items-center gap-1.5 text-[12px] text-zinc-500">
              <Check size={13} className="text-ok dark:text-ok-dark" /> Os campos já batem com a fonte.
            </p>
          )}

          {dif.novas.length > 0 && (
            <div>
              <p className="mb-1.5 text-[12px] text-zinc-600 dark:text-zinc-300">
                A fonte tem {dif.novas.length} coluna(s) que este conjunto ainda não publica. Marque as que quer trazer:
              </p>
              <ul className="grid gap-1 sm:grid-cols-2 lg:grid-cols-3">
                {dif.novas.map((c) => (
                  <li key={c.name}>
                    <label className="flex cursor-pointer items-center gap-2 rounded-md px-1.5 py-1 hover:bg-zinc-50 dark:hover:bg-zinc-900">
                      <input id={`coluna-${c.name}`} type="checkbox" checked={marcadas.has(c.name)}
                        onChange={() => alternar(c.name)} className="accent-accent" />
                      <span className="min-w-0 truncate font-mono text-[11.5px] text-zinc-800 dark:text-zinc-100">{c.name}</span>
                      <span className="shrink-0 text-[10.5px] text-zinc-400">{c.dataType}</span>
                    </label>
                  </li>
                ))}
              </ul>
              <button onClick={() => void publicar()} disabled={!isMaster || busy || !marcadas.size}
                title={isMaster ? undefined : SO_MASTER}
                className={clsx(botao, 'mt-2 border-accent/50 text-accent-ink hover:bg-accent-soft dark:text-accent')}>
                {busy ? <Loader2 size={12} className="animate-spin" /> : <Plus size={12} />}
                Publicar {marcadas.size} coluna(s)
              </button>
            </div>
          )}

          {publicadas && (
            <div className="rounded-lg border border-ok/30 bg-ok-soft p-2.5 dark:bg-ok/10">
              <p className="text-[12px] font-medium text-ok dark:text-ok-dark">
                {publicadas.length
                  ? `${publicadas.length} coluna(s) publicada(s): ${publicadas.join(', ')}.`
                  : 'Nenhuma coluna nova: elas já estavam publicadas ou não existem mais na fonte.'}
              </p>
              {publicadas.length > 0 && !enfileirado && (
                <>
                  <p className="mt-0.5 text-[11.5px] leading-relaxed text-zinc-600 dark:text-zinc-300">
                    {incremental
                      ? 'As linhas que já estão no lake ficam com elas vazias até reler a fonte inteira. A carga normal só traz o que mudou.'
                      : 'A próxima carga já traz as colunas novas em todas as linhas.'}
                  </p>
                  <button onClick={() => void preencher()} disabled={busy || (incremental && !isMaster)}
                    title={incremental && !isMaster ? 'Somente o administrador master recarrega uma fonte.' : undefined}
                    className={clsx(botao, 'mt-2 border-ok/40 text-ok hover:bg-ok/10 dark:text-ok-dark')}>
                    {busy ? <Loader2 size={12} className="animate-spin" /> : <RefreshCw size={12} />}
                    {incremental ? 'Recarregar tudo agora' : 'Sincronizar agora'}
                  </button>
                </>
              )}
              {enfileirado && <p className="mt-0.5 text-[11.5px] text-zinc-600 dark:text-zinc-300">{enfileirado}</p>}
            </div>
          )}

          {dif.sumidas.length > 0 && (
            <p className="flex items-start gap-1.5 text-[11.5px] leading-relaxed text-crit dark:text-crit-dark">
              <AlertTriangle size={13} className="mt-0.5 shrink-0" />
              <span>
                {dif.sumidas.length} campo(s) apontam para coluna que não existe mais na fonte
                ({dif.sumidas.join(', ')}), e a carga falha por isso. Remova em{' '}
                <Link to="/admin/autotune" className="underline">Padronizar atualização</Link>.
              </span>
            </p>
          )}

          {erro && <p className="text-[11.5px] text-crit dark:text-crit-dark">{erro}</p>}
        </div>
      )}
      {!dif && erro && <p className="mt-1 text-[11.5px] text-crit dark:text-crit-dark">{erro}</p>}
    </div>
  )
}
