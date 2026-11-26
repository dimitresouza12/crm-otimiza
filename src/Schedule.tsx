import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react'
import { CalendarCheck, CalendarDays, Check, CircleAlert, Link2, LoaderCircle, Sparkles, Trash2, Unplug } from 'lucide-react'
import { api, type Appointment, type AppointmentKind, type CalendarSlots, type GoogleStatus, type Session } from './lib/api'

const errorText = (reason: unknown, fallback: string) => reason instanceof Error ? reason.message : fallback
const kinds: Array<{ id: AppointmentKind; label: string }> = [{ id: 'consulta', label: 'Consulta' }, { id: 'exame', label: 'Exame' }, { id: 'reuniao', label: 'Reunião' }, { id: 'outro', label: 'Outro' }]
const durations = [15, 30, 45, 60, 90, 120]
const timeOf = (iso: string) => new Date(iso).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit', timeZone: 'America/Sao_Paulo' })
const dayOf = (iso: string) => new Date(iso).toLocaleDateString('pt-BR', { weekday: 'short', day: '2-digit', month: '2-digit', timeZone: 'America/Sao_Paulo' })
// Data de hoje no fuso de Brasília (AAAA-MM-DD), para o campo de data não aceitar dia passado.
const todayLocal = () => new Date(Date.now() - 3 * 3_600_000).toISOString().slice(0, 10)

export type ScheduleTarget = { opportunityId: string; name: string }

// Formulário de marcar horário: abre direto do card. Mostra só os horários livres (expediente + o que já está ocupado, inclusive no Google).
export function ScheduleForm({ session, target, hint, onDone, onCancel }: { session: Session; target: ScheduleTarget; hint?: { when: string | null; text: string | null }; onDone: (result: { movedToWon: boolean; inGoogle: boolean; warning: string | null }) => void; onCancel: () => void }) {
  const [kind, setKind] = useState<AppointmentKind>('consulta')
  const [date, setDate] = useState(todayLocal())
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
      {canManage ? <button className="primary-button" type="button" disabled={busy || !status.configured} onClick={() => void connect()}><Link2 size={16} aria-hidden="true" /> {busy ? 'Abrindo o Google…' : 'Conectar Google Agenda'}</button> : <p className="aff-muted">Só o titular ou o gerente pode conectar a agenda.</p>}
    </>}
    {error && <p className="form-error" role="alert">{error}</p>}
  </div>
}

const dayKey = (iso: string) => new Date(new Date(iso).getTime() - 3 * 3_600_000).toISOString().slice(0, 10)
const dayTitle = (key: string) => {
  const today = todayLocal()
  const tomorrow = new Date(new Date(`${today}T12:00:00Z`).getTime() + 86_400_000).toISOString().slice(0, 10)
  const text = new Date(`${key}T12:00:00Z`).toLocaleDateString('pt-BR', { weekday: 'long', day: '2-digit', month: 'long', timeZone: 'UTC' })
  return key === today ? `Hoje · ${text}` : key === tomorrow ? `Amanhã · ${text}` : text
}

// Página Agenda: todos os horários marcados pela empresa, por dia, com o botão de marcar um novo.
export function AgendaPage({ session, leads, version, onNew }: { session: Session; leads: Array<{ opportunityId: string; name: string }>; version: number; onNew: (target: ScheduleTarget) => void }) {
  const [items, setItems] = useState<Appointment[] | null>(null)
  const [google, setGoogle] = useState<GoogleStatus | null>(null)
  const [message, setMessage] = useState('')
  const [picking, setPicking] = useState(false)
  const [search, setSearch] = useState('')
  const load = useCallback(() => { void api.appointments(session).then(setItems).catch(() => { setItems([]); setMessage('Não foi possível carregar a agenda.') }) }, [session])
  useEffect(() => { load() }, [load, version])
  useEffect(() => { void api.googleStatus(session).then(setGoogle).catch(() => undefined) }, [session])
  const days = useMemo(() => {
    const map = new Map<string, Appointment[]>()
    for (const item of items ?? []) { const key = dayKey(item.startsAt); map.set(key, [...(map.get(key) ?? []), item]) }
    return [...map.entries()]
  }, [items])
  const matches = useMemo(() => { const term = search.trim().toLowerCase(); return leads.filter((lead) => !term || lead.name.toLowerCase().includes(term)).slice(0, 30) }, [leads, search])
  const cancel = async (id: string) => {
    if (!window.confirm('Cancelar este horário? O evento também sai do Google Agenda.')) return
    try { const result = await api.cancelAppointment(session, id); setMessage(result.warning ?? 'Horário cancelado.'); load() } catch (reason) { setMessage(errorText(reason, 'Não foi possível cancelar.')) }
  }
  return <section className="agenda">
    <header className="agenda__head">
      <div><span className="schedule__eyebrow">AGENDA</span><h2>Horários marcados</h2><p>Consultas, exames e reuniões dos próximos dias.</p></div>
      <button className="primary-button" type="button" onClick={() => setPicking((value) => !value)}><CalendarDays size={16} aria-hidden="true" /> Novo horário</button>
    </header>
    {google && <p className={`agenda__google ${google.connected ? 'is-on' : ''}`}>{google.connected ? <><CalendarCheck size={15} aria-hidden="true" /> Google Agenda conectado{google.calendarName ? ` · ${google.calendarName}` : ''}. Os horários marcados aparecem lá também.</> : <><CircleAlert size={15} aria-hidden="true" /> Google Agenda não conectado: os horários ficam só no CRM. Conecte em Configurações → Integrações → Google Agenda.</>}</p>}
    {picking && <div className="agenda__pick"><label className="schedule__field">Para qual lead?<input autoFocus type="search" placeholder="Buscar pelo nome" value={search} onChange={(event) => setSearch(event.target.value)} /></label>
      {matches.length ? <ul>{matches.map((lead) => <li key={lead.opportunityId}><button type="button" onClick={() => { setPicking(false); setSearch(''); onNew(lead) }}>{lead.name}</button></li>)}</ul> : <p className="schedule__empty">Nenhum lead com esse nome.</p>}</div>}
    {message && <p className="schedule__note" role="status">{message}</p>}
    {items === null ? <p className="schedule__loading"><LoaderCircle size={15} className="spin" aria-hidden="true" /> Carregando a agenda…</p>
      : !days.length ? <div className="agenda__empty"><CalendarDays size={28} aria-hidden="true" /><b>Nenhum horário marcado</b><span>Use o botão de agenda em qualquer card, ou "Novo horário", para marcar uma consulta, exame ou reunião.</span></div>
      : days.map(([key, list]) => <div className="agenda__day" key={key}><h3>{dayTitle(key)}</h3><ul>{list.map((item) => <li key={item.id}>
        <time>{timeOf(item.startsAt)}<small>até {timeOf(item.endsAt)}</small></time>
        <div><b>{item.contactName ?? item.title ?? 'Sem nome'}</b><span>{kinds.find((kind) => kind.id === item.kind)?.label ?? 'Compromisso'}{item.notes ? ` · ${item.notes}` : ''}</span></div>
        <em className={item.inGoogle ? 'is-google' : ''}>{item.inGoogle ? 'No Google' : item.googleError ? 'Falhou no Google' : 'Só no CRM'}</em>
        <button type="button" className="icon-button" aria-label="Cancelar horário" title="Cancelar horário" onClick={() => void cancel(item.id)}><Trash2 size={16} /></button>
      </li>)}</ul></div>)}
  </section>
}
