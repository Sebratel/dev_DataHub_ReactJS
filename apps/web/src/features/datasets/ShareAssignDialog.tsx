// Compartilha vários conjuntos de uma vez, como o "Agendar atualização": a
// seleção do catálogo recebe o mesmo acesso — um time, uma pessoa, ou a empresa
// inteira. Tirar acesso continua no diálogo de Acessos de cada conjunto: é
// caso a caso, e desfazer em lote o que foi dado um a um apagaria exceções.
import { useEffect, useState } from 'react'
import { X, Loader2, UsersRound, Mail, Users } from 'lucide-react'
import { api } from '@/lib/api'

type Mode = 'team' | 'email' | 'tenant'
interface TeamOpt { id: string; name: string }
interface GrantResult { granted: number; alreadyOpen: number; notFound: number }
interface VisibilityResult { changed: number; unchanged: number; notFound: number }

const conjuntos = (n: number) => `${n} ${n === 1 ? 'conjunto' : 'conjuntos'}`
const naoAchados = (n: number) => (n === 1 ? '1 não foi encontrado.' : `${n} não foram encontrados.`)

const MODES: Array<{ m: Mode; icon: typeof Users; label: string }> = [
  { m: 'team', icon: UsersRound, label: 'Time' },
  { m: 'email', icon: Mail, label: 'Pessoa' },
  { m: 'tenant', icon: Users, label: 'Toda a empresa' },
]

