// ─────────────────────────────────────────────────────────────────────────
// Delegação do dashia: o servidor do dashia (Painéis) lê conjuntos do Data Hub
// EM NOME de quem está logado lá, e a permissão é a desta pessoa aqui.
//
// Antes, cada conjunto era cadastrado no dashia com um token da API pública,
// gerado por um admin no Gateway. Quem estivesse na pasta do dashia via o dado,
// mesmo sem acesso a ele no Data Hub: eram duas listas de acesso. Com a
// delegação, a regra é uma só, a de core/access.ts.
//
// Contrato (o dashia assina em server/datahubDelegation.mjs):
//   JWT HS256, chave = HMAC-SHA256(DASHIA_SSO_SECRET, 'dashia-delegacao-v1'),
//   { iss: 'dashia', aud: 'data-hub', sub, email, name, iat, exp, jti },
//   validade de no máximo 5 min, no Authorization: Bearer.
//
// A chave é DERIVADA do segredo da ligação, nunca o segredo em si. O token de
// lançamento que o Data Hub assina para abrir o dashia (paineis/dashiaRouter.ts)
// usa o segredo cru e viaja na URL do quadro; com chaves diferentes, um não vale
// pelo outro, mesmo que iss/aud fossem forjados.
//
// O que a delegação ALCANÇA é uma lista fechada de rotas de leitura
// (dashiaRouteAllowed). O papel continua vindo do banco do Data Hub, como em
// qualquer login; o que muda é que a consulta roda mascarada (ver queryRouter):
// um painel do dashia é compartilhado, e o que ele mostra não pode depender de
// quem abriu primeiro.
// ─────────────────────────────────────────────────────────────────────────
import { createHmac } from 'node:crypto'
import { config } from '../../core/config.js'
import { verifyHs256 } from './hubSso.js'

export const DASHIA_DELEGATION_ISS = 'dashia'
export const DASHIA_DELEGATION_AUD = 'data-hub'
// O dashia emite com 3 min; 5 min é o teto aceito (relógios fora de sincronia).
const MAX_TTL_S = 300
// O mesmo mínimo que o dashia exige do segredo da ligação.
const MIN_SECRET = 32

export function dashiaDelegationConfigured(): boolean {
  return config.dashia.ssoSecret.length >= MIN_SECRET
}

export function delegationKey(): Buffer {
  return createHmac('sha256', config.dashia.ssoSecret).update('dashia-delegacao-v1').digest()
}

export interface DashiaDelegation {
  email: string
  name: string
  /** Fim da validade, em segundos (epoch). */
  exp: number
}

/** Token de delegação do dashia, ou null se não é um (ou venceu). */
export function verifyDashiaDelegation(token: string): DashiaDelegation | null {
  if (!dashiaDelegationConfigured()) return null
  const p = verifyHs256(token, delegationKey())
  if (!p) return null
  if (p.iss !== DASHIA_DELEGATION_ISS || p.aud !== DASHIA_DELEGATION_AUD) return null
  const agora = Math.floor(Date.now() / 1000)
  const exp = Number(p.exp ?? 0)
  const iat = Number(p.iat ?? 0)
  if (!exp || exp <= agora) return null
  // Validade longa demais é token que não saiu do dashia como combinado.
  if (!iat || exp - iat > MAX_TTL_S || iat > agora + 60) return null
  const email = typeof p.email === 'string' ? p.email.trim().toLowerCase() : ''
  if (!email || !email.endsWith('@' + config.allowedDomain)) return null
  const name = typeof p.name === 'string' && p.name.trim() ? p.name.trim() : email
  return { email, name, exp }
}

// ── Rotas que a delegação alcança ────────────────────────────────────────
// Só leitura, e só o que o dashia usa: o catálogo (o que a pessoa pode ler),
// o detalhe de um conjunto (campos e descrições) e a consulta agregada.
// Exportar, notebook, IA, escrita e administração ficam de fora: uma rota nova
// precisa entrar AQUI de propósito, com teste.
//
// O detalhe é GET /datasets/:slug, mas outros roteadores do mesmo prefixo têm
// GET de um segmento só (/naming, /sync-rules…), todos de admin. Eles saem pelo
// nome, para o padrão do slug não os alcançar.
const ROTAS_DE_ADMIN = 'naming|auto-incremental|sync-queue|sync-rules'
const ROTAS_LIBERADAS: Array<{ method: string; path: RegExp }> = [
  { method: 'GET', path: /^\/api\/v1\/datasets\/?$/ },
  { method: 'GET', path: new RegExp(`^/api/v1/datasets/(?!(?:${ROTAS_DE_ADMIN})/?$)[^/]+/?$`) },
  { method: 'POST', path: /^\/api\/v1\/datasets\/[^/]+\/query\/?$/ },
]

export function dashiaRouteAllowed(method: string, originalUrl: string): boolean {
  const path = originalUrl.split('?')[0]
  return ROTAS_LIBERADAS.some((r) => r.method === method.toUpperCase() && r.path.test(path))
}

export const DASHIA_ROUTE_MESSAGE =
  'Esta rota do Data Hub não é liberada para os Painéis (dashia): eles só leem o catálogo e consultam conjuntos.'
