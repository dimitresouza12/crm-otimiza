import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import { dirname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import bcrypt from 'bcryptjs'
import cors from '@fastify/cors'
import helmet from '@fastify/helmet'
import jwt from '@fastify/jwt'
import rateLimit from '@fastify/rate-limit'
import rawBody from 'fastify-raw-body'
import { mailConfigured, resetEmail, sendMail } from './mailer.js'
import Fastify, { type FastifyReply, type FastifyRequest } from 'fastify'
import { z } from 'zod'
import { config } from './config.js'
import { decryptSecret, encryptSecret } from './crypto.js'
import { availableAtFor, balanceOf, canRequestPayout, commissionEffectFor, commissionFor, isValidCode, isValidNickname, maskCompanyName, maskPixKey, normalizePixKey, pixKeyTypes, rankingOf, slugifyCode, type PixKeyType } from './affiliates.js'
import { pool, query, transaction } from './db.js'
import { createEvolutionInstance, evolutionConfigured, evolutionLogout, evolutionMediaBase64, evolutionMessageId, evolutionQr, evolutionSendAudio, evolutionSendMedia, evolutionSendText, evolutionState, EvolutionError, ensureEvolutionLeanSettings, setEvolutionWebhook } from './evolution.js'
import { botGate, chooseBotReply, defaultBusinessHours, detectMeetingRequest, internationalPhone, isRepeatedReply, isWithinBusinessHours, periodsOf, splitKeywords, wantsHuman, type BotSettings } from './chatbot-logic.js'
import { pickText } from './message-text.js'
import { aiEnabledFor, catchUpAnalyses, scheduleAnalysis } from './lead-ai.js'
import { accountEmail, authorizationUrl, deleteEvent, eventFor, exchangeCode, freeSlots, googleConfigured, insertEvent, listCalendars, listEvents, localTime, refreshAccessToken, revokeToken, weekdayOf } from './google-calendar.js'
import { publishChat, subscribeCompany } from './events.js'
import { openaiConfigured, transcribeAudio } from './openai.js'
import { calculatePlanPrice, isPurchasablePlan } from './pricing.js'
import { accessActions, accessStateOf, applyAccess, checkRoleChange, cycleOf, daysLeft, grantIsActive, isPlatformRole, monthlyEquivalentCents, platformAccess, stateOf, type PlatformRole } from './platform-admin.js'
import {
  asaasBillingType,
  asaasConfigured,
  billingEffectFor,
  companyIdFromReference,
  cancelSubscription,
  createCustomer,
  createPayment,
  createSubscription,
  firstPaymentFor,
  isRecurring,
  pixQrCode,
  boletoIdentificationField,
  updateSubscriptionCard,
  AsaasError,
  type AsaasPayment,
  type BillingHolder,
  type BillingMethod,
} from './asaas.js'
import { tokenizeCard } from './card-checkout.js'
import { isValidCpfCnpj } from './document.js'

type Token = { userId: string; companyId: string; role: string }
type CompanyRow = { company_id: string; role: string; billing_status: 'trial' | 'active' | 'expired'; trial_ends_at: string | null; access_grant_kind: string | null; access_grant_until: string | null }

const app = Fastify({
  trustProxy: true,
  logger: {
    level: config.nodeEnv === 'production' ? 'info' : 'debug',
    redact: ['req.headers.authorization', 'req.headers["x-otimiza-webhook-secret"]', 'req.body.accessToken', 'req.body.instanceToken', 'req.body.card', 'req.body.holder', 'req.body.document'],
    serializers: {
      // O segredo do webhook viaja na URL (?secret=); não pode aparecer nos logs.
      req(request) {
        return { method: request.method, url: request.url?.replace(/([?&]secret=)[^&]*/i, '$1***'), host: request.host, remoteAddress: request.ip }
      },
    },
  },
})

const currentDir = dirname(fileURLToPath(import.meta.url))
const appShell = await readFile(join(currentDir, '..', 'index.html'), 'utf8')

// O app é um único script embutido no HTML. Em vez de liberar qualquer script inline, a CSP aceita só o hash dele.
// O navegador troca CRLF por LF antes de calcular o hash do script, então fazemos o mesmo.
const inlineScriptHashes = [...appShell.matchAll(/<script(?![^>]*\ssrc=)[^>]*>([\s\S]*?)<\/script>/gi)].map((match) => `'sha256-${createHash('sha256').update(match[1].replace(/\r\n?/g, '\n')).digest('base64')}'`)
await app.register(helmet, {
  contentSecurityPolicy: config.nodeEnv === 'production'
    ? {
        directives: {
          defaultSrc: ["'self'"],
          scriptSrc: ["'self'", ...inlineScriptHashes],
          styleSrc: ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com'],
          fontSrc: ["'self'", 'https://fonts.gstatic.com', 'data:'],
          imgSrc: ["'self'", 'data:', 'blob:'],
          mediaSrc: ["'self'", 'blob:', 'data:'],
          connectSrc: ["'self'"],
          objectSrc: ["'none'"],
          baseUri: ["'self'"],
          formAction: ["'self'"],
          frameAncestors: ["'self'"],
        },
      }
    : false,
})
await app.register(cors, {
  origin: (origin, callback) => callback(null, !origin || config.allowedOrigins.includes(origin)),
  credentials: true,
  methods: ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
})
await app.register(rateLimit, { max: 600, timeWindow: '1 minute' })
await app.register(jwt, { secret: config.jwtSecret() })
await app.register(rawBody, { field: 'rawBody', global: false, encoding: false, runFirst: true })

const slugify = (value: string) => value.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '').slice(0, 48)

const tokenFor = (userId: string, companyId: string, role: string) => app.jwt.sign({ userId, companyId, role } satisfies Token, { expiresIn: '7d' })

const authenticate = async (request: FastifyRequest, reply: FastifyReply) => {
  try {
    await request.jwtVerify()
  } catch {
    return reply.code(401).send({ error: 'Sessão inválida ou expirada.' })
  }
}

const currentToken = (request: FastifyRequest) => request.user as Token

const platformRoleOf = async (userId: string) => {
  const { rows } = await query<{ platform_role: string | null }>('SELECT platform_role FROM users WHERE id = $1', [userId])
  return isPlatformRole(rows[0]?.platform_role) ? rows[0].platform_role : null
}

// Equipe da Otimiza entra na conta de um cliente sem ser membro, só nas rotas liberadas em platformAccess.
// O papel vem do banco, nunca do token; cada ação de escrita ou leitura de conversa vai para a trilha de auditoria.
const platformScope = async (request: FastifyRequest, reply: FastifyReply, companyId: string) => {
  const token = currentToken(request)
  const role = await platformRoleOf(token.userId)
  if (!role || !z.string().uuid().safeParse(companyId).success) return null
  const company = await query<{ traffic_access_granted_at: string | null }>('SELECT traffic_access_granted_at FROM companies WHERE id = $1', [companyId])
  if (!company.rows[0]) return null
  const path = request.url.split('?')[0]
  const access = platformAccess(request.method, path, company.rows[0].traffic_access_granted_at !== null)
  if (!access.allowed) {
    reply.code(403).send(access.needsConsent
      ? { error: 'O cliente ainda não autorizou o acesso às conversas.', code: 'CONSENT_REQUIRED' }
      : { error: 'Esta área não está disponível para a equipe da Otimiza.' })
    return null
  }
  if (access.audit) await auditPlatform(token.userId, companyId, `${request.method} ${path.replace(/[0-9a-f-]{36}/g, ':id')}`)
  return { companyId, role: 'otimiza_admin', userId: token.userId, accessState: 'active' as const, trialEndsAt: null, platformRole: role }
}

// Uma linha por ação a cada 5 minutos, para a leitura de uma conversa não gerar centenas de registros.
const auditPlatform = async (userId: string, companyId: string | null, action: string, detail: Record<string, unknown> = {}) => {
  await query(
    `INSERT INTO admin_audit_log (user_id, company_id, action, detail)
     SELECT $1, $2, $3, $4::jsonb
     WHERE NOT EXISTS (SELECT 1 FROM admin_audit_log WHERE user_id = $1 AND company_id IS NOT DISTINCT FROM $2 AND action = $3 AND created_at > now() - interval '5 minutes')`,
    [userId, companyId, action, JSON.stringify(detail)],
  )
}

const companyScope = async (request: FastifyRequest, reply: FastifyReply, allowExpired = false) => {
  const token = currentToken(request)
  const requestedCompanyId = (request.headers['x-company-id'] as string | undefined) ?? token.companyId
  const { rows } = await query<CompanyRow>(
    `SELECT m.company_id, m.role, c.billing_status, c.trial_ends_at, c.access_grant_kind, c.access_grant_until
     FROM memberships m JOIN companies c ON c.id = m.company_id
     WHERE m.company_id = $1 AND m.user_id = $2`,
    [requestedCompanyId, token.userId],
  )
  if (!rows[0]) {
    const platform = await platformScope(request, reply, requestedCompanyId)
    if (platform) return platform
    if (reply.sent) return null
    reply.code(403).send({ error: 'Você não tem acesso a esta empresa.' })
    return null
  }
  const membership = rows[0]
  // O acesso liberado à mão pela equipe (mensal, anual ou vitalício) vale mais que o status de cobrança e vence na data.
  const accessState = membership.role === 'otimiza_admin' ? 'active' : accessStateOf({ billingStatus: membership.billing_status, trialEndsAt: membership.trial_ends_at, grantKind: membership.access_grant_kind, grantUntil: membership.access_grant_until })
  if (!allowExpired && accessState === 'expired') {
    reply.code(402).send({ error: 'Seu período de teste terminou. Escolha um plano para continuar usando o CRM.', code: 'TRIAL_EXPIRED' })
    return null
  }
  return { companyId: membership.company_id, role: membership.role, userId: token.userId, accessState, trialEndsAt: membership.trial_ends_at }
}

const defaultPipeline = async (companyId: string) => {
  const { rows } = await query<{ id: string }>('INSERT INTO pipelines (company_id, name, is_default) VALUES ($1, $2, true) RETURNING id', [companyId, 'Vendas'])
  const stages = [
    ['Novos leads', 1, '#7a75f4', 'open'],
    ['Qualificados', 2, '#5d9ff2', 'open'],
    ['Proposta enviada', 3, '#d29a42', 'open'],
    ['Ganhos', 4, '#23a77e', 'won'],
    ['Perdidos', 5, '#949ba7', 'lost'],
  ]
  await Promise.all(stages.map(([name, position, color, kind]) => query('INSERT INTO pipeline_stages (pipeline_id, name, position, color, kind) VALUES ($1, $2, $3, $4, $5)', [rows[0].id, name, position, color, kind])))
  return rows[0].id
}

const registerSchema = z.object({
  name: z.string().min(2).max(100),
  companyName: z.string().min(2).max(100),
  email: z.string().email().max(160).transform((value) => value.toLowerCase()),
  password: z.string().min(8).max(100),
  segment: z.string().max(80).optional(),
  objective: z.string().max(160).optional(),
  usesOtimizaAutomation: z.boolean().optional(),
  plan: z.enum(['crm', 'chatbot']).default('crm'),
  channelLimit: z.coerce.number().int().min(1).max(5).default(1),
  ref: z.string().trim().toLowerCase().max(40).optional(),
})

app.get('/api/public/config', async () => ({ salesWhatsapp: config.salesWhatsapp, asaasEnabled: asaasConfigured() }))

app.get('/health', async () => {
  await query('SELECT 1')
  return { status: 'ok', service: 'otimiza-crm-api', timestamp: new Date().toISOString() }
})

app.post('/api/auth/register', { config: { rateLimit: { max: 5, timeWindow: '1 hour' } } }, async (request, reply) => {
  const parsed = registerSchema.safeParse(request.body)
  if (!parsed.success) return reply.code(400).send({ error: 'Confira os dados do cadastro.', details: parsed.error.flatten().fieldErrors })
  const input = parsed.data
  const planPriceCents = calculatePlanPrice(input.plan, input.channelLimit)
  if (!isPurchasablePlan(input.plan)) return reply.code(400).send({ error: 'Plano inválido.' })
  const passwordHash = await bcrypt.hash(input.password, 12)
  const companyBaseSlug = slugify(input.companyName) || 'empresa'
  try {
    const result = await transaction(async (client) => {
      const existing = await client.query<{ id: string; password_hash: string; memberships: string }>(
        'SELECT u.id, u.password_hash, (SELECT count(*) FROM memberships m WHERE m.user_id = u.id)::text AS memberships FROM users u WHERE u.email = $1', [input.email],
      )
      // Quem já é afiliado (usuário sem empresa) pode abrir a empresa no CRM com o mesmo e-mail, provando a senha.
      const affiliateUser = existing.rows[0] && existing.rows[0].memberships === '0' ? existing.rows[0] : null
      if (existing.rowCount && !affiliateUser) throw new Error('EMAIL_EXISTS')
      if (affiliateUser && !(await bcrypt.compare(input.password, affiliateUser.password_hash))) throw new Error('EMAIL_AFFILIATE')
      const company = await client.query<{ id: string }>(
        `INSERT INTO companies (name, slug, plan, channel_limit, plan_price_cents, trial_ends_at, billing_status, onboarding)
         VALUES ($1, $2 || '-' || substr(replace(gen_random_uuid()::text, '-', ''), 1, 6), $3, $4, $5, now() + interval '7 days', 'trial', $6::jsonb)
         RETURNING id`,
        [input.companyName, companyBaseSlug, input.plan, input.channelLimit, planPriceCents, JSON.stringify({ segment: input.segment, objective: input.objective, usesOtimizaAutomation: input.usesOtimizaAutomation ?? false, selectedPlan: input.plan, selectedChannelLimit: input.channelLimit, presentedPriceCents: planPriceCents })],
      )
      const user = affiliateUser
        ? { rows: [{ id: affiliateUser.id }] }
        : await client.query<{ id: string }>('INSERT INTO users (name, email, password_hash) VALUES ($1, $2, $3) RETURNING id', [input.name, input.email, passwordHash])
      await client.query('INSERT INTO memberships (company_id, user_id, role) VALUES ($1, $2, $3)', [company.rows[0].id, user.rows[0].id, 'owner'])
      // Indicação por afiliado: vale o código ativo; a autoindicação (o próprio afiliado criando a conta) é ignorada.
      if (input.ref) {
        await client.query(
          `UPDATE companies SET referred_by_affiliate_id = a.id, referred_at = now()
           FROM affiliates a WHERE companies.id = $1 AND a.code = $2 AND a.status = 'active' AND a.user_id <> $3
             AND NOT EXISTS (SELECT 1 FROM users au WHERE au.id = a.user_id AND au.email = $4)`,
          [company.rows[0].id, input.ref, user.rows[0].id, input.email],
        )
      }
      return { companyId: company.rows[0].id, userId: user.rows[0].id }
    })
    await defaultPipeline(result.companyId)
    return reply.code(201).send({ token: tokenFor(result.userId, result.companyId, 'owner'), companyId: result.companyId, trialEndsAt: new Date(Date.now() + 7 * 86_400_000).toISOString() })
  } catch (error) {
    if (error instanceof Error && error.message === 'EMAIL_EXISTS') return reply.code(409).send({ error: 'Este e-mail já possui uma conta.' })
    if (error instanceof Error && error.message === 'EMAIL_AFFILIATE') return reply.code(409).send({ error: 'Este e-mail já é de uma conta de afiliado. Use a mesma senha dela para abrir a empresa no CRM, ou outro e-mail.' })
    throw error
  }
})

app.post('/api/auth/login', { config: { rateLimit: { max: 10, timeWindow: '15 minutes' } } }, async (request, reply) => {
  const parsed = z.object({ email: z.string().email().transform((value) => value.toLowerCase()), password: z.string().min(1) }).safeParse(request.body)
  if (!parsed.success) return reply.code(400).send({ error: 'Informe e-mail e senha.' })
  const { rows } = await query<{ id: string; password_hash: string; company_id: string; role: string }>(
    `SELECT u.id, u.password_hash, m.company_id, m.role FROM users u
     JOIN memberships m ON m.user_id = u.id WHERE u.email = $1 ORDER BY m.created_at ASC LIMIT 1`, [parsed.data.email],
  )
  const account = rows[0]
  if (!account || !(await bcrypt.compare(parsed.data.password, account.password_hash))) return reply.code(401).send({ error: 'E-mail ou senha incorretos.' })
  return { token: tokenFor(account.id, account.company_id, account.role), companyId: account.company_id, role: account.role }
})

// ───────── Esqueci minha senha ─────────
// Resposta sempre igual, exista a conta ou não, para ninguém descobrir quais e-mails têm cadastro.
const resetTokenHash = (token: string) => createHash('sha256').update(token).digest('hex')
app.post('/api/auth/forgot', { config: { rateLimit: { max: 5, timeWindow: '1 hour' } } }, async (request, reply) => {
  const parsed = z.object({ email: z.string().email().transform((value) => value.toLowerCase()) }).safeParse(request.body)
  if (!parsed.success) return reply.code(400).send({ error: 'Informe um e-mail válido.' })
  const answer = { ok: true, message: 'Se esse e-mail tiver cadastro, enviamos um link para criar uma nova senha. Confira também o spam.' }
  const user = (await query<{ id: string; name: string }>('SELECT id, name FROM users WHERE email = $1', [parsed.data.email])).rows[0]
  if (!user) return answer
  if (!mailConfigured()) { app.log.error('Esqueci a senha pedido, mas o SMTP não está configurado (SMTP_HOST/SMTP_FROM).'); return answer }
  const token = randomBytes(32).toString('hex')
  await query('UPDATE password_resets SET used_at = now() WHERE user_id = $1 AND used_at IS NULL', [user.id])
  await query("INSERT INTO password_resets (user_id, token_hash, expires_at) VALUES ($1, $2, now() + interval '1 hour')", [user.id, resetTokenHash(token)])
  const link = `${config.crmPublicUrl || 'https://crm.otimizai.net.br'}/entrar?redefinir=${token}`
  const mail = resetEmail(user.name, link)
  try { await sendMail(parsed.data.email, mail.subject, mail.text, mail.html) } catch (error) { app.log.error({ err: error }, 'Falha ao enviar o e-mail de redefinição de senha') }
  return answer
})

app.post('/api/auth/reset', { config: { rateLimit: { max: 10, timeWindow: '15 minutes' } } }, async (request, reply) => {
  const parsed = z.object({ token: z.string().min(20).max(200), password: z.string().min(8).max(200) }).safeParse(request.body)
  if (!parsed.success) return reply.code(400).send({ error: 'A nova senha precisa ter pelo menos 8 caracteres.' })
  const passwordHash = await bcrypt.hash(parsed.data.password, 12)
  const done = await query<{ user_id: string }>(
    `UPDATE password_resets SET used_at = now() WHERE token_hash = $1 AND used_at IS NULL AND expires_at > now() RETURNING user_id`, [resetTokenHash(parsed.data.token)],
  )
  if (!done.rows[0]) return reply.code(400).send({ error: 'Este link venceu ou já foi usado. Peça um novo em "Esqueci a senha".' })
  await query('UPDATE users SET password_hash = $1 WHERE id = $2', [passwordHash, done.rows[0].user_id])
  return { ok: true }
})

// ───────── Programa de afiliados ─────────
// O afiliado é um usuário sem empresa. O token dele leva role 'affiliate' e o id do afiliado no lugar da empresa,
// então não abre nenhuma rota do CRM (companyScope exige vínculo com a empresa).
type AffiliateRow = { id: string; user_id: string; code: string; nickname: string; pix_key_type: PixKeyType | null; pix_key_encrypted: string | null; status: 'active' | 'blocked'; name: string; email: string }

const affiliateScope = async (request: FastifyRequest, reply: FastifyReply) => {
  const token = currentToken(request)
  const row = token.role === 'affiliate'
    ? (await query<AffiliateRow>(`SELECT a.id, a.user_id, a.code, a.nickname, a.pix_key_type, a.pix_key_encrypted, a.status, u.name, u.email FROM affiliates a JOIN users u ON u.id = a.user_id WHERE a.id = $1 AND a.user_id = $2`, [token.companyId, token.userId])).rows[0]
    : undefined
  if (!row) { reply.code(403).send({ error: 'Acesso restrito a afiliados.' }); return null }
  return row
}

const affiliateLink = (code: string) => `${config.crmPublicUrl || 'https://crm.otimizai.net.br'}/?ref=${code}`

const uniqueAffiliateCode = async (nickname: string) => {
  let base = slugifyCode(nickname)
  if (base.length < 3) base = `${base}afil`.slice(0, 20)
  for (let attempt = 0; attempt < 8; attempt++) {
    const code = attempt === 0 ? base : `${base.slice(0, 18)}${Math.floor(Math.random() * 900 + 100)}`
    if (isValidCode(code) && !(await query('SELECT 1 FROM affiliates WHERE code = $1', [code])).rowCount) return code
  }
  throw new Error('AFFILIATE_CODE_UNAVAILABLE')
}

const affiliateRegisterSchema = z.object({
  name: z.string().trim().min(2).max(100),
  email: z.string().email().max(160).transform((value) => value.toLowerCase()),
  password: z.string().min(8).max(100),
  nickname: z.string().trim().refine(isValidNickname, 'Escolha um apelido de 3 a 24 letras ou números.'),
  acceptTerms: z.literal(true, { message: 'É preciso aceitar as regras do programa.' }),
})

app.post('/api/affiliate/register', { config: { rateLimit: { max: 5, timeWindow: '1 hour' } } }, async (request, reply) => {
  const parsed = affiliateRegisterSchema.safeParse(request.body)
  if (!parsed.success) return reply.code(400).send({ error: parsed.error.issues[0]?.message ?? 'Confira os dados do cadastro.' })
  const input = parsed.data
  try {
    const result = await transaction(async (client) => {
      const existing = await client.query<{ id: string; password_hash: string }>('SELECT id, password_hash FROM users WHERE email = $1', [input.email])
      let userId = existing.rows[0]?.id
      if (userId) {
        // Quem já tem conta (cliente do CRM, por exemplo) ativa o programa provando a senha.
        if (!(await bcrypt.compare(input.password, existing.rows[0].password_hash))) throw new Error('EMAIL_EXISTS')
        if ((await client.query('SELECT 1 FROM affiliates WHERE user_id = $1', [userId])).rowCount) throw new Error('ALREADY_AFFILIATE')
      } else {
        userId = (await client.query<{ id: string }>('INSERT INTO users (name, email, password_hash) VALUES ($1, $2, $3) RETURNING id', [input.name, input.email, await bcrypt.hash(input.password, 12)])).rows[0].id
      }
      const code = await uniqueAffiliateCode(input.nickname)
      const affiliate = await client.query<{ id: string }>('INSERT INTO affiliates (user_id, code, nickname) VALUES ($1, $2, $3) RETURNING id', [userId, code, input.nickname])
      return { userId, affiliateId: affiliate.rows[0].id, code }
    })
    return reply.code(201).send({ token: tokenFor(result.userId, result.affiliateId, 'affiliate'), affiliateId: result.affiliateId, code: result.code, link: affiliateLink(result.code) })
  } catch (error) {
    if (error instanceof Error && error.message === 'EMAIL_EXISTS') return reply.code(409).send({ error: 'Este e-mail já tem uma conta. Informe a senha dela para ativar o programa de afiliados.' })
    if (error instanceof Error && error.message === 'ALREADY_AFFILIATE') return reply.code(409).send({ error: 'Você já é afiliado. Entre com o seu e-mail e senha.' })
    if (error instanceof Error && error.message === 'AFFILIATE_CODE_UNAVAILABLE') return reply.code(409).send({ error: 'Não conseguimos criar o seu link. Tente outro apelido.' })
    throw error
  }
})

app.post('/api/affiliate/login', { config: { rateLimit: { max: 10, timeWindow: '15 minutes' } } }, async (request, reply) => {
  const parsed = z.object({ email: z.string().email().transform((value) => value.toLowerCase()), password: z.string().min(1) }).safeParse(request.body)
  if (!parsed.success) return reply.code(400).send({ error: 'Informe e-mail e senha.' })
  const { rows } = await query<{ user_id: string; password_hash: string; affiliate_id: string; code: string }>(
    `SELECT u.id AS user_id, u.password_hash, a.id AS affiliate_id, a.code FROM users u JOIN affiliates a ON a.user_id = u.id WHERE u.email = $1`, [parsed.data.email],
  )
  const account = rows[0]
  if (!account || !(await bcrypt.compare(parsed.data.password, account.password_hash))) return reply.code(401).send({ error: 'E-mail ou senha incorretos.' })
  return { token: tokenFor(account.user_id, account.affiliate_id, 'affiliate'), affiliateId: account.affiliate_id, code: account.code, link: affiliateLink(account.code) }
})

// Clique no link de afiliado: conta no máximo 1 por visitante e dia (o navegador controla), com limite por IP.
app.post('/api/affiliate/click', { config: { rateLimit: { max: 60, timeWindow: '1 minute' } } }, async (request, reply) => {
  const parsed = z.object({ code: z.string().trim().toLowerCase().min(3).max(40) }).safeParse(request.body)
  if (!parsed.success) return reply.code(400).send({ error: 'Código inválido.' })
  const { rows } = await query<{ id: string }>(`SELECT id FROM affiliates WHERE code = $1 AND status = 'active'`, [parsed.data.code])
  if (rows[0]) await query(`INSERT INTO affiliate_clicks (affiliate_id, day, clicks) VALUES ($1, current_date, 1) ON CONFLICT (affiliate_id, day) DO UPDATE SET clicks = affiliate_clicks.clicks + 1`, [rows[0].id])
  return reply.code(204).send()
})

const payoutView = (row: { id: string; amount_cents: number; status: string; requested_at: string; resolved_at: string | null; note: string | null }) =>
  ({ id: row.id, amountCents: row.amount_cents, status: row.status, requestedAt: row.requested_at, resolvedAt: row.resolved_at, note: row.note })

app.get('/api/affiliate/me', { preHandler: authenticate }, async (request, reply) => {
  const affiliate = await affiliateScope(request, reply)
  if (!affiliate) return
  const commissions = (await query<{ amount_cents: number; status: 'pending' | 'requested' | 'paid' | 'canceled' | 'reversed_after_payout'; available_at: string; created_at: string }>(
    'SELECT amount_cents, status, available_at, created_at FROM affiliate_commissions WHERE affiliate_id = $1', [affiliate.id])).rows
  const funnel = (await query<{ clicks: string; signups: string }>(
    `SELECT COALESCE((SELECT sum(clicks) FROM affiliate_clicks WHERE affiliate_id = $1), 0)::text AS clicks,
            (SELECT count(*) FROM companies WHERE referred_by_affiliate_id = $1)::text AS signups`, [affiliate.id])).rows[0]
  const monthStart = new Date(); monthStart.setUTCDate(1); monthStart.setUTCHours(0, 0, 0, 0)
  const counted = commissions.filter((row) => row.status !== 'canceled' && row.status !== 'reversed_after_payout')
  const openPayout = (await query<{ id: string; amount_cents: number; status: string; requested_at: string; resolved_at: string | null; note: string | null }>(
    `SELECT id, amount_cents, status, requested_at, resolved_at, note FROM affiliate_payouts WHERE affiliate_id = $1 AND status = 'requested'`, [affiliate.id])).rows[0]
  return {
    name: affiliate.name, nickname: affiliate.nickname, email: affiliate.email, code: affiliate.code, link: affiliateLink(affiliate.code), status: affiliate.status,
    balance: balanceOf(commissions),
    funnel: { clicks: Number(funnel.clicks), signups: Number(funnel.signups), subscriptions: counted.length, salesThisMonth: counted.filter((row) => new Date(row.created_at) >= monthStart).length },
    pix: affiliate.pix_key_type && affiliate.pix_key_encrypted ? { type: affiliate.pix_key_type, masked: maskPixKey(affiliate.pix_key_type, decryptSecret(affiliate.pix_key_encrypted)) } : null,
    openPayout: openPayout ? payoutView(openPayout) : null,
  }
})

