const configuredBaseUrl = import.meta.env.VITE_API_URL?.replace(/\/$/, '') ?? ''
export const apiBaseUrl = configuredBaseUrl

export type Session = {
  token: string
  companyId: string
  role?: string
}

type ApiError = { error?: string }

export type ChatSender = 'customer' | 'bot' | 'agent' | 'phone' | null
export type ChatMessage = { id: string; direction: 'inbound' | 'outbound'; message_type: string; body: string | null; sent_at: string; sent_by: ChatSender; delivery_status?: 'sent' | 'delivered' | 'read' | 'failed' | null; quoted_text?: string | null; quoted_from?: 'customer' | 'us' | null; media_mime: string | null; media_name: string | null; transcript?: string | null; has_media: boolean }

export type CatalogItem = { name: string; price: number | null; description?: string }
export type BusinessHours = { enabled: boolean; days: number[]; start: string; end: string; periods?: Array<{ start: string; end: string }> }

export type BillingMethod = 'pix' | 'boleto' | 'card' | 'card_recurring'
export type BillingHolderInput = { name: string; email: string; cpfCnpj: string; phone: string; postalCode: string; addressNumber: string }
export type BillingCardInput = { holderName: string; number: string; expiryMonth: string; expiryYear: string; ccv: string }
export type PixQrCode = { payload: string; encodedImage: string | null; expirationDate: string | null }
export type BoletoInfo = { identificationField: string | null; invoiceUrl: string | null }
export type BillingCheckoutResult = { method: BillingMethod; paymentId: string; status: string; dueDate: string | null; valueCents: number; pix?: PixQrCode | null; boleto?: BoletoInfo | null }
export type BillingSubscription = { billing_type: BillingMethod | null; status: 'pending' | 'active' | 'overdue' | 'refused' | 'canceled'; card_brand: string | null; card_last4: string | null; last_payment_id: string | null; next_due_date: string | null; auto_renew: boolean }
export type BillingPayment = { status: string; value_cents: number; due_date: string | null; invoice_url: string | null }
export type BillingCurrent = { subscription: BillingSubscription | null; payment: BillingPayment | null; pix: PixQrCode | null; boleto: BoletoInfo | null }
export type LeadRequestData = { id: string; kind: 'meeting' | 'handoff'; text: string | null; when: string | null; at: string }
export type LocationData = { id: string; city: string; aliases?: string[]; phone: string; label?: string }
export type BotSettingsData = { locations: LocationData[]; ask_city: boolean; location_message: string | null; handoff_on_fallback: boolean; is_active: boolean; welcome_message: string | null; fallback_message: string | null; off_hours_message: string | null; business_hours: BusinessHours; bot_mode: 'always' | 'outside_hours'; catalog: CatalogItem[]; price_replies_enabled: boolean; ai_enabled: boolean; promotion_message: string | null; promotion_in_welcome: boolean }
export type BotRuleData = { id: string; name: string; trigger_type: 'keyword' | 'first_message'; trigger_value: string | null; response_text: string; is_active: boolean; position: number }
export type BotSettingsInput = { isActive: boolean; aiEnabled?: boolean; handoffOnFallback?: boolean; locations?: LocationData[]; askCity?: boolean; locationMessage?: string; welcomeMessage?: string; fallbackMessage?: string; offHoursMessage?: string; businessHours?: BusinessHours; botMode?: 'always' | 'outside_hours'; catalog?: Array<{ name: string; price: number | null; description?: string }>; priceRepliesEnabled?: boolean; promotionMessage?: string; promotionInWelcome?: boolean }

const unavailableMessage = 'O servidor está indisponível no momento. Tente novamente em instantes.'
const sleep = (ms: number) => new Promise((resolve) => window.setTimeout(resolve, ms))

