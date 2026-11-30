// Como conectar: o caminho de quem vai CONSUMIR, do zero à primeira linha.
//
// O token vai SÓ no cabeçalho X-Api-Token (SEG-06): na URL ele é recusado,
// porque ficava em log de acesso, histórico do navegador e Referer. Por isso o
// IMPORTDATA do Sheets não serve (não manda cabeçalho) e o exemplo é Apps Script
// — e por isso colar o link no navegador nunca funciona.
//
// "Testar uma chamada" (30/11/2026): a pessoa escolhe o conjunto, cola o token
// e vê a resposta de verdade, com os comandos prontos para o terminal. O token
// não é guardado em lugar nenhum: vai só nesta chamada, no cabeçalho.
import { useEffect, useState } from 'react'
import {
  Link2, Copy, Check, KeyRound, Webhook, Plug, Play, Loader2, Eye, EyeOff, BookOpen, Terminal,
} from 'lucide-react'
import type { DatasetSummary } from '@datahub/shared'
import { api } from '@/lib/api'
import { Card, CardHead } from '@/components/ui/Card'
import { ICON_BTN, INPUT, BTN_PRIMARY, Field } from './shared'
import { comandos, tokenNaTela, explicaStatus, urlDasLinhas, PUBLIC_BASE, PARAMETROS, RESPOSTAS } from './chamadas'

interface Resultado {
  status: number
  ms: number
  total?: number
  linhas?: Record<string, unknown>[]
  erro?: string | null
}

const celula = (v: unknown) => {
  const s = v == null ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v)
  return s.length > 40 ? `${s.slice(0, 39)}…` : s
}

function CopyBtn({ texto, k, copied, onCopy }: { texto: string; k: string; copied: string | null; onCopy: (t: string, k: string) => void }) {
  return (
    <button onClick={() => onCopy(texto, k)} className={ICON_BTN} title="Copiar">
      {copied === k ? <Check size={14} /> : <Copy size={14} />}
    </button>
  )
}