// Indicações do afiliado: nome da empresa mascarado e a situação, nunca contato ou conversa.
app.get('/api/affiliate/referrals', { preHandler: authenticate }, async (request, reply) => {
  const affiliate = await affiliateScope(request, reply)
  if (!affiliate) return
  const { rows } = await query<{ name: string; referred_at: string; billing_status: string; trial_ends_at: string | null; amount_cents: number | null; commission_status: string | null; available_at: string | null }>(
    `SELECT c.name, c.referred_at, c.billing_status, c.trial_ends_at, k.amount_cents, k.status AS commission_status, k.available_at
     FROM companies c LEFT JOIN affiliate_commissions k ON k.company_id = c.id AND k.affiliate_id = $1
     WHERE c.referred_by_affiliate_id = $1 ORDER BY c.referred_at DESC LIMIT 200`, [affiliate.id],
  )
  return rows.map((row) => ({
    company: maskCompanyName(row.name), referredAt: row.referred_at,
    stage: row.commission_status ? (row.commission_status === 'canceled' || row.commission_status === 'reversed_after_payout' ? 'canceled' : 'subscribed') : row.billing_status === 'trial' && row.trial_ends_at && new Date(row.trial_ends_at).getTime() > Date.now() ? 'trial' : 'trial_ended',
    commissionCents: row.amount_cents, commissionStatus: row.commission_status, availableAt: row.available_at,
  }))
})

app.put('/api/affiliate/pix', { preHandler: authenticate, config: { rateLimit: { max: 20, timeWindow: '1 hour' } } }, async (request, reply) => {
  const affiliate = await affiliateScope(request, reply)
  if (!affiliate) return
  const parsed = z.object({ type: z.enum(pixKeyTypes as [PixKeyType, ...PixKeyType[]]), key: z.string().trim().min(3).max(140) }).safeParse(request.body)
  if (!parsed.success) return reply.code(400).send({ error: 'Escolha o tipo e informe a chave Pix.' })
  const key = normalizePixKey(parsed.data.type, parsed.data.key)
  if (!key.ok) return reply.code(400).send({ error: key.error })
  await query('UPDATE affiliates SET pix_key_encrypted = $2, pix_key_type = $3, updated_at = now() WHERE id = $1', [affiliate.id, encryptSecret(key.value), parsed.data.type])
  return { type: parsed.data.type, masked: maskPixKey(parsed.data.type, key.value) }
})

app.get('/api/affiliate/payouts', { preHandler: authenticate }, async (request, reply) => {
  const affiliate = await affiliateScope(request, reply)
  if (!affiliate) return
  const { rows } = await query<{ id: string; amount_cents: number; status: string; requested_at: string; resolved_at: string | null; note: string | null }>(
    'SELECT id, amount_cents, status, requested_at, resolved_at, note FROM affiliate_payouts WHERE affiliate_id = $1 ORDER BY requested_at DESC LIMIT 50', [affiliate.id])
  return rows.map(payoutView)
})

// Pede o saque de tudo que já está disponível. As comissões ficam "em saque" até a equipe pagar ou recusar.
app.post('/api/affiliate/payouts', { preHandler: authenticate, config: { rateLimit: { max: 10, timeWindow: '1 hour' } } }, async (request, reply) => {
  const affiliate = await affiliateScope(request, reply)
  if (!affiliate) return
  try {
    const payout = await transaction(async (client) => {
      await client.query('SELECT id FROM affiliates WHERE id = $1 FOR UPDATE', [affiliate.id])
      const available = await client.query<{ id: string; amount_cents: number }>(`SELECT id, amount_cents FROM affiliate_commissions WHERE affiliate_id = $1 AND status = 'pending' AND available_at <= now() FOR UPDATE`, [affiliate.id])
      const total = available.rows.reduce((sum, row) => sum + row.amount_cents, 0)
      const open = await client.query(`SELECT 1 FROM affiliate_payouts WHERE affiliate_id = $1 AND status = 'requested'`, [affiliate.id])
      const check = canRequestPayout({ availableCents: total, hasPixKey: Boolean(affiliate.pix_key_encrypted), hasOpenPayout: Boolean(open.rowCount), blocked: affiliate.status === 'blocked' })
      if (!check.ok) throw new Error(`PAYOUT:${check.error}`)
      const created = await client.query<{ id: string; amount_cents: number; status: string; requested_at: string; resolved_at: string | null; note: string | null }>(
        `INSERT INTO affiliate_payouts (affiliate_id, amount_cents, pix_key_encrypted, pix_key_type) VALUES ($1, $2, $3, $4) RETURNING id, amount_cents, status, requested_at, resolved_at, note`,
        [affiliate.id, total, affiliate.pix_key_encrypted, affiliate.pix_key_type],
      )
      await client.query(`UPDATE affiliate_commissions SET status = 'requested', payout_id = $2, updated_at = now() WHERE id = ANY($1::uuid[])`, [available.rows.map((row) => row.id), created.rows[0].id])
      return created.rows[0]
    })
    return reply.code(201).send(payoutView(payout))
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('PAYOUT:')) return reply.code(409).send({ error: error.message.slice(7) })
    throw error
  }
})

const rankingRows = (from: Date, to: Date | null) => query<{ affiliateId: string; nickname: string; sales: number; amountCents: number }>(
  `SELECT a.id AS "affiliateId", a.nickname, count(*)::int AS sales, COALESCE(sum(k.amount_cents), 0)::int AS "amountCents"
   FROM affiliate_commissions k JOIN affiliates a ON a.id = k.affiliate_id
   WHERE k.status NOT IN ('canceled', 'reversed_after_payout') AND k.created_at >= $1 AND ($2::timestamptz IS NULL OR k.created_at < $2)
   GROUP BY a.id, a.nickname`, [from, to],
)

app.get('/api/affiliate/ranking', { preHandler: authenticate }, async (request, reply) => {
  const affiliate = await affiliateScope(request, reply)
  if (!affiliate) return
  const monthStart = new Date(); monthStart.setUTCDate(1); monthStart.setUTCHours(0, 0, 0, 0)
  const month = rankingOf((await rankingRows(monthStart, null)).rows, affiliate.id)
  const campaign = (await query<{ title: string; prize: string | null; starts_on: string; ends_on: string }>(
    `SELECT title, prize, starts_on::text, ends_on::text FROM affiliate_campaigns WHERE current_date BETWEEN starts_on AND ends_on ORDER BY starts_on DESC LIMIT 1`)).rows[0]
  const campaignRanking = campaign ? rankingOf((await rankingRows(new Date(`${campaign.starts_on}T00:00:00Z`), new Date(new Date(`${campaign.ends_on}T00:00:00Z`).getTime() + 86_400_000))).rows, affiliate.id) : null
  return { month, campaign: campaign && campaignRanking ? { title: campaign.title, prize: campaign.prize, startsOn: campaign.starts_on, endsOn: campaign.ends_on, ...campaignRanking } : null }
})

app.get('/api/me', { preHandler: authenticate }, async (request, reply) => {
  const scope = await companyScope(request, reply, true)
  if (!scope) return
  const { rows } = await query<{ name: string; email: string; company_name: string; plan: string; channel_limit: number; plan_price_cents: number; trial_ends_at: string | null; billing_status: string; uses_automation: boolean; platform_role: string | null; traffic_access_granted_at: string | null }>(
    `SELECT u.name, u.email, u.platform_role, c.name AS company_name, c.plan, c.channel_limit, c.plan_price_cents, c.trial_ends_at, c.billing_status, c.traffic_access_granted_at,
       COALESCE((c.onboarding ->> 'usesOtimizaAutomation')::boolean, false) AS uses_automation
     FROM users u JOIN companies c ON c.id = $1 WHERE u.id = $2`, [scope.companyId, scope.userId],
  )
  return { ...rows[0], role: scope.role, companyId: scope.companyId, access_state: scope.accessState }
})

// O titular decide se a equipe de tráfego da Otimiza pode ler as conversas da conta (somente leitura).
app.put('/api/settings/traffic-access', { preHandler: authenticate }, async (request, reply) => {
  const scope = await companyScope(request, reply, true)
  if (!scope) return
  if (scope.role !== 'owner') return reply.code(403).send({ error: 'Só o titular da conta pode alterar esta autorização.' })
  const parsed = z.object({ granted: z.boolean() }).safeParse(request.body)
  if (!parsed.success) return reply.code(400).send({ error: 'Informe se o acesso está autorizado.' })
  const { rows } = await query<{ traffic_access_granted_at: string | null }>(
    `UPDATE companies SET traffic_access_granted_at = CASE WHEN $2::boolean THEN COALESCE(traffic_access_granted_at, now()) ELSE NULL END, updated_at = now()
     WHERE id = $1 RETURNING traffic_access_granted_at`, [scope.companyId, parsed.data.granted],
  )
  return { trafficAccessGrantedAt: rows[0]?.traffic_access_granted_at ?? null }
})

// ───────── Painel master (equipe da Otimiza) ─────────
const adminScope = async (request: FastifyRequest, reply: FastifyReply, allowed: PlatformRole[]) => {
  const userId = currentToken(request).userId
  const role = await platformRoleOf(userId)
  if (!role || !allowed.includes(role)) {
    reply.code(403).send({ error: 'Acesso restrito à equipe da Otimiza.' })
    return null
  }
  return { userId, role }
}

const PAID_STATUSES = `'RECEIVED', 'CONFIRMED', 'RECEIVED_IN_CASH'`
type SubscriptionRow = {
  id: string; name: string; plan: string; channel_limit: number; plan_price_cents: number; billing_status: 'trial' | 'active' | 'expired'; trial_ends_at: string | null; created_at: string
  owner_name: string | null; owner_email: string | null; sub_status: string | null; billing_type: string | null; cycle: string | null; auto_renew: boolean | null; next_due_date: string | null
  card_brand: string | null; card_last4: string | null; asaas_subscription_id: string | null
  grant_kind: string | null; grant_until: string | null; grant_note: string | null; has_staff: boolean
  last_value_cents: number | null; last_payment_status: string | null; last_paid_at: string | null; last_due_date: string | null; largest_paid_cents: number | null; total_paid_cents: string | null
}

const subscriptionRows = (companyId?: string) => query<SubscriptionRow>(
  `SELECT c.id, c.name, c.plan, c.channel_limit, c.plan_price_cents, c.billing_status, c.trial_ends_at, c.created_at,
     c.access_grant_kind AS grant_kind, c.access_grant_until AS grant_until, c.access_grant_note AS grant_note,
     -- Empresa de alguém da equipe (administrador ou gestor de tráfego): aparece na lista, com uma etiqueta, para o acesso poder ser liberado.
     EXISTS (SELECT 1 FROM memberships mm JOIN users uu ON uu.id = mm.user_id WHERE mm.company_id = c.id AND uu.platform_role IS NOT NULL) AS has_staff,
     o.name AS owner_name, o.email AS owner_email,
     bs.status AS sub_status, bs.billing_type, bs.cycle, bs.auto_renew, bs.next_due_date, bs.card_brand, bs.card_last4, bs.asaas_subscription_id,
     lp.value_cents AS last_value_cents, lp.status AS last_payment_status, lp.paid_at AS last_paid_at, lp.due_date AS last_due_date,
     pm.largest_paid_cents, pm.total_paid_cents::text
   FROM companies c
   LEFT JOIN LATERAL (SELECT u.name, u.email FROM memberships m JOIN users u ON u.id = m.user_id WHERE m.company_id = c.id AND m.role = 'owner' ORDER BY m.created_at LIMIT 1) o ON true
   LEFT JOIN billing_subscriptions bs ON bs.company_id = c.id
   LEFT JOIN LATERAL (SELECT value_cents, status, paid_at, due_date FROM billing_payments WHERE company_id = c.id ORDER BY COALESCE(paid_at, due_date::timestamptz) DESC NULLS LAST, created_at DESC LIMIT 1) lp ON true
   LEFT JOIN LATERAL (SELECT max(value_cents) AS largest_paid_cents, sum(value_cents) AS total_paid_cents FROM billing_payments WHERE company_id = c.id AND status IN (${PAID_STATUSES})) pm ON true
   WHERE ($1::uuid IS NULL OR c.id = $1)
   ORDER BY c.created_at DESC`, [companyId ?? null],
)

const subscriptionView = (row: SubscriptionRow) => {
  const facts = { billingStatus: row.billing_status, trialEndsAt: row.trial_ends_at, subscriptionStatus: row.sub_status, cycle: row.cycle, planPriceCents: row.plan_price_cents, largestPaidCents: row.largest_paid_cents, lastPaymentStatus: row.last_payment_status, grantKind: row.grant_kind, grantUntil: row.grant_until }
  const granted = Boolean(row.grant_kind)
  return {
    // Acesso liberado à mão: tipo, fim, se ainda vale e a anotação. Nulo quando a empresa só tem teste ou assinatura paga.
    staff: row.has_staff, granted, grant: granted ? { kind: row.grant_kind, until: row.grant_until, active: grantIsActive(row.grant_kind, row.grant_until), daysLeft: row.grant_kind === 'lifetime' ? null : daysLeft(row.grant_until), note: row.grant_note } : null,
    // Assinatura paga em andamento: o acesso manual só entra depois de cancelá-la, para não cobrar e dar acesso grátis ao mesmo tempo.
    hasPaidSubscription: !granted && row.sub_status !== null && row.sub_status !== 'canceled' && row.billing_status === 'active',
    companyId: row.id, company: row.name, ownerName: row.owner_name, ownerEmail: row.owner_email,
    plan: row.plan, channelLimit: row.channel_limit, priceCents: row.plan_price_cents,
    state: stateOf(facts), cycle: cycleOf(facts), monthlyCents: monthlyEquivalentCents(facts),
    annualCents: cycleOf(facts) === 'annual' ? row.largest_paid_cents : null,
    trialEndsAt: row.trial_ends_at, trialDaysLeft: row.billing_status === 'trial' ? daysLeft(row.trial_ends_at) : null,
    billingType: row.billing_type, autoRenew: row.auto_renew ?? false, nextDueDate: row.next_due_date,
    card: row.card_last4 ? { brand: row.card_brand, last4: row.card_last4 } : null,
    lastPayment: row.last_payment_status ? { valueCents: row.last_value_cents, status: row.last_payment_status, paidAt: row.last_paid_at, dueDate: row.last_due_date } : null,
    totalPaidCents: Number(row.total_paid_cents ?? 0), canCancel: !granted && row.sub_status !== 'canceled' && (row.billing_status === 'active' || row.sub_status !== null),
    createdAt: row.created_at,
  }
}

app.get('/api/admin/me', { preHandler: authenticate }, async (request, reply) => {
  const scope = await adminScope(request, reply, ['master', 'traffic'])
  if (!scope) return
  return { platformRole: scope.role }
})

app.get('/api/admin/subscriptions', { preHandler: authenticate }, async (request, reply) => {
  if (!await adminScope(request, reply, ['master'])) return
  const items = (await subscriptionRows()).rows.map(subscriptionView)
  const count = (state: string) => items.filter((item) => item.state === state).length
  const recurring = items.reduce((sum, item) => sum + item.monthlyCents, 0)
  return {
    totals: {
      companies: items.length, trial: count('trial'), trialExpired: count('trial_expired'), active: count('active'), overdue: count('overdue'), canceled: count('canceled'), expired: count('expired'),
      // "Anuais" são os pagos; o acesso liberado à mão aparece à parte (liberados, vitalícios).
      annual: items.filter((item) => item.cycle === 'annual' && !item.granted && (item.state === 'active' || item.state === 'overdue')).length,
      granted: items.filter((item) => item.granted && item.state === 'active').length,
      lifetime: items.filter((item) => item.cycle === 'lifetime').length,
      monthlyRecurringCents: recurring, totalPaidCents: items.reduce((sum, item) => sum + item.totalPaidCents, 0),
    },
    items,
  }
})

app.get('/api/admin/companies/:companyId/payments', { preHandler: authenticate }, async (request, reply) => {
  if (!await adminScope(request, reply, ['master'])) return
  const params = z.object({ companyId: z.string().uuid() }).safeParse(request.params)
  if (!params.success) return reply.code(400).send({ error: 'Empresa inválida.' })
  const { rows } = await query(
    `SELECT asaas_payment_id AS id, billing_type, value_cents, status, due_date, paid_at, invoice_url
     FROM billing_payments WHERE company_id = $1 ORDER BY COALESCE(paid_at, due_date::timestamptz) DESC NULLS LAST, created_at DESC LIMIT 60`, [params.data.companyId],
  )
  return rows
})

// Cancela a assinatura no Asaas e encerra o acesso da empresa. A confirmação fica por conta da tela.
app.post('/api/admin/companies/:companyId/cancel', { preHandler: authenticate, config: { rateLimit: { max: 20, timeWindow: '1 hour' }, logLevel: 'warn' } }, async (request, reply) => {
  const scope = await adminScope(request, reply, ['master'])
  if (!scope) return
  const params = z.object({ companyId: z.string().uuid() }).safeParse(request.params)
  const body = z.object({ reason: z.string().trim().max(300).optional() }).safeParse(request.body ?? {})
  if (!params.success || !body.success) return reply.code(400).send({ error: 'Confira os dados do cancelamento.' })
  const current = (await subscriptionRows(params.data.companyId)).rows[0]
  if (!current) return reply.code(404).send({ error: 'Empresa não encontrada.' })
  if (current.sub_status === 'canceled') return reply.code(409).send({ error: 'Esta assinatura já está cancelada.' })
  if (current.asaas_subscription_id) {
    try { await cancelSubscription(current.asaas_subscription_id) } catch (error) {
      if (error instanceof AsaasError) return reply.code(error.status >= 500 ? 502 : 400).send({ error: `O Asaas não cancelou a assinatura: ${error.message}` })
      throw error
    }
  }
  await transaction(async (client) => {
    await client.query(
      `INSERT INTO billing_subscriptions (company_id, plan, channel_limit, price_cents, status, auto_renew)
       VALUES ($1, $2, $3, $4, 'canceled', false)
       ON CONFLICT (company_id) DO UPDATE SET status = 'canceled', auto_renew = false, last_event_at = now(), updated_at = now()`,
      [current.id, current.plan, current.channel_limit, current.plan_price_cents],
    )
    await client.query("UPDATE companies SET billing_status = 'expired', updated_at = now() WHERE id = $1", [current.id])
  })
  await query('INSERT INTO admin_audit_log (user_id, company_id, action, detail) VALUES ($1, $2, $3, $4::jsonb)', [scope.userId, current.id, 'subscription.cancel', JSON.stringify({ reason: body.data.reason ?? null, hadAsaasSubscription: Boolean(current.asaas_subscription_id) })])
  return subscriptionView((await subscriptionRows(current.id)).rows[0])
})

// Libera, estende ou revoga o acesso de uma empresa à mão: +7 dias de teste, acesso mensal, anual, vitalício ou revogar.
// O acesso manual não passa pelo Asaas e não conta como receita. Cada ação fica na trilha de auditoria.
app.post('/api/admin/companies/:companyId/access', { preHandler: authenticate, config: { rateLimit: { max: 60, timeWindow: '1 hour' }, logLevel: 'warn' } }, async (request, reply) => {
  const scope = await adminScope(request, reply, ['master'])
  if (!scope) return
  const params = z.object({ companyId: z.string().uuid() }).safeParse(request.params)
  const body = z.object({ action: z.enum(accessActions as [string, ...string[]]), note: z.string().trim().max(300).optional() }).safeParse(request.body)
  if (!params.success || !body.success) return reply.code(400).send({ error: 'Escolha o tipo de acesso a liberar.' })
  const current = (await subscriptionRows(params.data.companyId)).rows[0]
  if (!current) return reply.code(404).send({ error: 'Empresa não encontrada.' })
  const view = subscriptionView(current)
  if (view.hasPaidSubscription) return reply.code(409).send({ error: 'Esta empresa tem uma assinatura paga ativa. Cancele a assinatura antes de liberar acesso manual.' })
  const result = applyAccess(body.data.action as (typeof accessActions)[number], { billingStatus: current.billing_status, trialEndsAt: current.trial_ends_at, grantKind: current.grant_kind, grantUntil: current.grant_until })
  if (!result.ok) return reply.code(409).send({ error: result.error })
  const revoke = body.data.action === 'revoke'
  await query(
    `UPDATE companies SET billing_status = $2, trial_ends_at = $3, access_grant_kind = $4, access_grant_until = $5,
       access_grant_note = $6, access_granted_at = CASE WHEN $4::text IS NULL THEN NULL ELSE now() END, updated_at = now()
     WHERE id = $1`,
    [current.id, result.billingStatus, result.trialEndsAt, result.grantKind, result.grantUntil, revoke ? null : body.data.note ?? null],
  )
  await query('INSERT INTO admin_audit_log (user_id, company_id, action, detail) VALUES ($1, $2, $3, $4::jsonb)', [scope.userId, current.id, `access.${body.data.action}`, JSON.stringify({ kind: result.grantKind, until: result.grantUntil, trialEndsAt: result.trialEndsAt, note: body.data.note ?? null })])
  return subscriptionView((await subscriptionRows(current.id)).rows[0])
})

// Lista de clientes para escolher qual chatbot ou qual tráfego abrir. Sem nenhum dado financeiro.
app.get('/api/admin/companies', { preHandler: authenticate }, async (request, reply) => {
  if (!await adminScope(request, reply, ['master', 'traffic'])) return
  const { rows } = await query(
    `SELECT c.id, c.name, c.plan, c.created_at, (c.traffic_access_granted_at IS NOT NULL) AS conversations_authorized, c.traffic_access_granted_at,
       o.name AS owner_name, COALESCE(bs.is_active, false) AS bot_active,
       (SELECT count(*)::int FROM whatsapp_channels w WHERE w.company_id = c.id AND w.status = 'connected') AS connected_channels,
       (SELECT count(*)::int FROM chatbot_rules r WHERE r.company_id = c.id AND r.is_active) AS bot_rules
     FROM companies c
     LEFT JOIN LATERAL (SELECT u.name FROM memberships m JOIN users u ON u.id = m.user_id WHERE m.company_id = c.id AND m.role = 'owner' ORDER BY m.created_at LIMIT 1) o ON true
     LEFT JOIN chatbot_settings bs ON bs.company_id = c.id
     WHERE NOT EXISTS (SELECT 1 FROM memberships mm JOIN users uu ON uu.id = mm.user_id WHERE mm.company_id = c.id AND uu.platform_role IS NOT NULL)
     ORDER BY lower(c.name)`,
  )
  return rows
})

// Desempenho de tráfego de todos os clientes na janela escolhida: investimento, leads do CRM, vendas confirmadas e retorno.
app.get('/api/admin/traffic', { preHandler: authenticate }, async (request, reply) => {
  if (!await adminScope(request, reply, ['master', 'traffic'])) return
  const parsed = z.object({ days: z.coerce.number().int().min(7).max(365).default(30) }).safeParse(request.query)
  if (!parsed.success) return reply.code(400).send({ error: 'Período inválido.' })
  const { rows } = await query(
    `WITH win AS (SELECT (current_date - $1::int) AS start_day, current_date AS end_day)
     SELECT c.id, c.name, (c.traffic_access_granted_at IS NOT NULL) AS conversations_authorized,
       COALESCE(m.spend, 0)::float8 AS spend, COALESCE(m.reported_leads, 0)::int AS reported_leads, COALESCE(m.campaigns, 0)::int AS campaigns,
       COALESCE(l.leads, 0)::int AS crm_leads, COALESCE(s.sales, 0)::int AS confirmed_sales, COALESCE(s.revenue, 0)::float8 AS revenue
     FROM companies c CROSS JOIN win
     LEFT JOIN LATERAL (SELECT sum(spend) AS spend, sum(reported_leads) AS reported_leads, count(*) AS campaigns FROM traffic_metrics t
        WHERE t.company_id = c.id AND t.period_end >= win.start_day AND t.period_start <= win.end_day) m ON true
     LEFT JOIN LATERAL (SELECT count(*) AS leads FROM opportunities o WHERE o.company_id = c.id AND o.created_at >= win.start_day
        AND lower(COALESCE(o.source, '')) IN (SELECT lower(source) FROM traffic_metrics WHERE company_id = c.id)) l ON true
     LEFT JOIN LATERAL (SELECT count(*) AS sales, sum(sl.amount) AS revenue FROM sales sl JOIN opportunities o ON o.id = sl.opportunity_id
        WHERE sl.company_id = c.id AND sl.status = 'confirmed' AND sl.confirmed_at >= win.start_day
        AND lower(COALESCE(o.source, '')) IN (SELECT lower(source) FROM traffic_metrics WHERE company_id = c.id)) s ON true
     WHERE NOT EXISTS (SELECT 1 FROM memberships mm JOIN users uu ON uu.id = mm.user_id WHERE mm.company_id = c.id AND uu.platform_role IS NOT NULL)
       AND (COALESCE(m.campaigns, 0) > 0 OR COALESCE(l.leads, 0) > 0)
     ORDER BY COALESCE(m.spend, 0) DESC, lower(c.name)`, [parsed.data.days],
  )
  return { days: parsed.data.days, items: rows }
})

// ───────── Equipe da Otimiza: quem é administrador (master) e quem é gestor de tráfego ─────────
const teamMember = (row: { id: string; name: string; email: string; platform_role: string | null; created_at: string; company_name: string | null }) =>
  ({ userId: row.id, name: row.name, email: row.email, role: isPlatformRole(row.platform_role) ? row.platform_role : null, createdAt: row.created_at, companyName: row.company_name })
const teamColumns = `u.id, u.name, u.email, u.platform_role, u.created_at,
  (SELECT c.name FROM memberships m JOIN companies c ON c.id = m.company_id WHERE m.user_id = u.id ORDER BY m.created_at LIMIT 1) AS company_name`

app.get('/api/admin/team', { preHandler: authenticate }, async (request, reply) => {
  if (!await adminScope(request, reply, ['master'])) return
  const { rows } = await query<Parameters<typeof teamMember>[0]>(`SELECT ${teamColumns} FROM users u WHERE u.platform_role IS NOT NULL ORDER BY (u.platform_role = 'master') DESC, lower(u.name)`)
  return rows.map(teamMember)
})

// Procura uma pessoa que já criou conta no CRM, para dar a ela um papel na equipe.
app.get('/api/admin/team/search', { preHandler: authenticate, config: { rateLimit: { max: 120, timeWindow: '1 minute' } } }, async (request, reply) => {
  if (!await adminScope(request, reply, ['master'])) return
  const parsed = z.object({ q: z.string().trim().min(3).max(120) }).safeParse(request.query)
  if (!parsed.success) return reply.code(400).send({ error: 'Digite pelo menos 3 letras do nome ou do e-mail.' })
  const { rows } = await query<Parameters<typeof teamMember>[0]>(
    `SELECT ${teamColumns} FROM users u WHERE lower(u.email) LIKE $1 OR lower(u.name) LIKE $1 ORDER BY lower(u.name) LIMIT 10`, [`%${parsed.data.q.toLowerCase().replace(/[%_\\]/g, (char) => `\\${char}`)}%`],
  )
  return rows.map(teamMember)
})

app.put('/api/admin/team/:userId/role', { preHandler: authenticate, config: { rateLimit: { max: 60, timeWindow: '1 hour' }, logLevel: 'warn' } }, async (request, reply) => {
  const scope = await adminScope(request, reply, ['master'])
  if (!scope) return
  const params = z.object({ userId: z.string().uuid() }).safeParse(request.params)
  const body = z.object({ role: z.enum(['master', 'traffic', 'none']) }).safeParse(request.body)
  if (!params.success || !body.success) return reply.code(400).send({ error: 'Escolha o papel da pessoa: administrador, gestor de tráfego ou nenhum.' })
  const target = (await query<Parameters<typeof teamMember>[0]>(`SELECT ${teamColumns} FROM users u WHERE u.id = $1`, [params.data.userId])).rows[0]
  if (!target) return reply.code(404).send({ error: 'Pessoa não encontrada.' })
  const nextRole: PlatformRole | null = body.data.role === 'none' ? null : body.data.role
  const currentRole = isPlatformRole(target.platform_role) ? target.platform_role : null
  const masters = Number((await query<{ total: string }>(`SELECT count(*)::text AS total FROM users WHERE platform_role = 'master'`)).rows[0]?.total ?? 0)
  const check = checkRoleChange({ actorId: scope.userId, targetId: target.id, currentRole, nextRole, masterCount: masters })
  if (!check.ok) return reply.code(409).send({ error: check.error })
  await query('UPDATE users SET platform_role = $2, updated_at = now() WHERE id = $1', [target.id, nextRole])
  await query('INSERT INTO admin_audit_log (user_id, company_id, action, detail) VALUES ($1, NULL, $2, $3::jsonb)', [scope.userId, 'team.role', JSON.stringify({ email: target.email, from: currentRole, to: nextRole })])
  return teamMember({ ...target, platform_role: nextRole })
})

