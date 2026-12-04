// Assistente IA — chat estilo ChatGPT sobre o catálogo/lake. A resposta chega
// por SSE: eventos 'tool' viram indicadores de progresso, 'chart' renderiza
// gráficos (mesmo componente dos dashboards) e 'done' traz o texto final.
import { useEffect, useRef, useState } from 'react'
import { Sparkles, Send, Plus, Trash2, Loader2, Search, Database, BarChart3, ChevronDown, ChevronRight, AlertTriangle, NotebookPen } from 'lucide-react'
import clsx from 'clsx'
import { Link } from 'react-router-dom'
import type { Widget, WidgetType, QueryFilter, Aggregation } from '@datahub/shared'
import { api } from '@/lib/api'
import { useAuthStore } from '@/store/authStore'
import { currentToken } from '@/store/authProvider'
import { useConfirm } from '@/components/Dialogs'
import WidgetCard from '@/features/dashboards/WidgetCard'
import Markdown from '@/features/notebooks/markdown'

/** `running`: a resposta desta conversa ainda está sendo produzida no servidor. */
interface Conversation { id: string; title: string; running?: boolean }
interface ChartDef {
  type: WidgetType; title: string; datasetSlug: string
  dimension: string | null
  metric: { metric: string } | { field: string; agg: Aggregation }
  filters: QueryFilter[]
}
/**
 * Um passo do raciocínio: qual tool, sobre o quê, o que foi tentado (filtros,
 * busca de valores), quantas linhas voltaram e, se deu erro, o motivo.
 * Conversas antigas só têm os três primeiros campos.
 */
interface TraceStep {
  name: string
  alvo: string | null
  erro: boolean
  detalhe?: string | null
  linhas?: number | null
  motivo?: string | null
  sql?: string | null
}

interface NotebookRef { slug: string; name: string }

interface ChatMessage {
  id: string
  role: 'user' | 'assistant'
  content: string
  charts?: ChartDef[]
  progress?: string[] // indicadores enquanto a IA trabalha
  // O rastro SOBREVIVE à resposta. Antes o progresso era descartado no
  // instante em que o texto final chegava — e era justamente quando ele
  // passava a importar, porque "atingi o limite" sem dizer onde travou não
  // deixa ninguém investigar nada.
  trace?: TraceStep[]
  limitReached?: boolean
  notebooks?: NotebookRef[]
  /**
   * 'running': o servidor ainda está produzindo a resposta — mesmo que ninguém
   * esteja olhando (04/12/2026: sair da tela não para mais a resposta). A tela
   * mostra o andamento gravado e confere de novo até terminar.
   */
  status?: 'running' | 'done' | 'error'
}

interface MensagemDaApi {
  id: string; role: 'user' | 'assistant'; content: string
  chart: ChartDef[] | null; trace: TraceStep[] | null; status?: ChatMessage['status']
}

function daApi(m: MensagemDaApi): ChatMessage {
  return {
    id: m.id, role: m.role, content: m.content,
    charts: m.chart ?? undefined,
    trace: m.trace?.length ? m.trace : undefined,
    // Conversa reaberta: o rastro já cumpriu o papel de alerta, então vem
    // fechado. Quem quer investigar abre.
    limitReached: false,
    status: m.status ?? 'done',
  }
}

// A conversa aberta sobrevive a sair e voltar para a tela (na mesma aba): é
// assim que quem saiu no meio de uma resposta a encontra de novo. Conveniência
// de quem está olhando — se o navegador recusar o storage, a tela só abre vazia.
const CHAVE_CONVERSA = 'datahub-ia-conversa'
function lerConversaSalva(): string | null {
  try { return sessionStorage.getItem(CHAVE_CONVERSA) } catch { return null }
}
function salvarConversa(id: string | null): void {
  try {
    if (id) sessionStorage.setItem(CHAVE_CONVERSA, id)
    else sessionStorage.removeItem(CHAVE_CONVERSA)
  } catch { /* sem storage: segue sem lembrar */ }
}

// Intervalo para conferir uma resposta que roda sem a conexão ao vivo.
const CONFERIR_A_CADA_MS = 2500

