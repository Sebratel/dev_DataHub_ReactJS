// ─────────────────────────────────────────────────────────────────────────
// Sair da tela não para a resposta (bug de 04/12/2026).
//
// "Quando escrevo uma pergunta no assistente e saio da página, ele para."
// A resposta só era gravada no fim, e quem voltava achava a pergunta sem
// resposta. Aqui a pergunta é feita pela rota de verdade, contra um provedor
// FALSO compatível com a OpenAI (um servidor HTTP local que responde devagar),
// e a conexão é derrubada no meio — exatamente o que o navegador faz quando a
// pessoa sai da tela. A resposta tem de chegar ao fim e ficar na conversa.
// ─────────────────────────────────────────────────────────────────────────
import { describe, it, before, after } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { as, baseUrl, db, shutdown, waitFor } from './harness.js'

let falso: http.Server
let chamadas = 0
/** O que o provedor recebeu por último — para conferir o histórico enviado ao modelo. */
let ultimoPedido = ''

/** /chat/completions de mentira: 1ª chamada pede run_sql; a 2ª demora e responde. */
function provedorFalso(): Promise<number> {
  falso = http.createServer((req, res) => {
    let corpo = ''
    req.on('data', (c) => { corpo += c })
    req.on('end', () => {
      chamadas++
      ultimoPedido = corpo
      const msgs = (JSON.parse(corpo || '{}').messages ?? []) as { role: string; content?: string }[]
      const pergunta = [...msgs].reverse().find((m) => m.role === 'user' && typeof m.content === 'string')?.content ?? ''
      const json = (status: number, body: unknown) => {
        res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body))
      }
      if (pergunta.includes('FALHA')) return json(500, { error: { message: 'provedor fora do ar (teste)' } })
      if (!msgs.some((m) => m.role === 'tool')) {
        return json(200, { choices: [{ message: { role: 'assistant', content: null, tool_calls: [{
          id: 'c1', type: 'function',
          function: { name: 'run_sql', arguments: JSON.stringify({ sql: 'select 1 as n', objetivo: 'teste' }) },
        }] } }] })
      }
      // Demora de propósito: é nesse intervalo que a pessoa "sai da tela".
      setTimeout(() => json(200, { choices: [{ message: { role: 'assistant', content: 'Pronto: a consulta deu 1.' } }] }), 1500)
    })
  })
  return new Promise((r) => falso.listen(0, '127.0.0.1', () => r((falso.address() as AddressInfo).port)))
}

before(async () => {
  const porta = await provedorFalso()
  const p = await as('admin').post('/api/v1/ai/providers', {
    name: 'Falso', kind: 'openai', model: 'falso', apiKey: 'chave-falsa', baseUrl: `http://127.0.0.1:${porta}/v1`,
  })
  assert.equal(p.status, 201, JSON.stringify(p.body))
})
after(async () => { falso?.close(); await shutdown() })

const ultimaDaIa = async (conv: string) => {
  const r = await as('viewer').get(`/api/v1/ai/conversations/${conv}`)
  return (r.body.messages as { role: string; status: string; content: string; trace: unknown }[])
    .filter((m) => m.role === 'assistant').at(-1)
}

/** Faz a pergunta e derruba a conexão assim que a resposta começa — "saiu da tela". */
async function perguntarESair(conv: string, texto: string): Promise<string[]> {
  const ctrl = new AbortController()
  const r = await fetch(`${baseUrl}/api/v1/ai/conversations/${conv}/messages`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${as('viewer').token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: texto }),
    signal: ctrl.signal,
  })
  const eventos: string[] = []
  const leitor = r.body!.getReader()
  const dec = new TextDecoder()
  try {
    for (;;) {
      const { done, value } = await leitor.read()
      if (done) break
      for (const m of dec.decode(value).matchAll(/event: (\w+)/g)) eventos.push(m[1])
      if (eventos.includes('tool') || eventos.includes('error') || eventos.includes('done')) break
    }
  } finally {
    ctrl.abort()
  }
  return eventos
}