// ───────── Afiliados (equipe: só administrador, é financeiro) ─────────
app.get('/api/admin/affiliates', { preHandler: authenticate }, async (request, reply) => {
  if (!await adminScope(request, reply, ['master'])) return
  const monthStart = new Date(); monthStart.setUTCDate(1); monthStart.setUTCHours(0, 0, 0, 0)
  const affiliates = (await query<{ id: string; nickname: string; code: string; status: string; name: string; email: string; created_at: string; clicks: string; signups: string; pix_type: string | null }>(
    `SELECT a.id, a.nickname, a.code, a.status, u.name, u.email, a.created_at, a.pix_key_type AS pix_type,
       COALESCE((SELECT sum(clicks) FROM affiliate_clicks WHERE affiliate_id = a.id), 0)::text AS clicks,
       (SELECT count(*) FROM companies WHERE referred_by_affiliate_id = a.id)::text AS signups
     FROM affiliates a JOIN users u ON u.id = a.user_id ORDER BY a.created_at DESC`)).rows
  const commissions = (await query<{ id: string; affiliate_id: string; company: string; amount_cents: number; status: 'pending' | 'requested' | 'paid' | 'canceled' | 'reversed_after_payout'; available_at: string; created_at: string; canceled_reason: string | null; nickname: string }>(
    `SELECT k.id, k.affiliate_id, c.name AS company, k.amount_cents, k.status, k.available_at, k.created_at, k.canceled_reason, a.nickname
     FROM affiliate_commissions k JOIN companies c ON c.id = k.company_id JOIN affiliates a ON a.id = k.affiliate_id ORDER BY k.created_at DESC LIMIT 500`)).rows
  const payouts = (await query<{ id: string; amount_cents: number; status: string; requested_at: string; resolved_at: string | null; note: string | null; pix_key_encrypted: string; pix_key_type: PixKeyType; nickname: string; name: string; email: string }>(
    `SELECT p.id, p.amount_cents, p.status, p.requested_at, p.resolved_at, p.note, p.pix_key_encrypted, p.pix_key_type, a.nickname, u.name, u.email
     FROM affiliate_payouts p JOIN affiliates a ON a.id = p.affiliate_id JOIN users u ON u.id = a.user_id
     ORDER BY (p.status = 'requested') DESC, p.requested_at DESC LIMIT 100`)).rows
  const campaigns = (await query<{ id: string; title: string; prize: string | null; starts_on: string; ends_on: string }>('SELECT id, title, prize, starts_on::text, ends_on::text FROM affiliate_campaigns ORDER BY starts_on DESC LIMIT 20')).rows
  const items = affiliates.map((affiliate) => {
    const own = commissions.filter((row) => row.affiliate_id === affiliate.id)
    const counted = own.filter((row) => row.status !== 'canceled' && row.status !== 'reversed_after_payout')
    return { id: affiliate.id, nickname: affiliate.nickname, code: affiliate.code, status: affiliate.status, name: affiliate.name, email: affiliate.email, createdAt: affiliate.created_at, hasPix: Boolean(affiliate.pix_type), clicks: Number(affiliate.clicks), signups: Number(affiliate.signups), sales: counted.length, balance: balanceOf(own) }
  })
  const open = payouts.filter((row) => row.status === 'requested')
  return {
    totals: {
      affiliates: items.length, active: items.filter((item) => item.status === 'active').length,
      payoutsOpen: open.length, payoutsOpenCents: open.reduce((sum, row) => sum + row.amount_cents, 0),
      pendingCents: items.reduce((sum, item) => sum + item.balance.pendingCents, 0), availableCents: items.reduce((sum, item) => sum + item.balance.availableCents, 0),
      salesThisMonth: commissions.filter((row) => row.status !== 'canceled' && row.status !== 'reversed_after_payout' && new Date(row.created_at) >= monthStart).length,
    },
    affiliates: items,
    // A chave Pix aparece inteira só nos saques em aberto, que é quando a equipe precisa dela para pagar.
    payouts: payouts.map((row) => ({ ...payoutView(row), nickname: row.nickname, name: row.name, email: row.email, pixType: row.pix_key_type, pixKey: row.status === 'requested' ? decryptSecret(row.pix_key_encrypted) : maskPixKey(row.pix_key_type, decryptSecret(row.pix_key_encrypted)) })),
    commissions: commissions.map((row) => ({ id: row.id, nickname: row.nickname, company: row.company, amountCents: row.amount_cents, status: row.status, availableAt: row.available_at, createdAt: row.created_at, reason: row.canceled_reason })),
    campaigns: campaigns.map((row) => ({ id: row.id, title: row.title, prize: row.prize, startsOn: row.starts_on, endsOn: row.ends_on })),
  }
})

const resolvePayout = async (request: FastifyRequest, reply: FastifyReply, outcome: 'paid' | 'rejected') => {
  const scope = await adminScope(request, reply, ['master'])
  if (!scope) return
  const params = z.object({ id: z.string().uuid() }).safeParse(request.params)
  const body = z.object({ note: z.string().trim().max(300).optional() }).safeParse(request.body ?? {})
  if (!params.success || !body.success) return reply.code(400).send({ error: 'Confira os dados do saque.' })
  if (outcome === 'rejected' && !body.data.note) return reply.code(400).send({ error: 'Explique o motivo da recusa: o afiliado vai ler.' })
  const done = await transaction(async (client) => {
    const payout = await client.query<{ id: string; amount_cents: number; affiliate_id: string }>(`UPDATE affiliate_payouts SET status = $2, resolved_at = now(), resolved_by = $3, note = $4 WHERE id = $1 AND status = 'requested' RETURNING id, amount_cents, affiliate_id`, [params.data.id, outcome, scope.userId, body.data.note ?? null])
    if (!payout.rows[0]) return null
    // Pago: as comissões do saque viram pagas. Recusado: voltam a ficar disponíveis para um novo pedido.
    if (outcome === 'paid') await client.query(`UPDATE affiliate_commissions SET status = 'paid', updated_at = now() WHERE payout_id = $1 AND status = 'requested'`, [params.data.id])
    else await client.query(`UPDATE affiliate_commissions SET status = 'pending', payout_id = NULL, updated_at = now() WHERE payout_id = $1 AND status = 'requested'`, [params.data.id])
    return payout.rows[0]
  })
  if (!done) return reply.code(409).send({ error: 'Este saque já foi resolvido ou não existe.' })
  await query('INSERT INTO admin_audit_log (user_id, company_id, action, detail) VALUES ($1, NULL, $2, $3::jsonb)', [scope.userId, `affiliate.payout.${outcome}`, JSON.stringify({ payoutId: done.id, affiliateId: done.affiliate_id, amountCents: done.amount_cents, note: body.data.note ?? null })])
  return { id: done.id, status: outcome }
}
app.post('/api/admin/affiliates/payouts/:id/pay', { preHandler: authenticate, config: { rateLimit: { max: 60, timeWindow: '1 hour' }, logLevel: 'warn' } }, (request, reply) => resolvePayout(request, reply, 'paid'))
app.post('/api/admin/affiliates/payouts/:id/reject', { preHandler: authenticate, config: { rateLimit: { max: 60, timeWindow: '1 hour' }, logLevel: 'warn' } }, (request, reply) => resolvePayout(request, reply, 'rejected'))

app.post('/api/admin/affiliates/:id/:action', { preHandler: authenticate, config: { logLevel: 'warn' } }, async (request, reply) => {
  const scope = await adminScope(request, reply, ['master'])
  if (!scope) return
  const params = z.object({ id: z.string().uuid(), action: z.enum(['block', 'unblock']) }).safeParse(request.params)
  if (!params.success) return reply.code(400).send({ error: 'Ação inválida.' })
  const { rows } = await query<{ id: string }>(`UPDATE affiliates SET status = $2, updated_at = now() WHERE id = $1 RETURNING id`, [params.data.id, params.data.action === 'block' ? 'blocked' : 'active'])
  if (!rows[0]) return reply.code(404).send({ error: 'Afiliado não encontrado.' })
  await query('INSERT INTO admin_audit_log (user_id, company_id, action, detail) VALUES ($1, NULL, $2, $3::jsonb)', [scope.userId, `affiliate.${params.data.action}`, JSON.stringify({ affiliateId: rows[0].id })])
  return { id: rows[0].id, status: params.data.action === 'block' ? 'blocked' : 'active' }
})

app.post('/api/admin/affiliates/commissions/:id/cancel', { preHandler: authenticate, config: { logLevel: 'warn' } }, async (request, reply) => {
  const scope = await adminScope(request, reply, ['master'])
  if (!scope) return
  const params = z.object({ id: z.string().uuid() }).safeParse(request.params)
  const body = z.object({ reason: z.string().trim().min(3).max(300) }).safeParse(request.body)
  if (!params.success || !body.success) return reply.code(400).send({ error: 'Informe o motivo do cancelamento.' })
  const { rows } = await query<{ id: string; status: string }>(
    `UPDATE affiliate_commissions SET status = CASE WHEN status = 'pending' THEN 'canceled' ELSE 'reversed_after_payout' END, canceled_reason = $2, updated_at = now()
     WHERE id = $1 AND status IN ('pending', 'requested', 'paid') RETURNING id, status`, [params.data.id, body.data.reason],
  )
  if (!rows[0]) return reply.code(409).send({ error: 'Esta comissão não pode mais ser cancelada.' })
  await query('INSERT INTO admin_audit_log (user_id, company_id, action, detail) VALUES ($1, NULL, $2, $3::jsonb)', [scope.userId, 'affiliate.commission.cancel', JSON.stringify({ commissionId: rows[0].id, reason: body.data.reason })])
  return rows[0]
})

const campaignSchema = z.object({ title: z.string().trim().min(3).max(80), prize: z.string().trim().max(160).optional(), startsOn: z.string().date(), endsOn: z.string().date() })
  .refine((value) => value.endsOn >= value.startsOn, { message: 'O fim da campanha precisa ser depois do início.' })
app.post('/api/admin/affiliates/campaigns', { preHandler: authenticate }, async (request, reply) => {
  const scope = await adminScope(request, reply, ['master'])
  if (!scope) return
  const parsed = campaignSchema.safeParse(request.body)
  if (!parsed.success) return reply.code(400).send({ error: parsed.error.issues[0]?.message ?? 'Confira os dados da campanha.' })
  const { rows } = await query<{ id: string }>('INSERT INTO affiliate_campaigns (title, prize, starts_on, ends_on) VALUES ($1, $2, $3, $4) RETURNING id', [parsed.data.title, parsed.data.prize ?? null, parsed.data.startsOn, parsed.data.endsOn])
  await query('INSERT INTO admin_audit_log (user_id, company_id, action, detail) VALUES ($1, NULL, $2, $3::jsonb)', [scope.userId, 'affiliate.campaign.create', JSON.stringify(parsed.data)])
  return reply.code(201).send({ id: rows[0].id })
})
app.delete('/api/admin/affiliates/campaigns/:id', { preHandler: authenticate }, async (request, reply) => {
  const scope = await adminScope(request, reply, ['master'])
  if (!scope) return
  const params = z.object({ id: z.string().uuid() }).safeParse(request.params)
  if (!params.success) return reply.code(400).send({ error: 'Campanha inválida.' })
  const { rowCount } = await query('DELETE FROM affiliate_campaigns WHERE id = $1', [params.data.id])
  if (!rowCount) return reply.code(404).send({ error: 'Campanha não encontrada.' })
  await query('INSERT INTO admin_audit_log (user_id, company_id, action, detail) VALUES ($1, NULL, $2, $3::jsonb)', [scope.userId, 'affiliate.campaign.delete', JSON.stringify({ campaignId: params.data.id })])
  return reply.code(204).send()
})

app.get('/api/admin/audit', { preHandler: authenticate }, async (request, reply) => {
  if (!await adminScope(request, reply, ['master'])) return
  const { rows } = await query(
    `SELECT a.id, a.action, a.detail, a.created_at, u.name AS user_name, c.name AS company_name
     FROM admin_audit_log a JOIN users u ON u.id = a.user_id LEFT JOIN companies c ON c.id = a.company_id ORDER BY a.created_at DESC LIMIT 100`,
  )
  return rows
})

app.get('/api/dashboard', { preHandler: authenticate }, async (request, reply) => {
  const scope = await companyScope(request, reply)
  if (!scope) return
  const { rows } = await query<{ confirmed_revenue: string; confirmed_sales: string; open_leads: string; average_ticket: string; leads_this_month: string }>(
    `SELECT
       COALESCE((SELECT sum(amount) FROM sales WHERE company_id = $1 AND status = 'confirmed'), 0)::text AS confirmed_revenue,
       (SELECT count(*) FROM sales WHERE company_id = $1 AND status = 'confirmed')::text AS confirmed_sales,
       (SELECT count(*) FROM opportunities o JOIN pipeline_stages ps ON ps.id = o.stage_id WHERE o.company_id = $1 AND ps.kind = 'open')::text AS open_leads,
       COALESCE((SELECT avg(amount) FROM sales WHERE company_id = $1 AND status = 'confirmed'), 0)::text AS average_ticket,
       (SELECT count(*) FROM contacts WHERE company_id = $1 AND first_seen_at >= date_trunc('month', now()))::text AS leads_this_month`, [scope.companyId],
  )
  return rows[0]
})

app.get('/api/crm', { preHandler: authenticate }, async (request, reply) => {
  const scope = await companyScope(request, reply)
  if (!scope) return
  const { rows } = await query(
    `SELECT ps.id, ps.name, ps.position, ps.color, ps.kind,
       COALESCE(json_agg(json_build_object('id', o.id, 'title', o.title, 'contactName', c.name, 'phone', c.phone_e164, 'temperature', o.temperature, 'value', o.estimated_value, 'source', o.source, 'createdAt', o.created_at, 'lastActivityAt', o.last_activity_at,
         'requests', (SELECT COALESCE(json_agg(json_build_object('id', r.id, 'kind', r.kind, 'text', r.customer_text, 'when', r.requested_when, 'at', r.updated_at) ORDER BY r.updated_at DESC), '[]'::json) FROM lead_requests r WHERE r.opportunity_id = o.id AND r.status = 'pending')) ORDER BY o.last_activity_at DESC) FILTER (WHERE o.id IS NOT NULL), '[]') AS opportunities
     FROM pipelines p JOIN pipeline_stages ps ON ps.pipeline_id = p.id
     LEFT JOIN opportunities o ON o.stage_id = ps.id AND o.company_id = $1
     LEFT JOIN contacts c ON c.id = o.contact_id
     WHERE p.company_id = $1 AND p.is_default = true
     GROUP BY ps.id ORDER BY ps.position`, [scope.companyId],
  )
  return rows
})

const leadSchema = z.object({
  name: z.string().min(2).max(120),
  phone: z.string().min(6).max(30),
  source: z.string().trim().min(2).max(80).default('Manual'),
  title: z.string().min(2).max(160).optional(),
  estimatedValue: z.coerce.number().min(0).max(99_999_999).optional(),
  temperature: z.enum(['new', 'warm', 'hot']).default('new'),
  stageId: z.string().uuid().optional(),
})

const normalizePhone = (value: string) => value.replace(/\D/g, '')

const getDefaultPipeline = async (companyId: string) => {
  const { rows } = await query<{ id: string }>('SELECT id FROM pipelines WHERE company_id = $1 AND is_default = true LIMIT 1', [companyId])
  if (!rows[0]) throw new Error('PIPELINE_NOT_FOUND')
  return rows[0].id
}

const getStage = async (companyId: string, stageId?: string) => {
  if (stageId) {
    const { rows } = await query<{ id: string; pipeline_id: string }>(
      `SELECT ps.id, ps.pipeline_id FROM pipeline_stages ps JOIN pipelines p ON p.id = ps.pipeline_id
       WHERE ps.id = $1 AND p.company_id = $2 LIMIT 1`, [stageId, companyId],
    )
    if (rows[0]) return rows[0]
  }
  const { rows } = await query<{ id: string; pipeline_id: string }>(
    `SELECT ps.id, ps.pipeline_id FROM pipeline_stages ps JOIN pipelines p ON p.id = ps.pipeline_id
     WHERE p.company_id = $1 AND p.is_default = true ORDER BY ps.position ASC LIMIT 1`, [companyId],
  )
  if (!rows[0]) throw new Error('STAGE_NOT_FOUND')
  return rows[0]
}

app.get('/api/leads', { preHandler: authenticate }, async (request, reply) => {
  const scope = await companyScope(request, reply)
  if (!scope) return
  const { rows } = await query(
    `SELECT c.id, c.name, c.phone_e164 AS phone, c.first_source AS source, c.last_seen_at,
       o.id AS opportunity_id, o.title, o.temperature, o.estimated_value, ps.id AS stage_id, ps.name AS stage_name
     FROM contacts c
     LEFT JOIN LATERAL (
       SELECT * FROM opportunities WHERE company_id = c.company_id AND contact_id = c.id ORDER BY updated_at DESC LIMIT 1
     ) o ON true
     LEFT JOIN pipeline_stages ps ON ps.id = o.stage_id
     WHERE c.company_id = $1 ORDER BY c.last_seen_at DESC`, [scope.companyId],
  )
  return rows
})

app.get('/api/lead-sources', { preHandler: authenticate }, async (request, reply) => {
  const scope = await companyScope(request, reply)
  if (!scope) return
  const { rows } = await query<{ source: string }>(
    `SELECT DISTINCT source FROM (
       SELECT source FROM traffic_metrics WHERE company_id = $1
       UNION SELECT source FROM opportunities WHERE company_id = $1
     ) sources WHERE source IS NOT NULL AND btrim(source) <> '' ORDER BY source`, [scope.companyId],
  )
  return rows.map((row) => row.source)
})

app.post('/api/leads', { preHandler: authenticate }, async (request, reply) => {
  const scope = await companyScope(request, reply)
  if (!scope) return
  if (!['owner', 'manager', 'agent', 'otimiza_admin'].includes(scope.role)) return reply.code(403).send({ error: 'Você não pode criar leads.' })
  const parsed = leadSchema.safeParse(request.body)
  if (!parsed.success) return reply.code(400).send({ error: 'Confira os dados do lead.', details: parsed.error.flatten().fieldErrors })
  const input = parsed.data
  const phone = normalizePhone(input.phone)
  if (phone.length < 8) return reply.code(400).send({ error: 'Informe um telefone válido.' })
  const result = await transaction(async (client) => {
    const stage = await getStage(scope.companyId, input.stageId)
    const contact = await client.query<{ id: string }>(
      `INSERT INTO contacts (company_id, phone_e164, name, first_source, last_source)
       VALUES ($1, $2, $3, $4, $4)
       ON CONFLICT (company_id, phone_e164) DO UPDATE SET name = EXCLUDED.name, last_source = EXCLUDED.last_source, last_seen_at = now(), updated_at = now()
       RETURNING id`, [scope.companyId, phone, input.name, input.source],
    )
    const opportunity = await client.query<{ id: string }>(
      `INSERT INTO opportunities (company_id, pipeline_id, stage_id, contact_id, title, temperature, estimated_value, source, assigned_user_id, last_activity_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, now()) RETURNING id`,
      [scope.companyId, stage.pipeline_id, stage.id, contact.rows[0].id, input.title ?? input.name, input.temperature, input.estimatedValue ?? null, input.source, scope.userId],
    )
    await client.query(
      `INSERT INTO audit_logs (company_id, actor_user_id, action, entity_type, entity_id, metadata)
       VALUES ($1, $2, 'created', 'opportunity', $3, $4::jsonb)`, [scope.companyId, scope.userId, opportunity.rows[0].id, JSON.stringify({ source: input.source })],
    )
    return { contactId: contact.rows[0].id, opportunityId: opportunity.rows[0].id, stageId: stage.id }
  })
  return reply.code(201).send(result)
})

const opportunityUpdateSchema = z.object({
  stageId: z.string().uuid().optional(),
  estimatedValue: z.coerce.number().min(0).max(99_999_999).nullable().optional(),
  temperature: z.enum(['new', 'warm', 'hot']).optional(),
  title: z.string().min(2).max(160).optional(),
  source: z.string().trim().min(2).max(120).optional(),
})

app.patch('/api/opportunities/:opportunityId', { preHandler: authenticate }, async (request, reply) => {
  const scope = await companyScope(request, reply)
  if (!scope) return
  if (!['owner', 'manager', 'agent', 'otimiza_admin'].includes(scope.role)) return reply.code(403).send({ error: 'Você não pode alterar oportunidades.' })
  const params = z.object({ opportunityId: z.string().uuid() }).safeParse(request.params)
  const parsed = opportunityUpdateSchema.safeParse(request.body)
  if (!params.success || !parsed.success) return reply.code(400).send({ error: 'Dados da oportunidade inválidos.' })
  const current = await query<{ id: string; pipeline_id: string }>('SELECT id, pipeline_id FROM opportunities WHERE id = $1 AND company_id = $2', [params.data.opportunityId, scope.companyId])
  if (!current.rows[0]) return reply.code(404).send({ error: 'Oportunidade não encontrada.' })
  const nextStage = parsed.data.stageId ? await getStage(scope.companyId, parsed.data.stageId) : null
  if (nextStage && nextStage.pipeline_id !== current.rows[0].pipeline_id) return reply.code(400).send({ error: 'A etapa selecionada pertence a outro funil.' })
  const { rows } = await query<{ id: string; stage_id: string; estimated_value: string | null; temperature: string; title: string; source: string; contact_id: string }>(
    `UPDATE opportunities SET stage_locked_until = now() + interval '12 hours', stage_id = COALESCE($3, stage_id), estimated_value = COALESCE($4, estimated_value),
       temperature = COALESCE($5, temperature), title = COALESCE($6, title), source = COALESCE($7, source), last_activity_at = now(), updated_at = now()
     WHERE id = $1 AND company_id = $2 RETURNING id, stage_id, estimated_value, temperature, title, source, contact_id`,
    [params.data.opportunityId, scope.companyId, nextStage?.id ?? null, parsed.data.estimatedValue ?? null, parsed.data.temperature ?? null, parsed.data.title ?? null, parsed.data.source ?? null],
  )
  if (parsed.data.source) await query('UPDATE contacts SET last_source = $3, updated_at = now() WHERE id = $1 AND company_id = $2', [rows[0].contact_id, scope.companyId, parsed.data.source])
  await query(
    `INSERT INTO audit_logs (company_id, actor_user_id, action, entity_type, entity_id, metadata)
     VALUES ($1, $2, 'updated', 'opportunity', $3, $4::jsonb)`, [scope.companyId, scope.userId, params.data.opportunityId, JSON.stringify(parsed.data)],
  )
  return rows[0]
})

app.post('/api/lead-requests/:requestId/resolve', { preHandler: authenticate }, async (request, reply) => {
  const scope = await companyScope(request, reply)
  if (!scope) return
  if (!['owner', 'manager', 'agent', 'otimiza_admin'].includes(scope.role)) return reply.code(403).send({ error: 'Você não pode tratar pedidos de clientes.' })
  const params = z.object({ requestId: z.string().uuid() }).safeParse(request.params)
  if (!params.success) return reply.code(400).send({ error: 'Pedido inválido.' })
  const { rows } = await query<{ id: string; conversation_id: string }>(
    `UPDATE lead_requests SET status = 'done', resolved_at = now(), resolved_by = $3, updated_at = now()
     WHERE id = $1 AND company_id = $2 AND status = 'pending' RETURNING id, conversation_id`, [params.data.requestId, scope.companyId, scope.userId],
  )
  if (!rows[0]) return reply.code(404).send({ error: 'Pedido não encontrado ou já tratado.' })
  publishChat(scope.companyId, rows[0].conversation_id)
  return { id: rows[0].id, status: 'done' }
})

const saleSchema = z.object({
  opportunityId: z.string().uuid().optional(),
  contactId: z.string().uuid().optional(),
  amount: z.coerce.number().positive().max(99_999_999),
  status: z.enum(['negotiation', 'detected', 'confirmed', 'lost']).default('confirmed'),
})

app.get('/api/sales', { preHandler: authenticate }, async (request, reply) => {
  const scope = await companyScope(request, reply)
  if (!scope) return
  const { rows } = await query(
    `SELECT s.id, s.status, s.amount, s.confirmed_at, s.created_at, s.opportunity_id, c.name AS contact_name, o.title AS opportunity_title
     FROM sales s LEFT JOIN contacts c ON c.id = s.contact_id LEFT JOIN opportunities o ON o.id = s.opportunity_id
     WHERE s.company_id = $1 ORDER BY COALESCE(s.confirmed_at, s.created_at) DESC`, [scope.companyId],
  )
  return rows
})

app.get('/api/conversations', { preHandler: authenticate }, async (request, reply) => {
  const scope = await companyScope(request, reply)
  if (!scope) return
  const { rows } = await query(
    `SELECT cv.id, cv.status, cv.last_message_at, c.name AS contact_name, c.phone_e164 AS phone,
       (cv.bot_paused_until IS NOT NULL AND cv.bot_paused_until > now()) AS bot_paused,
       (SELECT count(*)::int FROM messages um WHERE um.conversation_id = cv.id AND um.direction = 'inbound' AND (cv.agent_read_at IS NULL OR um.sent_at > cv.agent_read_at)) AS unread_count,
       wc.name AS channel_name, latest.body AS last_message, latest.direction AS last_direction, latest.sent_at, latest.message_type AS last_type, latest.sent_by AS last_sent_by
     FROM conversations cv
     JOIN contacts c ON c.id = cv.contact_id
     JOIN whatsapp_channels wc ON wc.id = cv.channel_id
     LEFT JOIN LATERAL (
       SELECT body, direction, sent_at, message_type, sent_by FROM messages WHERE conversation_id = cv.id ORDER BY sent_at DESC LIMIT 1
     ) latest ON true
     WHERE cv.company_id = $1 ORDER BY cv.last_message_at DESC NULLS LAST, cv.created_at DESC`, [scope.companyId],
  )
  return rows
})

const conversationParams = z.object({ conversationId: z.string().uuid() })

app.get('/api/conversations/:conversationId/messages', { preHandler: authenticate }, async (request, reply) => {
  const scope = await companyScope(request, reply)
  if (!scope) return
  const params = conversationParams.safeParse(request.params)
  if (!params.success) return reply.code(400).send({ error: 'Conversa inválida.' })
  const conversation = await query<{ id: string; bot_paused: boolean }>(`SELECT id, (bot_paused_until IS NOT NULL AND bot_paused_until > now()) AS bot_paused FROM conversations WHERE id = $1 AND company_id = $2`, [params.data.conversationId, scope.companyId])
  if (!conversation.rows[0]) return reply.code(404).send({ error: 'Conversa não encontrada.' })
  const { rows } = await query(
    `SELECT id, direction, message_type, body, sent_at, sent_by, delivery_status, quoted_text, quoted_from, media_mime, media_name, transcript, (media_path IS NOT NULL) AS has_media FROM (
       SELECT * FROM messages WHERE company_id = $1 AND conversation_id = $2 ORDER BY sent_at DESC LIMIT 300
     ) recent ORDER BY sent_at ASC`, [scope.companyId, params.data.conversationId],
  )
  return { botPaused: conversation.rows[0].bot_paused, messages: rows }
})

const loadChatTarget = async (conversationId: string, companyId: string) => {
  const { rows } = await query<EvolutionConnection & { phone: string; conversation_id: string }>(
    `SELECT cv.id AS conversation_id, c.phone_e164 AS phone, wc.id, cv.company_id, wc.channel_id, wc.provider, wc.external_account_id, wc.access_token_encrypted
     FROM conversations cv
     JOIN contacts c ON c.id = cv.contact_id
     JOIN whatsapp_connections wc ON wc.channel_id = cv.channel_id
     WHERE cv.id = $1 AND cv.company_id = $2`, [conversationId, companyId],
  )
  return rows[0] ?? null
}