export default function ConnectTab({ isAdmin, onGoTokens, onGoApis }: {
  isAdmin: boolean
  onGoTokens: () => void
  onGoApis: () => void
}) {
  const [copied, setCopied] = useState<string | null>(null)
  const [conjuntos, setConjuntos] = useState<{ slug: string; name: string }[]>([])
  const [dataset, setDataset] = useState('')
  const [token, setToken] = useState('')
  const [verToken, setVerToken] = useState(false)
  const [testando, setTestando] = useState(false)
  const [res, setRes] = useState<Resultado | null>(null)
  const [aba, setAba] = useState('ps')

  useEffect(() => {
    api<{ datasets: DatasetSummary[] }>('/api/v1/datasets')
      .then((r) => setConjuntos(r.datasets.filter((d) => d.lastSyncAt).map((d) => ({ slug: d.slug, name: d.name }))))
      .catch(() => {})
  }, [])

  function copy(text: string, key: string) {
    void navigator.clipboard.writeText(text)
    setCopied(key)
    setTimeout(() => setCopied(null), 1500)
  }

  async function testar() {
    setTestando(true)
    setRes(null)
    const inicio = performance.now()
    try {
      // Mesma origem, mesmo endereço que um sistema de fora chamaria — e o
      // token no cabeçalho, como deve ser. Três linhas bastam para ver a forma.
      const r = await fetch(urlDasLinhas(dataset, 'limit=3'), { headers: { 'X-Api-Token': token.trim() } })
      const corpo = await r.json().catch(() => ({})) as { total?: number; rows?: Record<string, unknown>[]; error?: string }
      setRes({
        status: r.status, ms: Math.round(performance.now() - inicio),
        total: corpo.total, linhas: corpo.rows, erro: r.ok ? null : (corpo.error ?? null),
      })
    } catch (e) {
      setRes({ status: 0, ms: Math.round(performance.now() - inicio), erro: e instanceof Error ? e.message : 'Falha de rede.' })
    } finally {
      setTestando(false)
    }
  }

  // Copiar leva o token inteiro; a tela mostra só começo e fim.
  const paraCopiar = comandos(dataset, token)
  const naTela = comandos(dataset, tokenNaTela(token))
  const atual = naTela.find((c) => c.key === aba) ?? naTela[0]
  const atualCopia = paraCopiar.find((c) => c.key === atual.key)!
  const colunas = res?.linhas?.length ? Object.keys(res.linhas[0]) : []
  const rowsUrl = `${PUBLIC_BASE()}/datasets/${dataset.trim() || '{SEU_DATASET}'}/rows`

  const examples = [
    {
      key: 'pbi', title: 'Power BI (Power Query)',
      hint: 'Obter Dados → Consulta em Branco → Editor Avançado. Em Fonte de dados, use o acesso Anônimo: quem autentica é o cabeçalho.',
      code: `Json.Document(Web.Contents("${rowsUrl}", [Headers = [#"X-Api-Token" = "{SEU_TOKEN}"], Query = [limit = "100000"]]))[rows]`,
    },
    {
      key: 'sheets', title: 'Google Sheets (Apps Script)',
      hint: 'Extensões → Apps Script, cole a função e rode. Para atualizar sozinho, crie um acionador por tempo. O IMPORTDATA não funciona: ele não envia cabeçalho.',
      code: [
        'function importarDataHub() {',
        `  const r = UrlFetchApp.fetch('${rowsUrl}?format=csv', {`,
        "    headers: { 'X-Api-Token': '{SEU_TOKEN}' },",
        '  });',
        '  const dados = Utilities.parseCsv(r.getContentText());',
        '  const aba = SpreadsheetApp.getActiveSheet();',
        '  aba.clearContents();',
        '  aba.getRange(1, 1, dados.length, dados[0].length).setValues(dados);',
        '}',
      ].join('\n'),
    },
    {
      key: 'excel', title: 'Excel',
      hint: 'Dados → Da Web → Avançado. Em "parâmetros de cabeçalho", adicione X-Api-Token com o token.',
      code: `${rowsUrl}?format=csv`,
    },
    {
      key: 'n8n', title: 'n8n',
      hint: 'Nó HTTP Request → Authentication: Generic Credential Type → Header Auth, com Name X-Api-Token e Value o token. Pagine com limit e offset.',
      code: `GET ${rowsUrl}?limit=1000&offset=0\nX-Api-Token: {SEU_TOKEN}`,
    },
    {
      key: 'js', title: 'JavaScript / Node',
      hint: 'Para scripts e sistemas. Pagine somando o limit ao offset até voltar menos linhas que o limit.',
      code: `const r = await fetch('${rowsUrl}?limit=1000&offset=0', {\n  headers: { 'X-Api-Token': process.env.DATAHUB_TOKEN },\n})\nconst { total, rows } = await r.json()`,
    },
  ]

  const steps = [
    {
      icon: KeyRound, title: '1. Um token',
      text: isAdmin
        ? 'Gere na aba Tokens e marque o que ele lê, onde escreve e quais serviços alcança. Ele aparece uma vez só.'
        : 'Tokens são emitidos por um administrador. Peça um e diga quais conjuntos, APIs ou serviços o sistema precisa.',
      action: isAdmin ? { label: 'Ir para Tokens', go: onGoTokens } : null,
    },
    {
      icon: Webhook, title: '2. Um endereço',
      text: 'Um conjunto direto (/datasets/{slug}/rows), uma API pronta (/p/…, /w/…) ou um serviço interno (/gw/…). Cada API mostra o seu na aba APIs.',
      action: { label: 'Ver as APIs', go: onGoApis },
    },
    {
      icon: Plug, title: '3. O cabeçalho',
      text: 'Toda chamada leva X-Api-Token com o token. Na URL (?token=) é recusado — por isso colar o link no navegador não funciona: ele não manda cabeçalho.',
      action: null,
    },
  ]

  return (
    <div className="flex flex-col gap-2.5">
      <div className="grid gap-2.5 md:grid-cols-3">
        {steps.map(({ icon: Icon, title, text, action }) => (
          <Card key={title} className="p-3">
            <p className="flex items-center gap-1.5 text-[12px] font-semibold">
              <Icon size={13} strokeWidth={1.6} className="text-zinc-400" /> {title}
            </p>
            <p className="mt-1 text-[11.5px] leading-relaxed text-zinc-500">{text}</p>
            {action && (
              <button onClick={action.go} className="mt-1.5 text-[11.5px] font-medium text-info hover:underline dark:text-info-dark">
                {action.label}
              </button>
            )}
          </Card>
        ))}
      </div>

      {/* Testar uma chamada */}
      <Card>
        <CardHead icon={Terminal} title="Testar uma chamada" sub="o token não é guardado: vai só nesta chamada, no cabeçalho" />
        <div className="flex flex-col gap-3 p-3">
          <div className="grid items-end gap-2 md:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto]">
            <Field label="Conjunto">
              <input list="conectar-conjuntos" value={dataset} onChange={(e) => setDataset(e.target.value)}
                placeholder="ex.: db_senior_collaborators" className={`${INPUT} h-9 font-mono`} spellCheck={false} />
              <datalist id="conectar-conjuntos">
                {conjuntos.map((c) => <option key={c.slug} value={c.slug}>{c.name}</option>)}
              </datalist>
            </Field>
            <Field label="Token">
              <span className="relative flex">
                <input type={verToken ? 'text' : 'password'} value={token} onChange={(e) => setToken(e.target.value)}
                  placeholder="dhub_…" autoComplete="off" spellCheck={false} className={`${INPUT} h-9 pr-8 font-mono`} />
                <button onClick={() => setVerToken((v) => !v)} className="absolute right-1.5 top-1/2 -translate-y-1/2 text-zinc-400 hover:text-zinc-700"
                  title={verToken ? 'Esconder' : 'Mostrar'} type="button">
                  {verToken ? <EyeOff size={14} /> : <Eye size={14} />}
                </button>
              </span>
            </Field>
            <button onClick={() => void testar()} disabled={testando || !dataset.trim() || !token.trim()}
              className={`${BTN_PRIMARY} h-9 justify-center`}>
              {testando ? <Loader2 size={13} className="animate-spin" /> : <Play size={13} />} Testar
            </button>
          </div>

          {res && (
            <div className={`rounded-lg border p-2.5 text-[12px] ${res.status >= 200 && res.status < 300
              ? 'border-ok/40 bg-ok-soft/40 dark:bg-ok/10' : 'border-crit/40 bg-crit-soft/40 dark:bg-crit/10'}`}>
              <p className="flex flex-wrap items-baseline gap-x-3">
                <span className={`font-mono font-semibold ${res.status >= 200 && res.status < 300 ? 'text-ok dark:text-ok-dark' : 'text-crit dark:text-crit-dark'}`}>
                  {res.status ? `HTTP ${res.status}` : 'Sem resposta'}
                </span>
                <span className="tabular-nums text-zinc-500">{res.ms} ms</span>
                {res.total != null && (
                  <span className="text-zinc-600 dark:text-zinc-300">
                    {res.total.toLocaleString('pt-BR')} linhas no conjunto · {colunas.length} colunas · mostrando {res.linhas?.length ?? 0}
                  </span>
                )}
              </p>
              {res.erro !== null && res.erro !== undefined && (
                <p className="mt-1 text-zinc-700 dark:text-zinc-300">
                  {res.status ? explicaStatus(res.status, res.erro) : res.erro}
                  {res.erro && res.status ? <span className="mt-0.5 block font-mono text-[10.5px] text-zinc-500">{res.erro}</span> : null}
                </p>
              )}
              {colunas.length > 0 && (
                <div className="mt-2 max-h-48 overflow-auto rounded-md border border-zinc-200 bg-white dark:border-zinc-800 dark:bg-zinc-950">
                  <table className="w-full text-left text-[11px]">
                    <thead className="sticky top-0 bg-zinc-50 text-zinc-500 dark:bg-zinc-900">
                      <tr>{colunas.map((c) => <th key={c} className="whitespace-nowrap px-2 py-1 font-medium">{c}</th>)}</tr>
                    </thead>
                    <tbody>
                      {res.linhas!.map((l, i) => (
                        <tr key={i} className="border-t border-zinc-100 dark:border-zinc-800">
                          {colunas.map((c) => <td key={c} className="whitespace-nowrap px-2 py-1 font-mono">{celula(l[c])}</td>)}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          )}

          <div>
            <div className="flex flex-wrap gap-1" role="tablist">
              {naTela.map((c) => (
                <button key={c.key} role="tab" aria-selected={c.key === atual.key} onClick={() => setAba(c.key)}
                  className={`rounded-md px-2 py-1 text-[11.5px] ${c.key === atual.key
                    ? 'bg-zinc-900 text-white dark:bg-zinc-100 dark:text-zinc-900'
                    : 'text-zinc-500 hover:bg-zinc-100 dark:hover:bg-zinc-800'}`}>
                  {c.titulo}
                </button>
              ))}
            </div>
            <p className="mt-1.5 text-[11px] text-zinc-500">{atual.dica}</p>
            <div className="mt-1 flex min-w-0 items-start gap-1.5">
              <pre className="min-w-0 flex-1 overflow-x-auto rounded-lg bg-zinc-50 px-2.5 py-1.5 font-mono text-[11px] leading-relaxed dark:bg-zinc-950"><code>{atual.codigo}</code></pre>
              <CopyBtn texto={atualCopia.codigo} k={`cmd-${atual.key}`} copied={copied} onCopy={copy} />
            </div>
          </div>
        </div>
      </Card>

      <Card>
        <CardHead icon={Link2} title="Em outras ferramentas"
          sub={dataset.trim() ? 'troque {SEU_TOKEN} pelo token' : 'troque {SEU_DATASET} e {SEU_TOKEN} pelos valores reais'} />
        <div className="divide-y divide-zinc-200 dark:divide-zinc-800">
          {examples.map((ex) => (
            <div key={ex.key} className="grid items-start gap-2 p-3 lg:grid-cols-[280px_minmax(0,1fr)]">
              <div className="min-w-0">
                <p className="text-[12px] font-medium">{ex.title}</p>
                <p className="mt-0.5 text-[11px] leading-relaxed text-zinc-500">{ex.hint}</p>
              </div>
              <div className="flex min-w-0 items-start gap-1.5">
                <pre className="min-w-0 flex-1 overflow-x-auto rounded-lg bg-zinc-50 px-2.5 py-1.5 font-mono text-[11px] leading-relaxed dark:bg-zinc-950"><code>{ex.code}</code></pre>
                <CopyBtn texto={ex.code} k={ex.key} copied={copied} onCopy={copy} />
              </div>
            </div>
          ))}
        </div>
      </Card>

      <Card>
        <CardHead icon={BookOpen} title="Referência" sub={`GET ${PUBLIC_BASE()}/datasets/{slug}/rows`} />
        <div className="grid gap-4 p-3 text-[11.5px] md:grid-cols-2">
          <div>
            <p className="mb-1 font-medium text-zinc-700 dark:text-zinc-300">Parâmetros na URL</p>
            <ul className="space-y-0.5 text-zinc-500">
              {PARAMETROS.map((p) => (
                <li key={p.nome}><code className="font-mono text-zinc-700 dark:text-zinc-300">{p.nome}</code> — {p.texto}</li>
              ))}
            </ul>
          </div>
          <div>
            <p className="mb-1 font-medium text-zinc-700 dark:text-zinc-300">Respostas</p>
            <ul className="space-y-0.5 text-zinc-500">
              {RESPOSTAS.map((r) => (
                <li key={r.status}><code className="font-mono text-zinc-700 dark:text-zinc-300">{r.status}</code> — {r.texto}</li>
              ))}
            </ul>
          </div>
        </div>
      </Card>
    </div>
  )
}
