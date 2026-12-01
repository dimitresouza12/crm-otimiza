import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react'
import { CalendarCheck, CalendarDays, Check, ChevronLeft, ChevronRight, CircleAlert, Link2, LoaderCircle, Sparkles, Trash2, Unplug } from 'lucide-react'
import { api, type Appointment, type AppointmentKind, type CalendarSlots, type GoogleStatus, type Session } from './lib/api'

const errorText = (reason: unknown, fallback: string) => reason instanceof Error ? reason.message : fallback
const kinds: Array<{ id: AppointmentKind; label: string }> = [{ id: 'consulta', label: 'Consulta' }, { id: 'exame', label: 'Exame' }, { id: 'reuniao', label: 'Reunião' }, { id: 'outro', label: 'Outro' }]
const durations = [15, 30, 45, 60, 90, 120]
const timeOf = (iso: string) => new Date(iso).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit', timeZone: 'America/Sao_Paulo' })
const dayOf = (iso: string) => new Date(iso).toLocaleDateString('pt-BR', { weekday: 'short', day: '2-digit', month: '2-digit', timeZone: 'America/Sao_Paulo' })
// Data de hoje no fuso de Brasília (AAAA-MM-DD), para o campo de data não aceitar dia passado.
const todayLocal = () => new Date(Date.now() - 3 * 3_600_000).toISOString().slice(0, 10)

export type ScheduleTarget = { opportunityId: string; name: string; date?: string }

// Formulário de marcar horário: abre direto do card. Mostra só os horários livres (expediente + o que já está ocupado, inclusive no Google).
export function ScheduleForm({ session, target, hint, onDone, onCancel }: { session: Session; target: ScheduleTarget; hint?: { when: string | null; text: string | null }; onDone: (result: { movedToWon: boolean; inGoogle: boolean; warning: string | null }) => void; onCancel: () => void }) {
  const [kind, setKind] = useState<AppointmentKind>('consulta')
  const [date, setDate] = useState(() => target.date && target.date >= todayLocal() ? target.date : todayLocal())
  const [duration, setDuration] = useState(30)
  const [slots, setSlots] = useState<CalendarSlots | null>(null)
  const [slotError, setSlotError] = useState('')
  const [chosen, setChosen] = useState<string | null>(null)
  const [notes, setNotes] = useState('')
  const [google, setGoogle] = useState<GoogleStatus | null>(null)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => { void api.googleStatus(session).then(setGoogle).catch(() => undefined) }, [session])
  useEffect(() => {
    let cancelled = false
    setSlots(null); setChosen(null); setSlotError('')
    api.calendarSlots(session, date, duration).then((result) => { if (!cancelled) setSlots(result) }).catch((reason) => { if (!cancelled) setSlotError(errorText(reason, 'Não foi possível carregar os horários.')) })
    return () => { cancelled = true }
  }, [session, date, duration])

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    if (!chosen) { setError('Escolha um horário.'); return }
    setSaving(true); setError('')
    try {
      const result = await api.createAppointment(session, { opportunityId: target.opportunityId, kind, notes: notes.trim() || undefined, startsAt: chosen, durationMin: duration })
      onDone(result)
    } catch (reason) { setError(errorText(reason, 'Não foi possível marcar o horário.')); setChosen(null); void api.calendarSlots(session, date, duration).then(setSlots).catch(() => undefined) } finally { setSaving(false) }
  }

  return <form className="schedule" onSubmit={submit}>
    <header className="schedule__head"><span className="schedule__icon"><CalendarDays size={20} aria-hidden="true" /></span><div><span className="eyebrow">AGENDAR</span><h2>Marcar horário para {target.name}</h2></div></header>
    {(hint?.when || hint?.text) && <p className="schedule__hint"><Sparkles size={15} aria-hidden="true" /><span>A IA viu um pedido de horário na conversa{hint.when ? <>: <b>{hint.when}</b></> : '.'}{hint.text ? <> <i>“{hint.text}”</i></> : null}</span></p>}

    <div className="schedule__field" role="radiogroup" aria-label="Tipo do compromisso"><span>O que vai ser marcado</span>
      <div className="schedule__seg">{kinds.map((item) => <button key={item.id} type="button" role="radio" aria-checked={kind === item.id} className={kind === item.id ? 'is-on' : ''} onClick={() => setKind(item.id)}>{item.label}</button>)}</div>
    </div>

    <div className="schedule__row">
      <label className="schedule__field"><span>Dia</span><input type="date" required min={todayLocal()} value={date} onChange={(event) => setDate(event.target.value)} /></label>
      <label className="schedule__field"><span>Duração</span><select value={duration} onChange={(event) => setDuration(Number(event.target.value))}>{durations.map((value) => <option key={value} value={value}>{value} min</option>)}</select></label>
    </div>

    <div className="schedule__field"><span>Horários livres em {dayOf(`${date}T12:00:00-03:00`)}</span>
      {slotError ? <p className="form-error">{slotError}</p> : !slots ? <p className="schedule__loading"><LoaderCircle size={16} className="spin" aria-hidden="true" /> Procurando horários…</p> : slots.closed ? <p className="schedule__empty">Sem expediente neste dia. Escolha outro dia.</p> : slots.slots.length ? <div className="schedule__slots" role="radiogroup" aria-label="Horários livres">{slots.slots.map((slot) => <button key={slot} type="button" role="radio" aria-checked={chosen === slot} className={chosen === slot ? 'is-on' : ''} onClick={() => setChosen(slot)}>{timeOf(slot)}</button>)}</div> : <p className="schedule__empty">Nenhum horário livre neste dia. Escolha outro.</p>}
      {slots?.warning && <p className="schedule__warn"><CircleAlert size={14} aria-hidden="true" /> {slots.warning}</p>}
    </div>

    <label className="schedule__field"><span>Observações <small>opcional</small></span><textarea rows={2} maxLength={1000} value={notes} onChange={(event) => setNotes(event.target.value)} placeholder="Ex.: trazer pedido médico, retorno, qual médico…" /></label>

    <p className="schedule__where">{google?.connected ? <CalendarCheck size={15} aria-hidden="true" /> : <CircleAlert size={15} aria-hidden="true" />}<span>{google?.connected ? <>Vai criar o evento no Google Agenda <b>{google.calendarName ?? google.email}</b>.</> : <>Google Agenda não está conectado: o horário fica marcado só no CRM. Conecte em Configurações → Google Agenda.</>} O card vai para <b>Ganhos</b>.</span></p>
    {error && <p className="form-error" role="alert">{error}</p>}
    <div className="schedule__actions"><button className="secondary-button" type="button" onClick={onCancel}>Cancelar</button><button className="primary-button" type="submit" disabled={saving || !chosen}>{saving ? 'Marcando…' : chosen ? `Marcar às ${timeOf(chosen)}` : 'Escolha um horário'} <Check size={16} aria-hidden="true" /></button></div>
  </form>
}