const storeAgentMessage = async (target: { company_id: string; conversation_id: string }, input: { externalId: string | null; type: string; body: string | null; mediaPath?: string; mediaMime?: string; mediaName?: string | null; quote?: QuoteInfo | null }) => {
  const externalId = input.externalId ?? `agent:${randomUUID()}`
  markApiMessage(externalId)
  const { rows } = await query(
    `INSERT INTO messages (company_id, conversation_id, external_id, direction, message_type, body, sent_at, raw_payload, sent_by, media_path, media_mime, media_name, delivery_status, quoted_external_id, quoted_text, quoted_from)
     VALUES ($1, $2, $3, 'outbound', $4, $5, now(), '{"source":"agent"}'::jsonb, 'agent', $6, $7, $8, 'sent', $9, $10, $11)
     ON CONFLICT (conversation_id, external_id) DO UPDATE SET sent_by = 'agent', message_type = EXCLUDED.message_type, body = COALESCE(EXCLUDED.body, messages.body), media_path = EXCLUDED.media_path, media_mime = EXCLUDED.media_mime, media_name = EXCLUDED.media_name,
       quoted_external_id = EXCLUDED.quoted_external_id, quoted_text = EXCLUDED.quoted_text, quoted_from = EXCLUDED.quoted_from
     RETURNING id, direction, message_type, body, sent_at, sent_by, delivery_status, quoted_text, quoted_from, media_mime, media_name, transcript, (media_path IS NOT NULL) AS has_media`,
    [target.company_id, target.conversation_id, externalId, input.type, input.body, input.mediaPath ?? null, input.mediaMime ?? null, input.mediaName ?? null, input.quote?.externalId ?? null, input.quote?.text.slice(0, 500) ?? null, input.quote?.from ?? null],
  )
  await query(`UPDATE conversations SET last_message_at = now(), bot_paused_until = ${BOT_PAUSE_AFTER_HUMAN}, updated_at = now() WHERE id = $1`, [target.conversation_id])
  scheduleAnalysis(target.conversation_id, (error) => app.log.error({ err: error }, 'Falha na análise por IA'))
  publishChat(target.company_id, target.conversation_id)
  return rows[0]
}

type QuoteInfo = { externalId: string; text: string; from: 'customer' | 'us'; evolution: { key: { remoteJid: string; fromMe: boolean; id: string }; message: { conversation: string } } }

const loadQuote = async (conversationId: string, replyToMessageId: string | undefined, phone: string): Promise<QuoteInfo | null> => {
  if (!replyToMessageId) return null
  const { rows } = await query<{ external_id: string | null; direction: string; body: string | null; message_type: string }>('SELECT external_id, direction, body, message_type FROM messages WHERE id = $1 AND conversation_id = $2', [replyToMessageId, conversationId])
  const original = rows[0]
  if (!original?.external_id || /^(agent|chatbot):/.test(original.external_id)) return null
  const text = original.body?.trim() || (original.message_type.includes('image') ? '📷 Foto' : original.message_type.includes('audio') ? '🎤 Áudio' : original.message_type.includes('video') ? '🎬 Vídeo' : original.message_type.includes('document') ? '📎 Documento' : 'Mensagem')
  const fromMe = original.direction === 'outbound'
  return { externalId: original.external_id, text, from: fromMe ? 'us' : 'customer', evolution: { key: { remoteJid: `${phone}@s.whatsapp.net`, fromMe, id: original.external_id }, message: { conversation: text } } }
}

const chatSendError = (reply: FastifyReply, error: unknown) => {
  if (error instanceof EvolutionError) return reply.code(502).send({ error: 'Não foi possível enviar pelo WhatsApp agora. Confira a conexão do número.' })
  throw error
}

app.post('/api/conversations/:conversationId/messages', { preHandler: authenticate, config: { rateLimit: { max: 60, timeWindow: '1 minute' } } }, async (request, reply) => {
  const scope = await companyScope(request, reply)
  if (!scope) return
  const params = conversationParams.safeParse(request.params)
  const body = z.object({ text: z.string().trim().min(1).max(4000), replyToMessageId: z.string().uuid().optional() }).safeParse(request.body)
  if (!params.success || !body.success) return reply.code(400).send({ error: 'Escreva uma mensagem para enviar.' })
  const target = await loadChatTarget(params.data.conversationId, scope.companyId)
  if (!target) return reply.code(404).send({ error: 'Conversa não encontrada.' })
  if (target.provider !== 'evolution' || !target.external_account_id || !target.access_token_encrypted) return reply.code(409).send({ error: 'O envio pelo CRM está disponível para números conectados pela Evolution.' })
  try {
    const quote = await loadQuote(params.data.conversationId, body.data.replyToMessageId, target.phone)
    const result = await evolutionSendText(target.external_account_id, decryptSecret(target.access_token_encrypted), target.phone, body.data.text, quote?.evolution)
    return reply.code(201).send(await storeAgentMessage(target, { externalId: evolutionMessageId(result), type: 'text', body: body.data.text, quote }))
  } catch (error) { return chatSendError(reply, error) }
})

const mediaSchema = z.object({
  kind: z.enum(['image', 'audio', 'document']),
  mimeType: z.string().min(3).max(120),
  fileName: z.string().max(200).optional(),
  data: z.string().min(10),
  caption: z.string().trim().max(1000).optional(),
  replyToMessageId: z.string().uuid().optional(),
})
app.post('/api/conversations/:conversationId/media', { preHandler: authenticate, bodyLimit: 24 * 1024 * 1024, config: { rateLimit: { max: 30, timeWindow: '1 minute' } } }, async (request, reply) => {
  const scope = await companyScope(request, reply)
  if (!scope) return
  const params = conversationParams.safeParse(request.params)
  const body = mediaSchema.safeParse(request.body)
  if (!params.success || !body.success) return reply.code(400).send({ error: 'Arquivo inválido.' })
  const input = body.data
  const base64 = input.data.replace(/^data:[^;]+;base64,/, '')
  if (Buffer.byteLength(base64, 'base64') > maxMediaBytes) return reply.code(413).send({ error: 'O arquivo passa de 16 MB.' })
  if (input.kind === 'image' && !input.mimeType.startsWith('image/')) return reply.code(400).send({ error: 'O arquivo não é uma imagem.' })
  if (input.kind === 'audio' && !input.mimeType.startsWith('audio/')) return reply.code(400).send({ error: 'O arquivo não é um áudio.' })
  const target = await loadChatTarget(params.data.conversationId, scope.companyId)
  if (!target) return reply.code(404).send({ error: 'Conversa não encontrada.' })
  if (target.provider !== 'evolution' || !target.external_account_id || !target.access_token_encrypted) return reply.code(409).send({ error: 'O envio pelo CRM está disponível para números conectados pela Evolution.' })
  const token = decryptSecret(target.access_token_encrypted)
  const fileName = (input.fileName ?? (input.kind === 'image' ? 'foto' : input.kind === 'audio' ? 'audio' : 'arquivo')).replace(/[\\/\r\n]/g, '_')
  try {
    const quote = await loadQuote(params.data.conversationId, input.replyToMessageId, target.phone)
    const result = input.kind === 'audio'
      ? await evolutionSendAudio(target.external_account_id, token, target.phone, base64, quote?.evolution)
      : await evolutionSendMedia(target.external_account_id, token, target.phone, { mediatype: input.kind, mimetype: input.mimeType, base64, fileName, caption: input.caption, quoted: quote?.evolution })
    const mediaPath = await saveMediaFile(scope.companyId, base64, input.mimeType, fileName)
    return reply.code(201).send(await storeAgentMessage(target, { externalId: evolutionMessageId(result), type: input.kind, body: input.caption || null, mediaPath, mediaMime: input.mimeType, mediaName: fileName, quote }))
  } catch (error) { return chatSendError(reply, error) }
})

app.put('/api/conversations/:conversationId/bot', { preHandler: authenticate }, async (request, reply) => {
  const scope = await chatbotScope(request, reply)
  if (!scope) return
  const params = conversationParams.safeParse(request.params)
  const body = z.object({ paused: z.boolean() }).safeParse(request.body)
  if (!params.success || !body.success) return reply.code(400).send({ error: 'Pedido inválido.' })
  const { rows } = await query<{ bot_paused: boolean }>(
    `UPDATE conversations SET bot_paused_until = ${body.data.paused ? `now() + interval '100 years'` : 'NULL'}, updated_at = now()
     WHERE id = $1 AND company_id = $2 RETURNING (bot_paused_until IS NOT NULL AND bot_paused_until > now()) AS bot_paused`, [params.data.conversationId, scope.companyId],
  )
  if (!rows[0]) return reply.code(404).send({ error: 'Conversa não encontrada.' })
  publishChat(scope.companyId, params.data.conversationId)
  return { botPaused: rows[0].bot_paused }
})

app.post('/api/conversations/:conversationId/read', { preHandler: authenticate }, async (request, reply) => {
  const scope = await companyScope(request, reply)
  if (!scope) return
  const params = conversationParams.safeParse(request.params)
  if (!params.success) return reply.code(400).send({ error: 'Conversa inválida.' })
  const result = await query('UPDATE conversations SET agent_read_at = now() WHERE id = $1 AND company_id = $2', [params.data.conversationId, scope.companyId])
  if (!result.rowCount) return reply.code(404).send({ error: 'Conversa não encontrada.' })
  return reply.code(204).send()
})

// Canal de tempo real (Server-Sent Events): a tela fica conectada e é avisada quando uma conversa muda.
app.get('/api/events', { preHandler: authenticate }, async (request, reply) => {
  const scope = await companyScope(request, reply)
  if (!scope) return
  const origin = request.headers.origin
  reply.hijack()
  reply.raw.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
    ...(origin && config.allowedOrigins.includes(origin) ? { 'Access-Control-Allow-Origin': origin, 'Access-Control-Allow-Credentials': 'true', Vary: 'Origin' } : {}),
  })
  reply.raw.write('retry: 3000\n: conectado\n\n')
  const unsubscribe = subscribeCompany(scope.companyId, (payload) => reply.raw.write(`data: ${payload}\n\n`))
  const keepAlive = setInterval(() => reply.raw.write(': ping\n\n'), 25_000)
  request.raw.on('close', () => { clearInterval(keepAlive); unsubscribe() })
})

app.get('/api/messages/:messageId/media', { preHandler: authenticate }, async (request, reply) => {
  const scope = await companyScope(request, reply)
  if (!scope) return
  const params = z.object({ messageId: z.string().uuid() }).safeParse(request.params)
  if (!params.success) return reply.code(400).send({ error: 'Mensagem inválida.' })
  const { rows } = await query<{ media_path: string | null; media_mime: string | null; media_name: string | null }>('SELECT media_path, media_mime, media_name FROM messages WHERE id = $1 AND company_id = $2', [params.data.messageId, scope.companyId])
  const media = rows[0]
  if (!media?.media_path) return reply.code(404).send({ error: 'Mídia não encontrada.' })
  const fullPath = resolve(uploadsDir, media.media_path)
  if (!fullPath.startsWith(uploadsDir + sep)) return reply.code(400).send({ error: 'Arquivo inválido.' })
  const info = await stat(fullPath).catch(() => null)
  if (!info) return reply.code(404).send({ error: 'Arquivo não encontrado.' })
  const inline = /^(image|audio|video)\//.test(media.media_mime ?? '') || media.media_mime === 'application/pdf'
  return reply
    .header('Content-Type', media.media_mime ?? 'application/octet-stream')
    .header('Content-Length', info.size)
    .header('Content-Disposition', `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(media.media_name ?? 'arquivo')}`)
    .header('Cache-Control', 'private, max-age=3600')
    .send(createReadStream(fullPath))
})

app.get('/api/opportunities/:opportunityId/ai', { preHandler: authenticate }, async (request, reply) => {
  const scope = await companyScope(request, reply)
  if (!scope) return
  const params = z.object({ opportunityId: z.string().uuid() }).safeParse(request.params)
  if (!params.success) return reply.code(400).send({ error: 'Oportunidade inválida.' })
  const opportunity = await query<{ ai_summary: string | null; ai_summary_at: string | null }>('SELECT ai_summary, ai_summary_at FROM opportunities WHERE id = $1 AND company_id = $2', [params.data.opportunityId, scope.companyId])
  if (!opportunity.rows[0]) return reply.code(404).send({ error: 'Lead não encontrado.' })
  const events = await query('SELECT id, reason, confidence, applied, created_at FROM opportunity_ai_events WHERE opportunity_id = $1 AND company_id = $2 ORDER BY created_at DESC LIMIT 10', [params.data.opportunityId, scope.companyId])
  return { summary: opportunity.rows[0].ai_summary, summaryAt: opportunity.rows[0].ai_summary_at, events: events.rows }
})

app.post('/api/sales', { preHandler: authenticate }, async (request, reply) => {
  const scope = await companyScope(request, reply)
  if (!scope) return
  if (!['owner', 'manager', 'otimiza_admin'].includes(scope.role)) return reply.code(403).send({ error: 'Você não pode registrar vendas.' })
  const parsed = saleSchema.safeParse(request.body)
  if (!parsed.success) return reply.code(400).send({ error: 'Dados da venda inválidos.', details: parsed.error.flatten().fieldErrors })
  const input = parsed.data
  let contactId = input.contactId ?? null
  if (input.opportunityId) {
    const { rows } = await query<{ contact_id: string }>('SELECT contact_id FROM opportunities WHERE id = $1 AND company_id = $2', [input.opportunityId, scope.companyId])
    if (!rows[0]) return reply.code(404).send({ error: 'Oportunidade não encontrada.' })
    contactId = contactId ?? rows[0].contact_id
  }
  const { rows } = await query(
    `INSERT INTO sales (company_id, opportunity_id, contact_id, status, amount, evidence, confirmed_at)
     VALUES ($1, $2, $3, $4, $5, '{"source":"manual"}'::jsonb, CASE WHEN $4 = 'confirmed' THEN now() ELSE NULL END)
     RETURNING id, status, amount, confirmed_at`, [scope.companyId, input.opportunityId ?? null, contactId, input.status, input.amount],
  )
  return reply.code(201).send(rows[0])
})

app.post('/api/sales/:saleId/confirm', { preHandler: authenticate }, async (request, reply) => {
  const scope = await companyScope(request, reply)
  if (!scope) return
  if (!['owner', 'manager', 'otimiza_admin'].includes(scope.role)) return reply.code(403).send({ error: 'Você não pode confirmar vendas.' })
  const params = z.object({ saleId: z.string().uuid() }).safeParse(request.params)
  if (!params.success) return reply.code(400).send({ error: 'Venda inválida.' })
  const sale = await query<{ id: string; opportunity_id: string | null; amount: string }>(
    `UPDATE sales SET status = 'confirmed', confirmed_at = COALESCE(confirmed_at, now()), updated_at = now()
     WHERE id = $1 AND company_id = $2 AND status IN ('detected', 'negotiation')
     RETURNING id, opportunity_id, amount`,
    [params.data.saleId, scope.companyId],
  )
  if (!sale.rows[0]) return reply.code(404).send({ error: 'Venda em revisão não encontrada.' })
  if (sale.rows[0].opportunity_id) {
    await query(
      `UPDATE opportunities SET stage_id = (
         SELECT ps.id FROM pipeline_stages ps JOIN pipelines p ON p.id = ps.pipeline_id
         WHERE p.company_id = $2 AND p.is_default = true AND ps.kind = 'won' ORDER BY ps.position LIMIT 1
       ), estimated_value = $3, last_activity_at = now(), updated_at = now()
       WHERE id = $1 AND company_id = $2`,
      [sale.rows[0].opportunity_id, scope.companyId, sale.rows[0].amount],
    )
  }
  return sale.rows[0]
})

const trafficMetricSchema = z.object({
  source: z.string().trim().min(2).max(80),
  platform: z.string().trim().min(2).max(60).default('Meta Ads'),
  periodStart: z.string().date(),
  periodEnd: z.string().date(),
  spend: z.coerce.number().min(0).max(99_999_999),
  reportedLeads: z.coerce.number().int().min(0).max(99_999_999).default(0),
  impressions: z.coerce.number().int().min(0).max(9_999_999_999).default(0),
  clicks: z.coerce.number().int().min(0).max(9_999_999_999).default(0),
}).refine((input) => input.periodEnd >= input.periodStart, { message: 'O fim do período deve ser posterior ao início.', path: ['periodEnd'] })

app.get('/api/traffic', { preHandler: authenticate }, async (request, reply) => {
  const scope = await companyScope(request, reply)
  if (!scope) return
  const { rows } = await query(
    `SELECT tm.id, tm.source, tm.platform, tm.period_start::text AS period_start, tm.period_end::text AS period_end, tm.spend, tm.reported_leads, tm.impressions, tm.clicks,
       COALESCE((SELECT count(*) FROM opportunities o WHERE o.company_id = tm.company_id AND lower(COALESCE(o.source, '')) = lower(tm.source)
          AND o.created_at >= tm.period_start AND o.created_at < tm.period_end + 1), 0)::text AS crm_leads,
       COALESCE((SELECT count(*) FROM sales s JOIN opportunities o ON o.id = s.opportunity_id WHERE s.company_id = tm.company_id
          AND s.status = 'confirmed' AND lower(COALESCE(o.source, '')) = lower(tm.source)
          AND s.confirmed_at >= tm.period_start AND s.confirmed_at < tm.period_end + 1), 0)::text AS confirmed_sales,
       COALESCE((SELECT sum(s.amount) FROM sales s JOIN opportunities o ON o.id = s.opportunity_id WHERE s.company_id = tm.company_id
          AND s.status = 'confirmed' AND lower(COALESCE(o.source, '')) = lower(tm.source)
          AND s.confirmed_at >= tm.period_start AND s.confirmed_at < tm.period_end + 1), 0)::text AS confirmed_revenue
     FROM traffic_metrics tm WHERE tm.company_id = $1 ORDER BY tm.period_end DESC, tm.created_at DESC`,
    [scope.companyId],
  )
  return rows
})

app.post('/api/traffic', { preHandler: authenticate }, async (request, reply) => {
  const scope = await companyScope(request, reply)
  if (!scope) return
  if (!['owner', 'manager', 'otimiza_admin'].includes(scope.role)) return reply.code(403).send({ error: 'Você não pode registrar métricas de tráfego.' })
  const parsed = trafficMetricSchema.safeParse(request.body)
  if (!parsed.success) return reply.code(400).send({ error: 'Confira os dados da campanha.', details: parsed.error.flatten().fieldErrors })
  const existing = await query(
    `SELECT id FROM traffic_metrics WHERE company_id = $1 AND lower(source) = lower($2)
      AND period_start <= $4::date AND period_end >= $3::date LIMIT 1`,
    [scope.companyId, parsed.data.source, parsed.data.periodStart, parsed.data.periodEnd],
  )
  if (existing.rowCount) return reply.code(409).send({ error: 'Essa origem já possui uma campanha no período informado. Use outro nome para separar campanhas e evitar contagem duplicada.' })
  try {
    const { rows } = await query(
      `INSERT INTO traffic_metrics (company_id, source, platform, period_start, period_end, spend, reported_leads, impressions, clicks, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
       RETURNING id, source, platform, period_start, period_end, spend, reported_leads, impressions, clicks`,
      [scope.companyId, parsed.data.source, parsed.data.platform, parsed.data.periodStart, parsed.data.periodEnd, parsed.data.spend, parsed.data.reportedLeads, parsed.data.impressions, parsed.data.clicks, scope.userId],
    )
    return reply.code(201).send(rows[0])
  } catch (error) {
    if (typeof error === 'object' && error && 'code' in error && error.code === '23505') return reply.code(409).send({ error: 'Já existe uma métrica para esta origem, plataforma e período.' })
    throw error
  }
})

const reportPeriodSchema = z.object({ start: z.string().date().optional(), end: z.string().date().optional() })

app.get('/api/reports', { preHandler: authenticate }, async (request, reply) => {
  const scope = await companyScope(request, reply)
  if (!scope) return
  const parsed = reportPeriodSchema.safeParse(request.query)
  if (!parsed.success) return reply.code(400).send({ error: 'Período inválido.' })
  const end = parsed.data.end ?? new Date().toISOString().slice(0, 10)
  const start = parsed.data.start ?? `${end.slice(0, 8)}01`
  if (end < start) return reply.code(400).send({ error: 'O fim do período deve ser posterior ao início.' })
  const [totals, sources, timeline, pipeline] = await Promise.all([
    query<{ revenue: string; sales: string; leads: string; ticket: string }>(
      `SELECT COALESCE((SELECT sum(amount) FROM sales WHERE company_id = $1 AND status = 'confirmed' AND confirmed_at >= $2::date AND confirmed_at < $3::date + 1), 0)::text AS revenue,
       (SELECT count(*) FROM sales WHERE company_id = $1 AND status = 'confirmed' AND confirmed_at >= $2::date AND confirmed_at < $3::date + 1)::text AS sales,
       (SELECT count(*) FROM opportunities WHERE company_id = $1 AND created_at >= $2::date AND created_at < $3::date + 1)::text AS leads,
       COALESCE((SELECT avg(amount) FROM sales WHERE company_id = $1 AND status = 'confirmed' AND confirmed_at >= $2::date AND confirmed_at < $3::date + 1), 0)::text AS ticket`,
      [scope.companyId, start, end],
    ),
    query(
      `WITH sources AS (
         SELECT DISTINCT source FROM traffic_metrics WHERE company_id = $1 AND period_start <= $3::date AND period_end >= $2::date
         UNION
         SELECT DISTINCT COALESCE(source, 'Sem origem') FROM opportunities WHERE company_id = $1 AND created_at >= $2::date AND created_at < $3::date + 1
       ), source_results AS (
       SELECT source,
         COALESCE((SELECT sum(spend) FROM traffic_metrics tm WHERE tm.company_id = $1 AND lower(tm.source) = lower(sources.source) AND tm.period_start <= $3::date AND tm.period_end >= $2::date), 0)::text AS spend,
         (SELECT count(*) FROM opportunities o WHERE o.company_id = $1 AND lower(COALESCE(o.source, 'Sem origem')) = lower(sources.source) AND o.created_at >= $2::date AND o.created_at < $3::date + 1)::text AS leads,
         (SELECT count(*) FROM sales sl JOIN opportunities o ON o.id = sl.opportunity_id WHERE sl.company_id = $1 AND sl.status = 'confirmed' AND lower(COALESCE(o.source, 'Sem origem')) = lower(sources.source) AND sl.confirmed_at >= $2::date AND sl.confirmed_at < $3::date + 1)::text AS sales,
         COALESCE((SELECT sum(sl.amount) FROM sales sl JOIN opportunities o ON o.id = sl.opportunity_id WHERE sl.company_id = $1 AND sl.status = 'confirmed' AND lower(COALESCE(o.source, 'Sem origem')) = lower(sources.source) AND sl.confirmed_at >= $2::date AND sl.confirmed_at < $3::date + 1), 0)::text AS revenue
       FROM sources)
       SELECT * FROM source_results ORDER BY revenue::numeric DESC, leads::integer DESC`,
      [scope.companyId, start, end],
    ),
    query(
      `SELECT day::date::text AS date,
        COALESCE((SELECT sum(amount) FROM sales WHERE company_id = $1 AND status = 'confirmed' AND confirmed_at >= day::date AND confirmed_at < day::date + 1), 0)::text AS revenue,
        (SELECT count(*) FROM sales WHERE company_id = $1 AND status = 'confirmed' AND confirmed_at >= day::date AND confirmed_at < day::date + 1)::text AS sales,
        (SELECT count(*) FROM opportunities WHERE company_id = $1 AND created_at >= day::date AND created_at < day::date + 1)::text AS leads
       FROM generate_series($2::date, $3::date, interval '1 day') AS days(day)
       ORDER BY day`,
      [scope.companyId, start, end],
    ),
    query(
      `SELECT ps.name, ps.kind, count(o.id)::text AS total FROM pipeline_stages ps JOIN pipelines p ON p.id = ps.pipeline_id
       LEFT JOIN opportunities o ON o.stage_id = ps.id AND o.company_id = $1
       WHERE p.company_id = $1 AND p.is_default = true GROUP BY ps.id ORDER BY ps.position`,
      [scope.companyId],
    ),
  ])
  return { period: { start, end }, totals: totals.rows[0], sources: sources.rows, timeline: timeline.rows, pipeline: pipeline.rows }
})

app.get('/api/notifications', { preHandler: authenticate }, async (request, reply) => {
  const scope = await companyScope(request, reply)
  if (!scope) return
  const [channels, leads, lagging] = await Promise.all([
    query<{ id: string; name: string; status: string; last_event_at: string | null }>(
      `SELECT c.id, c.name, c.status, wc.last_event_at FROM whatsapp_channels c LEFT JOIN whatsapp_connections wc ON wc.channel_id = c.id
       WHERE c.company_id = $1 AND (c.status IN ('disconnected', 'error') OR (c.status = 'connected' AND (wc.last_event_at IS NULL OR wc.last_event_at < now() - interval '24 hours')))` , [scope.companyId]),
    query<{ id: string; title: string; name: string | null; last_activity_at: string | null }>(
      `SELECT o.id, o.title, c.name, o.last_activity_at FROM opportunities o JOIN pipeline_stages ps ON ps.id = o.stage_id LEFT JOIN contacts c ON c.id = o.contact_id
       WHERE o.company_id = $1 AND ps.kind = 'open' AND o.last_activity_at < now() - interval '24 hours' ORDER BY o.last_activity_at ASC LIMIT 8`, [scope.companyId]),
    // Atraso real da sincronização: mediana (gravada no CRM - enviada no WhatsApp) das últimas mensagens recebidas.
    query<{ id: string; name: string; lag_s: number }>(
      `SELECT ch.id, ch.name, round(percentile_cont(0.5) WITHIN GROUP (ORDER BY extract(epoch FROM m.created_at - m.sent_at)))::int AS lag_s
       FROM messages m JOIN conversations cv ON cv.id = m.conversation_id JOIN whatsapp_channels ch ON ch.id = cv.channel_id
       WHERE ch.company_id = $1 AND m.direction = 'inbound' AND m.created_at > now() - interval '45 minutes'
       GROUP BY ch.id, ch.name HAVING count(*) >= 3 AND percentile_cont(0.5) WITHIN GROUP (ORDER BY extract(epoch FROM m.created_at - m.sent_at)) > 600`, [scope.companyId]),
  ])
  const lagText = (seconds: number) => seconds >= 5400 ? `${Math.round(seconds / 3600)} horas` : `${Math.max(10, Math.round(seconds / 60))} minutos`
  const notifications = [
    ...channels.rows.map((channel) => ({ id: `channel-${channel.id}`, type: 'channel', title: `${channel.name} precisa de atenção`, body: channel.status === 'connected' ? 'O número está há mais de 24 horas sem novos eventos.' : 'O canal está desconectado ou apresentou erro.', action: 'Abrir configurações', level: channel.status === 'connected' ? 'quiet' as const : 'down' as const, channelName: channel.name })),
    ...lagging.rows.map((row) => ({ id: `sync-${row.id}`, type: 'channel', title: `Mensagens do WhatsApp ${row.name} chegando com atraso`, body: `As mensagens estão entrando no CRM com cerca de ${lagText(row.lag_s)} de atraso. Isso acontece depois que o WhatsApp reconecta: elas entram em ordem e o atraso diminui sozinho.`, action: 'Ver conversas', level: 'lag' as const, channelName: row.name })),
    ...leads.rows.map((lead) => ({ id: `lead-${lead.id}`, type: 'lead', title: `${lead.name ?? lead.title} está sem retorno`, body: 'Este lead permanece em uma etapa aberta há mais de 24 horas.', action: 'Abrir CRM' })),
  ]
  if (scope.accessState === 'trial' && scope.trialEndsAt) {
    const days = Math.ceil((new Date(scope.trialEndsAt).getTime() - Date.now()) / 86_400_000)
    if (days <= 2) notifications.unshift({ id: 'trial-ending', type: 'trial', title: days <= 0 ? 'Seu teste terminou' : `Seu teste termina em ${days} dia${days === 1 ? '' : 's'}`, body: 'Escolha um plano para manter seus dados e integrações ativos.', action: 'Ver planos' })
  }
  return notifications
})

const billingMethods = ['pix', 'boleto', 'card', 'card_recurring'] as const

const billingHolderSchema = z.object({
  name: z.string().min(2).max(140),
  email: z.string().email().max(160),
  cpfCnpj: z.string().refine(isValidCpfCnpj, 'CPF ou CNPJ inválido.'),
  phone: z.string().min(10).max(20),
  // CEP e número só valem para cartão (ver cardHolderSchema); no Pix e no boleto o formulário nem os pede.
  postalCode: z.string().trim().max(9).default(''),
  addressNumber: z.string().trim().max(20).default(''),
})
const cardHolderSchema = billingHolderSchema.refine((holder) => holder.postalCode.replace(/\D/g, '').length === 8 && holder.addressNumber.length > 0, { message: 'Para pagar com cartão, informe o CEP e o número do endereço.', path: ['postalCode'] })

const billingCardSchema = z.object({
  holderName: z.string().min(2).max(140),
  number: z.string().transform((value) => value.replace(/\D/g, '')).refine((value) => value.length >= 13 && value.length <= 19, 'Número de cartão inválido.'),
  expiryMonth: z.string().regex(/^(0[1-9]|1[0-2])$/, 'Mês de validade inválido.'),
  expiryYear: z.string().regex(/^\d{4}$/, 'Ano de validade inválido.'),
  ccv: z.string().regex(/^\d{3,4}$/, 'CVV inválido.'),
})

