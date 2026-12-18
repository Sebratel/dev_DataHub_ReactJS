// Painel de sincronização (admin): modo, chaves incrementais, identidade da
// linha, piso, disparo manual e histórico. O sync roda em fila no servidor;
// aqui só configuramos e acompanhamos.
//
// A segunda linha de controles ("atualizar em vez de duplicar") existe porque o
// incremental de uma chave só não dava conta do caso real: tabela com created e
// modified, em que o modified só é preenchido quando houve edição. Escolher
// 'modified' descartava em silêncio toda linha nunca editada (NULL nunca é > que
// nada, em SQL); escolher 'created' nunca trazia edição. Agora são duas chaves,
// uma passada para cada, e a identidade da linha junta as duas pontas.
import { useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { Play, Loader2, Square, Fingerprint, Lock, Check } from 'lucide-react'
import type { SyncQueueState, DatasetDetail, SyncSchedule } from '@datahub/shared'
import { api } from '@/lib/api'
import { CADENCE_LABEL, scheduleRhythm } from '@/lib/schedules'
import { useAuthStore } from '@/store/authStore'
import RunsHistory, { useSyncRuns } from './RunsHistory'
import DedupeKeysDialog from './DedupeKeysDialog'

const MODE_LABEL: Record<string, string> = {
  live: 'Ao vivo (sem lake — apenas preview admin)',
  snapshot: 'Snapshot (recarrega tudo a cada sync)',
  incremental: 'Incremental (só novidades, por watermark)',
}

// As cadências de relógio fixo que um conjunto de FONTE pode ter. 'cascade' é
// só de calculado e não entra aqui.
const FIXED_CADENCES = ['daily', 'hourly', 'manual'] as const

// A frequência é UM campo com dois tipos de valor: uma cadência fixa
// ('hourly') ou um agendamento ('sched:<id>'). Antes eram dois lugares — o
// <select> daqui e a tela de Agendamentos —, e o conjunto num agendamento
// perdia o campo: a frequência era a única parte da regra que não se mudava
// na página do próprio conjunto.
const SCHED = 'sched:'
function frequencyOf(sync: DatasetDetail['sync']): string {
  if (sync?.cadence === 'schedule' && sync.scheduleId) return SCHED + sync.scheduleId
  return sync?.cadence ?? 'daily'
}

export default function SyncPanel({ dataset, onSynced }: { dataset: DatasetDetail; onSynced: () => void }) {
  const [mode, setMode] = useState(dataset.sync?.mode ?? 'live')
  const [incKey, setIncKey] = useState(dataset.sync?.incrementalKey ?? '')
  const [incKey2, setIncKey2] = useState(dataset.sync?.incrementalKey2 ?? '')
  const [freq, setFreq] = useState(frequencyOf(dataset.sync))
  const [since, setSince] = useState(dataset.sync?.since ?? '')
  const [sinceDays, setSinceDays] = useState(dataset.sync?.sinceDays?.toString() ?? '')
  // Piso fixo e piso relativo são o mesmo campo conceitual — a tela escolhe um.
  const [sinceMode, setSinceMode] = useState<'fixed' | 'relative'>(
    dataset.sync?.sinceDays != null ? 'relative' : 'fixed',
  )
  const [dedupe, setDedupe] = useState<string[]>(dataset.sync?.dedupeKeys ?? [])
  const [lag, setLag] = useState((dataset.sync?.watermarkLagMinutes ?? 0).toString())
  const [lagValues, setLagValues] = useState((dataset.sync?.watermarkLagValues ?? 0).toString())
  const [sweep, setSweep] = useState((dataset.sync?.deleteSweepHours ?? 0).toString())
  const [dialogAberto, setDialogAberto] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  // Confirmação de que salvou. Sem isto o clique em "Salvar configuração" não
  // devolvia sinal nenhum — a tela ficava idêntica antes e depois, e a única
  // forma de saber era recarregar a página e conferir.
  const [salvo, setSalvo] = useState(false)
  // true quando o clique nao mudou nada porque o conjunto ja estava na fila.
  const [jaEstava, setJaEstava] = useState(false)
  // Os agendamentos entram como opções do campo Frequência. Sem a lista (falha
  // de rede), o campo ainda mostra o agendamento atual — ver a opção de
  // reserva no <select>. Recarrega quando o conjunto troca de agendamento,
  // para a contagem de "outros conjuntos" sair certa.
  const [agendamentos, setAgendamentos] = useState<SyncSchedule[]>([])
  useEffect(() => {
    api<{ schedules: SyncSchedule[] }>('/api/v1/schedules')
      .then((r) => setAgendamentos(r.schedules))
      .catch(() => { /* o campo segue com as cadências fixas e o valor atual */ })
  }, [dataset.sync?.scheduleId])
  const agendamentoDe = (f: string) => f.startsWith(SCHED) ? agendamentos.find((s) => SCHED + s.id === f) ?? null : null
  const { runs, isRunning: runningNow, queue, setQueue } = useSyncRuns(dataset.id, onSynced)
  const naFila = queue?.state === 'queued'

  // O que está gravado hoje, na mesma forma do formulário. Comparar os dois é
  // o que responde "tem algo para salvar?" — e um botão que só habilita quando
  // há mudança já é, sozinho, metade da confirmação que faltava.
  const gravado = JSON.stringify({
    mode: dataset.sync?.mode ?? 'live',
    incKey: dataset.sync?.incrementalKey ?? '',
    incKey2: dataset.sync?.incrementalKey2 ?? '',
    freq: frequencyOf(dataset.sync),
    since: dataset.sync?.since ?? '',
    sinceDays: dataset.sync?.sinceDays?.toString() ?? '',
    dedupe: dataset.sync?.dedupeKeys ?? [],
    lag: (dataset.sync?.watermarkLagMinutes ?? 0).toString(),
    lagValues: (dataset.sync?.watermarkLagValues ?? 0).toString(),
    sweep: (dataset.sync?.deleteSweepHours ?? 0).toString(),
  })
  const atual = JSON.stringify({ mode, incKey, incKey2, freq, since, sinceDays, dedupe, lag, lagValues, sweep })
  const alterado = gravado !== atual
  const freqGravada = frequencyOf(dataset.sync)

  async function saveConfig() {
    setBusy(true)
    setError(null)
    setSalvo(false)
    try {
      await api(`/api/v1/datasets/${dataset.id}/sync-config`, {
        method: 'PATCH',
        // Uma frequência só vai ao servidor: a cadência fixa OU o agendamento.
        // As duas juntas são recusadas, e a troca acontece na mesma gravação
        // do resto da regra — não há janela com o conjunto meio configurado.
        // A frequência só é enviada quando MUDOU: uma cadência fora da lista
        // (estado antigo, ex.: 'cascade') não é recusada por quem só veio
        // mudar o modo.
        body: JSON.stringify({
          syncMode: mode,
          incrementalKey: incKey || null,
          incrementalKey2: incKey2 || null,
          syncCadence: freq !== freqGravada && !freq.startsWith(SCHED) ? freq : undefined,
          scheduleId: freq !== freqGravada && freq.startsWith(SCHED) ? freq.slice(SCHED.length) : undefined,
          // Um piso só: o backend recusa os dois preenchidos.
          syncSince: sinceMode === 'fixed' ? (since || null) : null,
          syncSinceDays: sinceMode === 'relative' ? (sinceDays || null) : null,
          dedupeKeys: dedupe,
          watermarkLagMinutes: Number(lag) || 0,
          // Só existe com chave numérica e identidade; fora disso vai zerada.
          watermarkLagValues: temChaveNumerica && dedupe.length ? Number(lagValues) || 0 : 0,
          // Só vale com identidade de uma coluna; fora disso vai desligada.
          deleteSweepHours: dedupe.length === 1 ? Number(sweep) || 0 : 0,
        }),
      })
      // `onSynced` recarrega o conjunto, então `alterado` volta a ser falso e o
      // botão desabilita sozinho — o "Salvo" é o sinal explícito por cima disso,
      // porque "botão apagou" pode ser lido como "não funcionou".
      setSalvo(true)
      setTimeout(() => setSalvo(false), 4000)
      onSynced()
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Falha ao salvar configuração.')
    } finally {
      setBusy(false)
    }
  }

  async function syncNow() {
    setBusy(true)
    setError(null)
    try {
      const r = await api<{ alreadyQueued: boolean; queue: SyncQueueState }>(
        `/api/v1/datasets/${dataset.id}/sync`, { method: 'POST' },
      )
      // A posicao vem na resposta do clique, e nao no proximo poll: ate 3 s de
      // tela parada e tempo de sobra para alguem clicar de novo -- foi assim
      // que uma pessoa enfileirou o mesmo conjunto varias vezes.
      setQueue(r.queue)
      setJaEstava(r.alreadyQueued)
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Falha ao iniciar sincronização.')
    } finally {
      setBusy(false)
    }
  }

  async function cancelNow() {
    setBusy(true)
    setError(null)
    try {
      await api(`/api/v1/datasets/${dataset.id}/sync-cancel`, { method: 'POST' })
      // o run passa a 'cancelled' no proximo checkpoint entre lotes; o hook
      // useSyncRuns pega isso sozinho no proximo poll.
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Falha ao parar a sincronização.')
    } finally {
      setBusy(false)
    }
  }

  // Mudar COMO uma fonte atualiza é do admin master — o servidor recusa de
  // qualquer jeito (403). Aqui a tela desabilita antes do clique e diz o
  // porquê: descobrir a regra só depois de preencher tudo e apertar Salvar é
  // o pior jeito de aprender que não se pode.
  const isMaster = useAuthStore((s) => !!s.user?.master)
  // Ninguém é master no servidor. É estado de configuração quebrada, não de
  // permissão: mandar "peça ao master" aqui manda procurar alguém que não
  // existe — foi exatamente o beco em que o dono do hub caiu quando a variável
  // MASTER_ADMIN_EMAILS ficou de fora do docker-compose e nunca chegou à API.
  const semMaster = useAuthStore((s) => s.user != null && !s.user.masterConfigured)

  const campos = dataset.fields.filter((f) => !f.hidden)
  const numericOrDateFields = campos.filter((f) => f.type === 'number' || f.type === 'date')
  // A folga em minutos não vale para chave numérica (id): ela tem a sua, em valores.
  const temChaveNumerica = [incKey, incKey2].some((k) => !!k && campos.find((f) => f.key === k)?.type === 'number')
  const rotulo = (key: string) => campos.find((f) => f.key === key)?.label ?? key
  const ctrl = 'rounded-lg border border-zinc-200 bg-white px-3 py-2 text-sm dark:border-zinc-700 dark:bg-zinc-950'

  return (
    <div className="mt-5 rounded-xl border border-zinc-200 bg-white p-3.5 dark:border-zinc-800 dark:bg-zinc-900">
      <h2 className="text-sm font-medium uppercase tracking-wider text-zinc-400">Sincronização com o lake (admin)</h2>

      {!isMaster && (
        semMaster ? (
          <div className="mt-3 flex items-start gap-2.5 rounded-lg border border-amber-300 bg-amber-50 p-3 dark:border-amber-700 dark:bg-amber-950/30">
            <Lock size={14} className="mt-0.5 shrink-0 text-amber-600 dark:text-amber-400" />
            <p className="text-xs leading-relaxed text-amber-800 dark:text-amber-300">
              <strong>Nenhum administrador master está configurado neste servidor</strong> — por isso ninguém
              consegue alterar como as fontes atualizam, nem há a quem pedir. Defina{' '}
              <code className="rounded bg-amber-100 px-1 dark:bg-amber-900/50">MASTER_ADMIN_EMAILS</code> nas
              variáveis da stack (ou <code className="rounded bg-amber-100 px-1 dark:bg-amber-900/50">ADMIN_EMAILS</code>,
              que ela herda) e faça o redeploy. Confira também se a variável consta do{' '}
              <code className="rounded bg-amber-100 px-1 dark:bg-amber-900/50">docker-compose.yml</code>: o que
              não estiver listado lá não chega ao contêiner, por mais que apareça preenchido no Portainer.
            </p>
          </div>
        ) : (
          <div className="mt-3 flex items-start gap-2.5 rounded-lg border border-zinc-200 bg-zinc-50 p-3 dark:border-zinc-800 dark:bg-zinc-950/40">
            <Lock size={14} className="mt-0.5 shrink-0 text-zinc-400" />
            <p className="text-xs leading-relaxed text-zinc-500">
              Somente o <strong>administrador master</strong> altera como uma fonte atualiza — modo, chaves,
              identidade da linha e frequência mexem na carga sobre os bancos de produção. Você continua podendo
              <strong> sincronizar agora</strong> e acompanhar o histórico. Conjuntos calculados seguem liberados.
            </p>
          </div>
        )
      )}

      {/* fieldset + display:contents: desabilita TODO controle de configuração
          de uma vez, sem mudar o layout. Marcar campo a campo deixaria um de
          fora na próxima vez que alguém acrescentasse um. */}
      <fieldset disabled={!isMaster} className="contents">
      <div className="mt-4 flex flex-wrap items-end gap-3">
        <label className="text-sm">
          <span className="mb-1 block text-xs text-zinc-500">Modo</span>
          <select value={mode} onChange={(e) => setMode(e.target.value as typeof mode)} className={ctrl}>
            {Object.entries(MODE_LABEL).map(([v, l]) => <option key={v} value={v}>{l}</option>)}
          </select>
        </label>
        {mode === 'incremental' && (
          <label className="text-sm">
            <span className="mb-1 block text-xs text-zinc-500">Chave incremental (número ou data crescente)</span>
            <select value={incKey} onChange={(e) => setIncKey(e.target.value)} className={ctrl}>
              <option value="">— escolha —</option>
              {numericOrDateFields.map((f) => <option key={f.key} value={f.key}>{f.label}</option>)}
            </select>
          </label>
        )}
        {mode === 'incremental' && incKey && (
          <div className="text-sm">
            <span className="mb-1 block text-xs text-zinc-500">
              Publicar a partir de <span className="text-zinc-400">(opcional — corta a 1ª carga)</span>
            </span>
            <div className="flex items-stretch gap-1">
              <div className="flex overflow-hidden rounded-lg border border-zinc-200 dark:border-zinc-700">
                <button
                  type="button"
                  onClick={() => setSinceMode('fixed')}
                  className={`px-2.5 text-xs ${sinceMode === 'fixed' ? 'bg-accent-soft text-zinc-900 dark:bg-zinc-800 dark:text-zinc-100' : 'text-zinc-500'}`}
                >
                  Data fixa
                </button>
                <button
                  type="button"
                  onClick={() => setSinceMode('relative')}
                  className={`border-l border-zinc-200 px-2.5 text-xs dark:border-zinc-700 ${sinceMode === 'relative' ? 'bg-accent-soft text-zinc-900 dark:bg-zinc-800 dark:text-zinc-100' : 'text-zinc-500'}`}
                >
                  Últimos dias
                </button>
              </div>
              {sinceMode === 'fixed' ? (
                <input
                  type={campos.find((f) => f.key === incKey)?.type === 'date' ? 'date' : 'number'}
                  value={since}
                  onChange={(e) => setSince(e.target.value)}
                  placeholder="tudo desde o início"
                  className={ctrl}
                />
              ) : (
                <div className="flex items-center gap-1.5">
                  <input
                    type="number"
                    min={1}
                    max={3650}
                    value={sinceDays}
                    onChange={(e) => setSinceDays(e.target.value)}
                    placeholder="7"
                    className={`${ctrl} w-24`}
                  />
                  <span className="text-xs text-zinc-500">dias atrás</span>
                </div>
              )}
            </div>
          </div>
        )}
        {mode !== 'live' && (
          <label className="text-sm">
            <span className="mb-1 block text-xs text-zinc-500">Frequência (de quanto em quanto tempo sincroniza sozinho)</span>
            <select value={freq} onChange={(e) => setFreq(e.target.value)} className={`${ctrl} max-w-[460px]`}>
              {FIXED_CADENCES.map((c) => <option key={c} value={c}>{CADENCE_LABEL[c]}</option>)}
              {/* Valor gravado que não está entre as opções (agendamento que
                  a lista não trouxe, cadência antiga). Sem esta opção o
                  <select> mostraria a primeira da lista como se fosse a atual. */}
              {!FIXED_CADENCES.some((c) => c === freq) && !agendamentoDe(freq) && (
                <option value={freq}>{freq.startsWith(SCHED) ? 'Agendamento atual' : CADENCE_LABEL[freq] ?? freq}</option>
              )}
              {agendamentos.length > 0 && (
                <optgroup label="Agendamentos (valem para vários conjuntos)">
                  {agendamentos.map((s) => (
                    <option key={s.id} value={SCHED + s.id}>{s.name} — {scheduleRhythm(s)}</option>
                  ))}
                </optgroup>
              )}
            </select>
          </label>
        )}
      </div>

      {mode !== 'live' && <FrequencyNote
        freq={freq}
        gravada={freqGravada}
        agendamento={agendamentoDe(freq)}
        anterior={agendamentoDe(freqGravada)}
        snapshot={mode === 'snapshot'}
        rowCount={dataset.rowCount}
      />}

      {mode === 'incremental' && incKey && (
        <div className="mt-3 rounded-lg border border-zinc-200 bg-zinc-50/60 p-3 dark:border-zinc-800 dark:bg-zinc-950/40">
          <p className="text-xs font-medium uppercase tracking-wider text-zinc-400">Atualizar em vez de duplicar</p>
          <div className="mt-3 flex flex-wrap items-end gap-3">
            <div className="text-sm">
              <span className="mb-1 block text-xs text-zinc-500">Identidade da linha</span>
              <button
                type="button"
                onClick={() => setDialogAberto(true)}
                className={`${ctrl} flex max-w-[260px] items-center gap-2 hover:bg-zinc-100 dark:hover:bg-zinc-800`}
              >
                <Fingerprint size={14} className="shrink-0 text-zinc-400" />
                <span className="truncate">
                  {dedupe.length ? dedupe.map(rotulo).join(', ') : '— definir —'}
                </span>
              </button>
            </div>
            <label className="text-sm">
              <span className="mb-1 block text-xs text-zinc-500">2ª chave (ex.: data de edição)</span>
              <select
                value={incKey2}
                onChange={(e) => setIncKey2(e.target.value)}
                disabled={!dedupe.length}
                title={dedupe.length
                  ? 'Uma passada para cada chave: traz o que foi criado E o que foi editado.'
                  : 'Defina a identidade da linha primeiro — sem ela, a linha criada E editada entraria duas vezes no lake.'}
                className={`${ctrl} disabled:cursor-not-allowed disabled:opacity-50`}
              >
                <option value="">— nenhuma —</option>
                {numericOrDateFields.filter((f) => f.key !== incKey)
                  .map((f) => <option key={f.key} value={f.key}>{f.label}</option>)}
              </select>
            </label>
            <label className="text-sm">
              <span className="mb-1 block text-xs text-zinc-500">
                Folga de reconferência <span className="text-zinc-400">(não é frequência)</span>
              </span>
              <div className="flex items-center gap-1.5">
                <input
                  type="number"
                  min={0}
                  max={10080}
                  value={lag}
                  onChange={(e) => setLag(e.target.value)}
                  title="Quanto o corte volta no tempo a cada sincronização. Não muda de quanto em quanto tempo ela roda — isso é a frequência."
                  className={`${ctrl} w-24`}
                />
                <span className="text-xs text-zinc-500">min</span>
              </div>
            </label>
            {temChaveNumerica && (
              <label className="text-sm">
                <span className="mb-1 block text-xs text-zinc-500">
                  Folga da chave numérica <span className="text-zinc-400">(ids)</span>
                </span>
                <div className="flex items-center gap-1.5">
                  <input
                    type="number"
                    min={0}
                    max={1000000}
                    value={lagValues}
                    disabled={!dedupe.length}
                    onChange={(e) => setLagValues(e.target.value)}
                    title={dedupe.length
                      ? 'Quantos valores da chave numérica cada sincronização relê para trás. Pega a linha cujo id saiu antes, mas que só apareceu na fonte depois da carga (commit tardio).'
                      : 'Defina a identidade da linha primeiro — sem ela, as linhas relidas entrariam duas vezes no lake.'}
                    className={`${ctrl} w-24 disabled:cursor-not-allowed disabled:opacity-50`}
                  />
                  <span className="text-xs text-zinc-500">valores</span>
                </div>
              </label>
            )}
            <label className="text-sm">
              <span className="mb-1 block text-xs text-zinc-500">
                Remover apagadas na fonte <span className="text-zinc-400">(0 = não)</span>
              </span>
              <div className="flex items-center gap-1.5">
                <input
                  type="number"
                  min={0}
                  max={720}
                  value={sweep}
                  disabled={dedupe.length !== 1}
                  onChange={(e) => setSweep(e.target.value)}
                  title={dedupe.length === 1
                    ? 'De quantas em quantas horas, no máximo, a carga confere as chaves da fonte e tira do lake o que foi apagado lá. Lê só a coluna da identidade.'
                    : 'Precisa de uma identidade de UMA coluna (normalmente o id).'}
                  className={`${ctrl} w-24 disabled:cursor-not-allowed disabled:opacity-50`}
                />
                <span className="text-xs text-zinc-500">h</span>
              </div>
            </label>
          </div>
          <p className="mt-2.5 max-w-3xl text-xs text-zinc-500">
            {dedupe.length ? (
              <>
                Quando a mesma identidade voltar da fonte, a versão mais recente <strong>substitui</strong> a
                anterior — vale a maior data entre as chaves escolhidas.
              </>
            ) : (
              <>
                Sem identidade, cada sincronização apenas <strong>acrescenta</strong>: uma linha editada passa a
                conviver com a versão antiga dela no lake, e a contagem sobe sozinha.
              </>
            )}
            {' '}
            {/* A folga foi confundida com frequência mais de uma vez, e o nome
                não ajuda. Dizer o que ela faz em uma frase, aqui do lado, custa
                menos que uma pergunta. */}
            A <strong>folga</strong> não muda de quanto em quanto tempo a sincronização roda (isso é a
            frequência): ela faz cada execução reler os últimos minutos, para que uma edição que chegue com
            carimbo atrasado não fique atrás do corte. <strong>0 min</strong> desliga.
          </p>
        </div>
      )}

      </fieldset>

      <div className="mt-3 flex flex-wrap items-center gap-3">
        <button
          onClick={saveConfig}
          // Fora do fieldset porque "Sincronizar agora" e "Parar" são vizinhos
          // dele e continuam valendo para admin — operar não é reconfigurar.
          disabled={!isMaster || busy || !alterado || (mode === 'incremental' && !incKey)}
          title={!isMaster
            ? 'Somente o administrador master altera a atualização de uma fonte.'
            : !alterado ? 'Nada mudou desde a última gravação.' : undefined}
          className={`flex items-center gap-2 rounded-lg border px-3 py-2 text-sm disabled:opacity-50 ${salvo
            ? 'border-emerald-300 bg-emerald-50 text-emerald-700 dark:border-emerald-800 dark:bg-emerald-950/40 dark:text-emerald-400'
            : 'border-zinc-200 hover:bg-zinc-100 dark:border-zinc-700 dark:hover:bg-zinc-800'}`}
        >
          {busy ? <Loader2 size={14} className="animate-spin" />
            : salvo ? <Check size={14} /> : null}
          {salvo ? 'Configuração salva' : 'Salvar configuração'}
        </button>
        {mode !== 'live' && (
          <button
            onClick={syncNow}
            // NA FILA tambem desabilita. Era o buraco: quem espera nao tem
            // linha em sync_runs, entao `runningNow` era false e o botao
            // continuava clicavel, sem nada na tela ter mudado.
            disabled={busy || runningNow || naFila}
            title={naFila ? 'Este conjunto ja esta na fila.' : undefined}
            className="flex items-center gap-2 rounded-lg bg-accent px-3 py-2 text-sm text-zinc-950 hover:bg-accent-hover disabled:opacity-60"
          >
            {(runningNow || naFila) ? <Loader2 size={14} className="animate-spin" /> : <Play size={14} />}
            {runningNow ? 'Sincronizando…' : naFila ? 'Na fila…' : 'Sincronizar agora'}
          </button>
        )}
        {runningNow && (
          <button
            onClick={cancelNow}
            disabled={busy}
            className="flex items-center gap-2 rounded-lg border border-red-300 px-3 py-2 text-sm text-red-600 hover:bg-red-50 disabled:opacity-60 dark:border-red-800 dark:text-red-400 dark:hover:bg-red-950/40"
          >
            <Square size={14} /> Parar
          </button>
        )}
      </div>
      {/* Onde o conjunto está na fila. A fila é sequencial no hub inteiro —
          um conjunto por vez —, então "na fila" é o estado normal quando
          alguém pede uma carga enquanto outra roda. Dizer isso, com a posição,
          é o que evita o clique repetido. */}
      {naFila && (
        <div className="mt-3 flex flex-wrap items-center gap-x-2 gap-y-1 rounded-lg border border-zinc-200 bg-zinc-50 px-3 py-2 text-sm dark:border-zinc-800 dark:bg-zinc-900">
          <Loader2 size={13} className="animate-spin text-zinc-400" />
          <span className="font-medium">
            {queue!.position === 1 ? 'É o próximo da fila' : `${queue!.position}º na fila`}
          </span>
          <span className="text-zinc-500">
            de {queue!.waiting} esperando
            {queue!.busy && ' · uma carga está em andamento agora'}
          </span>
          {jaEstava && (
            <span className="text-zinc-500">— você já tinha pedido; o clique não repetiu nada.</span>
          )}
        </div>
      )}
      {naFila && (
        <p className="mt-1.5 text-xs leading-relaxed text-zinc-500">
          As cargas rodam uma de cada vez em toda a plataforma, para não disputar as bases de
          produção. Esta entra assim que a anterior terminar — não precisa clicar de novo.
        </p>
      )}

      {error && <p className="mt-3 text-sm text-red-500">{error}</p>}

      {dialogAberto && (
        <DedupeKeysDialog
          fields={campos}
          value={dedupe}
          onClose={() => setDialogAberto(false)}
          onConfirm={(keys) => {
            setDedupe(keys)
            // Tirar a identidade invalida a 2ª chave: o backend recusaria o par,
            // e deixar o <select> preenchido faria o erro aparecer só no Salvar.
            if (!keys.length) setIncKey2('')
          }}
        />
      )}

      <RunsHistory runs={runs} />
    </div>
  )
}

// O que a frequência escolhida significa, dito do lado do campo: quem mais
// segue o mesmo agendamento, o que acontece ao sair dele, e quando a escolha
// pesa na produção. O caso que motivou: um snapshot de quase 2 milhões de
// linhas num agendamento de 5 minutos, relendo a tabela inteira o dia todo.
function FrequencyNote({ freq, gravada, agendamento, anterior, snapshot, rowCount }: {
  freq: string
  gravada: string
  agendamento: SyncSchedule | null
  anterior: SyncSchedule | null
  snapshot: boolean
  rowCount: number | null
}) {
  const outros = agendamento ? (agendamento.datasetCount ?? 0) - (freq === gravada ? 1 : 0) : 0
  const frequente = freq === 'hourly' || freq.startsWith(SCHED)
  if (!agendamento && !(anterior && freq !== gravada) && !(snapshot && frequente)) return null
  return (
    <div className="mt-2 grid max-w-3xl gap-1.5">
      {agendamento && (
        <p className="text-xs leading-relaxed text-zinc-500">
          Segue o agendamento <strong>{agendamento.name}</strong> — {scheduleRhythm(agendamento)}.
          {outros > 0 && <> Outros {outros} conjunto(s) seguem o mesmo agendamento.</>}{' '}
          Mudar o horário dele muda todos os conjuntos que o seguem; isso é em{' '}
          <Link to="/admin/sync-rules" className="text-info hover:underline dark:text-info-dark">Regras de atualização</Link>.
        </p>
      )}
      {anterior && freq !== gravada && (
        <p className="text-xs leading-relaxed text-zinc-500">
          Ao salvar, este conjunto sai do agendamento <strong>{anterior.name}</strong>.
        </p>
      )}
      {snapshot && frequente && (
        <p className="rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-xs leading-relaxed text-amber-800 dark:border-amber-700 dark:bg-amber-950/30 dark:text-amber-300">
          Em snapshot, cada execução relê a tabela inteira na fonte
          {rowCount != null && <> (hoje, {rowCount.toLocaleString('pt-BR')} linhas)</>}. Com esta frequência,
          isso se repete várias vezes por dia contra a produção — prefira incremental.
        </p>
      )}
    </div>
  )
}