// Próximos horários marcados para um lead, com opção de cancelar (apaga o evento do Google também).
export function LeadAppointments({ session, opportunityId, refreshKey }: { session: Session; opportunityId: string; refreshKey: number }) {
  const [items, setItems] = useState<Appointment[] | null>(null)
  const [message, setMessage] = useState('')
  const load = useCallback(() => { void api.appointments(session, opportunityId).then(setItems).catch(() => setItems([])) }, [session, opportunityId])
  useEffect(() => { load() }, [load, refreshKey])
  if (!items?.length) return null
  const cancel = async (id: string) => {
    if (!window.confirm('Cancelar este horário? O evento também sai do Google Agenda.')) return
    try { const result = await api.cancelAppointment(session, id); setMessage(result.warning ?? 'Horário cancelado.'); load() } catch (reason) { setMessage(errorText(reason, 'Não foi possível cancelar.')) }
  }
  return <section className="drawer__section schedule-list"><h3>Horários marcados</h3>{message && <p className="schedule__note" role="status">{message}</p>}<ul>{items.map((item) => <li key={item.id}>
    <div><b>{kinds.find((kind) => kind.id === item.kind)?.label ?? 'Compromisso'} · {dayOf(item.startsAt)} às {timeOf(item.startsAt)}</b><small>{item.inGoogle ? 'No Google Agenda' : item.googleError ? 'Só no CRM (falhou no Google)' : 'Só no CRM'}{item.notes ? ` · ${item.notes}` : ''}</small></div>
    <button type="button" className="icon-button" aria-label="Cancelar horário" title="Cancelar horário" onClick={() => void cancel(item.id)}><Trash2 size={16} /></button>
  </li>)}</ul></section>
}