const checkoutSchema = z.object({
  method: z.enum(billingMethods),
  holder: billingHolderSchema,
  card: billingCardSchema.optional(),
}).refine((value) => (value.method === 'card' || value.method === 'card_recurring') ? Boolean(value.card) : true, { message: 'Informe os dados do cartão.', path: ['card'] })
  .refine((value) => !(value.method === 'card' || value.method === 'card_recurring') || cardHolderSchema.safeParse(value.holder).success, { message: 'Para pagar com cartão, informe o CEP e o número do endereço.', path: ['holder', 'postalCode'] })

const billingDescription = (plan: string, channelLimit: number) =>
  `${plan === 'chatbot' ? 'Otimiza CRM + Chatbot' : 'Otimiza CRM'} · ${channelLimit} número${channelLimit === 1 ? '' : 's'}`

const upsertBillingPayment = (companyId: string, payment: AsaasPayment) => query(
  `INSERT INTO billing_payments (company_id, asaas_payment_id, asaas_subscription_id, billing_type, value_cents, status, due_date, invoice_url, raw)
   VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb)
   ON CONFLICT (provider, asaas_payment_id) DO UPDATE SET
     status = EXCLUDED.status, due_date = EXCLUDED.due_date, invoice_url = EXCLUDED.invoice_url, raw = EXCLUDED.raw, updated_at = now()`,
  [companyId, payment.id, payment.subscriptionId, payment.billingType, payment.valueCents, payment.status, payment.dueDate, payment.invoiceUrl, JSON.stringify(payment)],
)

const checkoutResponse = async (method: BillingMethod, payment: AsaasPayment) => {
  const base = { method, paymentId: payment.id, status: payment.status, dueDate: payment.dueDate, valueCents: payment.valueCents }
  if (method === 'pix') return { ...base, pix: await pixQrCode(payment.id).catch(() => null) }
  if (method === 'boleto') return { ...base, boleto: { identificationField: await boletoIdentificationField(payment.id).catch(() => null), invoiceUrl: payment.invoiceUrl } }
  return base
}

const lockCardAttempt = (companyId: string) => query(
  `UPDATE billing_subscriptions SET failed_attempts = failed_attempts + 1,
     locked_until = CASE WHEN failed_attempts + 1 >= 3 THEN now() + interval '15 minutes' ELSE locked_until END,
     updated_at = now() WHERE company_id = $1`, [companyId],
)

const billingLocked = (row: { locked_until: string | null } | undefined) => Boolean(row?.locked_until && new Date(row.locked_until).getTime() > Date.now())

// Checkout dentro do CRM: PIX e boleto geram cobrança para pagar ali mesmo; cartão é tokenizado e cobrado sem redirecionar o cliente.
app.post('/api/billing/checkout', { preHandler: authenticate, config: { rateLimit: { max: 10, timeWindow: '1 hour' }, logLevel: 'warn' } }, async (request, reply) => {
  const scope = await companyScope(request, reply, true)
  if (!scope) return
  if (!['owner', 'otimiza_admin'].includes(scope.role)) return reply.code(403).send({ error: 'Só o titular da conta pode contratar o plano.' })
  if (!asaasConfigured()) return reply.code(503).send({ error: 'O pagamento ainda não foi configurado no servidor do CRM.' })
  const parsed = checkoutSchema.safeParse(request.body)
  if (!parsed.success) return reply.code(400).send({ error: 'Confira os dados informados.', details: parsed.error.flatten().fieldErrors })
  const input = parsed.data

  const companyRow = await query<{ plan: string; channel_limit: number; plan_price_cents: number }>('SELECT plan, channel_limit, plan_price_cents FROM companies WHERE id = $1', [scope.companyId])
  const billing = companyRow.rows[0]
  if (!billing || billing.plan_price_cents <= 0) return reply.code(400).send({ error: 'Esta conta não tem um plano pago configurado.' })

  const existingRow = await query<{ asaas_customer_id: string | null; asaas_subscription_id: string | null; locked_until: string | null }>(
    'SELECT asaas_customer_id, asaas_subscription_id, locked_until FROM billing_subscriptions WHERE company_id = $1', [scope.companyId],
  )
  const current = existingRow.rows[0]
  if (billingLocked(current)) return reply.code(429).send({ error: 'Muitas tentativas de pagamento com cartão. Tente novamente em alguns minutos ou fale com a Otimiza AI pelo WhatsApp.' })

  try {
    const customerId = current?.asaas_customer_id ?? (await createCustomer(input.holder, scope.companyId)).id
    await query(
      `INSERT INTO billing_subscriptions (company_id, plan, channel_limit, price_cents, asaas_customer_id)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (company_id) DO UPDATE SET plan = EXCLUDED.plan, channel_limit = EXCLUDED.channel_limit, price_cents = EXCLUDED.price_cents, asaas_customer_id = EXCLUDED.asaas_customer_id, updated_at = now()`,
      [scope.companyId, billing.plan, billing.channel_limit, billing.plan_price_cents, customerId],
    )

    let cardToken: string | undefined
    let cardBrand: string | null = null
    let cardLast4: string | null = null
    if (input.method === 'card' || input.method === 'card_recurring') {
      try {
        const tokenized = await tokenizeCard(customerId, input.card!, input.holder, request.ip)
        cardToken = tokenized.token
        cardBrand = tokenized.brand
        cardLast4 = tokenized.last4
      } catch (error) {
        await lockCardAttempt(scope.companyId)
        throw error
      }
    }

    if (current?.asaas_subscription_id) await cancelSubscription(current.asaas_subscription_id).catch(() => undefined)

    const asaasType = asaasBillingType(input.method)
    const description = billingDescription(billing.plan, billing.channel_limit)
    const charge = { customerId, billingType: asaasType, valueCents: billing.plan_price_cents, description, externalReference: scope.companyId, creditCardToken: cardToken }

    let payment: AsaasPayment
    let subscriptionId: string | null = null
    if (isRecurring(input.method)) {
      const subscription = await createSubscription(charge)
      subscriptionId = subscription.id
      payment = await firstPaymentFor(subscription.id)
    } else {
      payment = await createPayment(charge)
    }
    await upsertBillingPayment(scope.companyId, payment)

    await query(
      `UPDATE billing_subscriptions SET billing_type = $2, auto_renew = $3, cycle = $4, asaas_subscription_id = $5,
         card_token_encrypted = $6, card_brand = $7, card_last4 = $8, status = 'pending', last_payment_id = $9,
         next_due_date = $10, failed_attempts = 0, locked_until = NULL, last_event_at = now(), updated_at = now()
       WHERE company_id = $1`,
      [scope.companyId, input.method, input.method === 'card_recurring', isRecurring(input.method) ? 'MONTHLY' : null, subscriptionId,
        cardToken ? encryptSecret(cardToken) : null, cardBrand, cardLast4, payment.id, payment.dueDate],
    )

    return reply.code(201).send(await checkoutResponse(input.method, payment))
  } catch (error) {
    if (error instanceof AsaasError) return reply.code(error.status >= 500 ? 502 : 400).send({ error: error.message })
    throw error
  }
})

app.get('/api/billing/current', { preHandler: authenticate }, async (request, reply) => {
  const scope = await companyScope(request, reply, true)
  if (!scope) return
  const { rows } = await query<{ billing_type: string | null; status: string; card_brand: string | null; card_last4: string | null; last_payment_id: string | null; next_due_date: string | null; auto_renew: boolean }>(
    'SELECT billing_type, status, card_brand, card_last4, last_payment_id, next_due_date, auto_renew FROM billing_subscriptions WHERE company_id = $1', [scope.companyId],
  )
  const subscription = rows[0] ?? null
  if (!subscription?.last_payment_id) return { subscription, payment: null, pix: null, boleto: null }

  const paymentRows = await query<{ status: string; value_cents: number; due_date: string | null; invoice_url: string | null }>(
    'SELECT status, value_cents, due_date, invoice_url FROM billing_payments WHERE company_id = $1 AND asaas_payment_id = $2', [scope.companyId, subscription.last_payment_id],
  )
  const payment = paymentRows.rows[0] ?? null

  let pix: { payload: string; encodedImage: string | null; expirationDate: string | null } | null = null
  let boleto: { identificationField: string | null; invoiceUrl: string | null } | null = null
  if (payment && ['PENDING', 'AWAITING_RISK_ANALYSIS'].includes(payment.status)) {
    if (subscription.billing_type === 'pix') pix = await pixQrCode(subscription.last_payment_id).catch(() => null)
    if (subscription.billing_type === 'boleto') boleto = { identificationField: await boletoIdentificationField(subscription.last_payment_id).catch(() => null), invoiceUrl: payment.invoice_url }
  }
  return { subscription, payment, pix, boleto }
})

const cardUpdateSchema = z.object({ holder: cardHolderSchema, card: billingCardSchema })

// Troca de cartão de uma assinatura recorrente (cartão recusado, vencido, ou cliente trocou de banco) — não exige novo checkout.
app.put('/api/billing/card', { preHandler: authenticate, config: { rateLimit: { max: 10, timeWindow: '1 hour' }, logLevel: 'warn' } }, async (request, reply) => {
  const scope = await companyScope(request, reply, true)
  if (!scope) return
  if (!['owner', 'otimiza_admin'].includes(scope.role)) return reply.code(403).send({ error: 'Só o titular da conta pode atualizar o cartão.' })
  if (!asaasConfigured()) return reply.code(503).send({ error: 'O pagamento ainda não foi configurado no servidor do CRM.' })
  const parsed = cardUpdateSchema.safeParse(request.body)
  if (!parsed.success) return reply.code(400).send({ error: 'Confira os dados informados.', details: parsed.error.flatten().fieldErrors })

  const existingRow = await query<{ asaas_customer_id: string | null; asaas_subscription_id: string | null; billing_type: string | null; locked_until: string | null }>(
    'SELECT asaas_customer_id, asaas_subscription_id, billing_type, locked_until FROM billing_subscriptions WHERE company_id = $1', [scope.companyId],
  )
  const current = existingRow.rows[0]
  if (billingLocked(current)) return reply.code(429).send({ error: 'Muitas tentativas de pagamento com cartão. Tente novamente em alguns minutos ou fale com a Otimiza AI pelo WhatsApp.' })
  if (!current?.asaas_customer_id || current.billing_type !== 'card_recurring' || !current.asaas_subscription_id) {
    return reply.code(400).send({ error: 'Esta conta não está em cobrança recorrente por cartão.' })
  }

  try {
    const tokenized = await tokenizeCard(current.asaas_customer_id, parsed.data.card, parsed.data.holder, request.ip)
    await updateSubscriptionCard(current.asaas_subscription_id, tokenized.token)
    await query(
      `UPDATE billing_subscriptions SET card_token_encrypted = $2, card_brand = $3, card_last4 = $4, status = 'pending', failed_attempts = 0, locked_until = NULL, updated_at = now()
       WHERE company_id = $1`,
      [scope.companyId, encryptSecret(tokenized.token), tokenized.brand, tokenized.last4],
    )
    return { ok: true, cardBrand: tokenized.brand, cardLast4: tokenized.last4 }
  } catch (error) {
    await lockCardAttempt(scope.companyId)
    if (error instanceof AsaasError) return reply.code(error.status >= 500 ? 502 : 400).send({ error: error.message })
    throw error
  }
})

const connectionSchema = z.object({
  provider: z.enum(['meta_cloud', 'uazapi']),
  channelName: z.string().min(2).max(80),
  phoneNumber: z.string().min(6).max(30).optional(),
  phoneNumberId: z.string().min(2).max(100).optional(),
  externalAccountId: z.string().max(100).optional(),
  serverUrl: z.string().url().max(300).optional(),
  accessToken: z.string().min(10).max(4096).optional(),
})

const evolutionConnectionSchema = z.object({ channelName: z.string().trim().min(2).max(80) })

const chatbotPlan = (plan: string) => plan === 'chatbot'

// ───────── Google Agenda e agendamentos ─────────
const googleRedirectUri = () => `${config.crmPublicUrl || 'https://crm.otimizai.net.br'}/api/integrations/google/callback`
const canManageAgenda = (role: string) => ['owner', 'manager', 'otimiza_admin'].includes(role)
const canBook = (role: string) => ['owner', 'manager', 'agent', 'otimiza_admin'].includes(role)

type GoogleConnection = { google_email: string; refresh_token_encrypted: string; calendar_id: string; calendar_name: string | null }
const googleConnectionOf = async (companyId: string) => (await query<GoogleConnection>('SELECT google_email, refresh_token_encrypted, calendar_id, calendar_name FROM google_calendar_connections WHERE company_id = $1', [companyId])).rows[0] ?? null
const googleAccessFor = async (connection: GoogleConnection) => refreshAccessToken(decryptSecret(connection.refresh_token_encrypted))

app.get('/api/integrations/google', { preHandler: authenticate }, async (request, reply) => {
  const scope = await companyScope(request, reply)
  if (!scope) return
  const connection = await googleConnectionOf(scope.companyId)
  return { configured: googleConfigured(), connected: Boolean(connection), email: connection?.google_email ?? null, calendarId: connection?.calendar_id ?? null, calendarName: connection?.calendar_name ?? null }
})

app.post('/api/integrations/google/connect', { preHandler: authenticate, config: { rateLimit: { max: 20, timeWindow: '1 hour' } } }, async (request, reply) => {
  const scope = await companyScope(request, reply)
  if (!scope) return
  if (!canManageAgenda(scope.role)) return reply.code(403).send({ error: 'Só o titular ou o gerente pode conectar a agenda.' })
  if (!googleConfigured()) return reply.code(503).send({ error: 'A integração com o Google ainda não foi configurada no servidor.' })
  const state = app.jwt.sign({ purpose: 'gcal', companyId: scope.companyId, userId: scope.userId }, { expiresIn: '10m' })
  return { url: authorizationUrl(state, googleRedirectUri()) }
})

// O Google devolve o navegador para cá: não tem login do CRM, quem vale é o "state" assinado na hora de conectar.
app.get('/api/integrations/google/callback', async (request, reply) => {
  const queryString = request.query as { code?: string; state?: string; error?: string }
  const back = (result: 'ok' | 'erro') => reply.redirect(`${config.crmPublicUrl || 'https://crm.otimizai.net.br'}/app?google=${result}`)
  let state: { purpose?: string; companyId?: string; userId?: string }
  try { state = app.jwt.verify(String(queryString.state ?? '')) } catch { return back('erro') }
  if (state.purpose !== 'gcal' || !state.companyId || queryString.error || !queryString.code) return back('erro')
  try {
    const tokens = await exchangeCode(queryString.code, googleRedirectUri())
    // Sem refresh token não dá para marcar eventos depois; acontece quando o Google já tinha uma autorização antiga.
    if (!tokens.refresh_token) return back('erro')
    const email = await accountEmail(tokens.access_token)
    await query(
      `INSERT INTO google_calendar_connections (company_id, google_email, refresh_token_encrypted, calendar_id, calendar_name, connected_by)
       VALUES ($1, $2, $3, 'primary', $2, $4)
       ON CONFLICT (company_id) DO UPDATE SET google_email = EXCLUDED.google_email, refresh_token_encrypted = EXCLUDED.refresh_token_encrypted, calendar_id = 'primary', calendar_name = EXCLUDED.google_email, connected_by = EXCLUDED.connected_by, updated_at = now()`,
      [state.companyId, email || 'conta Google', encryptSecret(tokens.refresh_token), state.userId ?? null],
    )
    return back('ok')
  } catch (error) {
    app.log.error({ err: error }, 'Falha ao conectar o Google Agenda')
    return back('erro')
  }
})

app.get('/api/integrations/google/calendars', { preHandler: authenticate }, async (request, reply) => {
  const scope = await companyScope(request, reply)
  if (!scope) return
  const connection = await googleConnectionOf(scope.companyId)
  if (!connection) return reply.code(409).send({ error: 'Conecte a conta Google primeiro.' })
  try { return await listCalendars(await googleAccessFor(connection)) } catch (error) { return reply.code(502).send({ error: error instanceof Error ? error.message : 'Não foi possível listar as agendas.' }) }
})

app.put('/api/integrations/google/calendar', { preHandler: authenticate }, async (request, reply) => {
  const scope = await companyScope(request, reply)
  if (!scope) return
  if (!canManageAgenda(scope.role)) return reply.code(403).send({ error: 'Só o titular ou o gerente pode escolher a agenda.' })
  const parsed = z.object({ calendarId: z.string().trim().min(1).max(200), calendarName: z.string().trim().max(200).optional() }).safeParse(request.body)
  if (!parsed.success) return reply.code(400).send({ error: 'Escolha uma agenda.' })
  const { rowCount } = await query('UPDATE google_calendar_connections SET calendar_id = $2, calendar_name = $3, updated_at = now() WHERE company_id = $1', [scope.companyId, parsed.data.calendarId, parsed.data.calendarName ?? parsed.data.calendarId])
  if (!rowCount) return reply.code(409).send({ error: 'Conecte a conta Google primeiro.' })
  return { calendarId: parsed.data.calendarId, calendarName: parsed.data.calendarName ?? parsed.data.calendarId }
})

app.delete('/api/integrations/google', { preHandler: authenticate }, async (request, reply) => {
  const scope = await companyScope(request, reply)
  if (!scope) return
  if (!canManageAgenda(scope.role)) return reply.code(403).send({ error: 'Só o titular ou o gerente pode desconectar a agenda.' })
  const connection = await googleConnectionOf(scope.companyId)
  if (connection) await revokeToken(decryptSecret(connection.refresh_token_encrypted))
  await query('DELETE FROM google_calendar_connections WHERE company_id = $1', [scope.companyId])
  return reply.code(204).send()
})

// Compromissos que ocupam a agenda no intervalo: os marcados pelo CRM e, com Google ligado, os eventos da agenda escolhida.
const busyBetween = async (companyId: string, from: Date, to: Date) => {
  const crm = await query<{ starts_at: string; ends_at: string }>(`SELECT starts_at, ends_at FROM appointments WHERE company_id = $1 AND status = 'scheduled' AND starts_at < $3 AND ends_at > $2`, [companyId, from, to])
  const busy = crm.rows.map((row) => ({ start: new Date(row.starts_at), end: new Date(row.ends_at) }))
  let warning: string | null = null
  let google = false
  const connection = await googleConnectionOf(companyId)
  if (connection) {
    try {
      const events = await listEvents(await googleAccessFor(connection), connection.calendar_id, from, to)
      busy.push(...events.map((event) => ({ start: event.start, end: event.end })))
      google = true
    } catch (error) {
      warning = 'Não consegui ler o Google Agenda agora; os horários consideram só o que foi marcado pelo CRM.'
      app.log.warn({ err: error, companyId }, 'Falha ao ler eventos do Google Agenda')
    }
  }
  return { busy, warning, google }
}

const workPeriodsFor = async (companyId: string, date: string) => {
  const hours = (await loadBotSettings(companyId)).business_hours
  // Sem horário de funcionamento configurado, usa 08h às 18h de segunda a sábado.
  const days = hours.enabled ? hours.days : [1, 2, 3, 4, 5, 6]
  const periods = hours.enabled ? periodsOf(hours) : [{ start: '08:00', end: '18:00' }]
  return days.includes(weekdayOf(date)) ? periods : []
}

app.get('/api/calendar/slots', { preHandler: authenticate }, async (request, reply) => {
  const scope = await companyScope(request, reply)
  if (!scope) return
  const parsed = z.object({ date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), duration: z.coerce.number().int().min(15).max(240).default(30) }).safeParse(request.query)
  if (!parsed.success) return reply.code(400).send({ error: 'Informe a data e a duração.' })
  const periods = await workPeriodsFor(scope.companyId, parsed.data.date)
  const { busy, warning, google } = await busyBetween(scope.companyId, localTime(parsed.data.date, '00:00'), localTime(parsed.data.date, '23:59'))
  return { date: parsed.data.date, slots: freeSlots({ date: parsed.data.date, periods, durationMin: parsed.data.duration, stepMin: 30, busy }), google, warning, closed: periods.length === 0 }
})

const appointmentView = (row: { id: string; opportunity_id: string | null; kind: string; title: string | null; notes: string | null; starts_at: string; ends_at: string; status: string; google_event_id: string | null; google_sync_error: string | null; contact_name?: string | null }) =>
  ({ id: row.id, opportunityId: row.opportunity_id, kind: row.kind, title: row.title, notes: row.notes, startsAt: row.starts_at, endsAt: row.ends_at, status: row.status, inGoogle: Boolean(row.google_event_id), googleError: row.google_sync_error, contactName: row.contact_name ?? null })

app.get('/api/appointments', { preHandler: authenticate }, async (request, reply) => {
  const scope = await companyScope(request, reply)
  if (!scope) return
  const day = z.string().regex(/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/)
  const parsed = z.object({ opportunityId: z.string().uuid().optional(), from: day.optional(), to: day.optional() }).safeParse(request.query)
  if (!parsed.success) return reply.code(400).send({ error: 'Período ou lead inválido.' })
  // Com from/to (AAAA-MM-DD, horário de Brasília) devolve o período inteiro, inclusive o que já passou; sem eles, só os próximos.
  const range = parsed.data.from && parsed.data.to ? { from: new Date(`${parsed.data.from}T00:00:00-03:00`), to: new Date(`${parsed.data.to}T00:00:00-03:00`) } : null
  if (range && (Number.isNaN(range.from.getTime()) || Number.isNaN(range.to.getTime()) || range.to <= range.from || range.to.getTime() - range.from.getTime() > 62 * 86_400_000)) return reply.code(400).send({ error: 'Período inválido.' })
  const { rows } = await query<Parameters<typeof appointmentView>[0]>(
    `SELECT a.id, a.opportunity_id, a.kind, a.title, a.notes, a.starts_at, a.ends_at, a.status, a.google_event_id, a.google_sync_error, ct.name AS contact_name
     FROM appointments a LEFT JOIN contacts ct ON ct.id = a.contact_id
     WHERE a.company_id = $1 AND a.status = 'scheduled' AND ($2::uuid IS NULL OR a.opportunity_id = $2)
       AND (CASE WHEN $3::timestamptz IS NULL THEN a.ends_at > now() ELSE a.starts_at >= $3::timestamptz AND a.starts_at < $4::timestamptz END)
     ORDER BY a.starts_at LIMIT $5`, [scope.companyId, parsed.data.opportunityId ?? null, range?.from.toISOString() ?? null, range?.to.toISOString() ?? null, range ? 500 : 50])
  return rows.map(appointmentView)
})

const appointmentSchema = z.object({
  opportunityId: z.string().uuid(),
  kind: z.enum(['consulta', 'exame', 'reuniao', 'outro']).default('consulta'),
  title: z.string().trim().max(160).optional(),
  notes: z.string().trim().max(1000).optional(),
  startsAt: z.string().datetime({ offset: true }),
  durationMin: z.coerce.number().int().min(15).max(480).default(30),
})

// Marca o horário, cria o evento no Google (se estiver ligado) e leva o card para Ganhos, como no atendimento da clínica.
app.post('/api/appointments', { preHandler: authenticate, config: { rateLimit: { max: 120, timeWindow: '1 hour' } } }, async (request, reply) => {
  const scope = await companyScope(request, reply)
  if (!scope) return
  if (!canBook(scope.role)) return reply.code(403).send({ error: 'Você não pode marcar horários.' })
  const parsed = appointmentSchema.safeParse(request.body)
  if (!parsed.success) return reply.code(400).send({ error: 'Confira o tipo, a data e o horário.' })
  const input = parsed.data
  const start = new Date(input.startsAt)
  const end = new Date(start.getTime() + input.durationMin * 60_000)
  if (start.getTime() < Date.now() - 5 * 60_000) return reply.code(400).send({ error: 'Escolha um horário que ainda não passou.' })
  const lead = (await query<{ id: string; contact_id: string; pipeline_id: string; stage_kind: string; name: string | null; phone: string }>(
    `SELECT o.id, o.contact_id, o.pipeline_id, ps.kind AS stage_kind, c.name, c.phone_e164 AS phone FROM opportunities o JOIN pipeline_stages ps ON ps.id = o.stage_id JOIN contacts c ON c.id = o.contact_id
     WHERE o.id = $1 AND o.company_id = $2`, [input.opportunityId, scope.companyId])).rows[0]
  if (!lead) return reply.code(404).send({ error: 'Lead não encontrado.' })

  // Uma empresa por vez: dois atendentes marcando o mesmo horário não passam os dois.
  const created = await transaction(async (client) => {
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`agenda:${scope.companyId}`])
    const clash = await client.query(`SELECT 1 FROM appointments WHERE company_id = $1 AND status = 'scheduled' AND starts_at < $3 AND ends_at > $2 LIMIT 1`, [scope.companyId, start, end])
    if (clash.rowCount) return null
    return (await client.query<{ id: string }>(
      `INSERT INTO appointments (company_id, opportunity_id, contact_id, kind, title, notes, starts_at, ends_at, created_by) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id`,
      [scope.companyId, lead.id, lead.contact_id, input.kind, input.title || null, input.notes || null, start, end, scope.userId])).rows[0].id
  })
  if (!created) return reply.code(409).send({ error: 'Esse horário já está ocupado. Escolha outro.' })

  let googleWarning: string | null = null
  let inGoogle = false
  const connection = await googleConnectionOf(scope.companyId)
  if (connection) {
    try {
      const token = await googleAccessFor(connection)
      const { busy } = await busyBetween(scope.companyId, start, end).catch(() => ({ busy: [] as Array<{ start: Date; end: Date }> }))
      // Evento que já estava no Google (marcado fora do CRM) no mesmo horário: avisa, mas o agendamento do CRM fica.
      if (busy.filter((item) => item.start < end && item.end > start).length > 1) googleWarning = 'Já havia outro compromisso nesse horário no Google Agenda.'
      const eventId = await insertEvent(token, connection.calendar_id, eventFor({ kind: input.kind, contactName: lead.name, phone: lead.phone, title: input.title, notes: input.notes, start, durationMin: input.durationMin, crmUrl: config.crmPublicUrl || undefined }))
      await query('UPDATE appointments SET google_event_id = $2, google_sync_error = NULL, updated_at = now() WHERE id = $1', [created, eventId])
      inGoogle = true
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Falha ao criar o evento no Google.'
      googleWarning = `Horário marcado no CRM, mas não consegui criar o evento no Google: ${message}`
      await query('UPDATE appointments SET google_sync_error = $2, updated_at = now() WHERE id = $1', [created, message.slice(0, 300)])
      app.log.error({ err: error, companyId: scope.companyId }, 'Falha ao criar evento no Google Agenda')
    }
  }

  // Marcou o horário: o card vai para Ganhos (só se ainda estiver numa etapa aberta).
  let movedToWon = false
  if (lead.stage_kind === 'open') {
    const won = (await query<{ id: string }>(`SELECT id FROM pipeline_stages WHERE pipeline_id = $1 AND kind = 'won' ORDER BY position LIMIT 1`, [lead.pipeline_id])).rows[0]
    if (won) {
      await query(`UPDATE opportunities SET stage_id = $3, stage_locked_until = now() + interval '12 hours', last_activity_at = now(), updated_at = now() WHERE id = $1 AND company_id = $2`, [lead.id, scope.companyId, won.id])
      movedToWon = true
    }
  }
  // O pedido de horário que a IA/bot anotou no card já foi atendido.
  await query(`UPDATE lead_requests SET status = 'done', updated_at = now() WHERE company_id = $1 AND opportunity_id = $2 AND kind = 'meeting' AND status = 'pending'`, [scope.companyId, lead.id]).catch(() => undefined)
  await query(`INSERT INTO audit_logs (company_id, actor_user_id, action, entity_type, entity_id, metadata) VALUES ($1, $2, 'created', 'appointment', $3, $4::jsonb)`, [scope.companyId, scope.userId, created, JSON.stringify({ kind: input.kind, startsAt: start.toISOString(), inGoogle })]).catch(() => undefined)
  return reply.code(201).send({ id: created, startsAt: start.toISOString(), endsAt: end.toISOString(), inGoogle, movedToWon, warning: googleWarning })
})

