// Google Agenda: OAuth, eventos e cálculo de horários livres. As regras (horários livres, corpo do evento) são puras e testadas;
// as chamadas à API do Google ficam em funções pequenas que recebem o token. As URLs podem ser trocadas por variáveis de ambiente
// para os testes usarem um Google simulado.

export const googleConfigured = () => Boolean(process.env.GOOGLE_CLIENT_ID?.trim() && process.env.GOOGLE_CLIENT_SECRET?.trim())
const oauthBase = () => (process.env.GOOGLE_OAUTH_BASE?.trim() || 'https://oauth2.googleapis.com').replace(/\/$/, '')
const authBase = () => (process.env.GOOGLE_AUTH_BASE?.trim() || 'https://accounts.google.com').replace(/\/$/, '')
const apiBase = () => (process.env.GOOGLE_API_BASE?.trim() || 'https://www.googleapis.com').replace(/\/$/, '')

export const googleScopes = [
  'openid', 'email',
  'https://www.googleapis.com/auth/calendar.events',            // criar, remarcar e cancelar eventos
  'https://www.googleapis.com/auth/calendar.calendarlist.readonly', // escolher em qual agenda marcar
]

export class GoogleError extends Error {
  constructor(public readonly status: number, message: string) { super(message) }
}

const credentials = () => ({ id: process.env.GOOGLE_CLIENT_ID?.trim() ?? '', secret: process.env.GOOGLE_CLIENT_SECRET?.trim() ?? '' })

export const authorizationUrl = (state: string, redirectUri: string) => {
  const params = new URLSearchParams({ client_id: credentials().id, redirect_uri: redirectUri, response_type: 'code', scope: googleScopes.join(' '), access_type: 'offline', prompt: 'consent', include_granted_scopes: 'true', state })
  return `${authBase()}/o/oauth2/v2/auth?${params}`
}

const call = async <T>(url: string, init: RequestInit & { token?: string } = {}): Promise<T> => {
  const { token, ...options } = init
  let response: Response
  try {
    response = await fetch(url, { ...options, headers: { ...(options.body ? { 'Content-Type': options.body instanceof URLSearchParams ? 'application/x-www-form-urlencoded' : 'application/json' } : {}), ...(token ? { Authorization: `Bearer ${token}` } : {}), ...options.headers }, signal: AbortSignal.timeout(15_000) })
  } catch { throw new GoogleError(502, 'Não foi possível falar com o Google agora.') }
  if (response.status === 204) return undefined as T
  const body = await response.json().catch(() => ({})) as T & { error?: unknown; error_description?: unknown }
  if (!response.ok) {
    const detail = typeof body.error === 'string' ? body.error : typeof (body.error as { message?: unknown } | undefined)?.message === 'string' ? (body.error as { message: string }).message : ''
    throw new GoogleError(response.status, `O Google respondeu com erro ${response.status}${detail ? ` (${detail.slice(0, 80)})` : ''}.`)
  }
  return body
}

export const exchangeCode = (code: string, redirectUri: string) => call<{ access_token: string; refresh_token?: string; expires_in: number }>(`${oauthBase()}/token`, {
  method: 'POST', body: new URLSearchParams({ code, client_id: credentials().id, client_secret: credentials().secret, redirect_uri: redirectUri, grant_type: 'authorization_code' }),
})

export const refreshAccessToken = async (refreshToken: string) => (await call<{ access_token: string }>(`${oauthBase()}/token`, {
  method: 'POST', body: new URLSearchParams({ refresh_token: refreshToken, client_id: credentials().id, client_secret: credentials().secret, grant_type: 'refresh_token' }),
})).access_token

export const accountEmail = async (token: string) => (await call<{ email?: string }>(`${apiBase()}/oauth2/v3/userinfo`, { token })).email ?? ''

export const revokeToken = (token: string) => call<void>(`${oauthBase()}/revoke`, { method: 'POST', body: new URLSearchParams({ token }) }).catch(() => undefined)

export type CalendarSummary = { id: string; name: string; primary: boolean }
export const listCalendars = async (token: string): Promise<CalendarSummary[]> => {
  const body = await call<{ items?: Array<{ id: string; summary?: string; summaryOverride?: string; primary?: boolean; accessRole?: string }> }>(`${apiBase()}/calendar/v3/users/me/calendarList?minAccessRole=writer`, { token })
  return (body.items ?? []).map((item) => ({ id: item.id, name: item.summaryOverride || item.summary || item.id, primary: Boolean(item.primary) }))
}

