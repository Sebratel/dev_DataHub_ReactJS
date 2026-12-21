// Filtros do notebook, como os widgets do Databricks: no SQL o valor variável
// é `:nome`; aqui no topo cada filtro vira um campo. Trocar o valor roda de
// novo as células que o usam — quem só lê troca o plano sem abrir o SQL.
//
// Duas partes:
//  - NotebookFilterBar: os campos (todo mundo vê e usa);
//  - FiltersDialog: criar e editar a definição (só quem edita o notebook).
//
// O valor escolhido vai para a URL (`?f.plano=…`), não para o banco: cada
// pessoa olha o seu recorte, e o link já abre filtrado.
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { AlertTriangle, ChevronDown, Filter, Plus, Trash2, X } from 'lucide-react'
import clsx from 'clsx'
import type { NotebookParam, NotebookParamType } from '@datahub/shared'
import { NOTEBOOK_PARAM_NAME, NOTEBOOK_MAX_PARAMS } from '@datahub/shared'

export type FilterValue = string | string[]

const TIPO_LABEL: Record<NotebookParamType, string> = { text: 'Texto', number: 'Número', date: 'Data' }
const temLista = (p: NotebookParam) => !!(p.options?.length || p.optionsSql)
const rotulo = (p: NotebookParam) => p.label || p.name

const campo = 'h-7 rounded-sm border border-zinc-200 bg-white px-2 text-[11.5px] outline-none focus:border-accent dark:border-zinc-700 dark:bg-zinc-900'

// ── Barra ────────────────────────────────────────────────────────────────
export function NotebookFilterBar({
  params, values, options, optionsError, missing, canEdit, onChange, onEdit, onCreate,
}: {
  params: NotebookParam[]
  values: Record<string, FilterValue>
  /** Escolhas de cada filtro de lista (fixas ou da consulta). */
  options: Record<string, string[] | null>
  optionsError: Record<string, string>
  /** `:nome` citado em alguma célula sem filtro definido. */
  missing: string[]
  canEdit: boolean
  onChange: (name: string, v: FilterValue) => void
  onEdit: () => void
  onCreate: (name: string) => void
}) {
  if (!params.length && !missing.length) return null
  return (
    <div className="mt-2 flex flex-wrap items-end gap-x-3 gap-y-2 rounded-sm border border-zinc-200 bg-white px-3 py-2 dark:border-zinc-800 dark:bg-zinc-900">
      <span className="flex h-7 items-center gap-1 text-[10.5px] font-semibold uppercase tracking-wider text-zinc-400">
        <Filter size={11} /> Filtros
      </span>
      {params.map((p) => (
        // div, não label: a lista de várias escolhas tem os próprios labels.
        <div key={p.name} className="flex min-w-0 flex-col gap-0.5">
          <span className="text-[10px] font-medium text-zinc-500" title={`:${p.name} no SQL`}>{rotulo(p)}</span>
          <Controle
            p={p}
            value={values[p.name] ?? (p.multiple ? [] : '')}
            options={options[p.name] ?? null}
            erro={optionsError[p.name]}
            onChange={(v) => onChange(p.name, v)}
          />
        </div>
      ))}
      {missing.map((m) => (
        <span key={m} className="flex h-7 items-center gap-1.5 rounded-sm border border-warn/40 bg-warn-soft px-2 text-[11px] text-zinc-700 dark:bg-warn/10 dark:text-zinc-300">
          <AlertTriangle size={11} className="text-warn dark:text-warn-dark" />
          <code className="font-mono">:{m}</code> está no SQL sem filtro
          {canEdit && (
            <button onClick={() => onCreate(m)} className="font-medium text-info hover:underline dark:text-info-dark">criar</button>
          )}
        </span>
      ))}
      {canEdit && (
        <button onClick={onEdit}
          className="ml-auto flex h-7 items-center gap-1 rounded-sm border border-zinc-200 px-2 text-[11px] font-medium text-zinc-600 hover:border-zinc-300 dark:border-zinc-700 dark:text-zinc-300">
          Editar filtros
        </button>
      )}
    </div>
  )
}

function Controle({ p, value, options, erro, onChange }: {
  p: NotebookParam; value: FilterValue; options: string[] | null; erro?: string; onChange: (v: FilterValue) => void
}) {
  if (temLista(p)) {
    if (erro) return <span className="flex h-7 items-center text-[11px] text-crit dark:text-crit-dark" title={erro}>lista com erro</span>
    if (p.multiple) {
      return <MultiEscolha options={options} selected={Array.isArray(value) ? value : value ? [value] : []} onChange={onChange} />
    }
    const atual = Array.isArray(value) ? value[0] ?? '' : value
    return (
      <select value={atual} onChange={(e) => onChange(e.target.value)} className={clsx(campo, 'max-w-[260px] pr-6')}>
        <option value="">Todos</option>
        {/* Valor que veio da URL e não está na lista continua escolhível. */}
        {atual && !(options ?? []).includes(atual) && <option value={atual}>{atual}</option>}
        {(options ?? []).map((o) => <option key={o} value={o}>{o}</option>)}
        {options === null && <option disabled>carregando…</option>}
      </select>
    )
  }
  return <Livre p={p} value={Array.isArray(value) ? value[0] ?? '' : value} onChange={onChange} />
}