app.delete('/api/appointments/:id', { preHandler: authenticate }, async (request, reply) => {
  const scope = await companyScope(request, reply)
  if (!scope) return
  if (!canBook(scope.role)) return reply.code(403).send({ error: 'Você não pode cancelar horários.' })
  const params = z.object({ id: z.string().uuid() }).safeParse(request.params)
  if (!params.success) return reply.code(400).send({ error: 'Agendamento inválido.' })
  const { rows } = await query<{ google_event_id: string | null }>(`UPDATE appointments SET status = 'canceled', updated_at = now() WHERE id = $1 AND company_id = $2 AND status = 'scheduled' RETURNING google_event_id`, [params.data.id, scope.companyId])
  if (!rows[0]) return reply.code(404).send({ error: 'Agendamento não encontrado.' })
  let warning: string | null = null
  const connection = rows[0].google_event_id ? await googleConnectionOf(scope.companyId) : null
  if (connection && rows[0].google_event_id) {
    try { await deleteEvent(await googleAccessFor(connection), connection.calendar_id, rows[0].google_event_id) } catch (error) {
      warning = 'Cancelado no CRM, mas o evento continua no Google Agenda; apague por lá.'
      app.log.error({ err: error, companyId: scope.companyId }, 'Falha ao apagar evento do Google Agenda')
    }
  }
  return { id: params.data.id, status: 'canceled', warning }
})

app.get('/api/integrations/whatsapp', { preHandler: authenticate }, async (request, reply) => {
  const scope = await companyScope(request, reply)
  if (!scope) return
  const { rows } = await query(
    `SELECT c.id, c.name, c.phone_number, c.status, wc.provider, wc.phone_number_id, wc.external_account_id, wc.connected_at, wc.last_event_at
     FROM whatsapp_channels c LEFT JOIN whatsapp_connections wc ON wc.channel_id = c.id
     WHERE c.company_id = $1 ORDER BY c.created_at DESC`, [scope.companyId],
  )
  return rows
})

app.post('/api/integrations/whatsapp', { preHandler: authenticate }, async (request, reply) => {
  const scope = await companyScope(request, reply)
  if (!scope) return
  if (!['owner', 'manager', 'otimiza_admin'].includes(scope.role)) return reply.code(403).send({ error: 'Você não pode alterar integrações.' })
  const parsed = connectionSchema.safeParse(request.body)
  if (!parsed.success) return reply.code(400).send({ error: 'Dados da conexão inválidos.', details: parsed.error.flatten().fieldErrors })
  const input = parsed.data
  if (input.provider === 'uazapi') {
    const { rows } = await query<{ plan: string; uses_automation: boolean }>(
      `SELECT plan, COALESCE((onboarding ->> 'usesOtimizaAutomation')::boolean, false) AS uses_automation
       FROM companies WHERE id = $1`, [scope.companyId],
    )
    const access = rows[0]
    if (!access || !(chatbotPlan(access.plan) || scope.role === 'otimiza_admin')) {
      return reply.code(403).send({ error: 'A instância UAZAPI é configurada pelo cliente somente no plano Chatbot. Para Automação, a configuração é feita pela equipe Otimiza AI.' })
    }
  }
  let result: { channelId: string; connectionId: string; webhookSecret: string }
  try {
    result = await transaction(async (client) => {
      const company = await client.query<{ channel_limit: number }>('SELECT channel_limit FROM companies WHERE id = $1 FOR UPDATE', [scope.companyId])
      const channelLimit = company.rows[0]?.channel_limit ?? 1
      const count = await client.query<{ total: string }>('SELECT count(*)::text AS total FROM whatsapp_channels WHERE company_id = $1', [scope.companyId])
      if (Number(count.rows[0]?.total ?? 0) >= channelLimit) throw new Error('CHANNEL_LIMIT')
      const pipeline = await client.query<{ id: string }>('SELECT id FROM pipelines WHERE company_id = $1 AND is_default = true LIMIT 1', [scope.companyId])
      const channel = await client.query<{ id: string }>(
        `INSERT INTO whatsapp_channels (company_id, pipeline_id, name, phone_number, status)
         VALUES ($1, $2, $3, $4, 'pending') RETURNING id`, [scope.companyId, pipeline.rows[0]?.id ?? null, input.channelName, input.phoneNumber ?? null],
      )
      const connection = await client.query<{ id: string; webhook_secret: string }>(
        `INSERT INTO whatsapp_connections (channel_id, provider, phone_number_id, external_account_id, access_token_encrypted, metadata)
         VALUES ($1, $2, $3, $4, $5, $6::jsonb) RETURNING id, webhook_secret`,
        [channel.rows[0].id, input.provider, input.phoneNumberId ?? null, input.externalAccountId ?? null, input.accessToken ? encryptSecret(input.accessToken) : null, JSON.stringify({ serverUrl: input.serverUrl?.replace(/\/$/, '') ?? null })],
      )
      return { channelId: channel.rows[0].id, connectionId: connection.rows[0].id, webhookSecret: connection.rows[0].webhook_secret }
    })
  } catch (error) {
    if (error instanceof Error && error.message === 'CHANNEL_LIMIT') return reply.code(409).send({ error: 'Seu plano já atingiu o limite de números de WhatsApp.' })
    if (typeof error === 'object' && error && 'code' in error && error.code === '23505') return reply.code(409).send({ error: 'Já existe um canal com esse nome.' })
    throw error
  }
  const webhookPath = input.provider === 'uazapi' ? `/webhooks/uazapi/${result.connectionId}` : '/webhooks/meta'
  let webhookConfigured: boolean | undefined
  let setupError: string | undefined
  if (input.provider === 'uazapi' && input.serverUrl && input.accessToken) {
    const forwardedProtocol = String(request.headers['x-forwarded-proto'] ?? 'https').split(',')[0].trim()
    const callbackUrl = `${forwardedProtocol}://${request.headers.host}${webhookPath}?secret=${result.webhookSecret}`
    try {
      const response = await fetch(`${input.serverUrl.replace(/\/$/, '')}/webhook`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', token: input.accessToken },
        body: JSON.stringify({ enabled: true, url: callbackUrl, events: ['messages', 'messages_update', 'connection'], excludeMessages: ['wasSentByApi', 'isGroupYes'], addUrlEvents: false, addUrlTypesMessages: false }),
        signal: AbortSignal.timeout(10_000),
      })
      webhookConfigured = response.ok
      if (!response.ok) {
        setupError = 'A instância foi salva, mas a UAZAPI não aceitou o webhook. Confira a Server URL e o token.'
        await query(`UPDATE whatsapp_channels SET status = 'error', updated_at = now() WHERE id = $1`, [result.channelId])
      }
    } catch {
      webhookConfigured = false
      setupError = 'A instância foi salva, mas não foi possível alcançar a UAZAPI. Confira a Server URL e o token.'
      await query(`UPDATE whatsapp_channels SET status = 'error', updated_at = now() WHERE id = $1`, [result.channelId])
    }
  }
  return reply.code(201).send({ ...result, webhookPath, webhookConfigured, setupError })
})

const evolutionConnection = async (channelId: string, companyId: string) => {
  const { rows } = await query<{ id: string; channel_id: string; external_account_id: string; access_token_encrypted: string; webhook_secret: string; status: string }>(
    `SELECT wc.id, wc.channel_id, wc.external_account_id, wc.access_token_encrypted, wc.webhook_secret, c.status
     FROM whatsapp_connections wc JOIN whatsapp_channels c ON c.id = wc.channel_id
     WHERE c.id = $1 AND c.company_id = $2 AND wc.provider = 'evolution'`, [channelId, companyId],
  )
  return rows[0]
}

const setupEvolution = async (connection: NonNullable<Awaited<ReturnType<typeof evolutionConnection>>>, createFirst = false) => {
  const instanceToken = decryptSecret(connection.access_token_encrypted)
  if (createFirst) {
    await createEvolutionInstance(connection.external_account_id, instanceToken)
  } else {
    try {
      await evolutionState(connection.external_account_id, instanceToken)
    } catch (error) {
      if (!(error instanceof EvolutionError) || error.status !== 404) throw error
      await createEvolutionInstance(connection.external_account_id, instanceToken)
    }
  }
  const callback = `${config.crmPublicUrl}/webhooks/evolution/${connection.id}?secret=${connection.webhook_secret}`
  await setEvolutionWebhook(connection.external_account_id, instanceToken, callback)
  await ensureEvolutionLeanSettings(connection.external_account_id, instanceToken).catch((error) => app.log.warn({ err: error, connectionId: connection.id }, 'Não foi possível ajustar as opções da instância'))
  const state = await evolutionState(connection.external_account_id, instanceToken)
  const status = state === 'open' ? 'connected' : 'pending'
  await query(`UPDATE whatsapp_channels SET status = $1, updated_at = now() WHERE id = $2`, [status, connection.channel_id])
  return status
}

app.post('/api/integrations/evolution', { preHandler: authenticate, config: { rateLimit: { max: 5, timeWindow: '1 hour' } } }, async (request, reply) => {
  const scope = await companyScope(request, reply)
  if (!scope) return
  if (!['owner', 'manager', 'otimiza_admin'].includes(scope.role)) return reply.code(403).send({ error: 'Você não pode conectar canais.' })
  if (!evolutionConfigured()) return reply.code(503).send({ error: 'A Evolution ainda não foi configurada no serviço do CRM.' })
  const parsed = evolutionConnectionSchema.safeParse(request.body)
  if (!parsed.success) return reply.code(400).send({ error: 'Informe o nome do canal.' })
  const instanceName = `otimiza-${scope.companyId.replace(/-/g, '').slice(0, 8)}-${randomUUID().slice(0, 8)}`
  const instanceToken = randomUUID().replace(/-/g, '') + randomUUID().replace(/-/g, '')
  let created: { channelId: string; connectionId: string }
  try {
    created = await transaction(async (client) => {
      const company = await client.query<{ channel_limit: number }>('SELECT channel_limit FROM companies WHERE id = $1 FOR UPDATE', [scope.companyId])
      const limit = company.rows[0]?.channel_limit ?? 1
      const count = await client.query<{ total: string }>('SELECT count(*)::text AS total FROM whatsapp_channels WHERE company_id = $1', [scope.companyId])
      if (Number(count.rows[0]?.total ?? 0) >= limit) throw new Error('CHANNEL_LIMIT')
      const channel = await client.query<{ id: string }>(
        `INSERT INTO whatsapp_channels (company_id, pipeline_id, name, status)
         VALUES ($1, (SELECT id FROM pipelines WHERE company_id = $1 AND is_default = true LIMIT 1), $2, 'pending') RETURNING id`,
        [scope.companyId, parsed.data.channelName],
      )
      const connection = await client.query<{ id: string }>(
        `INSERT INTO whatsapp_connections (channel_id, provider, external_account_id, access_token_encrypted)
         VALUES ($1, 'evolution', $2, $3) RETURNING id`,
        [channel.rows[0].id, instanceName, encryptSecret(instanceToken)],
      )
      return { channelId: channel.rows[0].id, connectionId: connection.rows[0].id }
    })
  } catch (error) {
    if (error instanceof Error && error.message === 'CHANNEL_LIMIT') return reply.code(409).send({ error: 'Seu plano já atingiu o limite de números de WhatsApp.' })
    if (typeof error === 'object' && error && 'code' in error && error.code === '23505') return reply.code(409).send({ error: 'Já existe um canal com esse nome.' })
    throw error
  }
  const connection = await evolutionConnection(created.channelId, scope.companyId)
  if (!connection) throw new Error('A conexão Evolution não foi criada.')
  try {
    const status = await setupEvolution(connection, true)
    return reply.code(201).send({ ...created, status })
  } catch (error) {
    app.log.error({ error, channelId: created.channelId }, 'Falha ao configurar instância Evolution')
    await query(`UPDATE whatsapp_channels SET status = 'error', updated_at = now() WHERE id = $1`, [created.channelId])
    return reply.code(201).send({ ...created, status: 'error', setupError: 'O canal foi salvo, mas a Evolution não concluiu a conexão. Use Tentar novamente.' })
  }
})

app.post('/api/integrations/evolution/:channelId/retry', { preHandler: authenticate }, async (request, reply) => {
  const scope = await companyScope(request, reply)
  if (!scope) return
  if (!['owner', 'manager', 'otimiza_admin'].includes(scope.role)) return reply.code(403).send({ error: 'Você não pode alterar canais.' })
  const params = z.object({ channelId: z.string().uuid() }).safeParse(request.params)
  if (!params.success) return reply.code(400).send({ error: 'Canal inválido.' })
  const connection = await evolutionConnection(params.data.channelId, scope.companyId)
  if (!connection) return reply.code(404).send({ error: 'Canal Evolution não encontrado.' })
  try {
    return { status: await setupEvolution(connection) }
  } catch (error) {
    app.log.error({ error, channelId: connection.channel_id }, 'Falha ao reconectar Evolution')
    await query(`UPDATE whatsapp_channels SET status = 'error', updated_at = now() WHERE id = $1`, [connection.channel_id])
    return reply.code(502).send({ error: 'A Evolution não respondeu à tentativa de conexão.' })
  }
})

app.get('/api/integrations/evolution/:channelId/status', { preHandler: authenticate }, async (request, reply) => {
  const scope = await companyScope(request, reply)
  if (!scope) return
  const params = z.object({ channelId: z.string().uuid() }).safeParse(request.params)
  if (!params.success) return reply.code(400).send({ error: 'Canal inválido.' })
  const connection = await evolutionConnection(params.data.channelId, scope.companyId)
  if (!connection) return reply.code(404).send({ error: 'Canal Evolution não encontrado.' })
  try {
    const state = await evolutionState(connection.external_account_id, decryptSecret(connection.access_token_encrypted))
    const status = state === 'open' ? 'connected' : state === 'connecting' ? 'pending' : 'disconnected'
    if (status !== connection.status) await query(`UPDATE whatsapp_channels SET status = $1, updated_at = now() WHERE id = $2`, [status, connection.channel_id])
    return { status }
  } catch (error) {
    app.log.warn({ error, channelId: connection.channel_id }, 'Falha ao consultar estado Evolution')
    return reply.code(502).send({ error: 'Não foi possível consultar a Evolution agora.' })
  }
})

app.post('/api/integrations/evolution/:channelId/disconnect', { preHandler: authenticate }, async (request, reply) => {
  const scope = await companyScope(request, reply)
  if (!scope) return
  if (!['owner', 'manager', 'otimiza_admin'].includes(scope.role)) return reply.code(403).send({ error: 'Você não pode desconectar canais.' })
  const params = z.object({ channelId: z.string().uuid() }).safeParse(request.params)
  if (!params.success) return reply.code(400).send({ error: 'Canal inválido.' })
  const connection = await evolutionConnection(params.data.channelId, scope.companyId)
  if (!connection) return reply.code(404).send({ error: 'Canal Evolution não encontrado.' })
  try {
    await evolutionLogout(connection.external_account_id, decryptSecret(connection.access_token_encrypted))
  } catch (error) {
    // Se a sessão já foi encerrada pelo próprio WhatsApp, o canal ainda deve refletir isso no CRM.
    if (!(error instanceof EvolutionError) || ![400, 404].includes(error.status)) {
      app.log.warn({ error, channelId: connection.channel_id }, 'Falha ao desconectar Evolution')
      return reply.code(502).send({ error: 'Não foi possível desconectar o WhatsApp agora. Tente novamente.' })
    }
  }
  await query(`UPDATE whatsapp_channels SET status = 'disconnected', updated_at = now() WHERE id = $1`, [connection.channel_id])
  return { status: 'disconnected' }
})

app.get('/api/integrations/evolution/:channelId/qr', { preHandler: authenticate, config: { rateLimit: { max: 12, timeWindow: '1 minute' } } }, async (request, reply) => {
  const scope = await companyScope(request, reply)
  if (!scope) return
  if (!['owner', 'manager', 'otimiza_admin'].includes(scope.role)) return reply.code(403).send({ error: 'Você não pode conectar canais.' })
  const params = z.object({ channelId: z.string().uuid() }).safeParse(request.params)
  if (!params.success) return reply.code(400).send({ error: 'Canal inválido.' })
  const connection = await evolutionConnection(params.data.channelId, scope.companyId)
  if (!connection) return reply.code(404).send({ error: 'Canal Evolution não encontrado.' })
  try {
    const token = decryptSecret(connection.access_token_encrypted)
    const state = await evolutionState(connection.external_account_id, token)
    if (state === 'open') return { status: 'connected', qrCode: null }
    return { status: 'pending', qrCode: await evolutionQr(connection.external_account_id, token) }
  } catch (error) {
    app.log.warn({ error, channelId: connection.channel_id }, 'Falha ao gerar QR Evolution')
    return reply.code(502).send({ error: 'Não foi possível gerar o QR Code. Tente novamente.' })
  }
})

app.post('/api/integrations/uazapi/request', { preHandler: authenticate }, async (request, reply) => {
  const scope = await companyScope(request, reply)
  if (!scope) return
  if (!['owner', 'manager', 'otimiza_admin'].includes(scope.role)) return reply.code(403).send({ error: 'Você não pode solicitar uma conexão.' })
  const { rows } = await query<{ plan: string; uses_automation: boolean }>(
    `SELECT plan, COALESCE((onboarding ->> 'usesOtimizaAutomation')::boolean, false) AS uses_automation
     FROM companies WHERE id = $1`, [scope.companyId],
  )
  const company = rows[0]
  if (!company || !(company.uses_automation || company.plan === 'automation')) {
    return reply.code(403).send({ error: 'Esta solicitação é exclusiva para o plano Automação da Otimiza AI.' })
  }
  const requestedAt = new Date().toISOString()
  await query(
    `UPDATE companies SET onboarding = jsonb_set(onboarding, '{uazapiConnectionRequestedAt}', to_jsonb($2::text), true), updated_at = now()
     WHERE id = $1`, [scope.companyId, requestedAt],
  )
  await query(
    `INSERT INTO audit_logs (company_id, actor_user_id, action, entity_type, entity_id, metadata)
     VALUES ($1, $2, 'uazapi_connection_requested', 'company', $1, '{}'::jsonb)`, [scope.companyId, scope.userId],
  )
  return reply.code(202).send({ requestedAt })
})

const chatbotScope = async (request: FastifyRequest, reply: FastifyReply) => {
  const scope = await companyScope(request, reply)
  if (!scope) return null
  const { rows } = await query<{ plan: string }>('SELECT plan FROM companies WHERE id = $1', [scope.companyId])
  if (!rows[0] || !(chatbotPlan(rows[0].plan) || scope.role === 'otimiza_admin')) {
    reply.code(403).send({ error: 'Este recurso está disponível no plano Chatbot.' })
    return null
  }
  return scope
}

const botColumns = 'is_active, welcome_message, fallback_message, off_hours_message, business_hours, bot_mode, catalog, price_replies_enabled, ai_enabled, promotion_message, promotion_in_welcome, handoff_on_fallback, locations, ask_city, location_message'
type BotSettingsRow = BotSettings & { ai_enabled: boolean; handoff_on_fallback: boolean }

const emptyBotSettings: BotSettingsRow = {
  is_active: false, welcome_message: '', fallback_message: '', off_hours_message: '', business_hours: defaultBusinessHours,
  bot_mode: 'always', catalog: [], price_replies_enabled: true, ai_enabled: true, promotion_message: '', promotion_in_welcome: false, handoff_on_fallback: false, locations: [], ask_city: false, location_message: '',
}

const loadBotSettings = async (companyId: string): Promise<BotSettingsRow> => {
  const { rows } = await query<BotSettingsRow>(`SELECT ${botColumns} FROM chatbot_settings WHERE company_id = $1`, [companyId])
  return rows[0] ?? emptyBotSettings
}

const loadBotRules = async (companyId: string) => {
  const { rows } = await query<{ id: string; name: string; trigger_type: 'keyword' | 'first_message'; trigger_value: string | null; response_text: string; is_active: boolean; position: number }>(
    'SELECT id, name, trigger_type, trigger_value, response_text, is_active, position FROM chatbot_rules WHERE company_id = $1 ORDER BY position, created_at', [companyId],
  )
  return rows
}

app.get('/api/chatbot', { preHandler: authenticate }, async (request, reply) => {
  const scope = await chatbotScope(request, reply)
  if (!scope) return
  const [settings, channels, rules] = await Promise.all([
    loadBotSettings(scope.companyId),
    query<{ id: string; name: string; phone_number: string | null; status: string; provider: string }>(`SELECT c.id, c.name, c.phone_number, c.status, wc.provider FROM whatsapp_channels c JOIN whatsapp_connections wc ON wc.channel_id = c.id WHERE c.company_id = $1 AND wc.provider IN ('uazapi', 'evolution') ORDER BY c.created_at DESC`, [scope.companyId]),
    loadBotRules(scope.companyId),
  ])
  return { settings, aiAvailable: openaiConfigured(), channels: channels.rows, rules }
})

const timeOfDay = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/)
const hoursPeriodSchema = z.object({ start: timeOfDay, end: timeOfDay })
// Expediente quebrado (07:00–11:00 e 13:00–17:00): períodos em ordem, sem se sobrepor. start/end guardam o primeiro início e o último fim.
const periodsAreValid = (periods: Array<{ start: string; end: string }>) => periods.every((period, index) => period.start < period.end && (index === 0 || period.start >= periods[index - 1].end))
const businessHoursSchema = z.object({ enabled: z.boolean(), days: z.array(z.number().int().min(0).max(6)).max(7), start: timeOfDay, end: timeOfDay, periods: z.array(hoursPeriodSchema).min(1).max(4).optional() })
  .refine((value) => !value.enabled || value.days.length > 0, { message: 'Escolha pelo menos um dia de atendimento.' })
  .refine((value) => !value.enabled || periodsAreValid(value.periods ?? [{ start: value.start, end: value.end }]), { message: 'Confira os horários: cada período precisa começar antes de terminar, e o seguinte só pode começar depois do anterior.' })
  .transform((value) => {
    const periods = value.periods ?? [{ start: value.start, end: value.end }]
    return { ...value, start: periods[0].start, end: periods[periods.length - 1].end, periods }
  })
const catalogSchema = z.array(z.object({
  name: z.string().trim().min(1).max(80),
  price: z.coerce.number().min(0).max(10_000_000).nullable(),
  description: z.string().trim().max(400).optional(),
})).max(60)
// Unidade que atende uma cidade. O telefone é guardado só com dígitos e DDI (5585999990001), pronto para o link wa.me.
const locationsSchema = z.array(z.object({
  id: z.string().trim().min(1).max(60),
  city: z.string().trim().min(2, 'Informe o nome de cada cidade.').max(80),
  aliases: z.array(z.string().trim().min(2).max(60)).max(20).default([]),
  phone: z.string().transform((value) => internationalPhone(value)).refine((value) => /^55\d{10,11}$/.test(value), { message: 'Confira o WhatsApp de cada unidade: use DDD e número, como (85) 99999-9999.' }),
  label: z.string().trim().max(80).optional(),
})).max(50, 'No máximo 50 cidades.').refine((items) => new Set(items.map((item) => item.id)).size === items.length, { message: 'Cidades repetidas na lista.' })
const botSettingsFields = {
  locations: locationsSchema.optional(),
  askCity: z.boolean().optional(),
  locationMessage: z.string().max(500).optional(),
  welcomeMessage: z.string().max(2000).optional(),
  fallbackMessage: z.string().max(2000).optional(),
  offHoursMessage: z.string().max(2000).optional(),
  businessHours: businessHoursSchema.optional(),
  botMode: z.enum(['always', 'outside_hours']).optional(),
  catalog: catalogSchema.optional(),
  priceRepliesEnabled: z.boolean().optional(),
  promotionMessage: z.string().max(2000).optional(),
  promotionInWelcome: z.boolean().optional(),
}
const chatbotSettingsSchema = z.object({ isActive: z.boolean(), aiEnabled: z.boolean().optional(), handoffOnFallback: z.boolean().optional(), ...botSettingsFields })
const clean = (value: string | undefined) => value?.trim() || null

app.put('/api/chatbot/settings', { preHandler: authenticate }, async (request, reply) => {
  const scope = await chatbotScope(request, reply)
  if (!scope) return
  const parsed = chatbotSettingsSchema.safeParse(request.body)
  if (!parsed.success) return reply.code(400).send({ error: parsed.error.issues[0]?.message ?? 'Configuração do chatbot inválida.' })
  const input = parsed.data
  const { rows } = await query(
    `INSERT INTO chatbot_settings (company_id, is_active, welcome_message, fallback_message, off_hours_message, business_hours, bot_mode, catalog, price_replies_enabled, ai_enabled, promotion_message, promotion_in_welcome, handoff_on_fallback, locations, ask_city, location_message)
     VALUES ($1, $2, $3, $4, $5, COALESCE($6::jsonb, '{"enabled":false,"days":[1,2,3,4,5],"start":"08:00","end":"18:00","periods":[{"start":"08:00","end":"12:00"},{"start":"14:00","end":"18:00"}]}'::jsonb), COALESCE($7::text, 'always'), COALESCE($8::jsonb, '[]'::jsonb), COALESCE($9::boolean, true), COALESCE($10::boolean, true), $11, COALESCE($12::boolean, false), COALESCE($13::boolean, false), COALESCE($14::jsonb, '[]'::jsonb), COALESCE($15::boolean, false), $16::text)
     ON CONFLICT (company_id) DO UPDATE SET is_active = EXCLUDED.is_active, welcome_message = EXCLUDED.welcome_message, fallback_message = EXCLUDED.fallback_message, off_hours_message = EXCLUDED.off_hours_message,
       business_hours = COALESCE($6::jsonb, chatbot_settings.business_hours), bot_mode = COALESCE($7::text, chatbot_settings.bot_mode), catalog = COALESCE($8::jsonb, chatbot_settings.catalog),
       price_replies_enabled = COALESCE($9::boolean, chatbot_settings.price_replies_enabled), ai_enabled = COALESCE($10::boolean, chatbot_settings.ai_enabled), promotion_message = EXCLUDED.promotion_message,
       promotion_in_welcome = COALESCE($12::boolean, chatbot_settings.promotion_in_welcome), handoff_on_fallback = COALESCE($13::boolean, chatbot_settings.handoff_on_fallback),
       locations = COALESCE($14::jsonb, chatbot_settings.locations), ask_city = COALESCE($15::boolean, chatbot_settings.ask_city), location_message = COALESCE($16::text, chatbot_settings.location_message), updated_at = now()
     RETURNING ${botColumns}`,
    [scope.companyId, input.isActive, clean(input.welcomeMessage), clean(input.fallbackMessage), clean(input.offHoursMessage), input.businessHours ? JSON.stringify(input.businessHours) : null, input.botMode ?? null, input.catalog ? JSON.stringify(input.catalog) : null, input.priceRepliesEnabled ?? null, input.aiEnabled ?? null, clean(input.promotionMessage), input.promotionInWelcome ?? null, input.handoffOnFallback ?? null, input.locations ? JSON.stringify(input.locations) : null, input.askCity ?? null, input.locationMessage ?? null],
  )
  return rows[0]
})

const chatbotRuleSchema = z.object({
  name: z.string().trim().min(2).max(100),
  triggerType: z.enum(['keyword', 'first_message']).default('keyword'),
  triggerValue: z.string().max(400).optional(),
  responseText: z.string().trim().min(1).max(2000),
})
app.post('/api/chatbot/rules', { preHandler: authenticate }, async (request, reply) => {
  const scope = await chatbotScope(request, reply)
  if (!scope) return
  const parsed = chatbotRuleSchema.safeParse(request.body)
  if (!parsed.success) return reply.code(400).send({ error: 'Preencha o nome e a resposta do assunto.' })
  const input = parsed.data
  if (input.triggerType === 'keyword' && !splitKeywords(input.triggerValue ?? '').length) return reply.code(400).send({ error: 'Informe pelo menos uma palavra que o cliente costuma usar.' })
  const { rows } = await query(
    `INSERT INTO chatbot_rules (company_id, channel_id, name, trigger_type, trigger_value, response_text, position)
     VALUES ($1, NULL, $2, $3, $4, $5, (SELECT COALESCE(max(position), 0) + 1 FROM chatbot_rules WHERE company_id = $1))
     RETURNING id, name, trigger_type, trigger_value, response_text, is_active, position`, [scope.companyId, input.name, input.triggerType, clean(input.triggerValue), input.responseText],
  )
  return reply.code(201).send(rows[0])
})