// Durante uma atualização a API fica fora do ar por alguns segundos e o proxy responde HTML ou 502.
// Leituras (GET) tentam de novo sozinhas; escritas nunca repetem, para não duplicar nada.
const request = async <T>(path: string, options: RequestInit = {}, session?: Session): Promise<T> => {
  const attempts = (options.method ?? 'GET').toUpperCase() === 'GET' ? 4 : 1
  for (let attempt = 1; ; attempt++) {
    let response: Response | null = null
    try {
      response = await fetch(`${configuredBaseUrl}${path}`, {
        ...options,
        headers: {
          ...(options.body ? { 'Content-Type': 'application/json' } : {}),
          ...(session ? { Authorization: `Bearer ${session.token}`, 'X-Company-Id': session.companyId } : {}),
          ...options.headers,
        },
      })
    } catch { response = null }
    const isJson = response?.headers.get('content-type')?.includes('json') ?? false
    const unavailable = !response || [502, 503, 504].includes(response.status) || (response.status !== 204 && !isJson)
    if (unavailable) {
      if (attempt < attempts) { await sleep(700 * attempt); continue }
      throw new Error(unavailableMessage)
    }
    if (!response!.ok) {
      const body = await response!.json().catch(() => ({})) as ApiError
      throw new Error(body.error ?? 'Não foi possível concluir esta operação.')
    }
    if (response!.status === 204) return undefined as T
    return response!.json() as Promise<T>
  }
}