// Em Configurações: conectar a conta Google, escolher a agenda e desconectar.
export function GoogleCalendarPanel({ session, canManage, resultFlag }: { session: Session | null; canManage: boolean; resultFlag: 'ok' | 'erro' | null }) {
  const [status, setStatus] = useState<GoogleStatus | null>(null)
  const [calendars, setCalendars] = useState<Array<{ id: string; name: string }>>([])
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const load = useCallback(async () => {
    if (!session) return
    const result = await api.googleStatus(session)
    setStatus(result)
    if (result.connected) setCalendars(await api.googleCalendars(session).catch(() => []))
  }, [session])
  useEffect(() => { void load().catch(() => setError('Não foi possível carregar a integração.')) }, [load])

  const connect = async () => {
    if (!session) return
    setBusy(true); setError('')
    try { const { url } = await api.googleConnect(session); window.location.assign(url) } catch (reason) { setError(errorText(reason, 'Não foi possível iniciar a conexão.')); setBusy(false) }
  }
  const choose = async (calendarId: string) => {
    if (!session) return
    const name = calendars.find((item) => item.id === calendarId)?.name ?? calendarId
    setError('')
    try { await api.googleSetCalendar(session, calendarId, name); await load() } catch (reason) { setError(errorText(reason, 'Não foi possível trocar a agenda.')) }
  }
  const disconnect = async () => {
    if (!session || !window.confirm('Desconectar o Google Agenda? Os horários já marcados continuam no CRM e no Google.')) return
    setBusy(true); setError('')
    try { await api.googleDisconnect(session); await load() } catch (reason) { setError(errorText(reason, 'Não foi possível desconectar.')) } finally { setBusy(false) }
  }

  const resultNote = useMemo(() => resultFlag === 'ok' ? <p className="schedule__note" role="status"><Check size={14} aria-hidden="true" /> Google Agenda conectado. Escolha abaixo em qual agenda marcar.</p> : resultFlag === 'erro' ? <p className="form-error" role="alert">Não foi possível conectar o Google. Tente de novo e aceite todas as permissões da agenda.</p> : null, [resultFlag])

  if (!session || !status) return <p className="page-loading">Carregando…</p>
  return <div className="gcal">
    {resultNote}
    {!status.configured && <p className="form-error">A integração com o Google ainda não foi ativada neste servidor. Fale com a Otimiza AI.</p>}
    {status.connected ? <>
      <div className="gcal__account"><span className="gcal__ok"><CalendarCheck size={18} aria-hidden="true" /></span><div><b>Conectado como {status.email}</b><small>Os horários marcados no card viram eventos na agenda escolhida.</small></div></div>
      <label className="gcal__field"><span>Agenda que recebe os horários</span><select value={status.calendarId ?? 'primary'} disabled={!canManage} onChange={(event) => void choose(event.target.value)}>{calendars.length ? calendars.map((item) => <option key={item.id} value={item.id}>{item.name}</option>) : <option value={status.calendarId ?? 'primary'}>{status.calendarName ?? 'Agenda principal'}</option>}</select></label>
      {canManage && <button className="secondary-button" type="button" disabled={busy} onClick={() => void disconnect()}><Unplug size={16} aria-hidden="true" /> Desconectar</button>}
    </> : <>
      <ul className="gcal__benefits"><li><Check size={15} aria-hidden="true" /> Botão de agenda em cada card, com os horários livres</li><li><Check size={15} aria-hidden="true" /> Evento criado no Google na hora de marcar</li><li><Check size={15} aria-hidden="true" /> Card vai para Ganhos ao agendar</li></ul>
      {canManage && <p className="aff-muted"><b>Dica:</b> o Google pode mostrar “O Google não verificou este app”. É normal: clique em <b>Avançado</b>, depois em <b>Acessar Otimiza CRM</b> e em <b>Permitir</b>. Marque a opção de ver e editar eventos, senão o horário não será criado.</p>}
      {canManage ? <button className="primary-button" type="button" disabled={busy || !status.configured} onClick={() => void connect()}><Link2 size={16} aria-hidden="true" /> {busy ? 'Abrindo o Google…' : 'Conectar Google Agenda'}</button> : <p className="aff-muted">Só o titular ou o gerente pode conectar a agenda.</p>}
    </>}
    {error && <p className="form-error" role="alert">{error}</p>}
  </div>
}