// Texto e número aplicam no Enter ou ao sair do campo: rodar a cada tecla
// dispararia uma consulta por letra digitada.
function Livre({ p, value, onChange }: { p: NotebookParam; value: string; onChange: (v: string) => void }) {
  const [draft, setDraft] = useState(value)
  useEffect(() => setDraft(value), [value])
  if (p.type === 'date') {
    return <input type="date" value={value} onChange={(e) => onChange(e.target.value)} className={clsx(campo, 'w-[136px]')} />
  }
  const aplica = () => { if (draft !== value) onChange(draft) }
  return (
    <input
      value={draft}
      inputMode={p.type === 'number' ? 'decimal' : undefined}
      placeholder={p.type === 'number' ? '0' : 'Todos'}
      onChange={(e) => setDraft(e.target.value)}
      onBlur={aplica}
      onKeyDown={(e) => { if (e.key === 'Enter') aplica() }}
      className={clsx(campo, p.type === 'number' ? 'w-[100px]' : 'w-[180px]')}
    />
  )
}

function MultiEscolha({ options, selected, onChange }: {
  options: string[] | null; selected: string[]; onChange: (v: string[]) => void
}) {
  const [open, setOpen] = useState(false)
  const [busca, setBusca] = useState('')
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!open) return
    const fora = (e: MouseEvent) => { if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false) }
    document.addEventListener('mousedown', fora)
    return () => document.removeEventListener('mousedown', fora)
  }, [open])
  const lista = (options ?? []).filter((o) => o.toLowerCase().includes(busca.toLowerCase()))
  const resumo = !selected.length ? 'Nenhum'
    : options && selected.length === options.length ? 'Todos'
      : selected.length === 1 ? selected[0] : `${selected.length} escolhidos`
  return (
    <div ref={ref} className="relative">
      <button onClick={(e) => { e.preventDefault(); setOpen((v) => !v) }}
        className={clsx(campo, 'flex max-w-[260px] items-center gap-1.5')}>
        <span className="min-w-0 flex-1 truncate text-left">{resumo}</span>
        <ChevronDown size={11} className="shrink-0 text-zinc-400" />
      </button>
      {open && (
        <div className="absolute z-30 mt-1 w-64 rounded-sm border border-zinc-200 bg-white p-1.5 shadow-card-lg dark:border-zinc-700 dark:bg-zinc-900">
          <input value={busca} onChange={(e) => setBusca(e.target.value)} placeholder="Buscar…" autoFocus
            className={clsx(campo, 'mb-1 w-full')} />
          <div className="mb-1 flex gap-2 px-1 text-[10.5px]">
            <button onClick={() => onChange(options ?? [])} className="text-info hover:underline dark:text-info-dark">marcar todos</button>
            <button onClick={() => onChange([])} className="text-zinc-500 hover:underline">limpar</button>
          </div>
          <div className="max-h-60 overflow-auto">
            {options === null && <p className="p-1.5 text-[11px] text-zinc-400">carregando…</p>}
            {lista.map((o) => (
              <label key={o} className="flex cursor-pointer items-center gap-2 rounded-sm px-1.5 py-1 text-[11.5px] hover:bg-zinc-100 dark:hover:bg-zinc-800">
                <input type="checkbox" checked={selected.includes(o)}
                  onChange={(e) => onChange(e.target.checked ? [...selected, o] : selected.filter((s) => s !== o))} />
                <span className="truncate">{o}</span>
              </label>
            ))}
            {options !== null && !lista.length && <p className="p-1.5 text-[11px] text-zinc-400">Nada encontrado.</p>}
          </div>
        </div>
      )}
    </div>
  )
}

// ── Editor ───────────────────────────────────────────────────────────────
type Fonte = 'livre' | 'fixa' | 'consulta'
interface Rascunho {
  name: string
  label: string
  type: NotebookParamType
  fonte: Fonte
  options: string
  optionsSql: string
  multiple: boolean
  default: string
}

const paraRascunho = (p: NotebookParam): Rascunho => ({
  name: p.name,
  label: p.label ?? '',
  type: p.type,
  fonte: p.optionsSql ? 'consulta' : p.options?.length ? 'fixa' : 'livre',
  options: (p.options ?? []).join('\n'),
  optionsSql: p.optionsSql ?? '',
  multiple: !!p.multiple,
  default: Array.isArray(p.default) ? p.default.join('\n') : p.default ?? '',
})

