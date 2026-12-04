// Chat IA — conversas persistidas + loop agêntico com progresso via SSE.
// Cada mensagem do usuário roda o assistente (assistant.ts: prompt, mapa do
// catálogo e o loop de agent.ts, com o fôlego de config.ai e uma resposta
// final mesmo no limite); eventos intermediários informam o que a IA está
// consultando.
//
// A resposta NÃO depende de a pessoa ficar na tela (pedido de 04/12/2026).
// Antes ela só era gravada no fim: quem saía da página no meio voltava e
// achava a pergunta sem resposta, e parecia que o assistente tinha parado.
// Agora a mensagem da IA nasce no começo, com status 'running'; cada passo
// grava o rastro (o andamento que a tela mostra a quem volta); o fim grava o
// texto e passa a 'done' — ou 'error'. A conexão SSE é só uma janela para o
// andamento: se ela cai, a execução segue até o fim do mesmo jeito.
import { Router } from 'express'
import type { Request, Response, NextFunction } from 'express'
import { db, isDbAvailable } from '../../db/pool.js'
import { requireAuth, audit } from '../auth/middleware.js'
import { activeProvider } from './providerStore.js'
import { responder, historicoParaModelo } from './assistant.js'
import { foldAndDeleteConversation } from './retention.js'
import type { TraceStep } from './agent.js'

export const aiRouter = Router()

function requireDb(_req: Request, res: Response, next: NextFunction): void {
  if (!isDbAvailable()) { res.status(503).json({ error: 'Banco de metadados indisponível.' }); return }
  next()
}
const authed = [requireAuth(), requireDb]

// Conversas com uma resposta sendo produzida AGORA, neste processo. É o que
// separa "ainda trabalhando" de "ficou pendurada": a linha 'running' de uma
// conversa que não está aqui é de uma execução que morreu (processo
// reiniciado, erro antes de gravar o fim). A API roda num contêiner só.
const emAndamento = new Set<string>()

const INTERROMPIDA = 'Esta resposta foi interrompida antes de terminar (o servidor reiniciou ou a execução falhou). '
  + 'Faça a pergunta de novo.'

/** No boot: nada está rodando, então toda resposta 'running' é órfã. Vale também para a avaliação. */
export async function encerrarRespostasInterrompidas(): Promise<number> {
  const r = await db.query(
    `update messages set status = 'error', content = $1 where status = 'running'`, [INTERROMPIDA],
  )
  await db.query(
    `update ai_eval_runs set status = 'error', error = $1, finished_at = now() where status = 'running'`,
    ['A avaliação foi interrompida (o servidor reiniciou). Rode de novo.'],
  )
  return r.rowCount ?? 0
}

/** Linha 'running' de conversa que não está rodando neste processo: fecha como interrompida. */
async function fecharOrfas(convId: string): Promise<void> {
  if (emAndamento.has(convId)) return
  await db.query(
    `update messages set status = 'error', content = $2 where conversation_id = $1 and status = 'running'`,
    [convId, INTERROMPIDA],
  )
}

async function conversaDe(req: Request, id: string) {
  return (await db.query(
    `select c.id, c.title from conversations c join tenants t on t.id = c.tenant_id
     where t.slug = $1 and c.user_email = $2 and c.id = $3`,
    [req.user!.tenant, req.user!.email, id],
  )).rows[0] as { id: string; title: string } | undefined
}

// ─── Conversas ─────────────────────────────────────────────────
aiRouter.get('/conversations', ...authed, async (req, res) => {
  const rows = (await db.query(
    `select c.id, c.title, c.updated_at from conversations c
      join tenants t on t.id = c.tenant_id
     where t.slug = $1 and c.user_email = $2 order by c.updated_at desc limit 50`,
    [req.user!.tenant, req.user!.email],
  )).rows
  // A lista marca quem ainda está respondendo — é por ela que se volta.
  res.json({ conversations: rows.map((r) => ({ ...r, running: emAndamento.has(String(r.id)) })) })
})

aiRouter.post('/conversations', ...authed, async (req, res) => {
  const row = (await db.query(
    `insert into conversations (tenant_id, user_email)
     select t.id, $1 from tenants t where t.slug = $2 returning id, title`,
    [req.user!.email, req.user!.tenant],
  )).rows[0]
  res.status(201).json({ id: row.id, title: row.title })
})

aiRouter.get('/conversations/:id', ...authed, async (req, res) => {
  const conv = await conversaDe(req, req.params.id)
  if (!conv) return res.status(404).json({ error: 'Conversa não encontrada.' })
  await fecharOrfas(String(conv.id))
  const messages = (await db.query(
    `select id, role, content, chart, trace, status, created_at from messages
      where conversation_id = $1 order by created_at`,
    [req.params.id],
  )).rows
  res.json({ conversation: conv, messages, running: emAndamento.has(String(conv.id)) })
})

aiRouter.delete('/conversations/:id', ...authed, async (req, res) => {
  const conv = await conversaDe(req, req.params.id)
  // Apagar pela tela também guarda os totais (D-MON-4): o uso do mês não
  // pode encolher porque a pessoa limpou a lista.
  if (conv) await foldAndDeleteConversation(String(conv.id))
  res.json({ ok: true })
})