export default function ShareAssignDialog({
  datasetIds, onClose, onApplied,
}: {
  datasetIds: string[]
  onClose: () => void
  onApplied: () => void
}) {
  const [teams, setTeams] = useState<TeamOpt[] | null>(null)
  const [mode, setMode] = useState<Mode>('team')
  const [teamId, setTeamId] = useState('')
  const [email, setEmail] = useState('')
  const [canExport, setCanExport] = useState(true)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  // Só aparece quando parte do lote ficou de fora; sem ressalva, fecha direto.
  const [summary, setSummary] = useState<string | null>(null)

  useEffect(() => {
    api<{ teams: TeamOpt[] }>('/api/v1/admin/teams')
      .then((r) => {
        setTeams(r.teams)
        if (r.teams.length) setTeamId(r.teams[0].id)
        else setMode('email')
      })
      .catch(() => { setTeams([]); setMode('email') })
  }, [])

  const valid = mode === 'team' ? !!teamId : mode === 'email' ? /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim()) : true

  async function apply() {
    setBusy(true)
    setError(null)
    try {
      const notes: string[] = []
      if (mode === 'tenant') {
        const r = await api<VisibilityResult>('/api/v1/admin/datasets/visibility/bulk', {
          method: 'POST', body: JSON.stringify({ datasetIds, visibility: 'tenant' }),
        })
        if (r.unchanged) notes.push(r.unchanged === 1 ? '1 já estava aberto a toda a empresa.' : `${r.unchanged} já estavam abertos a toda a empresa.`)
        if (r.notFound) notes.push(naoAchados(r.notFound))
        if (notes.length) notes.unshift(`${conjuntos(r.changed)} ${r.changed === 1 ? 'publicado' : 'publicados'} para a empresa.`)
      } else {
        const body = mode === 'team'
          ? { datasetIds, teamId, canExport }
          : { datasetIds, email: email.trim().toLowerCase(), canExport }
        const r = await api<GrantResult>('/api/v1/admin/datasets/grants/bulk', { method: 'POST', body: JSON.stringify(body) })
        if (r.alreadyOpen) {
          notes.push(r.alreadyOpen === 1
            ? '1 já estava aberto a toda a empresa e ficou como estava.'
            : `${r.alreadyOpen} já estavam abertos a toda a empresa e ficaram como estavam.`)
        }
        if (r.notFound) notes.push(naoAchados(r.notFound))
        if (notes.length) notes.unshift(`Acesso concedido em ${conjuntos(r.granted)}.`)
      }
      onApplied()
      if (notes.length) setSummary(notes.join(' '))
      else onClose()
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Falha ao compartilhar.')
    } finally {
      setBusy(false)
    }
  }

  const inp = 'w-full rounded-lg border border-zinc-200 bg-white px-3 py-2 text-sm outline-none focus:border-accent dark:border-zinc-700 dark:bg-zinc-950'

  return (
    <div className="fixed inset-0 z-40 flex items-center justify-center bg-black/40 p-3" onClick={onClose}>
      <div role="dialog" aria-label="Compartilhar conjuntos"
        className="w-full max-w-md rounded-2xl bg-white p-3.5 shadow-xl dark:bg-zinc-900" onClick={(e) => e.stopPropagation()}>
        <div className="mb-4 flex items-center justify-between">
          <h2 className="font-semibold">Compartilhar</h2>
          <button onClick={onClose} aria-label="Fechar" className="text-zinc-400 hover:text-zinc-700 dark:hover:text-zinc-200"><X size={17} /></button>
        </div>

        {summary ? (
          <div className="grid gap-3">
            <p className="text-sm text-zinc-600 dark:text-zinc-300">{summary}</p>
            <button onClick={onClose}
              className="rounded-lg bg-accent px-4 py-2 text-sm font-medium text-zinc-950 hover:bg-accent-hover">
              Fechar
            </button>
          </div>
        ) : (
          <>
            <p className="mb-3 text-xs text-zinc-500">
              Aplicando a <strong>{datasetIds.length}</strong> conjunto(s) selecionado(s).
            </p>

            {teams === null ? (
              <p className="text-sm text-zinc-500">Carregando…</p>
            ) : (
              <div className="grid gap-3">
                <div className="flex gap-1">
                  {MODES.map(({ m, icon: Icon, label }) => (
                    <button key={m} onClick={() => setMode(m)} type="button" aria-pressed={mode === m}
                      className={`flex flex-1 items-center justify-center gap-1.5 rounded-lg border px-2 py-1.5 text-xs ${mode === m
                        ? 'border-accent bg-accent-soft dark:bg-zinc-800'
                        : 'border-zinc-200 dark:border-zinc-700'}`}>
                      <Icon size={13} /> {label}
                    </button>
                  ))}
                </div>

                {mode === 'team' && (
                  <label className="text-sm">
                    <span className="mb-1 block text-xs text-zinc-500">Time</span>
                    <select value={teamId} onChange={(e) => setTeamId(e.target.value)} className={inp}>
                      {teams.length === 0 && <option value="">Nenhum time criado</option>}
                      {teams.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
                    </select>
                  </label>
                )}
                {mode === 'email' && (
                  <label className="text-sm">
                    <span className="mb-1 block text-xs text-zinc-500">E-mail</span>
                    <input value={email} onChange={(e) => setEmail(e.target.value)} autoFocus
                      onKeyDown={(e) => e.key === 'Enter' && valid && !busy && void apply()}
                      placeholder="email@sebratel.com.br" className={inp} />
                  </label>
                )}
                {mode === 'tenant' ? (
                  <p className="text-xs text-zinc-500">
                    Qualquer pessoa da empresa passa a ver estes conjuntos. Campos sensíveis seguem mascarados.
                  </p>
                ) : (
                  <label className="flex items-center gap-1.5 text-xs text-zinc-500">
                    <input type="checkbox" checked={canExport} onChange={(e) => setCanExport(e.target.checked)} />
                    Pode exportar (CSV/Excel)
                  </label>
                )}

                {error && <p className="text-sm text-red-500">{error}</p>}

                <button onClick={() => void apply()} disabled={busy || !valid}
                  className="flex items-center justify-center gap-2 rounded-lg bg-accent px-4 py-2 text-sm font-medium text-zinc-950 hover:bg-accent-hover disabled:opacity-50">
                  {busy && <Loader2 size={14} className="animate-spin" />}
                  {mode === 'tenant' ? 'Publicar para a empresa' : 'Conceder acesso'}
                </button>
              </div>
            )}
          </>
        )}
      </div>
    </div>
  )
}