// ───────── Página Agenda: calendário (principal), lista e tabela ─────────
const dayKey = (iso: string) => new Date(new Date(iso).getTime() - 3 * 3_600_000).toISOString().slice(0, 10)
const addDays = (key: string, amount: number) => new Date(new Date(`${key}T12:00:00Z`).getTime() + amount * 86_400_000).toISOString().slice(0, 10)
const startOfWeek = (key: string) => addDays(key, -new Date(`${key}T12:00:00Z`).getUTCDay())
const monthOf = (key: string) => `${key.slice(0, 7)}-01`
const addMonths = (key: string, amount: number) => { const d = new Date(`${monthOf(key)}T12:00:00Z`); d.setUTCMonth(d.getUTCMonth() + amount); return d.toISOString().slice(0, 10) }
const longDay = (key: string) => new Date(`${key}T12:00:00Z`).toLocaleDateString('pt-BR', { weekday: 'long', day: '2-digit', month: 'long', timeZone: 'UTC' })
const dayTitle = (key: string) => {
  const today = todayLocal()
  return key === today ? `Hoje · ${longDay(key)}` : key === addDays(today, 1) ? `Amanhã · ${longDay(key)}` : longDay(key)
}
const weekdayNames = ['dom', 'seg', 'ter', 'qua', 'qui', 'sex', 'sáb']
const kindLabel = (kind: AppointmentKind) => kinds.find((item) => item.id === kind)?.label ?? 'Compromisso'
const whereLabel = (item: Appointment) => item.inGoogle ? 'No Google' : item.googleError ? 'Falhou no Google' : 'Só no CRM'
const personOf = (item: Appointment) => item.contactName ?? item.title ?? 'Sem nome'
type AgendaView = 'calendario' | 'lista' | 'tabela'
type CalendarMode = 'mes' | 'semana'