// ─── Mensagem + loop agêntico (SSE) ────────────────────────────
aiRouter.post('/conversations/:id/messages', ...authed, async (req, res) => {
  const provider = activeProvider(req.user!.tenant)
  if (!provider?.isConfigured()) {
    return res.status(503).json({ error: 'IA não configurada. Um administrador precisa cadastrar um provedor em Administração › Provedores de IA (Anthropic, OpenAI ou Gemini).' })
  }
  const text = String((req.body ?? {}).text ?? '').trim()
  if (!text) return res.status(400).json({ error: 'Mensagem vazia.' })

  const conv = await conversaDe(req, req.params.id)
  if (!conv) return res.status(404).json({ error: 'Conversa não encontrada.' })
  const convId = String(conv.id)
  // Uma resposta por vez na conversa: a segunda pergunta partiria de um
  // histórico sem a primeira resposta.
  if (emAndamento.has(convId)) {
    return res.status(409).json({ error: 'Ainda estou respondendo a pergunta anterior desta conversa. Espere terminar ou abra uma nova conversa.' })
  }
  // Marca ANTES de qualquer await: duas perguntas no mesmo instante não passam
  // as duas pela checagem acima.
  emAndamento.add(convId)

  // SSE. Escrever numa conexão que a pessoa já fechou (saiu da tela) não faz
  // nada — e é exatamente o que se quer: a execução continua sem plateia.
  res.setHeader('Content-Type', 'text/event-stream')
  res.setHeader('Cache-Control', 'no-cache')
  res.setHeader('Connection', 'keep-alive')
  res.flushHeaders()
  const send = (event: string, data: unknown) => {
    if (res.writableEnded || res.destroyed) return
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
  }

  let msgId: string | null = null
  try {
    // Sobra de uma execução que morreu nesta conversa (nenhuma outra roda aqui
    // agora — a marca acima garante): fecha antes de começar a nova.
    await db.query(
      `update messages set status = 'error', content = $2 where conversation_id = $1 and status = 'running'`,
      [convId, INTERROMPIDA],
    )
    await db.query(
      `insert into messages (conversation_id, role, content) values ($1, 'user', $2)`,
      [convId, text],
    )
    // Título da conversa = primeira pergunta (truncada).
    if (conv.title === 'Nova conversa') {
      await db.query(`update conversations set title = $2 where id = $1`, [convId, text.slice(0, 60)])
    }

    // Histórico persistido → mensagens do provedor (texto simples; os blocos
    // de tool do turno atual são mantidos apenas em memória durante o loop).
    // O histórico leva o SQL que cada resposta anterior usou: "e por cidade?"
    // continua a análise em vez de recomeçá-la. Resposta interrompida ou com
    // erro fica de fora: não é resposta.
    const history = (await db.query(
      `select role, content, trace from messages
        where conversation_id = $1 and status = 'done' order by created_at`,
      [convId],
    )).rows
    const messages = historicoParaModelo(history as never)

    // A resposta nasce aqui, antes do loop: quem sair da tela e voltar acha
    // a pergunta já com "trabalhando" — e o andamento.
    msgId = String((await db.query(
      `insert into messages (conversation_id, role, content, status)
       values ($1, 'assistant', '', 'running') returning id`,
      [convId],
    )).rows[0].id)
    send('started', { id: msgId })

    // O andamento vai para o banco em fila: uma gravação por vez, na ordem, e
    // nunca por cima do fim (a condição 'running' protege a linha já fechada).
    let gravando: Promise<unknown> = Promise.resolve()
    const gravaAndamento = (trace: TraceStep[]) => {
      gravando = gravando
        .then(() => db.query(
          `update messages set trace = $2 where id = $1 and status = 'running'`,
          [msgId, JSON.stringify(trace)],
        ))
        .catch((e) => console.warn(`[ai] andamento não gravado: ${(e as Error).message}`))
    }

    // O rastro (o que a IA consultou, com filtros, SQL, linhas e erros) vem do
    // loop: sem ele ninguém — nem quem usa, nem quem mantém — consegue saber
    // POR QUE uma resposta acabou no limite.
    const { text: finalText, trace, limitReached, charts, notebooks } = await responder({
      provider,
      user: req.user!,
      messages,
      onToolStart: (call) => send('tool', { name: call.name, input: call.input }),
      onChart: (chart) => send('chart', chart),
      onNotebook: (nb) => send('notebook', nb),
      onStep: gravaAndamento,
    })
    await gravando

    await db.query(
      `update messages set content = $2, chart = $3, trace = $4, status = 'done' where id = $1`,
      [msgId, finalText, charts.length ? JSON.stringify(charts) : null,
       trace.length ? JSON.stringify(trace) : null],
    )
    // Liberada no MESMO instante em que a resposta consta como pronta: quem vê
    // 'done' e pede a lista não pode ainda achar a conversa "respondendo".
    emAndamento.delete(convId)
    await db.query(`update conversations set updated_at = now() where id = $1`, [convId])
    await audit(req, 'ai.message', { type: 'conversation', id: convId }, {
      tools: trace.length, charts: charts.length, notebooks: notebooks.length,
    })

    send('done', { id: msgId, text: finalText, charts, trace, limitReached, notebooks })
  } catch (e) {
    const motivo = (e as Error).message
    console.warn(`[ai] resposta falhou: ${motivo}`)
    // A falha fica NA conversa: quem saiu da tela não viu o evento de erro.
    const conteudo = `Não consegui terminar esta resposta: ${motivo}`
    await (msgId
      ? db.query(`update messages set status = 'error', content = $2 where id = $1`, [msgId, conteudo])
      : db.query(
        `insert into messages (conversation_id, role, content, status) values ($1, 'assistant', $2, 'error')`,
        [convId, conteudo],
      )
    ).catch(() => { /* conversa apagada no meio: nada a fechar */ })
    // Depois de gravar o erro, nunca antes: uma conferência no meio veria a
    // linha 'running' sem dono e a fecharia como "interrompida".
    emAndamento.delete(convId)
    send('error', { error: motivo })
  } finally {
    emAndamento.delete(convId)
    if (!res.writableEnded) res.end()
  }
})