function paraParam(r: Rascunho): NotebookParam {
  const multiple = r.fonte !== 'livre' && r.multiple
  const defs = r.default.split('\n').map((s) => s.trim()).filter(Boolean)
  return {
    name: r.name.trim().replace(/^:/, '').toLowerCase(),
    type: r.type,
    ...(r.label.trim() ? { label: r.label.trim() } : {}),
    ...(r.fonte === 'fixa' ? { options: r.options.split('\n').map((s) => s.trim()).filter(Boolean) } : {}),
    ...(r.fonte === 'consulta' && r.optionsSql.trim() ? { optionsSql: r.optionsSql.trim() } : {}),
    ...(multiple ? { multiple } : {}),
    ...(defs.length ? { default: multiple ? defs : defs[0] } : {}),
  }
}

export const novoFiltro = (name = ''): NotebookParam => ({ name, type: 'text' })

export function FiltersDialog({ params, usedNames, onSave, onClose }: {
  params: NotebookParam[]
  /** Nomes citados nas células — para avisar filtro sem uso. */
  usedNames: string[]
  onSave: (params: NotebookParam[]) => void
  onClose: () => void
}) {
  const [linhas, setLinhas] = useState<Rascunho[]>(() => params.map(paraRascunho))
  const [erro, setErro] = useState<string | null>(null)
  const muda = (i: number, patch: Partial<Rascunho>) => setLinhas((ls) => ls.map((l, j) => (j === i ? { ...l, ...patch } : l)))

  function salvar() {
    const out = linhas.map(paraParam)
    const nomes = new Set<string>()
    for (const p of out) {
      if (!NOTEBOOK_PARAM_NAME.test(p.name)) {
        return setErro(`Nome "${p.name || '(vazio)'}": só letras sem acento, números e "_", começando por letra.`)
      }
      if (nomes.has(p.name)) return setErro(`Há dois filtros chamados :${p.name}.`)
      nomes.add(p.name)
      if (p.type === 'number') {
        for (const d of [p.default ?? []].flat()) {
          if (!/^-?\d+([.,]\d+)?$/.test(d)) return setErro(`O padrão de :${p.name} não é número: "${d}".`)
        }
      }
    }
    onSave(out)
  }

  const usados = new Set(usedNames)
  return (
    <div className="fixed inset-0 z-40 flex items-center justify-center bg-black/40 p-3 animate-fade-in" onClick={onClose}>
      <div className="flex max-h-[90vh] w-full max-w-3xl flex-col rounded-2xl bg-white p-3.5 shadow-card-lg dark:bg-zinc-900" onClick={(e) => e.stopPropagation()}>
        <div className="mb-2 flex items-center justify-between">
          <h2 className="text-[14px] font-semibold">Filtros do notebook</h2>
          <button onClick={onClose} className="text-zinc-400 hover:text-zinc-700 dark:hover:text-zinc-200"><X size={16} /></button>
        </div>
        <p className="mb-3 text-[11.5px] leading-relaxed text-zinc-500">
          No SQL, escreva <code className="font-mono">:nome</code> onde o valor entra. Vazio vira NULL — para ter
          a opção <b>Todos</b>, use <code className="font-mono">(:plano is null or plano = :plano)</code>.
          Com várias escolhas, use <code className="font-mono">plano in (:planos)</code>.
        </p>

        <div className="min-h-0 flex-1 overflow-y-auto">
          {linhas.length === 0 && (
            <p className="py-6 text-center text-[11.5px] text-zinc-500">Nenhum filtro ainda.</p>
          )}
          {linhas.map((l, i) => (
            <div key={i} className="mb-2 rounded-sm border border-zinc-200 p-2.5 dark:border-zinc-800">
              <div className="grid grid-cols-[1fr_1fr_110px_180px_auto] items-end gap-2">
                <Rotulado label="Nome no SQL">
                  <div className="flex items-center">
                    <span className="mr-0.5 font-mono text-[12px] text-zinc-400">:</span>
                    <input value={l.name} onChange={(e) => muda(i, { name: e.target.value })} className={clsx(campo, 'w-full font-mono')} placeholder="plano" />
                  </div>
                </Rotulado>
                <Rotulado label="Rótulo">
                  <input value={l.label} onChange={(e) => muda(i, { label: e.target.value })} className={clsx(campo, 'w-full')} placeholder="Plano de acesso" />
                </Rotulado>
                <Rotulado label="Tipo">
                  <select value={l.type} onChange={(e) => muda(i, { type: e.target.value as NotebookParamType })} className={clsx(campo, 'w-full')}>
                    {(Object.keys(TIPO_LABEL) as NotebookParamType[]).map((t) => <option key={t} value={t}>{TIPO_LABEL[t]}</option>)}
                  </select>
                </Rotulado>
                <Rotulado label="Valores">
                  <select value={l.fonte} onChange={(e) => muda(i, { fonte: e.target.value as Fonte })} className={clsx(campo, 'w-full')}>
                    <option value="livre">Digitado</option>
                    <option value="fixa">Lista fixa</option>
                    <option value="consulta">Lista de uma consulta</option>
                  </select>
                </Rotulado>
                <button onClick={() => setLinhas((ls) => ls.filter((_, j) => j !== i))} title="Remover filtro"
                  className="mb-0.5 rounded p-1 text-zinc-400 hover:bg-crit-soft hover:text-crit dark:hover:bg-crit/15">
                  <Trash2 size={13} />
                </button>
              </div>

              {l.fonte === 'fixa' && (
                <Rotulado label="Escolhas (uma por linha)" className="mt-2">
                  <textarea value={l.options} onChange={(e) => muda(i, { options: e.target.value })} rows={3}
                    className="w-full rounded-sm border border-zinc-200 bg-white px-2 py-1 text-[11.5px] outline-none focus:border-accent dark:border-zinc-700 dark:bg-zinc-900" />
                </Rotulado>
              )}
              {l.fonte === 'consulta' && (
                <Rotulado label="Consulta — a 1ª coluna vira a lista" className="mt-2">
                  <textarea value={l.optionsSql} onChange={(e) => muda(i, { optionsSql: e.target.value })} rows={2} spellCheck={false}
                    placeholder="select distinct plano from prata_voalle_contratos order by 1"
                    className="w-full rounded-sm border border-zinc-200 bg-white px-2 py-1 font-mono text-[11px] outline-none focus:border-accent dark:border-zinc-700 dark:bg-zinc-900" />
                </Rotulado>
              )}

              <div className="mt-2 flex flex-wrap items-end gap-3">
                <Rotulado label={l.multiple && l.fonte !== 'livre' ? 'Padrão (um por linha)' : 'Padrão'}>
                  {l.multiple && l.fonte !== 'livre' ? (
                    <textarea value={l.default} onChange={(e) => muda(i, { default: e.target.value })} rows={3}
                      className="w-[260px] rounded-sm border border-zinc-200 bg-white px-2 py-1 text-[11.5px] outline-none focus:border-accent dark:border-zinc-700 dark:bg-zinc-900" />
                  ) : (
                    <input type={l.type === 'date' ? 'date' : 'text'} value={l.default}
                      onChange={(e) => muda(i, { default: e.target.value })} placeholder="vazio = Todos"
                      className={clsx(campo, 'w-[200px]')} />
                  )}
                </Rotulado>
                {l.fonte !== 'livre' && (
                  <label className="flex h-7 items-center gap-1.5 text-[11.5px] text-zinc-600 dark:text-zinc-300">
                    <input type="checkbox" checked={l.multiple} onChange={(e) => muda(i, { multiple: e.target.checked })} />
                    Várias escolhas
                  </label>
                )}
                {l.name && !usados.has(l.name.trim().replace(/^:/, '').toLowerCase()) && (
                  <span className="flex h-7 items-center gap-1 text-[11px] text-warn dark:text-warn-dark">
                    <AlertTriangle size={11} /> nenhuma célula usa :{l.name.trim().replace(/^:/, '')}
                  </span>
                )}
              </div>
            </div>
          ))}
        </div>

        {erro && <p className="mt-2 text-[11.5px] text-crit dark:text-crit-dark">{erro}</p>}
        <div className="mt-3 flex items-center gap-2">
          <button onClick={() => setLinhas((ls) => [...ls, paraRascunho(novoFiltro())])}
            disabled={linhas.length >= NOTEBOOK_MAX_PARAMS}
            className="flex items-center gap-1 rounded-lg border border-dashed border-zinc-300 px-2.5 py-1.5 text-[11.5px] font-medium text-zinc-600 hover:border-accent disabled:opacity-50 dark:border-zinc-700 dark:text-zinc-300">
            <Plus size={12} /> Filtro
          </button>
          <div className="flex-1" />
          <button onClick={onClose} className="rounded-lg px-3 py-1.5 text-[11.5px] text-zinc-500 hover:text-zinc-900 dark:hover:text-zinc-100">Cancelar</button>
          <button onClick={salvar} className="rounded-lg bg-accent px-3 py-1.5 text-[11.5px] font-semibold text-zinc-950 hover:bg-accent-hover">Salvar filtros</button>
        </div>
      </div>
    </div>
  )
}

function Rotulado({ label, className, children }: { label: string; className?: string; children: ReactNode }) {
  return (
    <div className={clsx('flex min-w-0 flex-col gap-0.5', className)}>
      <span className="text-[10px] font-medium text-zinc-500">{label}</span>
      {children}
    </div>
  )
}