app.put('/api/chatbot/rules/:ruleId', { preHandler: authenticate }, async (request, reply) => {
  const scope = await chatbotScope(request, reply)
  if (!scope) return
  const params = z.object({ ruleId: z.string().uuid() }).safeParse(request.params)
  const parsed = chatbotRuleSchema.partial().extend({ isActive: z.boolean().optional() }).safeParse(request.body)
  if (!params.success || !parsed.success) return reply.code(400).send({ error: 'Assunto inválido.' })
  const input = parsed.data
  if (input.triggerValue !== undefined && !splitKeywords(input.triggerValue).length) return reply.code(400).send({ error: 'Informe pelo menos uma palavra que o cliente costuma usar.' })
  const { rows } = await query(
    `UPDATE chatbot_rules SET name = COALESCE($3, name), trigger_value = COALESCE($4, trigger_value), response_text = COALESCE($5, response_text), is_active = COALESCE($6, is_active), updated_at = now()
     WHERE id = $1 AND company_id = $2 RETURNING id, name, trigger_type, trigger_value, response_text, is_active, position`,
    [params.data.ruleId, scope.companyId, input.name ?? null, input.triggerValue === undefined ? null : clean(input.triggerValue), input.responseText ?? null, input.isActive ?? null],
  )
  if (!rows[0]) return reply.code(404).send({ error: 'Assunto não encontrado.' })
  return rows[0]
})

app.delete('/api/chatbot/rules/:ruleId', { preHandler: authenticate }, async (request, reply) => {
  const scope = await chatbotScope(request, reply)
  if (!scope) return
  const params = z.object({ ruleId: z.string().uuid() }).safeParse(request.params)
  if (!params.success) return reply.code(400).send({ error: 'Regra inválida.' })
  await query('DELETE FROM chatbot_rules WHERE id = $1 AND company_id = $2', [params.data.ruleId, scope.companyId])
  return reply.code(204).send()
})

// Simulador: mostra o que o bot responderia, inclusive com alterações ainda não salvas.
app.post('/api/chatbot/test', { preHandler: authenticate, config: { rateLimit: { max: 60, timeWindow: '1 minute' } } }, async (request, reply) => {
  const scope = await chatbotScope(request, reply)
  if (!scope) return
  const parsed = z.object({ message: z.string().max(1000), firstMessage: z.boolean().default(false), at: z.string().datetime().optional(), asPhone: z.string().max(30).optional(), draft: z.object(botSettingsFields).optional() }).safeParse(request.body)
  if (!parsed.success) return reply.code(400).send({ error: parsed.error.issues[0]?.message ?? 'Mensagem de teste inválida.' })
  const saved = await loadBotSettings(scope.companyId)
  const draft = parsed.data.draft ?? {}
  const settings: BotSettings = {
    ...saved,
    is_active: true,
    ...(draft.welcomeMessage !== undefined ? { welcome_message: clean(draft.welcomeMessage) } : {}),
    ...(draft.fallbackMessage !== undefined ? { fallback_message: clean(draft.fallbackMessage) } : {}),
    ...(draft.offHoursMessage !== undefined ? { off_hours_message: clean(draft.offHoursMessage) } : {}),
    ...(draft.businessHours ? { business_hours: draft.businessHours } : {}),
    ...(draft.botMode ? { bot_mode: draft.botMode } : {}),
    ...(draft.catalog ? { catalog: draft.catalog } : {}),
    ...(draft.priceRepliesEnabled !== undefined ? { price_replies_enabled: draft.priceRepliesEnabled } : {}),
    ...(draft.promotionMessage !== undefined ? { promotion_message: clean(draft.promotionMessage) } : {}),
    ...(draft.promotionInWelcome !== undefined ? { promotion_in_welcome: draft.promotionInWelcome } : {}),
    ...(draft.locations ? { locations: draft.locations } : {}),
    ...(draft.askCity !== undefined ? { ask_city: draft.askCity } : {}),
    ...(draft.locationMessage !== undefined ? { location_message: draft.locationMessage } : {}),
  }
  const rules = (await loadBotRules(scope.companyId)).filter((rule) => rule.is_active)
  const now = parsed.data.at ? new Date(parsed.data.at) : new Date()
  // asPhone: testar "como se fosse" o número de uma das unidades (ele não manda o cliente para si mesmo).
  const choice = chooseBotReply({ settings, rules, text: parsed.data.message, isFirstMessage: parsed.data.firstMessage, now, ownPhone: parsed.data.asPhone || null })
  const withinHours = isWithinBusinessHours(settings.business_hours, now)
  const silentReason = choice ? null : settings.bot_mode === 'outside_hours' && settings.business_hours.enabled && withinHours ? 'inside_hours' : 'nothing_matched'
  return { reply: choice?.text ?? null, source: choice?.source ?? 'silent', ruleName: rules.find((rule) => rule.id === choice?.ruleId)?.name ?? null, withinHours, silentReason }
})

const safeEqual = (a: string, b: string) => {
  const first = Buffer.from(a)
  const second = Buffer.from(b)
  return first.length === second.length && timingSafeEqual(first, second)
}

const record = (value: unknown): Record<string, unknown> => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}

const uazapiTimestamp = (value: unknown) => {
  const numeric = Number(value)
  if (!Number.isFinite(numeric) || numeric <= 0) return new Date()
  return new Date(numeric > 10_000_000_000 ? numeric : numeric * 1000)
}

const ensureInboundOpportunity = async ({ companyId, channelId, contactId, title, source }: { companyId: string; channelId: string; contactId: string; title: string; source: string }) => {
  const stage = await getStage(companyId)
  await query(
    `INSERT INTO opportunities (company_id, pipeline_id, stage_id, contact_id, channel_id, title, source, last_activity_at)
     SELECT $1, $2, $3, $4, $5, $6, $7, now()
     WHERE NOT EXISTS (
       SELECT 1 FROM opportunities WHERE company_id = $1 AND contact_id = $4
     )`,
    [companyId, stage.pipeline_id, stage.id, contactId, channelId, title, source],
  )
}

const saveWhatsAppMessage = async (connection: { id: string; company_id: string; channel_id: string }, payload: Record<string, unknown>) => {
  const data = record(payload.data ?? payload.message ?? payload)
  const key = record(data.key)
  const message = record(data.message)
  const remoteCandidates = [key.remoteJid, key.remoteJidAlt, data.remoteJid, data.chatid, data.chatId, data.from, data.number]
    .filter((value): value is string => typeof value === 'string' && value.length > 0)
  const remoteId = remoteCandidates.find((value) => value.endsWith('@s.whatsapp.net') || value.endsWith('@c.us'))
    ?? remoteCandidates.find((value) => !value.endsWith('@lid')) ?? ''
  const isGroup = Boolean(data.wa_isGroup ?? data.isGroup) || remoteId.endsWith('@g.us') || remoteId.endsWith('@broadcast')
  const phone = remoteId.split('@')[0].replace(/\D/g, '')
  const externalId = String(key.id ?? data.id ?? data.messageId ?? '')
  if (!phone || phone.length < 8 || !externalId || isGroup) return false
  const fromMe = Boolean(key.fromMe ?? data.fromMe ?? data.from_me)
  // Em mensagens enviadas por nós, o pushName é o nome do dono do número conectado, não o do contato.
  const pushName = fromMe ? null : String(data.pushName ?? data.push_name ?? data.senderName ?? data.name ?? '') || null
  const body = pickText(data.text) ?? pickText(message) ?? pickText(data.content)
  const messageType = String(data.type ?? data.messageType ?? Object.keys(message)[0] ?? 'text')
  const sentAt = uazapiTimestamp(data.timestamp ?? data.messageTimestamp ?? key.timestamp)
  const contact = await query<{ id: string }>(
    `INSERT INTO contacts (company_id, phone_e164, name, first_source, last_source)
     VALUES ($1, $2, $3, 'WhatsApp', 'WhatsApp')
     ON CONFLICT (company_id, phone_e164) DO UPDATE SET name = COALESCE(EXCLUDED.name, contacts.name), last_seen_at = now(), updated_at = now()
     RETURNING id`, [connection.company_id, phone, pushName],
  )
  await query('UPDATE opportunities SET last_activity_at = GREATEST(COALESCE(last_activity_at, $3::timestamptz), LEAST($3::timestamptz, now())), updated_at = now() WHERE company_id = $1 AND contact_id = $2', [connection.company_id, contact.rows[0].id, sentAt])
  if (!fromMe) await ensureInboundOpportunity({ companyId: connection.company_id, channelId: connection.channel_id, contactId: contact.rows[0].id, title: pushName ?? `Lead ${phone}`, source: 'WhatsApp' })
  const conversation = await query<{ id: string }>(
    `INSERT INTO conversations (company_id, channel_id, contact_id, external_id, last_message_at)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (channel_id, external_id) DO UPDATE SET last_message_at = GREATEST(COALESCE(conversations.last_message_at, EXCLUDED.last_message_at), EXCLUDED.last_message_at), updated_at = now()
     RETURNING id`, [connection.company_id, connection.channel_id, contact.rows[0].id, remoteId, sentAt],
  )
  const firstContent = record(message[Object.keys(message).find((name) => name !== 'messageContextInfo' && typeof message[name] === 'object') ?? ''])
  const context = record(data.contextInfo ?? firstContent.contextInfo)
  const quotedExternalId = typeof context.stanzaId === 'string' && context.stanzaId ? context.stanzaId : null
  let quotedText = quotedExternalId ? pickText(context.quotedMessage) : null
  let quotedFrom: 'customer' | 'us' | null = null
  if (quotedExternalId) {
    const original = await query<{ direction: string; body: string | null }>('SELECT direction, body FROM messages WHERE conversation_id = $1 AND external_id = $2', [conversation.rows[0].id, quotedExternalId])
    if (original.rows[0]) { quotedFrom = original.rows[0].direction === 'outbound' ? 'us' : 'customer'; quotedText = original.rows[0].body ?? quotedText }
  }
  const insertedMessage = await query<{ id: string }>(
    `INSERT INTO messages (company_id, conversation_id, external_id, direction, message_type, body, sent_at, raw_payload, sent_by, delivery_status, quoted_external_id, quoted_text, quoted_from)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10, $11, $12, $13)
     ON CONFLICT (conversation_id, external_id) DO NOTHING RETURNING id`,
    [connection.company_id, conversation.rows[0].id, externalId, fromMe ? 'outbound' : 'inbound', messageType, body, sentAt, JSON.stringify(payload), fromMe ? null : 'customer', fromMe ? 'sent' : null, quotedExternalId, quotedText?.slice(0, 500) ?? null, quotedFrom],
  )
  if (insertedMessage.rows[0]) publishChat(connection.company_id, conversation.rows[0].id)
  return { inbound: !fromMe, isNew: Boolean(insertedMessage.rows[0]), body, phone, conversationId: conversation.rows[0].id, messageId: insertedMessage.rows[0]?.id ?? null, externalId, messageType, data, sentAt }
}

const uploadsDir = resolve(process.env.UPLOADS_DIR ?? join(process.cwd(), 'uploads'))
const maxMediaBytes = 16 * 1024 * 1024
const mediaExtensions: Record<string, string> = { 'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp', 'image/gif': '.gif', 'audio/ogg': '.ogg', 'audio/mpeg': '.mp3', 'audio/mp4': '.m4a', 'audio/webm': '.webm', 'video/mp4': '.mp4', 'video/webm': '.webm', 'application/pdf': '.pdf' }

const saveMediaFile = async (companyId: string, base64: string, mimeType: string, fileName: string | null) => {
  const buffer = Buffer.from(base64, 'base64')
  if (!buffer.length || buffer.length > maxMediaBytes) throw new Error('MEDIA_SIZE')
  const baseMime = mimeType.split(';')[0].trim().toLowerCase()
  const extension = mediaExtensions[baseMime] ?? (fileName?.match(/\.[a-z0-9]{1,8}$/i)?.[0].toLowerCase() ?? '.bin')
  const relativePath = join(companyId, `${randomUUID()}${extension}`)
  await mkdir(join(uploadsDir, companyId), { recursive: true })
  await writeFile(join(uploadsDir, relativePath), buffer)
  return relativePath
}

const mediaKinds: Record<string, 'image' | 'audio' | 'video' | 'document' | 'sticker'> = { imageMessage: 'image', audioMessage: 'audio', videoMessage: 'video', documentMessage: 'document', documentWithCaptionMessage: 'document', stickerMessage: 'sticker', image: 'image', audio: 'audio', ptt: 'audio', video: 'video', document: 'document', sticker: 'sticker' }

const recentApiMessages = new Map<string, number>()
const markApiMessage = (externalId: string) => {
  const now = Date.now()
  recentApiMessages.set(externalId, now)
  for (const [id, at] of recentApiMessages) if (now - at > 120_000) recentApiMessages.delete(id)
}
const wasApiMessage = (externalId: string) => recentApiMessages.has(externalId)
const BOT_PAUSE_AFTER_HUMAN = `now() + interval '12 hours'`

type EvolutionConnection = { id: string; company_id: string; channel_id: string; provider: string; external_account_id: string | null; access_token_encrypted: string | null }

const attachInboundMedia = async (connection: EvolutionConnection, incoming: { messageId: string | null; externalId: string; messageType: string; conversationId: string; data: Record<string, unknown> }) => {
  if (!incoming.messageId) return null
  const message = record(incoming.data.message)
  const kind = mediaKinds[incoming.messageType] ?? mediaKinds[Object.keys(message)[0] ?? '']
  if (!kind) return null
  const inner = record(message[Object.keys(message).find((key) => key in mediaKinds) ?? ''])
  let base64 = typeof message.base64 === 'string' ? message.base64 : typeof incoming.data.base64 === 'string' ? incoming.data.base64 : null
  let mimeType = typeof inner.mimetype === 'string' ? inner.mimetype : null
  let fileName = typeof inner.fileName === 'string' ? inner.fileName : null
  if (!base64 && connection.provider === 'evolution' && connection.external_account_id && connection.access_token_encrypted) {
    const fetched = await evolutionMediaBase64(connection.external_account_id, decryptSecret(connection.access_token_encrypted), incoming.externalId)
    if (fetched) { base64 = fetched.base64; mimeType = fetched.mimetype ?? mimeType; fileName = fetched.fileName ?? fileName }
  }
  if (!base64) return null
  const mime = (mimeType ?? (kind === 'image' ? 'image/jpeg' : kind === 'audio' ? 'audio/ogg' : kind === 'video' ? 'video/mp4' : 'application/octet-stream')).trim()
  const path = await saveMediaFile(connection.company_id, base64.replace(/^data:[^;]+;base64,/, ''), mime, fileName)
  await query('UPDATE messages SET media_path = $2, media_mime = $3, media_name = $4, message_type = $5 WHERE id = $1', [incoming.messageId, path, mime, fileName, kind])
  publishChat(connection.company_id, incoming.conversationId)
  if (kind !== 'audio' || !(await aiEnabledFor(connection.company_id))) return null
  const transcript = await transcribeAudio(Buffer.from(base64.replace(/^data:[^;]+;base64,/, ''), 'base64'), mime, fileName ?? 'audio.ogg').catch((error) => { app.log.error({ err: error, connectionId: connection.id }, 'Falha ao transcrever áudio'); return null })
  if (!transcript) return null
  await query('UPDATE messages SET transcript = $2 WHERE id = $1', [incoming.messageId, transcript])
  publishChat(connection.company_id, incoming.conversationId)
  return transcript
}

const handleHumanOnPhone = async (companyId: string, incoming: { messageId: string | null; externalId: string; conversationId: string }) => {
  await new Promise((done) => setTimeout(done, 2500))
  if (wasApiMessage(incoming.externalId)) return
  if (incoming.messageId) {
    const marked = await query(`UPDATE messages SET sent_by = 'phone' WHERE id = $1 AND sent_by IS NULL`, [incoming.messageId])
    if (!marked.rowCount) return
  }
  await query(`UPDATE conversations SET bot_paused_until = ${BOT_PAUSE_AFTER_HUMAN}, updated_at = now() WHERE id = $1`, [incoming.conversationId])
  publishChat(companyId, incoming.conversationId)
}

// Pedidos que precisam de uma pessoa ficam no lead (reunião/horário e "chamar atendente") para o usuário do CRM decidir.
const recordLeadRequest = async (companyId: string, conversationId: string, kind: 'meeting' | 'handoff', customerText: string | null, requestedWhen: string | null) => {
  const lead = await query<{ id: string }>(
    `SELECT o.id FROM conversations c JOIN opportunities o ON o.company_id = c.company_id AND o.contact_id = c.contact_id
     WHERE c.id = $1 AND c.company_id = $2 ORDER BY o.updated_at DESC LIMIT 1`, [conversationId, companyId],
  )
  await query(
    `INSERT INTO lead_requests (company_id, opportunity_id, conversation_id, kind, customer_text, requested_when)
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (conversation_id, kind) WHERE status = 'pending' DO UPDATE SET
       customer_text = EXCLUDED.customer_text, requested_when = COALESCE(EXCLUDED.requested_when, lead_requests.requested_when),
       opportunity_id = COALESCE(lead_requests.opportunity_id, EXCLUDED.opportunity_id), updated_at = now()`,
    [companyId, lead.rows[0]?.id ?? null, conversationId, kind, customerText, requestedWhen],
  )
  publishChat(companyId, conversationId)
}

// Vale para qualquer conta, com o chatbot ligado ou não: se o cliente pediu reunião ou deu um horário, o lead mostra.
const noteCustomerRequest = async (companyId: string, conversationId: string, text: string | null) => {
  if (!text?.trim()) return
  const meeting = detectMeetingRequest(text)
  if (meeting) await recordLeadRequest(companyId, conversationId, 'meeting', text.trim().slice(0, 500), meeting.when)
  if (wantsHuman(text)) await recordLeadRequest(companyId, conversationId, 'handoff', text.trim().slice(0, 500), null)
}

const unheardAudioReply ='Recebi seu áudio, mas não consegui ouvi-lo agora 😕 Pode escrever sua dúvida em texto, por favor?'

type BotConnection = { id: string; company_id: string; channel_id: string; provider: string; external_account_id?: string | null; access_token_encrypted: string | null; metadata: unknown }
type BotIncoming = { body: string | null; phone: string; conversationId: string; unheardAudio?: boolean; messageType?: string; sentAt?: Date; receivedAt?: Date }

// Uma conversa por vez: duas mensagens que chegam juntas não geram duas respostas ao mesmo tempo.
const botLocks = new Map<string, Promise<void>>()
const sendChatbotResponse = async (connection: BotConnection, incoming: BotIncoming) => {
  const receivedAt = incoming.receivedAt ?? new Date()
  const gate = botGate({ messageType: incoming.messageType ?? 'conversation', body: incoming.body, sentAt: incoming.sentAt ?? receivedAt })
  if (!gate.answer) { app.log.info({ connectionId: connection.id, reason: gate.reason, messageType: incoming.messageType }, 'Chatbot não responde a esta mensagem'); return }
  const previous = botLocks.get(incoming.conversationId) ?? Promise.resolve()
  const turn = previous.catch(() => undefined).then(() => answerWithChatbot(connection, incoming, receivedAt, gate.allowFallback))
  botLocks.set(incoming.conversationId, turn)
  try { await turn } finally { if (botLocks.get(incoming.conversationId) === turn) botLocks.delete(incoming.conversationId) }
}

const answerWithChatbot = async (connection: BotConnection, incoming: BotIncoming, receivedAt: Date, allowFallback: boolean) => {
  const metadata = record(connection.metadata)
  const serverUrl = typeof metadata.serverUrl === 'string' ? metadata.serverUrl.replace(/\/$/, '') : ''
  if (!connection.access_token_encrypted) return
  if (connection.provider === 'uazapi' && !serverUrl) return
  if (connection.provider === 'evolution' && !connection.external_account_id) return
  const settings = await loadBotSettings(connection.company_id)
  if (!settings.is_active) return
  const paused = await query<{ paused: boolean }>(`SELECT (bot_paused_until IS NOT NULL AND bot_paused_until > now()) AS paused FROM conversations WHERE id = $1`, [incoming.conversationId])
  if (paused.rows[0]?.paused) return
  // Se o bot (ou uma pessoa, pelo CRM) já respondeu depois que esta mensagem chegou, não responde de novo.
  const answeredSince = await query(`SELECT 1 FROM messages WHERE conversation_id = $1 AND direction = 'outbound' AND created_at >= $2 LIMIT 1`, [incoming.conversationId, receivedAt])
  if (answeredSince.rowCount) return
  const hasLocations = (settings.locations ?? []).length > 0
  const [{ rows: countRows }, rules, ownChannel, sentLocations] = await Promise.all([
    query<{ total: string }>(`SELECT count(*)::text AS total FROM messages WHERE conversation_id = $1 AND direction = 'inbound'`, [incoming.conversationId]),
    loadBotRules(connection.company_id).then((all) => all.filter((rule) => rule.is_active)),
    hasLocations ? query<{ phone_number: string | null }>('SELECT phone_number FROM whatsapp_channels WHERE id = $1', [connection.channel_id]) : Promise.resolve({ rows: [] as Array<{ phone_number: string | null }> }),
    // Unidades que o bot já indicou nesta conversa nas últimas 24 horas: não repete o mesmo link.
    hasLocations ? query<{ location_id: string }>(
      `SELECT DISTINCT loc AS location_id FROM messages m,
         jsonb_array_elements_text(CASE WHEN jsonb_typeof(m.raw_payload -> 'locationIds') = 'array' THEN m.raw_payload -> 'locationIds' ELSE '[]'::jsonb END) AS loc
       WHERE m.conversation_id = $1 AND m.sent_by = 'bot' AND m.sent_at > now() - interval '24 hours'`, [incoming.conversationId],
    ) : Promise.resolve({ rows: [] as Array<{ location_id: string }> }),
  ])
  const normalChoice = chooseBotReply({
    settings, rules, text: incoming.body ?? '', isFirstMessage: Number(countRows[0]?.total ?? 0) === 1,
    ownPhone: ownChannel.rows[0]?.phone_number ?? null, sentLocationIds: sentLocations.rows.map((row) => row.location_id),
  })
  // Áudio que não pôde ser transcrito não é "frase sem sentido": pede o texto, em vez de mandar o "não entendi".
  const choice: { text: string; ruleId?: string; locationIds?: string[] } | null = normalChoice && incoming.unheardAudio ? { text: unheardAudioReply } : normalChoice
  if (!choice) return
  // Foto, vídeo, documento ou localização sem texto não merece um "não entendi".
  if (!allowFallback && normalChoice?.source === 'fallback') return
  // Não repete a mesma resposta (aviso de fora do horário, "não entendi", "recebi seu áudio"...) para quem manda várias mensagens seguidas.
  const replySource = incoming.unheardAudio ? 'fallback' : normalChoice?.source ?? 'fallback'
  const recentBot = await query<{ body: string | null; sent_at: string }>(`SELECT body, sent_at FROM messages WHERE conversation_id = $1 AND sent_by = 'bot' AND sent_at > now() - interval '6 hours' ORDER BY sent_at DESC LIMIT 20`, [incoming.conversationId])
  if (isRepeatedReply(choice.text, replySource, recentBot.rows)) return
  const responseText = choice.text
  const rule = choice.ruleId ? { id: choice.ruleId } : undefined
  let sentExternalId: string | null = null
  if (connection.provider === 'evolution') {
    sentExternalId = evolutionMessageId(await evolutionSendText(connection.external_account_id!, decryptSecret(connection.access_token_encrypted), incoming.phone, responseText))
    if (sentExternalId) markApiMessage(sentExternalId)
  } else {
    const response = await fetch(`${serverUrl}/send/text`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', token: decryptSecret(connection.access_token_encrypted) },
      body: JSON.stringify({ number: incoming.phone, text: responseText }),
      signal: AbortSignal.timeout(10_000),
    })
    if (!response.ok) throw new Error(`UAZAPI respondeu ${response.status} ao enviar mensagem do chatbot`)
  }
  await query(
    `INSERT INTO messages (company_id, conversation_id, external_id, direction, message_type, body, sent_at, raw_payload, sent_by)
     VALUES ($1, $2, $3, 'outbound', 'text', $4, now(), $5::jsonb, 'bot')
     ON CONFLICT (conversation_id, external_id) DO UPDATE SET sent_by = 'bot', raw_payload = EXCLUDED.raw_payload`,
    [connection.company_id, incoming.conversationId, sentExternalId ?? `chatbot:${randomUUID()}`, responseText, JSON.stringify({ source: 'chatbot', ruleId: rule?.id ?? null, ...(choice.locationIds?.length ? { locationIds: choice.locationIds } : {}) })],
  )
  // "Vou chamar um especialista" só é verdade se alguém for avisado: o bot para nesta conversa e o lead mostra o pedido.
  // Quem pede um atendente pelo nome também passa para uma pessoa, com a opção ligada ou não.
  if (normalChoice?.source === 'human' || (settings.handoff_on_fallback && normalChoice?.source === 'fallback' && !incoming.unheardAudio)) {
    await query(`UPDATE conversations SET bot_paused_until = ${BOT_PAUSE_AFTER_HUMAN}, updated_at = now() WHERE id = $1`, [incoming.conversationId])
    await recordLeadRequest(connection.company_id, incoming.conversationId, 'handoff', incoming.body?.trim().slice(0, 500) || null, null)
  }
  scheduleAnalysis(incoming.conversationId, (error) => app.log.error({ err: error }, 'Falha na análise por IA'))
  publishChat(connection.company_id, incoming.conversationId)
}

const metaSignatureValid = (request: FastifyRequest) => {
  const secret = process.env.META_APP_SECRET
  if (!secret) return config.nodeEnv !== 'production'
  const received = request.headers['x-hub-signature-256']
  const raw = (request as FastifyRequest & { rawBody?: Buffer }).rawBody
  if (typeof received !== 'string' || !raw) return false
  const expected = `sha256=${createHmac('sha256', secret).update(raw).digest('hex')}`
  return safeEqual(received, expected)
}

app.get('/webhooks/meta', async (request, reply) => {
  const queryString = request.query as Record<string, string | undefined>
  if (!config.metaVerifyToken || queryString['hub.mode'] !== 'subscribe' || !queryString['hub.verify_token'] || !safeEqual(queryString['hub.verify_token'], config.metaVerifyToken)) return reply.code(403).send()
  return reply.type('text/plain').send(queryString['hub.challenge'] ?? '')
})

app.post('/webhooks/meta', { config: { rawBody: true } }, async (request, reply) => {
  if (!metaSignatureValid(request)) return reply.code(401).send({ error: 'Assinatura Meta inválida.' })
  const payload = request.body as Record<string, unknown>
  const entries = Array.isArray(payload.entry) ? payload.entry as Array<Record<string, unknown>> : []
  for (const entry of entries) {
    const changes = Array.isArray(entry.changes) ? entry.changes as Array<Record<string, unknown>> : []
    for (const change of changes) {
      const value = change.value as Record<string, unknown> | undefined
      const metadata = value?.metadata as Record<string, string> | undefined
      const phoneNumberId = metadata?.phone_number_id
      if (!phoneNumberId) continue
      const connectionResult = await query<{ id: string; company_id: string; channel_id: string }>(
        `SELECT wc.id, c.company_id, wc.channel_id FROM whatsapp_connections wc JOIN whatsapp_channels c ON c.id = wc.channel_id
         WHERE wc.provider = 'meta_cloud' AND wc.phone_number_id = $1`, [phoneNumberId],
      )
      const connection = connectionResult.rows[0]
      if (!connection) continue
      const messages = Array.isArray(value?.messages) ? value.messages as Array<Record<string, unknown>> : []
      for (const message of messages) {
        const externalId = String(message.id ?? '')
        if (!externalId) continue
        const inserted = await query<{ id: string }>(
          `INSERT INTO integration_events (company_id, connection_id, provider, external_event_id, event_type, payload)
           VALUES ($1, $2, 'meta_cloud', $3, 'message', $4::jsonb)
           ON CONFLICT (provider, external_event_id) DO NOTHING RETURNING id`, [connection.company_id, connection.id, externalId, JSON.stringify(message)],
        )
        if (!inserted.rows[0]) continue
        const contacts = Array.isArray(value?.contacts) ? value.contacts as Array<Record<string, unknown>> : []
        const contactPayload = contacts.find((contact) => String(contact.wa_id ?? '') === String(message.from ?? ''))
        const phone = String(message.from ?? '')
        const contact = await query<{ id: string }>(
          `INSERT INTO contacts (company_id, phone_e164, name, first_source, last_source)
           VALUES ($1, $2, $3, 'WhatsApp', 'WhatsApp')
           ON CONFLICT (company_id, phone_e164) DO UPDATE SET name = COALESCE(EXCLUDED.name, contacts.name), last_seen_at = now(), updated_at = now()
           RETURNING id`, [connection.company_id, phone, String(contactPayload?.profile && (contactPayload.profile as Record<string, unknown>).name || '') || null],
        )
        await ensureInboundOpportunity({ companyId: connection.company_id, channelId: connection.channel_id, contactId: contact.rows[0].id, title: String(contactPayload?.profile && (contactPayload.profile as Record<string, unknown>).name || `Lead ${phone}`), source: 'WhatsApp' })
        const conversation = await query<{ id: string }>(
          `INSERT INTO conversations (company_id, channel_id, contact_id, external_id, last_message_at)
           VALUES ($1, $2, $3, $4, now())
           ON CONFLICT (channel_id, external_id) DO UPDATE SET last_message_at = now(), updated_at = now()
           RETURNING id`, [connection.company_id, connection.channel_id, contact.rows[0].id, phone],
        )
        const body = typeof message.text === 'object' && message.text ? String((message.text as Record<string, unknown>).body ?? '') : null
        await query(
          `INSERT INTO messages (company_id, conversation_id, external_id, direction, message_type, body, sent_at, raw_payload)
           VALUES ($1, $2, $3, 'inbound', $4, $5, to_timestamp($6), $7::jsonb)
           ON CONFLICT (conversation_id, external_id) DO NOTHING`,
          [connection.company_id, conversation.rows[0].id, externalId, String(message.type ?? 'text'), body, Number(message.timestamp ?? Math.floor(Date.now() / 1000)), JSON.stringify(message)],
        )
        await query('UPDATE whatsapp_connections SET last_event_at = now(), updated_at = now() WHERE id = $1', [connection.id])
      }
    }
  }
  return reply.code(200).send({ received: true })
})