describe('assistente: sair da tela não para a resposta', () => {
  it('a conexão cai no meio e a resposta chega ao fim, gravada na conversa', async () => {
    const conv = String((await as('viewer').post('/api/v1/ai/conversations')).body.id)
    const eventos = await perguntarESair(conv, 'quanto é 1?')
    assert.ok(eventos.includes('started'), `eventos: ${eventos.join(',')}`)

    // Logo depois de sair: a resposta já existe, "trabalhando", e a lista avisa.
    const lista = await as('viewer').get('/api/v1/ai/conversations')
    assert.equal(lista.body.conversations.find((c: { id: string }) => String(c.id) === conv)?.running, true)
    assert.equal((await ultimaDaIa(conv))?.status, 'running')

    // Uma pergunta por vez na conversa.
    const segunda = await as('viewer').post(`/api/v1/ai/conversations/${conv}/messages`, { text: 'e 2?' })
    assert.equal(segunda.status, 409, JSON.stringify(segunda.body))

    // Sem ninguém olhando, ela termina.
    const fim = await waitFor(async () => {
      const m = await ultimaDaIa(conv)
      return m?.status === 'done' ? m : null
    }, 20_000)
    assert.ok(fim, 'a resposta não terminou depois que a conexão caiu')
    assert.equal(fim.content, 'Pronto: a consulta deu 1.')
    const trace = (typeof fim.trace === 'string' ? JSON.parse(fim.trace) : fim.trace) as { name: string; sql?: string }[]
    assert.equal(trace[0].name, 'run_sql')
    assert.equal(trace[0].sql, 'select 1 as n')

    const depois = await as('viewer').get('/api/v1/ai/conversations')
    assert.equal(depois.body.conversations.find((c: { id: string }) => String(c.id) === conv)?.running, false)
  })

  it('falha do provedor fica NA conversa (quem saiu da tela não viu o evento)', async () => {
    const conv = String((await as('viewer').post('/api/v1/ai/conversations')).body.id)
    await perguntarESair(conv, 'FALHA agora')
    const m = await waitFor(async () => {
      const x = await ultimaDaIa(conv)
      return x?.status === 'error' ? x : null
    }, 10_000)
    assert.ok(m, 'o erro não ficou gravado')
    assert.match(m.content, /provedor fora do ar/)
  })

  it('resposta pendurada de um processo que morreu: o boot fecha, e abrir a conversa também', async () => {
    const { encerrarRespostasInterrompidas } = await import('../modules/ai/aiRouter.js')
    const a = String((await as('viewer').post('/api/v1/ai/conversations')).body.id)
    const b = String((await as('viewer').post('/api/v1/ai/conversations')).body.id)
    for (const c of [a, b]) {
      await db.query(`insert into messages (conversation_id, role, content, status) values ($1, 'assistant', '', 'running')`, [c])
    }
    assert.ok((await encerrarRespostasInterrompidas()) >= 2)
    assert.equal((await ultimaDaIa(a))?.status, 'error')
    assert.match((await ultimaDaIa(a))!.content, /interrompida/)

    // Sem reiniciar: a linha 'running' de conversa que não está rodando é órfã.
    await db.query(`insert into messages (conversation_id, role, content, status) values ($1, 'assistant', '', 'running')`, [b])
    assert.equal((await ultimaDaIa(b))?.status, 'error')
  })

  it('o histórico que vai ao modelo deixa de fora a resposta que não terminou', async () => {
    const conv = String((await as('viewer').post('/api/v1/ai/conversations')).body.id)
    await db.query(`insert into messages (conversation_id, role, content, status) values ($1, 'assistant', 'TEXTO-DE-ERRO', 'error')`, [conv])
    const antes = chamadas
    await perguntarESair(conv, 'quanto é 1?')
    await waitFor(async () => ((await ultimaDaIa(conv))?.status === 'done' ? true : null), 20_000)
    assert.ok(chamadas > antes)
    assert.ok(ultimoPedido.includes('quanto é 1?'), 'o pedido conferido não é desta conversa')
    assert.ok(!ultimoPedido.includes('TEXTO-DE-ERRO'), 'a resposta com erro foi ao modelo como se fosse resposta')
  })
})
