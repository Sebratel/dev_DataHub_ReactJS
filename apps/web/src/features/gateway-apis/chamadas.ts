// Como chamar a API pública — os mesmos comandos em todo lugar da tela
// (Como conectar, token recém-gerado). Pedido de 30/11/2026: a pessoa tinha o
// link com ?token= e não conseguia ver a chamada funcionando.
//
// Duas armadilhas que estes exemplos resolvem:
//   • o token vai SÓ no cabeçalho X-Api-Token (SEG-06). Na URL dá 401 — e é
//     por isso que colar o link no navegador nunca funciona: o navegador não
//     manda cabeçalho;
//   • no PowerShell 5.1, `curl` é apelido do Invoke-WebRequest e não entende
//     `-H`. O curl de verdade é `curl.exe`.

export const PUBLIC_BASE = () => `${window.location.origin}/api/public/v1`

export function urlDasLinhas(dataset: string, query = 'limit=5'): string {
  const ds = dataset.trim() || '{SEU_DATASET}'
  return `${PUBLIC_BASE()}/datasets/${ds}/rows${query ? `?${query}` : ''}`
}

export interface Comando { key: string; titulo: string; dica: string; codigo: string }

export function comandos(dataset: string, token: string): Comando[] {
  const url = urlDasLinhas(dataset)
  const tk = token.trim() || '{SEU_TOKEN}'
  return [
    {
      key: 'bash', titulo: 'Terminal (Git Bash, Linux, Mac)',
      dica: 'Cole no terminal e dê Enter. Volta o JSON com as linhas.',
      codigo: `curl -H "X-Api-Token: ${tk}" "${url}"`,
    },
    {
      key: 'ps', titulo: 'PowerShell (Windows)',
      dica: 'Use curl.exe: no PowerShell, "curl" sozinho é outro comando e não entende o -H.',
      codigo: `curl.exe -H "X-Api-Token: ${tk}" "${url}"`,
    },
    {
      key: 'irm', titulo: 'PowerShell (resultado em objeto)',
      dica: 'Devolve um objeto: $r.total, $r.rows | Format-Table.',
      codigo: `$r = Invoke-RestMethod -Uri "${url}" -Headers @{ "X-Api-Token" = "${tk}" }\n$r.rows | Format-Table`,
    },
    {
      key: 'postman', titulo: 'Postman / Insomnia',
      dica: 'Método GET, a URL sem ?token= e, na aba Headers, a chave X-Api-Token com o token.',
      codigo: `GET ${url}\nX-Api-Token: ${tk}`,
    },
  ]
}

/** Mostra o começo e o fim do token: dá para conferir qual é sem expô-lo na tela. */
export function tokenNaTela(token: string): string {
  const t = token.trim()
  return t.length > 16 ? `${t.slice(0, 9)}…${t.slice(-4)}` : t
}

// O que cada recusa da API quer dizer, na língua de quem está testando.
export function explicaStatus(status: number, erro: string | null): string {
  if (status === 401 && /URL/i.test(erro ?? '')) return 'O token foi na URL. Ele só vale no cabeçalho X-Api-Token.'
  if (status === 401) return 'Token ausente, errado, revogado ou vencido. Confira o token (ele começa com dhub_).'
  if (status === 403) return 'O token não tem acesso a este conjunto. Um admin inclui o conjunto no escopo do token, na aba Tokens.'
  if (status === 404) return 'Conjunto não encontrado. Confira o nome (o slug, como aparece no endereço do conjunto).'
  if (status === 409) return 'O conjunto ainda não foi sincronizado com o lake. Espere a primeira carga.'
  if (status === 429) return 'Limite de chamadas do token atingido (por minuto ou por dia). Espere ou peça mais limite.'
  if (status >= 500) return 'Erro no servidor do Data Hub. Tente de novo; se continuar, avise a equipe de dados.'
  return erro ?? `HTTP ${status}`
}

export const PARAMETROS: { nome: string; texto: string }[] = [
  { nome: 'limit', texto: 'quantas linhas vêm (padrão 10.000, máximo 100.000)' },
  { nome: 'offset', texto: 'de qual linha começar — para paginar: 0, 10000, 20000…' },
  { nome: 'format=csv', texto: 'devolve CSV em vez de JSON' },
]

export const RESPOSTAS: { status: string; texto: string }[] = [
  { status: '200', texto: 'deu certo: { dataset, total, limit, offset, rows }' },
  { status: '401', texto: 'token na URL, ausente, errado, revogado ou vencido' },
  { status: '403', texto: 'o token não alcança este conjunto' },
  { status: '404', texto: 'conjunto não existe' },
  { status: '409', texto: 'conjunto ainda sem carga no lake' },
  { status: '429', texto: 'limite por minuto ou cota do dia' },
]