export const api = {
  register: (input: { name: string; companyName: string; email: string; password: string; segment?: string; objective?: string; usesOtimizaAutomation?: boolean; plan?: 'crm' | 'chatbot'; channelLimit?: number; ref?: string }) =>
    request<Session & { trialEndsAt: string }>('/api/auth/register', { method: 'POST', body: JSON.stringify(input) }),
  forgotPassword: (email: string) => request<{ ok: boolean; message: string }>('/api/auth/forgot', { method: 'POST', body: JSON.stringify({ email }) }),
  resetPassword: (token: string, password: string) => request<{ ok: boolean }>('/api/auth/reset', { method: 'POST', body: JSON.stringify({ token, password }) }),
  login: (email: string, password: string) => request<Session>('/api/auth/login', { method: 'POST', body: JSON.stringify({ email, password }) }),
  me: (session: Session) => request<{ name: string; email: string; company_name: string; plan: string; channel_limit: number; plan_price_cents: number; trial_ends_at: string | null; billing_status: 'trial' | 'active' | 'expired'; uses_automation: boolean; role: string; access_state: 'trial' | 'active' | 'expired'; platform_role: PlatformRole | null; traffic_access_granted_at: string | null }>('/api/me', {}, session),
  dashboard: (session: Session) => request<{ confirmed_revenue: string; confirmed_sales: string; open_leads: string; average_ticket: string; leads_this_month: string }>('/api/dashboard', {}, session),
  crm: (session: Session) => request<Array<{ id: string; name: string; opportunities: Array<{ id: string; title: string; contactName: string | null; phone: string | null; temperature: 'new' | 'warm' | 'hot'; value: string | null; source: string | null; createdAt: string; lastActivityAt: string | null; requests: LeadRequestData[] }> }>>('/api/crm', {}, session),
  resolveLeadRequest: (session: Session, requestId: string) => request<{ id: string; status: 'done' }>(`/api/lead-requests/${requestId}/resolve`, { method: 'POST' }, session),
  leads: (session: Session) => request<Array<{ id: string; name: string | null; phone: string; source: string | null; last_seen_at: string; opportunity_id: string | null; title: string | null; temperature: 'new' | 'warm' | 'hot' | null; estimated_value: string | null; stage_id: string | null; stage_name: string | null }>>('/api/leads', {}, session),
  leadSources: (session: Session) => request<string[]>('/api/lead-sources', {}, session),
  sales: (session: Session) => request<Array<{ id: string; status: 'negotiation' | 'detected' | 'confirmed' | 'lost'; amount: string; confirmed_at: string | null; created_at: string; opportunity_id: string | null; contact_name: string | null; opportunity_title: string | null }>>('/api/sales', {}, session),
  conversations: (session: Session) => request<Array<{ id: string; status: 'open' | 'closed'; last_message_at: string | null; contact_name: string | null; phone: string; channel_name: string; last_message: string | null; last_direction: 'inbound' | 'outbound' | null; sent_at: string | null; bot_paused?: boolean; last_type?: string | null; last_sent_by?: ChatSender; unread_count?: number }>>('/api/conversations', {}, session),
  conversationMessages: (session: Session, conversationId: string) => request<{ botPaused: boolean; messages: ChatMessage[] }>(`/api/conversations/${conversationId}/messages`, {}, session),
  sendChatText: (session: Session, conversationId: string, text: string, replyToMessageId?: string) => request<ChatMessage>(`/api/conversations/${conversationId}/messages`, { method: 'POST', body: JSON.stringify({ text, replyToMessageId }) }, session),
  markConversationRead: (session: Session, conversationId: string) => request<void>(`/api/conversations/${conversationId}/read`, { method: 'POST' }, session),
  sendChatMedia: (session: Session, conversationId: string, input: { kind: 'image' | 'audio' | 'document'; mimeType: string; fileName?: string; data: string; caption?: string; replyToMessageId?: string }) => request<ChatMessage>(`/api/conversations/${conversationId}/media`, { method: 'POST', body: JSON.stringify(input) }, session),
  setConversationBot: (session: Session, conversationId: string, paused: boolean) => request<{ botPaused: boolean }>(`/api/conversations/${conversationId}/bot`, { method: 'PUT', body: JSON.stringify({ paused }) }, session),
  chatMedia: async (session: Session, messageId: string): Promise<Blob> => {
    const response = await fetch(`${configuredBaseUrl}/api/messages/${messageId}/media`, { headers: { Authorization: `Bearer ${session.token}`, 'X-Company-Id': session.companyId } })
    if (!response.ok) throw new Error('Não foi possível carregar o arquivo.')
    return response.blob()
  },
  whatsappConnections: (session: Session) => request<Array<{ id: string; name: string; phone_number: string | null; status: 'pending' | 'connected' | 'disconnected' | 'error'; provider: 'meta_cloud' | 'uazapi' | 'evolution' | null; phone_number_id: string | null; external_account_id: string | null; connected_at: string | null; last_event_at: string | null }>>('/api/integrations/whatsapp', {}, session),
  createEvolution: (session: Session, channelName: string) => request<{ channelId: string; connectionId: string; status: 'pending' | 'connected' | 'error'; setupError?: string }>('/api/integrations/evolution', { method: 'POST', body: JSON.stringify({ channelName }) }, session),
  evolutionStatus: (session: Session, channelId: string) => request<{ status: 'pending' | 'connected' | 'disconnected' | 'error' }>(`/api/integrations/evolution/${channelId}/status`, {}, session),
  evolutionQr: (session: Session, channelId: string) => request<{ status: 'pending' | 'connected'; qrCode: string | null }>(`/api/integrations/evolution/${channelId}/qr`, {}, session),
  retryEvolution: (session: Session, channelId: string) => request<{ status: 'pending' | 'connected' }>(`/api/integrations/evolution/${channelId}/retry`, { method: 'POST' }, session),
  disconnectEvolution: (session: Session, channelId: string) => request<{ status: 'disconnected' }>(`/api/integrations/evolution/${channelId}/disconnect`, { method: 'POST' }, session),
  connectWhatsapp: (session: Session, input: { provider: 'meta_cloud' | 'uazapi'; channelName: string; phoneNumber?: string; phoneNumberId?: string; externalAccountId?: string; serverUrl?: string; accessToken?: string }) => request<{ channelId: string; connectionId: string; webhookSecret: string; webhookPath: string; webhookConfigured?: boolean; setupError?: string }>('/api/integrations/whatsapp', { method: 'POST', body: JSON.stringify(input) }, session),
  requestUazapiConnection: (session: Session) => request<{ requestedAt: string }>('/api/integrations/uazapi/request', { method: 'POST' }, session),
  createLead: (session: Session, input: { name: string; phone: string; source: string; estimatedValue?: number }) => request<{ contactId: string; opportunityId: string; stageId: string }>('/api/leads', { method: 'POST', body: JSON.stringify(input) }, session),
  updateOpportunity: (session: Session, opportunityId: string, input: { stageId?: string; estimatedValue?: number; temperature?: 'new' | 'warm' | 'hot'; source?: string }) => request(`/api/opportunities/${opportunityId}`, { method: 'PATCH', body: JSON.stringify(input) }, session),
  createSale: (session: Session, input: { opportunityId?: string; contactId?: string; amount: number; status?: 'negotiation' | 'detected' | 'confirmed' | 'lost' }) => request<{ id: string; status: string; amount: string; confirmed_at: string | null }>('/api/sales', { method: 'POST', body: JSON.stringify(input) }, session),
  confirmSale: (session: Session, saleId: string) => request<{ id: string; opportunity_id: string | null; amount: string }>(`/api/sales/${saleId}/confirm`, { method: 'POST' }, session),
  traffic: (session: Session) => request<Array<{ id: string; source: string; platform: string; period_start: string; period_end: string; spend: string; reported_leads: string; impressions: string; clicks: string; crm_leads: string; confirmed_sales: string; confirmed_revenue: string }>>('/api/traffic', {}, session),
  createTraffic: (session: Session, input: { source: string; platform: string; periodStart: string; periodEnd: string; spend: number; reportedLeads: number; impressions?: number; clicks?: number }) => request('/api/traffic', { method: 'POST', body: JSON.stringify(input) }, session),
  reports: (session: Session, start?: string, end?: string) => request<{ period: { start: string; end: string }; totals: { revenue: string; sales: string; leads: string; ticket: string }; sources: Array<{ source: string; spend: string; leads: string; sales: string; revenue: string }>; timeline: Array<{ date: string; revenue: string; sales: string; leads: string }>; pipeline: Array<{ name: string; kind: 'open' | 'won' | 'lost'; total: string }> }>(`/api/reports${start && end ? `?start=${start}&end=${end}` : ''}`, {}, session),
  notifications: (session: Session) => request<Array<{ id: string; type: 'channel' | 'lead' | 'trial'; title: string; body: string; action: string; level?: 'down' | 'quiet'; channelName?: string }>>('/api/notifications', {}, session),
  chatbot: (session: Session) => request<{ settings: BotSettingsData; aiAvailable: boolean; channels: Array<{ id: string; name: string; phone_number: string | null; status: string; provider: 'uazapi' | 'evolution' }>; rules: BotRuleData[] }>('/api/chatbot', {}, session),
  saveChatbotSettings: (session: Session, input: BotSettingsInput) => request<BotSettingsData>('/api/chatbot/settings', { method: 'PUT', body: JSON.stringify(input) }, session),
  createChatbotRule: (session: Session, input: { name: string; triggerValue: string; responseText: string }) => request<BotRuleData>('/api/chatbot/rules', { method: 'POST', body: JSON.stringify({ ...input, triggerType: 'keyword' }) }, session),
  updateChatbotRule: (session: Session, ruleId: string, input: { name?: string; triggerValue?: string; responseText?: string; isActive?: boolean }) => request<BotRuleData>(`/api/chatbot/rules/${ruleId}`, { method: 'PUT', body: JSON.stringify(input) }, session),
  chatbotTest: (session: Session, input: { message: string; firstMessage?: boolean; at?: string; asPhone?: string; draft?: Omit<BotSettingsInput, 'isActive' | 'aiEnabled' | 'handoffOnFallback'> }) => request<{ reply: string | null; source: 'keyword' | 'price' | 'welcome' | 'off_hours' | 'fallback' | 'schedule' | 'human' | 'location' | 'silent'; ruleName: string | null; withinHours: boolean; silentReason: 'inside_hours' | 'nothing_matched' | null }>('/api/chatbot/test', { method: 'POST', body: JSON.stringify(input) }, session),
  opportunityAi: (session: Session, opportunityId: string) => request<{ summary: string | null; summaryAt: string | null; events: Array<{ id: string; reason: string | null; confidence: string | null; applied: Record<string, { from?: string | number | null; to?: string | number; amount?: number; status?: string }>; created_at: string }> }>(`/api/opportunities/${opportunityId}/ai`, {}, session),
  deleteChatbotRule: (session: Session, ruleId: string) => request(`/api/chatbot/rules/${ruleId}`, { method: 'DELETE' }, session),
  billingCurrent: (session: Session) => request<BillingCurrent>('/api/billing/current', {}, session),
  billingCheckout: (session: Session, input: { method: BillingMethod; holder: BillingHolderInput; card?: BillingCardInput }) => request<BillingCheckoutResult>('/api/billing/checkout', { method: 'POST', body: JSON.stringify(input) }, session),
  updateBillingCard: (session: Session, input: { holder: BillingHolderInput; card: BillingCardInput }) => request<{ ok: true; cardBrand: string | null; cardLast4: string | null }>('/api/billing/card', { method: 'PUT', body: JSON.stringify(input) }, session),
  setTrafficAccess: (session: Session, granted: boolean) => request<{ trafficAccessGrantedAt: string | null }>('/api/settings/traffic-access', { method: 'PUT', body: JSON.stringify({ granted }) }, session),
  adminSubscriptions: (session: Session) => request<AdminSubscriptions>('/api/admin/subscriptions', {}, session),
  adminPayments: (session: Session, companyId: string) => request<AdminPayment[]>(`/api/admin/companies/${companyId}/payments`, {}, session),
  adminCancel: (session: Session, companyId: string, reason: string) => request<AdminSubscription>(`/api/admin/companies/${companyId}/cancel`, { method: 'POST', body: JSON.stringify({ reason }) }, session),
  adminAccess: (session: Session, companyId: string, action: AdminAccessAction, note?: string) => request<AdminSubscription>(`/api/admin/companies/${companyId}/access`, { method: 'POST', body: JSON.stringify({ action, note: note?.trim() || undefined }) }, session),
  adminTeam: (session: Session) => request<AdminTeamMember[]>('/api/admin/team', {}, session),
  adminTeamSearch: (session: Session, q: string) => request<AdminTeamMember[]>(`/api/admin/team/search?q=${encodeURIComponent(q)}`, {}, session),
  adminSetRole: (session: Session, userId: string, role: 'master' | 'traffic' | 'none') => request<AdminTeamMember>(`/api/admin/team/${userId}/role`, { method: 'PUT', body: JSON.stringify({ role }) }, session),
  adminCompanies: (session: Session) => request<AdminCompany[]>('/api/admin/companies', {}, session),
  adminTraffic: (session: Session, days: number) => request<{ days: number; items: AdminTrafficRow[] }>(`/api/admin/traffic?days=${days}`, {}, session),
  adminAudit: (session: Session) => request<AdminAuditRow[]>('/api/admin/audit', {}, session),
  googleStatus: (session: Session) => request<GoogleStatus>('/api/integrations/google', {}, session),
  googleConnect: (session: Session) => request<{ url: string }>('/api/integrations/google/connect', { method: 'POST', body: JSON.stringify({}) }, session),
  googleCalendars: (session: Session) => request<Array<{ id: string; name: string; primary: boolean }>>('/api/integrations/google/calendars', {}, session),
  googleSetCalendar: (session: Session, calendarId: string, calendarName: string) => request<{ calendarId: string; calendarName: string }>('/api/integrations/google/calendar', { method: 'PUT', body: JSON.stringify({ calendarId, calendarName }) }, session),
  googleDisconnect: (session: Session) => request<void>('/api/integrations/google', { method: 'DELETE' }, session),
  calendarSlots: (session: Session, date: string, duration: number) => request<CalendarSlots>(`/api/calendar/slots?date=${date}&duration=${duration}`, {}, session),
  appointments: (session: Session, opportunityId?: string, range?: { from: string; to: string }) => { const params = new URLSearchParams(); if (opportunityId) params.set('opportunityId', opportunityId); if (range) { params.set('from', range.from); params.set('to', range.to) } const text = params.toString(); return request<Appointment[]>(`/api/appointments${text ? `?${text}` : ''}`, {}, session) },
  createAppointment: (session: Session, input: { opportunityId: string; kind: AppointmentKind; title?: string; notes?: string; startsAt: string; durationMin: number }) => request<{ id: string; startsAt: string; endsAt: string; inGoogle: boolean; movedToWon: boolean; warning: string | null }>('/api/appointments', { method: 'POST', body: JSON.stringify(input) }, session),
  cancelAppointment: (session: Session, id: string) => request<{ id: string; status: string; warning: string | null }>(`/api/appointments/${id}`, { method: 'DELETE' }, session),
  // Afiliados: o token do afiliado é próprio (companyId guarda o id do afiliado) e não abre nenhuma rota do CRM.
  affiliateRegister: (input: { name: string; email: string; password: string; nickname: string; acceptTerms: boolean }) =>
    request<AffiliateAuth>('/api/affiliate/register', { method: 'POST', body: JSON.stringify(input) }),
  affiliateLogin: (email: string, password: string) => request<AffiliateAuth>('/api/affiliate/login', { method: 'POST', body: JSON.stringify({ email, password }) }),
  affiliateClick: (code: string) => request<void>('/api/affiliate/click', { method: 'POST', body: JSON.stringify({ code }) }),
  affiliateMe: (session: Session) => request<AffiliateMe>('/api/affiliate/me', {}, session),
  affiliateReferrals: (session: Session) => request<AffiliateReferral[]>('/api/affiliate/referrals', {}, session),
  affiliatePayouts: (session: Session) => request<AffiliatePayout[]>('/api/affiliate/payouts', {}, session),
  affiliateSavePix: (session: Session, type: AffiliatePixType, key: string) => request<{ type: AffiliatePixType; masked: string }>('/api/affiliate/pix', { method: 'PUT', body: JSON.stringify({ type, key }) }, session),
  affiliateRequestPayout: (session: Session) => request<AffiliatePayout>('/api/affiliate/payouts', { method: 'POST', body: JSON.stringify({}) }, session),
  affiliateRanking: (session: Session) => request<AffiliateRankingData>('/api/affiliate/ranking', {}, session),
  adminAffiliates: (session: Session) => request<AdminAffiliates>('/api/admin/affiliates', {}, session),
  adminAffiliatePayout: (session: Session, payoutId: string, outcome: 'pay' | 'reject', note?: string) => request<{ id: string; status: string }>(`/api/admin/affiliates/payouts/${payoutId}/${outcome}`, { method: 'POST', body: JSON.stringify({ note: note?.trim() || undefined }) }, session),
  adminAffiliateBlock: (session: Session, affiliateId: string, action: 'block' | 'unblock') => request<{ id: string; status: string }>(`/api/admin/affiliates/${affiliateId}/${action}`, { method: 'POST', body: JSON.stringify({}) }, session),
  adminAffiliateCancelCommission: (session: Session, commissionId: string, reason: string) => request<{ id: string; status: string }>(`/api/admin/affiliates/commissions/${commissionId}/cancel`, { method: 'POST', body: JSON.stringify({ reason }) }, session),
  adminAffiliateCampaign: (session: Session, input: { title: string; prize?: string; startsOn: string; endsOn: string }) => request<{ id: string }>('/api/admin/affiliates/campaigns', { method: 'POST', body: JSON.stringify({ ...input, prize: input.prize?.trim() || undefined }) }, session),
  adminAffiliateDeleteCampaign: (session: Session, id: string) => request<void>(`/api/admin/affiliates/campaigns/${id}`, { method: 'DELETE' }, session),
}