export type GoogleEvent = { id: string; start: Date; end: Date }
// Eventos do período: servem para esconder os horários que já estão ocupados na agenda.
export const listEvents = async (token: string, calendarId: string, from: Date, to: Date): Promise<GoogleEvent[]> => {
  const params = new URLSearchParams({ timeMin: from.toISOString(), timeMax: to.toISOString(), singleEvents: 'true', orderBy: 'startTime', maxResults: '250' })
  const body = await call<{ items?: Array<{ id: string; status?: string; transparency?: string; start?: { dateTime?: string; date?: string }; end?: { dateTime?: string; date?: string } }> }>(`${apiBase()}/calendar/v3/calendars/${encodeURIComponent(calendarId)}/events?${params}`, { token })
  return (body.items ?? []).filter((item) => item.status !== 'cancelled' && item.transparency !== 'transparent').map((item) => ({
    id: item.id,
    start: new Date(item.start?.dateTime ?? `${item.start?.date}T00:00:00-03:00`),
    end: new Date(item.end?.dateTime ?? `${item.end?.date}T00:00:00-03:00`),
  })).filter((event) => !Number.isNaN(event.start.getTime()) && !Number.isNaN(event.end.getTime()))
}

export type EventInput = { summary: string; description: string; start: Date; end: Date }
const eventBody = (input: EventInput) => ({ summary: input.summary, description: input.description, start: { dateTime: input.start.toISOString(), timeZone: 'America/Sao_Paulo' }, end: { dateTime: input.end.toISOString(), timeZone: 'America/Sao_Paulo' } })
export const insertEvent = async (token: string, calendarId: string, input: EventInput) => (await call<{ id: string }>(`${apiBase()}/calendar/v3/calendars/${encodeURIComponent(calendarId)}/events`, { method: 'POST', token, body: JSON.stringify(eventBody(input)) })).id
export const deleteEvent = (token: string, calendarId: string, eventId: string) => call<void>(`${apiBase()}/calendar/v3/calendars/${encodeURIComponent(calendarId)}/events/${encodeURIComponent(eventId)}`, { method: 'DELETE', token })
  // Evento já apagado no Google (404/410) é o mesmo resultado que queríamos.
  .catch((error) => { if (error instanceof GoogleError && [404, 410].includes(error.status)) return; throw error })

// ───────── regras puras ─────────

export type Period = { start: string; end: string }
export type Busy = { start: Date; end: Date }

// O Brasil não tem horário de verão desde 2019: as agendas das empresas usam o fuso fixo de Brasília (UTC-3).
export const localTime = (date: string, hhmm: string) => new Date(`${date}T${hhmm}:00-03:00`)

// Dia da semana (0 = domingo) de uma data "AAAA-MM-DD", sem depender do fuso do servidor.
export const weekdayOf = (date: string) => { const [year, month, day] = date.split('-').map(Number); return new Date(Date.UTC(year, month - 1, day)).getUTCDay() }

// Horários livres do dia: dentro do expediente, sem cruzar com compromissos já marcados e sem ficar no passado.
export const freeSlots = (input: { date: string; periods: Period[]; durationMin: number; stepMin?: number; busy: Busy[]; now?: Date; leadMin?: number }): string[] => {
  const step = (input.stepMin ?? input.durationMin) * 60_000
  const duration = input.durationMin * 60_000
  const earliest = (input.now ?? new Date()).getTime() + (input.leadMin ?? 30) * 60_000
  const slots: string[] = []
  for (const period of input.periods) {
    const start = localTime(input.date, period.start).getTime()
    const end = localTime(input.date, period.end).getTime()
    if (!Number.isFinite(start) || !Number.isFinite(end)) continue
    for (let at = start; at + duration <= end; at += step) {
      if (at < earliest) continue
      if (input.busy.some((item) => item.start.getTime() < at + duration && item.end.getTime() > at)) continue
      slots.push(new Date(at).toISOString())
    }
  }
  return slots
}

export const appointmentKinds = { consulta: 'Consulta', exame: 'Exame', reuniao: 'Reunião', outro: 'Compromisso' } as const
export type AppointmentKind = keyof typeof appointmentKinds

export const eventFor = (input: { kind: AppointmentKind; contactName: string | null; phone: string | null; title?: string | null; notes?: string | null; start: Date; durationMin: number; crmUrl?: string }): EventInput => ({
  summary: input.title?.trim() || `${appointmentKinds[input.kind]}: ${input.contactName?.trim() || (input.phone ? `+${input.phone}` : 'Cliente')}`,
  description: [input.phone ? `WhatsApp: +${input.phone.replace(/\D/g, '')}` : '', input.notes?.trim() ?? '', input.crmUrl ? `Marcado pelo Otimiza CRM: ${input.crmUrl}` : ''].filter(Boolean).join('\n'),
  start: input.start,
  end: new Date(input.start.getTime() + input.durationMin * 60_000),
})