const TOOL_LABEL: Record<string, { icon: typeof Search; label: string }> = {
  search_datasets: { icon: Search, label: 'Procurando conjuntos de dados…' },
  get_dataset_schema: { icon: Database, label: 'Entendendo o conjunto…' },
  list_field_values: { icon: Search, label: 'Conferindo como os valores estão gravados…' },
  run_query: { icon: Database, label: 'Consultando o lake…' },
  run_sql: { icon: Database, label: 'Consultando o lake…' },
  render_chart: { icon: BarChart3, label: 'Montando o gráfico…' },
  create_notebook: { icon: NotebookPen, label: 'Salvando a análise como notebook…' },
}

// O que aparece enquanto a IA trabalha: o rótulo da ferramenta e, quando há,
// o alvo ou o objetivo que ela mesma declarou ("Consultando: base ativa por PF/PJ").
function rotuloDoPasso(name: string, input: Record<string, unknown> | undefined): string {
  const base = TOOL_LABEL[name]?.label ?? `Executando ${name}…`
  if (name === 'run_sql' && input?.objetivo) return `Consultando: ${String(input.objetivo)}`
  if (name === 'get_dataset_schema' && input?.slug) return `Entendendo ${String(input.slug)}…`
  return base
}

// Rótulo curto do passo, COM o alvo: "run_query · db-senior-collaborators".
// Sem o alvo, oito linhas iguais não distinguem laço de garimpo.
const PASSO_LABEL: Record<string, string> = {
  search_datasets: 'Buscou conjuntos',
  get_dataset_schema: 'Abriu',
  list_field_values: 'Viu os valores de',
  run_query: 'Consultou',
  run_sql: 'Consultou (SQL)',
  render_chart: 'Montou gráfico de',
  create_notebook: 'Salvou',
}

function chartToWidget(c: ChartDef, i: number): Widget {
  return {
    id: `ai-${i}`, tabId: '', title: c.title, type: c.type, datasetId: '', datasetSlug: c.datasetSlug,
    dimension: c.dimension, metric: c.metric, filters: c.filters ?? [], size: 'md',
    layout: null, style: null, spec: null, sortOrder: i,
  }
}