export type GoogleStatus = { configured: boolean; connected: boolean; email: string | null; calendarId: string | null; calendarName: string | null }
export type AppointmentKind = 'consulta' | 'exame' | 'reuniao' | 'outro'
export type CalendarSlots = { date: string; slots: string[]; google: boolean; warning: string | null; closed: boolean }
export type Appointment = { id: string; opportunityId: string | null; kind: AppointmentKind; title: string | null; notes: string | null; startsAt: string; endsAt: string; status: string; inGoogle: boolean; googleError: string | null; contactName: string | null }

export type AffiliateAuth ={ token: string; affiliateId: string; code: string; link: string }
export type AffiliatePixType = 'cpf' | 'cnpj' | 'phone' | 'email' | 'random'
export type AffiliateBalance = { availableCents: number; pendingCents: number; requestedCents: number; paidCents: number; nextReleaseAt: string | null }
export type AffiliatePayout = { id: string; amountCents: number; status: 'requested' | 'paid' | 'rejected'; requestedAt: string; resolvedAt: string | null; note: string | null }
export type AffiliateMe = {
  name: string; nickname: string; email: string; code: string; link: string; status: 'active' | 'blocked'
  balance: AffiliateBalance
  funnel: { clicks: number; signups: number; subscriptions: number; salesThisMonth: number }
  pix: { type: AffiliatePixType; masked: string } | null
  openPayout: AffiliatePayout | null
}
export type AffiliateReferral = { company: string; referredAt: string; stage: 'trial' | 'trial_ended' | 'subscribed' | 'canceled'; commissionCents: number | null; commissionStatus: string | null; availableAt: string | null }
export type AffiliateRankEntry = { position: number; nickname: string; sales: number; amountCents: number; isMe: boolean }
export type AffiliateRanking = { top: AffiliateRankEntry[]; me: AffiliateRankEntry | null }
export type AffiliateRankingData = { month: AffiliateRanking; campaign: (AffiliateRanking & { title: string; prize: string | null; startsOn: string; endsOn: string }) | null }
export type AdminAffiliateCommissionStatus = 'pending' | 'requested' | 'paid' | 'canceled' | 'reversed_after_payout'
export type AdminAffiliates = {
  totals: { affiliates: number; active: number; payoutsOpen: number; payoutsOpenCents: number; pendingCents: number; availableCents: number; salesThisMonth: number }
  affiliates: Array<{ id: string; nickname: string; code: string; status: 'active' | 'blocked'; name: string; email: string; createdAt: string; hasPix: boolean; clicks: number; signups: number; sales: number; balance: AffiliateBalance }>
  payouts: Array<AffiliatePayout & { nickname: string; name: string; email: string; pixType: AffiliatePixType; pixKey: string }>
  commissions: Array<{ id: string; nickname: string; company: string; amountCents: number; status: AdminAffiliateCommissionStatus; availableAt: string; createdAt: string; reason: string | null }>
  campaigns: Array<{ id: string; title: string; prize: string | null; startsOn: string; endsOn: string }>
}

