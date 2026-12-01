import nodemailer from 'nodemailer'

// E-mail por SMTP. Sem SMTP_HOST configurado, nada é enviado (a rota avisa no log, sem quebrar).
export const mailConfigured = () => Boolean(process.env.SMTP_HOST && process.env.SMTP_FROM)

export async function sendMail(to: string, subject: string, text: string, html: string) {
  if (!mailConfigured()) throw new Error('SMTP_NOT_CONFIGURED')
  const port = Number(process.env.SMTP_PORT ?? 587)
  const transport = nodemailer.createTransport({
    host: process.env.SMTP_HOST,
    port,
    secure: port === 465,
    auth: process.env.SMTP_USER ? { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS ?? '' } : undefined,
  })
  await transport.sendMail({ from: process.env.SMTP_FROM, to, subject, text, html })
}

export const resetEmail = (name: string, link: string) => ({
  subject: 'Redefinir sua senha — Otimiza AI CRM',
  text: `Olá, ${name}.\n\nRecebemos um pedido para redefinir a senha do seu acesso ao Otimiza AI CRM. Use o link abaixo (vale por 1 hora):\n\n${link}\n\nSe não foi você, ignore este e-mail: sua senha continua a mesma.`,
  html: `<p>Olá, ${name.replace(/[<>&"]/g, '')}.</p><p>Recebemos um pedido para redefinir a senha do seu acesso ao Otimiza AI CRM. O link vale por 1 hora:</p><p><a href="${link}" style="display:inline-block;padding:12px 20px;background:#4f6df5;color:#fff;border-radius:8px;text-decoration:none;font-weight:700">Criar nova senha</a></p><p style="color:#646d80;font-size:13px">Se o botão não abrir, copie este endereço: ${link}</p><p style="color:#646d80;font-size:13px">Se não foi você, ignore este e-mail: sua senha continua a mesma.</p>`,
})