export default function AiPage() {
  const user = useAuthStore((s) => s.user)
  const confirm = useConfirm()
  const [conversations, setConversations] = useState<Conversation[]>([])
  const [activeId, setActiveId] = useState<string | null>(null)
  const [messages, setMessages] = useState<ChatMessage[]>([])
  const [input, setInput] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const bottomRef = useRef<HTMLDivElement>(null)
  // A conexão ao vivo da pergunta em curso. Sair da tela a fecha — e a
  // resposta segue no servidor; ao voltar, a conversa mostra o andamento.
  const streamRef = useRef<AbortController | null>(null)
  const ativoRef = useRef<string | null>(null)
  useEffect(() => { ativoRef.current = activeId }, [activeId])
  useEffect(() => () => streamRef.current?.abort(), [])

  const recarregarLista = () => {
    api<{ conversations: Conversation[] }>('/api/v1/ai/conversations')
      .then((r) => setConversations(r.conversations)).catch(() => {})
  }

  useEffect(() => {
    api<{ conversations: Conversation[] }>('/api/v1/ai/conversations')
      .then((r) => {
        setConversations(r.conversations)
        // Voltou para a tela: reabre a conversa de antes — é onde está a
        // resposta que continuou rodando.
        const salva = lerConversaSalva()
        if (salva && r.conversations.some((c) => c.id === salva)) void openConversation(salva)
      })
      .catch(() => {})
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: 'smooth' })
  }, [messages])

  /** `silencioso`: conferência de andamento — não troca a conversa nem mostra erro. */
  async function openConversation(id: string, silencioso = false) {
    if (!silencioso) {
      setActiveId(id)
      setError(null)
      salvarConversa(id)
    }
    try {
      const r = await api<{ messages: MensagemDaApi[] }>(`/api/v1/ai/conversations/${id}`)
      // a pessoa trocou de conversa enquanto a conferência ia e voltava
      if (silencioso && ativoRef.current !== id) return
      setMessages(r.messages.map(daApi))
    } catch (e) {
      if (!silencioso) setError(e instanceof Error ? e.message : 'Falha ao carregar conversa.')
    }
  }

  // Resposta rodando sem a conexão ao vivo (a pessoa saiu e voltou, ou a
  // conexão caiu): confere a conversa até ela terminar.
  const respondendo = messages.some((m) => m.status === 'running')
  useEffect(() => {
    if (!activeId || busy || !respondendo) return undefined
    const t = setInterval(() => { void openConversation(activeId, true) }, CONFERIR_A_CADA_MS)
    return () => clearInterval(t)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeId, busy, respondendo])
  // Terminou: a lista tira o "respondendo" da conversa.
  const estavaRespondendo = useRef(false)
  useEffect(() => {
    if (estavaRespondendo.current && !respondendo) recarregarLista()
    estavaRespondendo.current = respondendo
  }, [respondendo])

  async function newConversation(): Promise<string | null> {
    try {
      const r = await api<{ id: string; title: string }>('/api/v1/ai/conversations', { method: 'POST' })
      setConversations((c) => [{ id: r.id, title: r.title }, ...c])
      setActiveId(r.id)
      salvarConversa(r.id)
      setMessages([])
      return r.id
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Falha ao criar conversa.')
      return null
    }
  }

  async function removeConversation(id: string) {
    if (!(await confirm({ title: 'Excluir conversa', message: 'Excluir esta conversa?', danger: true, confirmLabel: 'Excluir' }))) return
    await api(`/api/v1/ai/conversations/${id}`, { method: 'DELETE' }).catch(() => {})
    setConversations((c) => c.filter((x) => x.id !== id))
    if (activeId === id) { setActiveId(null); setMessages([]); salvarConversa(null) }
  }

  async function send() {
    const text = input.trim()
    if (!text || busy || respondendo) return
    let convId = activeId
    if (!convId) {
      convId = await newConversation()
      if (!convId) return
    }
    setInput('')
    setBusy(true)
    setError(null)
    setMessages((m) => [...m, { id: `u-${m.length}`, role: 'user', content: text }])
    // Id provisório até o servidor dizer qual é o da resposta ('started').
    let pendingId = `a-pending`
    setMessages((m) => [...m, { id: pendingId, role: 'assistant', content: '', progress: [], status: 'running' }])
    const ctrl = new AbortController()
    streamRef.current = ctrl
    let respostaNoServidor = false
    let terminou = false

    try {
      // Passa pela fachada: no modo Firebase o token é renovado sob demanda,
      // então ler o store direto pegaria um valor vencido.
      const token = await currentToken()
      const res = await fetch(`/api/v1/ai/conversations/${convId}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ text }),
        signal: ctrl.signal,
      })
      if (!res.ok || !res.body) {
        throw new Error(((await res.json()) as { error?: string }).error || `Erro ${res.status}`)
      }
      // Parser SSE do stream fetch.
      const reader = res.body.getReader()
      const decoder = new TextDecoder()
      let buffer = ''
      const charts: ChartDef[] = []
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        buffer += decoder.decode(value, { stream: true })
        const events = buffer.split('\n\n')
        buffer = events.pop() ?? ''
        for (const raw of events) {
          const eventLine = raw.split('\n').find((l) => l.startsWith('event: '))
          const dataLine = raw.split('\n').find((l) => l.startsWith('data: '))
          if (!eventLine || !dataLine) continue
          const event = eventLine.slice(7).trim()
          const data = JSON.parse(dataLine.slice(6))
          // O id atual fica numa constante: o updater roda depois, e `pendingId` muda no 'started'.
          const alvo = pendingId
          if (event === 'started') {
            // A resposta já existe no servidor: daqui em diante ela termina
            // mesmo que esta conexão caia, e a lista mostra "respondendo".
            respostaNoServidor = true
            pendingId = String(data.id)
            setMessages((m) => m.map((msg) => (msg.id === alvo ? { ...msg, id: pendingId } : msg)))
            recarregarLista()
          } else if (event === 'tool') {
            const label = rotuloDoPasso(data.name, data.input)
            setMessages((m) => m.map((msg) => msg.id === alvo
              ? { ...msg, progress: [...(msg.progress ?? []), label] } : msg))
          } else if (event === 'chart') {
            charts.push(data as ChartDef)
          } else if (event === 'done') {
            terminou = true
            setMessages((m) => m.map((msg) => msg.id === alvo
              ? {
                  id: data.id, role: 'assistant', content: data.text,
                  charts: data.charts?.length ? data.charts : undefined,
                  trace: data.trace?.length ? (data.trace as TraceStep[]) : undefined,
                  limitReached: !!data.limitReached,
                  notebooks: data.notebooks?.length ? (data.notebooks as NotebookRef[]) : undefined,
                  status: 'done',
                }
              : msg))
          } else if (event === 'error') {
            throw new Error(data.error)
          }
        }
      }
      // Atualiza o título na lista (primeira mensagem vira título).
      recarregarLista()
      // A conexão acabou sem o fim (um proxy cortou, por exemplo): a resposta
      // segue no servidor, e a conferência periódica a traz.
      if (respostaNoServidor && !terminou) void openConversation(convId, true)
    } catch (e) {
      // Saiu da tela: nada a fazer aqui — a resposta continua no servidor.
      if ((e as Error).name === 'AbortError') return
      if (respostaNoServidor) {
        // A resposta existe no servidor (terminou com erro ou segue rodando): a
        // conversa gravada é a fonte da verdade, com o motivo do erro dentro.
        void openConversation(convId, true)
      } else {
        setMessages((m) => m.filter((msg) => msg.id !== pendingId))
        setError(e instanceof Error ? e.message : 'Falha ao enviar mensagem.')
      }
    } finally {
      if (streamRef.current === ctrl) streamRef.current = null
      setBusy(false)
    }
  }

  const SUGGESTIONS = [
    'Quantos contratos ativos temos hoje, e qual o ticket médio?',
    'Analise o cancelamento dos últimos 12 meses por motivo e monte um relatório.',
    'Qual a receita dos contratos ativos que estão com fatura em atraso há mais de 30 dias?',
  ]

  return (
    <div className="mx-auto flex h-[calc(100vh-7rem)] min-w-0 max-w-[1600px] gap-3">
      {/* Conversas */}
      <aside className="hidden w-56 shrink-0 flex-col md:flex">
        <button onClick={() => void newConversation()}
          className="flex items-center justify-center gap-2 rounded-lg bg-accent px-3 py-2 text-sm text-zinc-950 hover:bg-accent-hover">
          <Plus size={15} /> Nova conversa
        </button>
        <div className="mt-3 flex-1 space-y-1 overflow-y-auto">
          {conversations.map((c) => (
            <div key={c.id}
              className={clsx('group flex items-center gap-1 rounded-lg px-2 py-1.5 text-sm',
                activeId === c.id ? 'bg-accent-soft text-accent dark:bg-zinc-800 dark:text-white' : 'hover:bg-zinc-100 dark:hover:bg-zinc-800')}>
              <button onClick={() => void openConversation(c.id)} className="min-w-0 flex-1 truncate text-left">
                {c.title}
              </button>
              {c.running && (
                <span title="Ainda respondendo — pode sair da tela, a resposta continua">
                  <Loader2 size={12} className="shrink-0 animate-spin text-zinc-400" />
                </span>
              )}
              <button onClick={() => void removeConversation(c.id)}
                className="hidden text-zinc-300 hover:text-red-500 group-hover:block dark:text-zinc-600">
                <Trash2 size={13} />
              </button>
            </div>
          ))}
        </div>
        <p className="mt-2 px-2 text-[11px] leading-snug text-zinc-400">
          Conversas são apagadas 30 dias após a última mensagem.
        </p>
      </aside>

      {/* Chat */}
      <div className="flex min-w-0 flex-1 flex-col">
        <div className="flex-1 overflow-y-auto pr-1">
          {messages.length === 0 && (
            <div className="flex h-full flex-col items-center justify-center text-center">
              <div className="flex h-12 w-12 items-center justify-center rounded-2xl bg-accent text-zinc-950">
                <Sparkles size={22} />
              </div>
              <h1 className="mt-4 text-[15px] font-semibold">Assistente de Dados</h1>
              <p className="mt-1 max-w-md text-sm text-zinc-500">
                Pergunte em linguagem natural, {user?.name.split(' ')[0]}. Eu cruzo os conjuntos, confiro os números
                e, se você pedir, monto o relatório num notebook.
              </p>
              <div className="mt-4 grid gap-2">
                {SUGGESTIONS.map((s) => (
                  <button key={s} onClick={() => setInput(s)}
                    className="rounded-lg border border-zinc-200 px-4 py-1.5 text-sm text-zinc-600 hover:border-accent hover:text-accent dark:border-zinc-700 dark:text-zinc-400">
                    {s}
                  </button>
                ))}
              </div>
            </div>
          )}

          <div className="space-y-4 py-2.5">
            {messages.map((m) => (
              <div key={m.id} className={clsx('flex', m.role === 'user' ? 'justify-end' : 'justify-start')}>
                <div className={clsx('max-w-[85%] rounded-2xl px-4 py-2.5 text-sm',
                  m.role === 'user'
                    ? 'bg-accent text-zinc-950'
                    : 'border border-zinc-200 bg-white dark:border-zinc-800 dark:bg-zinc-900')}>
                  {m.progress && m.content === '' && (
                    <span className="flex flex-col gap-1 text-zinc-500">
                      {m.progress.map((p, i) => (
                        <span key={i} className="flex items-center gap-2 text-xs">
                          {i === m.progress!.length - 1 ? <Loader2 size={12} className="animate-spin" /> : '✓'} {p}
                        </span>
                      ))}
                      {m.progress.length === 0 && <span className="flex items-center gap-2 text-xs"><Loader2 size={12} className="animate-spin" /> Pensando…</span>}
                      <span className="text-[11px] text-zinc-400">Pode sair desta tela: a resposta continua e fica salva nesta conversa.</span>
                    </span>
                  )}
                  {/* Rodando sem a conexão ao vivo (saiu e voltou): o andamento gravado no servidor. */}
                  {!m.progress && m.status === 'running' && <Andamento trace={m.trace} />}
                  {m.content && m.status === 'error' && (
                    <p className="flex items-start gap-1.5 text-sm text-crit dark:text-crit-dark">
                      <AlertTriangle size={14} className="mt-0.5 shrink-0" /> {m.content}
                    </p>
                  )}
                  {m.content && m.status !== 'error' && (m.role === 'user'
                    ? <p className="whitespace-pre-wrap">{m.content}</p>
                    : <Markdown source={m.content} className="text-sm text-zinc-800 dark:text-zinc-200" />)}
                  {m.notebooks && (
                    <div className="mt-2 flex flex-wrap gap-1.5">
                      {m.notebooks.map((nb) => (
                        <Link key={nb.slug} to={`/notebooks/${nb.slug}`}
                          className="inline-flex items-center gap-1.5 rounded-md border border-zinc-200 px-2 py-1 text-xs text-zinc-700 hover:border-accent hover:text-accent dark:border-zinc-700 dark:text-zinc-300">
                          <NotebookPen size={12} /> {nb.name}
                        </Link>
                      ))}
                    </div>
                  )}
                  {m.trace && m.status !== 'running' && <TraceBlock trace={m.trace} aberto={!!m.limitReached} />}
                  {m.charts && (
                    <div className="mt-3 grid gap-3">
                      {m.charts.map((c, i) => (
                        <div key={i} className="min-w-[280px]">
                          <WidgetCard widget={chartToWidget(c, i)} metrics={[]} editable={false}
                            onDelete={() => {}} onResize={() => {}} />
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            ))}
            <div ref={bottomRef} />
          </div>
        </div>

        {error && <p className="mb-2 rounded-lg bg-red-50 p-2.5 text-sm text-red-600 dark:bg-red-950/40">{error}</p>}

        <div className="flex items-end gap-2 border-t border-zinc-200 pt-3 dark:border-zinc-800">
          <textarea
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); void send() } }}
            rows={2}
            placeholder={respondendo
              ? 'Respondendo a pergunta anterior… pode escrever a próxima e enviar quando terminar.'
              : 'Ex.: qual a taxa de cancelamento dos últimos 6 meses? Compare com a inadimplência.'}
            className="flex-1 resize-none rounded-xl border border-zinc-200 bg-white px-3 py-2 text-sm outline-none focus:border-accent dark:border-zinc-700 dark:bg-zinc-900"
          />
          <button onClick={() => void send()} disabled={busy || respondendo || !input.trim()}
            title={respondendo ? 'Uma resposta por vez nesta conversa' : undefined}
            className="flex h-10 w-10 items-center justify-center rounded-xl bg-accent text-zinc-950 hover:bg-accent-hover disabled:opacity-50">
            {busy || respondendo ? <Loader2 size={16} className="animate-spin" /> : <Send size={16} />}
          </button>
        </div>
      </div>
    </div>
  )
}

// Resposta que segue rodando no servidor sem a conexão ao vivo — a pessoa saiu
// da tela e voltou. Mostra os passos já gravados e que ainda está trabalhando;
// a tela confere de novo a cada poucos segundos até o texto chegar.
function Andamento({ trace }: { trace?: TraceStep[] }) {
  const passos = trace ?? []
  return (
    <span className="flex flex-col gap-1 text-zinc-500">
      {passos.map((t, i) => (
        <span key={i} className={clsx('flex items-center gap-2 text-xs', t.erro && 'text-crit dark:text-crit-dark')}>
          {t.erro ? <AlertTriangle size={11} /> : '✓'}
          <span className="min-w-0 truncate">
            {PASSO_LABEL[t.name] ?? t.name}{t.alvo ? ` ${t.alvo}` : ''}
            {t.detalhe && <span className="ml-1 font-mono text-[10.5px] text-zinc-400">{t.detalhe}</span>}
          </span>
        </span>
      ))}
      <span className="flex items-center gap-2 text-xs">
        <Loader2 size={12} className="animate-spin" /> Ainda trabalhando nesta resposta…
      </span>
      <span className="text-[11px] text-zinc-400">Pode sair desta tela: a resposta continua e fica salva nesta conversa.</span>
    </span>
  )
}

// O que a IA consultou para chegar na resposta.
//
// Fica fechado numa resposta normal (quem perguntou quer o número, não o
// caminho) e ABERTO quando a execução acabou no limite — ali o caminho é a
// única informação que existe.
//
// O que torna isto diagnóstico, e não enfeite: o ALVO de cada passo e a marca
// de erro. Oito linhas "Consultou" idênticas no mesmo conjunto são um laço de
// repetição; oito conjuntos diferentes são garimpo; e qualquer linha vermelha
// aponta um conjunto quebrado, que nenhuma reformulação de pergunta conserta.
function TraceBlock({ trace, aberto }: { trace: TraceStep[]; aberto: boolean }) {
  const [open, setOpen] = useState(aberto)
  const erros = trace.filter((t) => t.erro).length

  // Repetição do MESMO passo sobre o MESMO alvo: o sinal mais forte de laço.
  // SQL não tem alvo: o que se repete num laço é a MESMA consulta, então a
  // chave é o próprio pedido — várias consultas diferentes são análise.
  const repetido = new Map<string, number>()
  for (const t of trace) {
    const k = `${t.name}|${t.alvo ?? t.sql ?? t.detalhe ?? ''}`
    repetido.set(k, (repetido.get(k) ?? 0) + 1)
  }
  const maisRepetido = [...repetido.values()].reduce((a, b) => Math.max(a, b), 0)

  return (
    <div className={clsx('text-xs', erros || aberto ? 'mt-2.5' : 'mt-2')}>
      <button
        onClick={() => setOpen((v) => !v)}
        className="flex items-center gap-1.5 text-zinc-500 transition-colors hover:text-zinc-900 dark:hover:text-zinc-100"
      >
        {open ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
        o que eu consultei ({trace.length} passo{trace.length > 1 ? 's' : ''}
        {erros ? `, ${erros} com erro` : ''})
      </button>
      {open && (
        <ol className="mt-1.5 space-y-0.5 border-l border-zinc-200 pl-2.5 dark:border-zinc-800">
          {trace.map((t, i) => (
            <li key={i} className={clsx(t.erro ? 'text-crit dark:text-crit-dark' : 'text-zinc-500')}>
              <div className="flex items-baseline gap-1.5">
                <span className="w-4 shrink-0 tabular-nums text-right text-[10px] text-zinc-400">{i + 1}</span>
                {t.erro && <AlertTriangle size={10} className="shrink-0 translate-y-px" />}
                <span className="shrink-0">{PASSO_LABEL[t.name] ?? t.name}</span>
                {t.alvo && <span className="min-w-0 truncate font-mono text-[10.5px]">{t.alvo}</span>}
                {t.linhas != null && (
                  // Zero é o sinal de valor chutado: o filtro não casou com nada.
                  <span className={clsx('shrink-0 tabular-nums text-[10.5px]',
                    t.linhas === 0 ? 'font-medium text-warn dark:text-warn-dark' : 'text-zinc-400')}>
                    → {t.linhas === 0 ? 'nada' : t.linhas.toLocaleString('pt-BR')}
                  </span>
                )}
              </div>
              {(t.detalhe || t.motivo) && (
                <div className="ml-[22px] min-w-0 break-words font-mono text-[10px] leading-snug text-zinc-400">
                  {t.motivo ?? t.detalhe}
                </div>
              )}
            </li>
          ))}
        </ol>
      )}
      {open && maisRepetido >= 3 && (
        <p className="mt-1.5 leading-relaxed text-warn dark:text-warn-dark">
          O mesmo passo se repetiu {maisRepetido} vezes sobre o mesmo alvo — isso é a IA tentando de novo,
          não procurando. Reformular a pergunta não resolve; o problema está no conjunto ou na consulta.
        </p>
      )}
    </div>
  )
}