export function AgendaPage({ session, leads, version, onNew, onOpenLead }: { session: Session; leads: Array<{ opportunityId: string; name: string }>; version: number; onNew: (target: ScheduleTarget) => void; onOpenLead: (opportunityId: string) => void }) {
  const [view, setView] = useState<AgendaView>('calendario')
  const [mode, setMode] = useState<CalendarMode>('mes')
  const [cursor, setCursor] = useState(todayLocal())
  const [selected, setSelected] = useState(todayLocal())
  const [items, setItems] = useState<Appointment[] | null>(null)
  const [google, setGoogle] = useState<GoogleStatus | null>(null)
  const [message, setMessage] = useState('')
  const [picking, setPicking] = useState(false)
  const [search, setSearch] = useState('')

  // Calendário pede o período que está na tela; lista e tabela mostram os próximos horários.
  const days = useMemo(() => {
    const start = mode === 'mes' ? startOfWeek(monthOf(cursor)) : startOfWeek(cursor)
    return Array.from({ length: mode === 'mes' ? 42 : 7 }, (_, index) => addDays(start, index))
  }, [mode, cursor])
  const rangeFrom = view === 'calendario' ? days[0] : undefined
  const rangeTo = view === 'calendario' ? addDays(days[days.length - 1], 1) : undefined
  const load = useCallback(() => {
    void api.appointments(session, undefined, rangeFrom && rangeTo ? { from: rangeFrom, to: rangeTo } : undefined).then(setItems).catch(() => { setItems([]); setMessage('Não foi possível carregar a agenda.') })
  }, [session, rangeFrom, rangeTo])
  useEffect(() => { setItems(null); load() }, [load, version])
  useEffect(() => { void api.googleStatus(session).then(setGoogle).catch(() => undefined) }, [session])

  const byDay = useMemo(() => {
    const map = new Map<string, Appointment[]>()
    for (const item of items ?? []) { const key = dayKey(item.startsAt); map.set(key, [...(map.get(key) ?? []), item]) }
    return map
  }, [items])
  const matches = useMemo(() => { const term = search.trim().toLowerCase(); return leads.filter((lead) => !term || lead.name.toLowerCase().includes(term)).slice(0, 30) }, [leads, search])
  const cancel = async (id: string) => {
    if (!window.confirm('Cancelar este horário? O evento também sai do Google Agenda.')) return
    try { const result = await api.cancelAppointment(session, id); setMessage(result.warning ?? 'Horário cancelado.'); load() } catch (reason) { setMessage(errorText(reason, 'Não foi possível cancelar.')) }
  }
  const move = (direction: -1 | 1) => { const next = mode === 'mes' ? addMonths(cursor, direction) : addDays(cursor, 7 * direction); setCursor(next); setSelected(next) }
  const goToday = () => { setCursor(todayLocal()); setSelected(todayLocal()) }
  const title = mode === 'mes'
    ? new Date(`${monthOf(cursor)}T12:00:00Z`).toLocaleDateString('pt-BR', { month: 'long', year: 'numeric', timeZone: 'UTC' })
    : `${new Date(`${days[0]}T12:00:00Z`).toLocaleDateString('pt-BR', { day: '2-digit', month: 'short', timeZone: 'UTC' })} – ${new Date(`${days[6]}T12:00:00Z`).toLocaleDateString('pt-BR', { day: '2-digit', month: 'short', year: 'numeric', timeZone: 'UTC' })}`
  const today = todayLocal()
  const selectedItems = byDay.get(selected) ?? []
  const upcoming = items ?? []

  const row = (item: Appointment) => <li key={item.id}>
    <time>{timeOf(item.startsAt)}<small>até {timeOf(item.endsAt)}</small></time>
    {item.opportunityId ? <button type="button" className="agenda__who" title="Abrir a ficha do cliente" onClick={() => onOpenLead(item.opportunityId!)}><b>{personOf(item)}</b><span>{kindLabel(item.kind)}{item.notes ? ` · ${item.notes}` : ''}</span></button> : <div><b>{personOf(item)}</b><span>{kindLabel(item.kind)}{item.notes ? ` · ${item.notes}` : ''}</span></div>}
    <em className={item.inGoogle ? 'is-google' : ''}>{whereLabel(item)}</em>
    <button type="button" className="icon-button" aria-label={`Cancelar horário de ${personOf(item)}`} title="Cancelar horário" onClick={() => void cancel(item.id)}><Trash2 size={16} /></button>
  </li>

  return <section className="agenda">
    <header className="agenda__head">
      <div><span className="schedule__eyebrow">AGENDA</span><h2>Agenda</h2><p>Consultas, exames e reuniões marcados no CRM.</p></div>
      <div className="agenda__tools">
        <div className="agenda__views" role="group" aria-label="Forma de ver a agenda">
          {([['calendario', 'Calendário'], ['lista', 'Lista'], ['tabela', 'Tabela']] as const).map(([id, label]) => <button key={id} type="button" aria-pressed={view === id} className={view === id ? 'is-on' : ''} onClick={() => setView(id)}>{label}</button>)}
        </div>
        <button className="primary-button" type="button" onClick={() => setPicking((value) => !value)}><CalendarDays size={16} aria-hidden="true" /> Novo horário</button>
      </div>
    </header>
    {google && <p className={`agenda__google ${google.connected ? 'is-on' : ''}`}>{google.connected ? <><CalendarCheck size={15} aria-hidden="true" /> Google Agenda conectado{google.email ? ` · ${google.email}` : ''}. Os horários marcados aparecem lá também.</> : <><CircleAlert size={15} aria-hidden="true" /> Google Agenda não conectado: os horários ficam só no CRM. Conecte em Configurações → Integrações → Google Agenda.</>}</p>}
    {picking && <div className="agenda__pick"><label className="schedule__field">{view === 'calendario' ? `Marcar em ${dayTitle(selected)}. Para qual lead?` : 'Para qual lead?'}<input autoFocus type="search" placeholder="Buscar pelo nome" value={search} onChange={(event) => setSearch(event.target.value)} /></label>
      {matches.length ? <ul>{matches.map((lead) => <li key={lead.opportunityId}><button type="button" onClick={() => { setPicking(false); setSearch(''); onNew({ ...lead, date: view === 'calendario' ? selected : undefined }) }}>{lead.name}</button></li>)}</ul> : <p className="schedule__empty">Nenhum lead com esse nome.</p>}</div>}
    {message && <p className="schedule__note" role="status">{message}</p>}

    {view === 'calendario' && <>
      <div className="agenda__bar">
        <div className="agenda__nav"><button type="button" className="icon-button" aria-label={mode === 'mes' ? 'Mês anterior' : 'Semana anterior'} onClick={() => move(-1)}><ChevronLeft size={18} /></button><button type="button" className="secondary-button" onClick={goToday}>Hoje</button><button type="button" className="icon-button" aria-label={mode === 'mes' ? 'Próximo mês' : 'Próxima semana'} onClick={() => move(1)}><ChevronRight size={18} /></button></div>
        <h3 className="agenda__title">{title}</h3>
        <div className="agenda__views" role="group" aria-label="Período do calendário">
          {([['mes', 'Mês'], ['semana', 'Semana']] as const).map(([id, label]) => <button key={id} type="button" aria-pressed={mode === id} className={mode === id ? 'is-on' : ''} onClick={() => setMode(id)}>{label}</button>)}
        </div>
      </div>
      <div className={`agenda__grid agenda__grid--${mode}`} role="grid" aria-label={title}>
        {weekdayNames.map((name) => <div key={name} className="agenda__weekday" role="columnheader">{name}</div>)}
        {days.map((key) => {
          const list = byDay.get(key) ?? []
          const outside = mode === 'mes' && key.slice(0, 7) !== cursor.slice(0, 7)
          const shown = mode === 'mes' ? list.slice(0, 3) : list
          return <div key={key} role="gridcell" tabIndex={0} aria-label={`${longDay(key)}: ${list.length} horário(s)`} aria-selected={selected === key} className={`agenda__cell ${outside ? 'is-outside' : ''} ${key === today ? 'is-today' : ''} ${selected === key ? 'is-selected' : ''}`} onClick={() => setSelected(key)} onKeyDown={(event) => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); setSelected(key) } }}>
            <span className="agenda__daynum">{Number(key.slice(8))}</span>
            {shown.map((item) => <button key={item.id} type="button" className={`agenda__chip agenda__chip--${item.kind}`} title={`${timeOf(item.startsAt)} · ${personOf(item)} · ${kindLabel(item.kind)}. Clique para abrir a ficha.`} onClick={(event) => { event.stopPropagation(); setSelected(key); if (item.opportunityId) onOpenLead(item.opportunityId) }}><b>{timeOf(item.startsAt)}</b> {personOf(item)}</button>)}
            {list.length > shown.length && <span className="agenda__more">+{list.length - shown.length} mais</span>}
          </div>
        })}
      </div>
      {items === null && <p className="schedule__loading"><LoaderCircle size={15} className="spin" aria-hidden="true" /> Carregando a agenda…</p>}
      <div className="agenda__day"><h3>{dayTitle(selected)}</h3>
        {selectedItems.length ? <ul>{selectedItems.map(row)}</ul> : <p className="schedule__empty">Nenhum horário neste dia.</p>}
      </div>
    </>}

    {view !== 'calendario' && (items === null ? <p className="schedule__loading"><LoaderCircle size={15} className="spin" aria-hidden="true" /> Carregando a agenda…</p>
      : !upcoming.length ? <div className="agenda__empty"><CalendarDays size={28} aria-hidden="true" /><b>Nenhum horário marcado</b><span>Use o botão de agenda em qualquer card, ou "Novo horário", para marcar uma consulta, exame ou reunião.</span></div>
      : view === 'lista' ? [...new Set(upcoming.map((item) => dayKey(item.startsAt)))].map((key) => <div className="agenda__day" key={key}><h3>{dayTitle(key)}</h3><ul>{upcoming.filter((item) => dayKey(item.startsAt) === key).map(row)}</ul></div>)
      : <div className="agenda__tablewrap"><table className="agenda__table"><thead><tr><th>Data</th><th>Hora</th><th>Cliente</th><th>Tipo</th><th>Observação</th><th>Google</th><th><span className="agenda__sr">Ações</span></th></tr></thead><tbody>
        {upcoming.map((item) => <tr key={item.id}><td>{dayOf(item.startsAt)}</td><td>{timeOf(item.startsAt)} – {timeOf(item.endsAt)}</td><td>{item.opportunityId ? <button type="button" className="agenda__link" title="Abrir a ficha do cliente" onClick={() => onOpenLead(item.opportunityId!)}>{personOf(item)}</button> : <b>{personOf(item)}</b>}</td><td>{kindLabel(item.kind)}</td><td>{item.notes ?? '—'}</td><td><em className={item.inGoogle ? 'is-google' : ''}>{whereLabel(item)}</em></td><td><button type="button" className="icon-button" aria-label={`Cancelar horário de ${personOf(item)}`} title="Cancelar horário" onClick={() => void cancel(item.id)}><Trash2 size={16} /></button></td></tr>)}
      </tbody></table></div>)}
  </section>
}