export type PlatformRole = 'master' | 'traffic'
export type AdminTeamMember = { userId: string; name: string; email: string; role: PlatformRole | null; createdAt: string; companyName: string | null }
export type AdminAccessAction = 'trial_plus_7' | 'monthly' | 'annual' | 'lifetime' | 'revoke'
export type AdminSubscription = {
  companyId: string; company: string; ownerName: string | null; ownerEmail: string | null; plan: string; channelLimit: number; priceCents: number
  state: 'trial' | 'trial_expired' | 'active' | 'overdue' | 'canceled' | 'expired'; cycle: 'trial' | 'monthly' | 'annual' | 'lifetime'; monthlyCents: number; annualCents: number | null
  staff: boolean; granted: boolean; grant: { kind: 'monthly' | 'annual' | 'lifetime'; until: string | null; active: boolean; daysLeft: number | null; note: string | null } | null; hasPaidSubscription: boolean
  trialEndsAt: string | null; trialDaysLeft: number | null; billingType: string | null; autoRenew: boolean; nextDueDate: string | null
  card: { brand: string | null; last4: string } | null; lastPayment: { valueCents: number | null; status: string; paidAt: string | null; dueDate: string | null } | null
  totalPaidCents: number; canCancel: boolean; createdAt: string
}
export type AdminSubscriptions = {
  totals: { companies: number; trial: number; trialExpired: number; active: number; overdue: number; canceled: number; expired: number; annual: number; granted: number; lifetime: number; monthlyRecurringCents: number; totalPaidCents: number }
  items: AdminSubscription[]
}
export type AdminPayment = { id: string; billing_type: string | null; value_cents: number; status: string; due_date: string | null; paid_at: string | null; invoice_url: string | null }
export type AdminCompany = { id: string; name: string; plan: string; created_at: string; conversations_authorized: boolean; traffic_access_granted_at: string | null; owner_name: string | null; bot_active: boolean; connected_channels: number; bot_rules: number }
export type AdminTrafficRow = { id: string; name: string; conversations_authorized: boolean; spend: number; reported_leads: number; campaigns: number; crm_leads: number; confirmed_sales: number; revenue: number }
export type AdminAuditRow = { id: string; action: string; detail: Record<string, unknown>; created_at: string; user_name: string; company_name: string | null }