app.post('/webhooks/uazapi/:connectionId', async (request, reply) => {
  const { connectionId } = request.params as { connectionId: string }
  const querySecret = (request.query as { secret?: string }).secret
  const sentSecret = request.headers['x-otimiza-webhook-secret'] ?? querySecret
  const { rows } = await query<{ id: string; company_id: string; channel_id: string; provider: string; webhook_secret: string; access_token_encrypted: string | null; metadata: unknown }>(
    `SELECT wc.id, c.company_id, wc.channel_id, wc.provider, wc.webhook_secret, wc.access_token_encrypted, wc.metadata FROM whatsapp_connections wc JOIN whatsapp_channels c ON c.id = wc.channel_id
     WHERE wc.id = $1 AND wc.provider = 'uazapi'`, [connectionId],
  )
  const connection = rows[0]
  if (!connection || typeof sentSecret !== 'string' || !safeEqual(sentSecret, connection.webhook_secret)) return reply.code(401).send({ error: 'Webhook não autorizado.' })
  const payload = request.body as Record<string, unknown>
  const externalEventId = String(payload.id ?? payload.event_id ?? createHmac('sha256', connection.webhook_secret).update(JSON.stringify(payload)).digest('hex'))
  await query(
    `INSERT INTO integration_events (company_id, connection_id, provider, external_event_id, event_type, payload)
     VALUES ($1, $2, 'uazapi', $3, $4, $5::jsonb) ON CONFLICT (provider, external_event_id) DO NOTHING`,
    [connection.company_id, connection.id, externalEventId, String(payload.event ?? 'event'), JSON.stringify(payload)],
  )
  const event = String(payload.event ?? payload.type ?? '').toLowerCase()
  if (event.includes('message') || record(payload.data ?? payload.message).key || record(payload.data ?? payload.message).message) {
    const incoming = await saveWhatsAppMessage(connection, payload)
    if (incoming && incoming.inbound && incoming.isNew) void noteCustomerRequest(connection.company_id, incoming.conversationId, incoming.body).catch((error) => app.log.error({ err: error }, 'Falha ao registrar pedido do cliente'))
    if (incoming && incoming.inbound && incoming.isNew) void sendChatbotResponse(connection, incoming).catch((error) => app.log.error(error, 'Não foi possível enviar resposta do chatbot'))
  }
  if (event.includes('connection')) {
    const status = String(record(payload.data).status ?? payload.status ?? '').toLowerCase()
    if (status) await query(`UPDATE whatsapp_channels SET status = $1, updated_at = now() WHERE id = $2`, [status.includes('connect') && !status.includes('disconnect') ? 'connected' : 'disconnected', connection.channel_id])
  }
  await query('UPDATE whatsapp_connections SET last_event_at = now(), updated_at = now() WHERE id = $1', [connection.id])
  return reply.code(202).send({ received: true })
})

app.post('/webhooks/evolution/:connectionId', { config: { logLevel: 'warn' } }, async (request, reply) => {
  const params = z.object({ connectionId: z.string().uuid() }).safeParse(request.params)
  if (!params.success) return reply.code(400).send({ error: 'Conexão inválida.' })
  const sentSecret = request.headers['x-otimiza-webhook-secret'] ?? (request.query as { secret?: string }).secret
  const { rows } = await query<{ id: string; company_id: string; channel_id: string; provider: string; external_account_id: string; webhook_secret: string; access_token_encrypted: string | null; metadata: unknown }>(
    `SELECT wc.id, c.company_id, wc.channel_id, wc.provider, wc.external_account_id, wc.webhook_secret, wc.access_token_encrypted, wc.metadata
     FROM whatsapp_connections wc JOIN whatsapp_channels c ON c.id = wc.channel_id
     WHERE wc.id = $1 AND wc.provider = 'evolution'`, [params.data.connectionId],
  )
  const connection = rows[0]
  if (!connection || typeof sentSecret !== 'string' || !safeEqual(sentSecret, connection.webhook_secret)) return reply.code(401).send({ error: 'Webhook não autorizado.' })
  const payload = record(request.body)
  if (payload.instance !== connection.external_account_id) return reply.code(403).send({ error: 'Instância inválida.' })
  // A Evolution informa o número do dono da instância em "sender". O CRM aprende o telefone do canal uma vez, sem pedir ao usuário;
  // o bot usa isso para não mandar o cliente para o próprio número. Ignora se for o mesmo número do contato da mensagem.
  const ownerDigits = /^(\d{8,15})@s\.whatsapp\.net$/.exec(String(payload.sender ?? ''))?.[1]
  const remoteDigits = String(record(record(payload.data).key).remoteJid ?? '').split('@')[0].replace(/\D/g, '')
  if (ownerDigits && ownerDigits !== remoteDigits) {
    await query(`UPDATE whatsapp_channels SET phone_number = $2, updated_at = now() WHERE id = $1 AND COALESCE(btrim(phone_number), '') = ''`, [connection.channel_id, ownerDigits])
      .catch((error) => app.log.warn({ err: error, connectionId: connection.id }, 'Não foi possível guardar o número do canal'))
  }
  const event = String(payload.event ?? '').toLowerCase().replace(/[^a-z]/g, '')
  const data = record(payload.data)
  // Grupos e status (@g.us / @broadcast) o CRM nunca usa: nem grava o evento, para não encher o banco nem atrasar o que importa.
  if (event === 'messagesupsert' || event === 'messagesupdate') {
    const jid = String(record(data.key).remoteJid ?? data.remoteJid ?? '')
    if (jid.endsWith('@g.us') || jid.endsWith('@broadcast')) return reply.code(200).send({ received: true, ignored: 'group' })
  }
  const messageId = String(record(data.key).id ?? data.id ?? '')
  const externalEventId = `${connection.id}:${event}:${messageId || createHmac('sha256', connection.webhook_secret).update(JSON.stringify(payload)).digest('hex')}`
  const inserted = await query<{ id: string }>(
    `INSERT INTO integration_events (company_id, connection_id, provider, external_event_id, event_type, payload)
     VALUES ($1, $2, 'evolution', $3, $4, $5::jsonb)
     ON CONFLICT (provider, external_event_id) DO UPDATE SET received_at = now() RETURNING id`,
    [connection.company_id, connection.id, externalEventId, event, JSON.stringify(payload)],
  )
  try {
    if (event === 'messagesupsert') {
      const incoming = await saveWhatsAppMessage(connection, payload)
      app.log.info({ connectionId: connection.id, event, saved: Boolean(incoming), isNew: incoming?.isNew, inbound: incoming?.inbound }, 'Evento Evolution processado')
      if (incoming && incoming.isNew) {
        const messageKeys = Object.keys(record(incoming.data.message))
        const isAudio = (mediaKinds[incoming.messageType] ?? mediaKinds[messageKeys.find((key) => key in mediaKinds) ?? '']) === 'audio'
        const media = attachInboundMedia(connection, incoming).catch((error) => { app.log.error({ err: error, connectionId: connection.id }, 'Falha ao baixar mídia Evolution'); return null })
        if (!incoming.inbound) void handleHumanOnPhone(connection.company_id, incoming).catch((error) => app.log.error({ err: error }, 'Falha ao pausar o chatbot'))
        if (incoming.inbound) {
          const receivedAt = new Date()
          void (async () => {
            const body = incoming.body ?? (isAudio ? await media : null)
            await noteCustomerRequest(connection.company_id, incoming.conversationId, body).catch((error) => app.log.error({ err: error }, 'Falha ao registrar pedido do cliente'))
            await sendChatbotResponse(connection, { ...incoming, body, unheardAudio: isAudio && !body, receivedAt })
          })().catch((error) => app.log.error({ err: error, connectionId: connection.id }, 'Falha no chatbot Evolution'))
        }
        if (Date.now() - incoming.sentAt.getTime() < 6 * 3_600_000) void media.finally(() => scheduleAnalysis(incoming.conversationId, (error) => app.log.error({ err: error }, 'Falha na análise por IA')))
      }
    } else if (event === 'messagesupdate') {
      const updates = Array.isArray(payload.data) ? payload.data : [payload.data]
      const statusMap: Record<string, 'sent' | 'delivered' | 'read' | 'failed'> = { SERVER_ACK: 'sent', DELIVERY_ACK: 'delivered', READ: 'read', PLAYED: 'read', ERROR: 'failed' }
      for (const raw of updates) {
        const item = record(raw)
        const externalId = String(item.keyId ?? record(item.key).id ?? item.messageId ?? '')
        const status = statusMap[String(item.status ?? record(item.update).status ?? '').toUpperCase()]
        if (!externalId || !status) continue
        const changed = await query<{ conversation_id: string }>(
          `UPDATE messages SET delivery_status = $3::text WHERE company_id = $1 AND external_id = $2 AND direction = 'outbound'
             AND CASE WHEN $3::text = 'failed' THEN delivery_status IS NULL OR delivery_status = 'sent'
                      ELSE (CASE delivery_status WHEN 'sent' THEN 1 WHEN 'delivered' THEN 2 WHEN 'read' THEN 3 ELSE 0 END) < (CASE $3::text WHEN 'sent' THEN 1 WHEN 'delivered' THEN 2 ELSE 3 END) END
           RETURNING conversation_id`, [connection.company_id, externalId, status],
        )
        if (changed.rows[0]) publishChat(connection.company_id, changed.rows[0].conversation_id)
      }
    } else if (event === 'connectionupdate') {
      const state = String(data.state ?? data.status ?? '').toLowerCase()
      const status = state === 'open' || state === 'connected' ? 'connected' : state === 'connecting' ? 'pending' : 'disconnected'
      await query(`UPDATE whatsapp_channels SET status = $1, updated_at = now() WHERE id = $2`, [status, connection.channel_id])
      if (status === 'connected') await query('UPDATE whatsapp_connections SET connected_at = COALESCE(connected_at, now()) WHERE id = $1', [connection.id])
    }
    await query('UPDATE integration_events SET processed_at = now(), error = NULL WHERE id = $1', [inserted.rows[0].id])
    await query('UPDATE whatsapp_connections SET last_event_at = now(), updated_at = now() WHERE id = $1', [connection.id])
    return reply.code(200).send({ received: true })
  } catch (error) {
    app.log.error({ err: error, connectionId: connection.id }, 'Falha ao processar evento Evolution')
    await query('UPDATE integration_events SET error = $2 WHERE id = $1', [inserted.rows[0].id, error instanceof Error ? error.message.slice(0, 300) : 'Erro inesperado'])
    return reply.code(500).send({ error: 'Não foi possível processar o evento.' })
  }
})

app.post('/webhooks/n8n/:companyId', async (request, reply) => {
  const { companyId } = request.params as { companyId: string }
  const configuredSecret = process.env.N8N_WEBHOOK_SECRET
  const sentSecret = request.headers['x-otimiza-n8n-secret']
  if (!configuredSecret || typeof sentSecret !== 'string' || !safeEqual(sentSecret, configuredSecret)) return reply.code(401).send({ error: 'Webhook não autorizado.' })
  const payload = request.body as Record<string, unknown>
  const externalEventId = String(payload.eventId ?? payload.event_id ?? '')
  const eventType = String(payload.event ?? '')
  if (!externalEventId || !eventType) return reply.code(400).send({ error: 'eventId e event são obrigatórios.' })
  const inserted = await query<{ id: string }>(
    `INSERT INTO integration_events (company_id, provider, external_event_id, event_type, payload)
     VALUES ($1, 'n8n', $2, $3, $4::jsonb) ON CONFLICT (provider, external_event_id) DO NOTHING RETURNING id`,
    [companyId, externalEventId, eventType, JSON.stringify(payload)],
  )
  if (!inserted.rows[0]) return reply.code(202).send({ received: true, duplicate: true })

  const contactInput = payload.contact as Record<string, unknown> | undefined
  const opportunityInput = payload.opportunity as Record<string, unknown> | undefined
  const saleInput = payload.sale as Record<string, unknown> | undefined
  const phone = String(contactInput?.phone ?? '').replace(/\D/g, '')
  let contactId: string | undefined
  let opportunityId: string | undefined
  if (phone) {
    const contact = await query<{ id: string }>(
      `INSERT INTO contacts (company_id, phone_e164, name, first_source, last_source)
       VALUES ($1, $2, $3, $4, $4)
       ON CONFLICT (company_id, phone_e164) DO UPDATE SET name = COALESCE(EXCLUDED.name, contacts.name), last_source = EXCLUDED.last_source, last_seen_at = now(), updated_at = now()
       RETURNING id`, [companyId, phone, String(contactInput?.name ?? '') || null, String(opportunityInput?.source ?? 'Automação')],
    )
    contactId = contact.rows[0].id
  }
  if (contactId && opportunityInput && ['lead_created', 'qualified', 'proposal_sent', 'sale_detected', 'sale_confirmed', 'lost'].includes(eventType)) {
    const pipeline = await query<{ id: string }>('SELECT id FROM pipelines WHERE company_id = $1 AND is_default = true LIMIT 1', [companyId])
    const suggestedStages: Record<string, string> = { lead_created: 'Novos leads', qualified: 'Qualificados', proposal_sent: 'Proposta enviada', sale_detected: 'Proposta enviada', sale_confirmed: 'Ganhos', lost: 'Perdidos' }
    const stage = await query<{ id: string }>(
      `SELECT ps.id FROM pipeline_stages ps JOIN pipelines p ON p.id = ps.pipeline_id
       WHERE p.id = $1 AND lower(ps.name) = lower($2) LIMIT 1`, [pipeline.rows[0].id, String(opportunityInput.stage ?? suggestedStages[eventType])],
    )
    if (stage.rows[0]) {
      const existing = await query<{ id: string }>(
        `SELECT id FROM opportunities WHERE company_id = $1 AND contact_id = $2
         ORDER BY updated_at DESC LIMIT 1`, [companyId, contactId],
      )
      if (existing.rows[0]) {
        const opportunity = await query<{ id: string }>(
          `UPDATE opportunities
           SET stage_id = $3, title = COALESCE($4, title), temperature = COALESCE($5, temperature),
               estimated_value = COALESCE($6, estimated_value), source = COALESCE($7, source),
               last_activity_at = now(), updated_at = now()
           WHERE id = $1 AND company_id = $2 RETURNING id`,
          [existing.rows[0].id, companyId, stage.rows[0].id, opportunityInput.title ? String(opportunityInput.title) : null, opportunityInput.temperature ? String(opportunityInput.temperature) : null, Number(opportunityInput.value ?? 0) || null, opportunityInput.source ? String(opportunityInput.source) : null],
        )
        opportunityId = opportunity.rows[0].id
      } else {
        const opportunity = await query<{ id: string }>(
          `INSERT INTO opportunities (company_id, pipeline_id, stage_id, contact_id, title, temperature, estimated_value, source, last_activity_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, now()) RETURNING id`,
          [companyId, pipeline.rows[0].id, stage.rows[0].id, contactId, String(opportunityInput.title ?? contactInput?.name ?? 'Nova oportunidade'), String(opportunityInput.temperature ?? 'new'), Number(opportunityInput.value ?? 0) || null, String(opportunityInput.source ?? 'Automação')],
        )
        opportunityId = opportunity.rows[0].id
      }
    }
  }
  if (saleInput && contactId && ['sale_detected', 'sale_confirmed'].includes(eventType)) {
    const amount = Number(saleInput.amount ?? opportunityInput?.value ?? 0)
    if (amount > 0) await query(
      `INSERT INTO sales (company_id, opportunity_id, contact_id, status, amount, evidence, confirmed_at)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, CASE WHEN $4 = 'confirmed' THEN now() ELSE NULL END)`,
      [companyId, opportunityId ?? null, contactId, eventType === 'sale_confirmed' ? 'confirmed' : 'detected', amount, JSON.stringify({ source: 'n8n', eventId: externalEventId })],
    )
  }
  await query('UPDATE integration_events SET processed_at = now() WHERE id = $1', [inserted.rows[0].id])
  return reply.code(202).send({ received: true, eventId: inserted.rows[0].id })
})

app.post('/webhooks/asaas', { config: { logLevel: 'warn' } }, async (request, reply) => {
  const sentToken = request.headers['asaas-access-token']
  if (!config.asaasWebhookToken || typeof sentToken !== 'string' || !safeEqual(sentToken, config.asaasWebhookToken)) {
    return reply.code(401).send({ error: 'Webhook não autorizado.' })
  }
  const payload = request.body as Record<string, unknown>
  const eventType = String(payload.event ?? '')
  const paymentPayload = record(payload.payment)
  const paymentId = typeof paymentPayload.id === 'string' ? paymentPayload.id : ''
  if (!paymentId) return reply.code(200).send({ received: true })

  const subscriptionId = typeof paymentPayload.subscription === 'string' ? paymentPayload.subscription : null
  const customerId = typeof paymentPayload.customer === 'string' ? paymentPayload.customer : null
  const externalReference = typeof paymentPayload.externalReference === 'string' ? paymentPayload.externalReference : null

  // Resolve a empresa em cascata: referência explícita primeiro, depois a assinatura, depois o cliente no Asaas.
  let companyId: string | null = null
  const referencedCompany = companyIdFromReference(externalReference)
  if (referencedCompany) {
    const byReference = await query<{ id: string }>('SELECT id FROM companies WHERE id = $1', [referencedCompany])
    companyId = byReference.rows[0]?.id ?? null
  }
  if (!companyId && subscriptionId) {
    const bySubscription = await query<{ company_id: string }>('SELECT company_id FROM billing_subscriptions WHERE asaas_subscription_id = $1', [subscriptionId])
    companyId = bySubscription.rows[0]?.company_id ?? null
  }
  if (!companyId && customerId) {
    const byCustomer = await query<{ company_id: string }>('SELECT company_id FROM billing_subscriptions WHERE asaas_customer_id = $1', [customerId])
    companyId = byCustomer.rows[0]?.company_id ?? null
  }
  if (!companyId) {
    app.log.warn({ eventType, paymentId }, 'Webhook do Asaas sem empresa correspondente.')
    return reply.code(200).send({ received: true })
  }

  const eventId = typeof payload.id === 'string' && payload.id ? payload.id : `${paymentId}:${eventType}`
  const inserted = await query<{ id: string }>(
    `INSERT INTO integration_events (company_id, provider, external_event_id, event_type, payload)
     VALUES ($1, 'asaas', $2, $3, $4::jsonb) ON CONFLICT (provider, external_event_id) DO NOTHING RETURNING id`,
    [companyId, eventId, eventType, JSON.stringify(payload)],
  )
  if (!inserted.rows[0]) return reply.code(200).send({ received: true, duplicate: true })

  const valueCents = Math.round(Number(paymentPayload.value ?? 0) * 100)
  const billingType = typeof paymentPayload.billingType === 'string' ? paymentPayload.billingType : null
  const dueDate = typeof paymentPayload.dueDate === 'string' ? paymentPayload.dueDate : null
  const invoiceUrl = typeof paymentPayload.invoiceUrl === 'string' ? paymentPayload.invoiceUrl : null
  const status = typeof paymentPayload.status === 'string' ? paymentPayload.status : eventType
  const paidAt = typeof paymentPayload.paymentDate === 'string' ? paymentPayload.paymentDate : null

  await query(
    `INSERT INTO billing_payments (company_id, asaas_payment_id, asaas_subscription_id, billing_type, value_cents, status, due_date, paid_at, invoice_url, raw)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb)
     ON CONFLICT (provider, asaas_payment_id) DO UPDATE SET
       status = EXCLUDED.status, due_date = EXCLUDED.due_date, paid_at = EXCLUDED.paid_at, invoice_url = EXCLUDED.invoice_url, raw = EXCLUDED.raw, updated_at = now()`,
    [companyId, paymentId, subscriptionId, billingType, valueCents, status, dueDate, paidAt, invoiceUrl, JSON.stringify(paymentPayload)],
  )

  // Estorno, chargeback, remoção ou reversão do pagamento que gerou a comissão desfazem a comissão (só dele, nunca de outra cobrança).
  if (commissionEffectFor(eventType) === 'cancel') {
    await query(
      `UPDATE affiliate_commissions SET
         status = CASE WHEN status = 'pending' THEN 'canceled' WHEN status IN ('requested', 'paid') THEN 'reversed_after_payout' ELSE status END,
         canceled_reason = $2, updated_at = now()
       WHERE asaas_payment_id = $1 AND status IN ('pending', 'requested', 'paid')`,
      [paymentId, `Pagamento ${eventType.replace('PAYMENT_', '').toLowerCase()} no Asaas`],
    )
  }

  const effect = billingEffectFor(eventType)
  const subscriptionRow = await query<{ price_cents: number }>('SELECT price_cents FROM billing_subscriptions WHERE company_id = $1', [companyId])
  const expectedCents = subscriptionRow.rows[0]?.price_cents ?? 0

  if (effect === 'activate' && valueCents >= expectedCents) {
    // Pagou pelo Asaas: o acesso passa a depender da assinatura, então o acesso liberado à mão (se havia) deixa de valer.
    await query(`UPDATE companies SET billing_status = 'active', access_grant_kind = NULL, access_grant_until = NULL, access_grant_note = NULL, access_granted_at = NULL, updated_at = now() WHERE id = $1`, [companyId])
    await query(
      `UPDATE billing_subscriptions SET status = 'active', last_payment_id = $2, last_event_at = now(), failed_attempts = 0, locked_until = NULL, updated_at = now() WHERE company_id = $1`,
      [companyId, paymentId],
    )
    await query(
      `INSERT INTO audit_logs (company_id, action, entity_type, entity_id, metadata) VALUES ($1, 'billing.activated', 'company', $1, $2::jsonb)`,
      [companyId, JSON.stringify({ paymentId, eventType, valueCents })],
    )
    // Primeira assinatura de uma empresa indicada por afiliado: nasce UMA comissão (company_id é único), pendente por 30 dias.
    // Só pagamento real do Asaas chega aqui; cortesia e acesso liberado à mão nunca geram comissão.
    const amount = commissionFor(expectedCents, valueCents)
    if (amount > 0) {
      await query(
        `INSERT INTO affiliate_commissions (affiliate_id, company_id, asaas_payment_id, amount_cents, available_at)
         SELECT a.id, c.id, $2, $3, $4 FROM companies c JOIN affiliates a ON a.id = c.referred_by_affiliate_id
         WHERE c.id = $1 AND a.status = 'active' ON CONFLICT (company_id) DO NOTHING`,
        [companyId, paymentId, amount, availableAtFor(new Date())],
      )
    }
  } else if (effect === 'suspend') {
    await query(`UPDATE companies SET billing_status = 'expired', updated_at = now() WHERE id = $1`, [companyId])
    await query(`UPDATE billing_subscriptions SET status = 'overdue', last_event_at = now(), updated_at = now() WHERE company_id = $1`, [companyId])
    await query(
      `INSERT INTO audit_logs (company_id, action, entity_type, entity_id, metadata) VALUES ($1, 'billing.suspended', 'company', $1, $2::jsonb)`,
      [companyId, JSON.stringify({ paymentId, eventType })],
    )
  } else if (effect === 'refused') {
    await query(`UPDATE billing_subscriptions SET status = 'refused', last_event_at = now(), updated_at = now() WHERE company_id = $1`, [companyId])
    await query(
      `INSERT INTO audit_logs (company_id, action, entity_type, entity_id, metadata) VALUES ($1, 'billing.card_refused', 'company', $1, $2::jsonb)`,
      [companyId, JSON.stringify({ paymentId, eventType })],
    )
  } else {
    await query(`UPDATE billing_subscriptions SET last_event_at = now(), updated_at = now() WHERE company_id = $1`, [companyId])
  }

  return reply.code(200).send({ received: true })
})

app.get('/*', async (request, reply) => {
  const path = request.url.split('?')[0]
  const privateRoute = ['/entrar', '/cadastro', '/app'].includes(path)
  const shell = privateRoute ? appShell.replace('name=\"robots\" content=\"index,follow\"', 'name=\"robots\" content=\"noindex,nofollow\"') : appShell
  return reply.type('text/html; charset=utf-8').send(shell)
})

app.setErrorHandler((error, _request, reply) => {
  const status = (error as { statusCode?: number }).statusCode
  // Erros do cliente (limite de tentativas, corpo grande demais, JSON inválido) mantêm o código 4xx em vez de virar 500.
  if (status && status >= 400 && status < 500) {
    app.log.warn({ status, message: error.message }, 'Requisição recusada')
    if (!reply.sent) reply.code(status).send({ error: status === 429 ? 'Muitas tentativas em pouco tempo. Aguarde alguns minutos e tente de novo.' : 'Requisição inválida.' })
    return
  }
  app.log.error(error)
  if (!reply.sent) reply.code(500).send({ error: 'Não foi possível concluir esta operação.' })
})

const close = async () => {
  await app.close()
  await pool.end()
  process.exit(0)
}
process.on('SIGINT', close)
process.on('SIGTERM', close)

await app.listen({ port: config.port, host: '0.0.0.0' })

// A cada 10 minutos, recupera a qualificação de conversas que ficaram sem análise (ex.: OpenAI fora do ar).
const catchUpTimer = setInterval(() => { void catchUpAnalyses((error) => app.log.error({ err: error }, 'Falha na análise por IA (recuperação)')).catch((error) => app.log.error({ err: error }, 'Falha na recuperação das análises')) }, 10 * 60_000)
catchUpTimer.unref()

// Ao subir: deixa todas as instâncias da Evolution "enxutas" (sem grupos nem histórico completo). É idempotente e só mexe no que difere.
const leanTimer = setTimeout(() => {
  void (async () => {
    const { rows } = await query<{ id: string; external_account_id: string; access_token_encrypted: string }>(`SELECT id, external_account_id, access_token_encrypted FROM whatsapp_connections WHERE provider = 'evolution' AND access_token_encrypted IS NOT NULL`)
    for (const row of rows) {
      try {
        if (await ensureEvolutionLeanSettings(row.external_account_id, decryptSecret(row.access_token_encrypted))) app.log.info({ connectionId: row.id }, 'Instância da Evolution ajustada (sem grupos)')
      } catch (error) {
        if (!(error instanceof EvolutionError) || error.status !== 404) app.log.warn({ err: error, connectionId: row.id }, 'Não foi possível ajustar a instância da Evolution')
      }
      await new Promise((resolve) => setTimeout(resolve, 1_000))
    }
  })().catch((error) => app.log.warn({ err: error }, 'Falha ao ajustar as instâncias da Evolution'))
}, 60_000)
leanTimer.unref()

// Os eventos brutos do WhatsApp só servem para evitar duplicidade na hora; guardar 14 dias basta (a tabela passava de 660 MB).
const purgeOldEvents = async () => {
  for (let round = 0; round < 200; round += 1) {
    const result = await query(`DELETE FROM integration_events WHERE id IN (SELECT id FROM integration_events WHERE provider IN ('evolution', 'uazapi') AND received_at < now() - interval '14 days' LIMIT 3000)`)
    if (!result.rowCount) return
    await new Promise((resolve) => setTimeout(resolve, 300))
  }
}
const purgeStart = setTimeout(() => { void purgeOldEvents().catch((error) => app.log.warn({ err: error }, 'Falha ao limpar eventos antigos')) }, 180_000)
purgeStart.unref()
const purgeTimer = setInterval(() => { void purgeOldEvents().catch((error) => app.log.warn({ err: error }, 'Falha ao limpar eventos antigos')) }, 6 * 3_600_000)
purgeTimer.unref()
