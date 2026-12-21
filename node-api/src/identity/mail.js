import { randomInt } from 'node:crypto'
import { createTransport } from 'nodemailer'
import { phpJson } from '../format.js'
import { codeTemplate } from './mail-template.js'
import { localDate, now, secretMatches } from './common.js'
import { revocationSecret, sharedWritePhase } from './provider.js'

const application = 'XR UGC平台'
const sender = ctx => ctx.env.MAILER_USERNAME || 'dev@bujiaban.com'
export const validEmail = value => typeof value === 'string' && value.length <= 254 &&
  /^[a-zA-Z0-9_+!#$%&'*=/^?{|}~-]+(?:\.[a-zA-Z0-9_+!#$%&'*=/^?{|}~-]+)*@(?:[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?\.)+[a-zA-Z]{2,63}$/.test(value) && value.indexOf('@') <= 64

export function mailBody(code, { locale, i18n }, reset) {
  const defaults = {
    subject: reset ? 'Password Reset Code - {appName}' : 'Email Verification Code - {appName}',
    title: reset ? 'Password Reset Request' : 'Email Verification',
    greeting: 'Hello,',
    body: reset ? 'We received a request to reset your password. Your reset code is:' :
      'You are verifying your email address. Your verification code is:',
    codeLabel: reset ? 'Reset code' : 'Verification code',
    expiryText: reset ? 'This code expires in {expiryMinutes} minutes.' : 'Please complete verification within {expiryMinutes} minutes.',
    securityTitle: 'Security notice',
    footer: 'This email was sent automatically. Please do not reply.',
  }
  const requested = typeof locale === 'string' ? locale.trim() : ''
  const translations = lang => i18n?.[lang] && typeof i18n[lang] === 'object' ? i18n[lang] : null
  const resolved = /^[a-z]{2}-[A-Z]{2}$/.test(requested) && translations(requested) ? requested : 'en-US'
  const custom = translations(resolved) ?? {}
  const replace = text => text.replaceAll('{appName}', application).replaceAll('{expiryMinutes}', '15')
  const content = Object.fromEntries(Object.entries(defaults).map(([key, fallback]) =>
    [key, replace(typeof custom[key] === 'string' ? custom[key] : fallback)]))
  const security = custom.securityItems && typeof custom.securityItems === 'object'
    ? Object.values(custom.securityItems).filter(value => typeof value === 'string' && value).map(replace) : []
  if (!security.length) {
    security.push('Do not share this code with anyone.', reset
      ? 'If you did not request this, ignore this email and secure your account.'
      : 'If this was not your action, please ignore this email.', reset
      ? 'After password reset, you may need to sign in again on your devices.'
      : 'The code will expire in 15 minutes.')
  }
  const year = localDate(now()).slice(0, 4)
  return { subject: content.subject, ...codeTemplate({ ...content, security, code, locale: resolved, year, application }) }
}

export function smtpOptions(env) {
  // Yii's fallback support address is a From header, never an SMTP login.
  if (!validEmail(env.MAILER_USERNAME) || !env.MAILER_PASSWORD) return null
  return {
    host: env.MAILER_HOST || 'smtp.exmail.qq.com', port: Number(env.MAILER_PORT || 465), secure: true,
    auth: { user: env.MAILER_USERNAME, pass: env.MAILER_PASSWORD }, connectionTimeout: 10000, socketTimeout: 15000,
    disableFileAccess: true, disableUrlAccess: true,
  }
}

export async function deliver(ctx, email, message, name = '团队') {
  if (!ctx.env.MAILER_PASSWORD || !validEmail(email)) return false
  const options = smtpOptions(ctx.env)
  if (!ctx.mailer && !options) return false
  try {
    const transport = ctx.mailer ?? createTransport(options)
    const result = await transport.sendMail({ from: { name: application + ' ' + name, address: sender(ctx) }, to: email, ...message })
    return !!result.accepted?.length
  } catch {
    return false
  }
}

// Transport only. Identity owns code generation, cooldown and consumption.
// Never forward caller-supplied translations, content, headers or attachments.
async function relayCodeEmail(ctx) {
  const { env, req, body } = ctx
  // Use the same credential as the revocation callback only when separately enabled.
  const secret = env.IDENTITY_SHARED_MAIL_RELAY_ENABLED === 'true' && sharedWritePhase(env) !== 'off'
    ? revocationSecret(env) : undefined
  if (!secret) {
    ctx.error(404, 'Internal mail relay is not configured.')
  }
  const token = req.headers['x-identity-internal-token']
  if (typeof token !== 'string' || !secretMatches(secret, token)) ctx.error(403, 'Invalid internal token.')

  if (req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json' ||
      !body || typeof body !== 'object' || Array.isArray(body) ||
      Object.keys(body).some(key => !['type', 'email', 'code', 'locale'].includes(key)) ||
      !['password_reset_code', 'email_verification_code'].includes(body.type) ||
      !validEmail(body.email) || typeof body.code !== 'string' || !/^[0-9]{6}$/.test(body.code) ||
      (body.locale !== undefined && (typeof body.locale !== 'string' || !/^[a-z]{2}-[A-Z]{2}$/.test(body.locale)))) {
    ctx.error(400, 'Invalid code email request.')
  }
  const message = mailBody(body.code, { locale: body.locale }, body.type === 'password_reset_code')
  if (!await deliver(ctx, body.email, message)) ctx.error(503, 'Code email delivery failed.')
  return { success: true }
}

export function mailKeys(address, reset) {
  const email = address.toLowerCase()
  return reset ? {
    code: 'password:reset:code:' + email, attempts: 'password:reset:attempts:' + email,
    rate: 'email:ratelimit:request_reset:' + email,
  } : {
    code: 'email:verify:' + email, attempts: 'email:verify:attempts:' + email,
    rate: 'email:ratelimit:send_verification:' + email,
  }
}

export async function sendCode(ctx, email, { resetUser, plugin } = {}) {
  const normalized = email.toLowerCase()
  const keys = mailKeys(email, !!resetUser)
  const codeKey = plugin ? 'plugin:verify_code:' + normalized : keys.code
  const rates = plugin ? ['plugin:send_email:email:' + normalized, 'plugin:send_email:user:' + ctx.user.id] : [keys.rate]
  const retry = await ctx.redis.eval(`
    for _,key in ipairs(KEYS) do
      if tonumber(redis.call('GET',key) or '0') > 0 then return math.max(1,redis.call('TTL',key)) end
    end
    for _,key in ipairs(KEYS) do redis.call('SET',key,'1','EX',60) end
    return 0
  `, rates.length, ...rates)
  if (retry) return { retry }
  const code = String(randomInt(1000000)).padStart(6, '0')
  const value = phpJson(resetUser
    ? { code, email, user_id: resetUser.id, created_at: now() }
    : { code, created_at: now() })
  await ctx.redis.setex(codeKey, 900, value)
  const message = mailBody(code, (plugin ? ctx.body.params : ctx.body) ?? {}, !!resetUser)
  const sent = await deliver(ctx, email, message)
  // Reserve before SMTP for concurrent senders. Yii starts the full cooldown
  // after delivery, including failed plugin sends. A late result must never
  // remove a replacement code or shorten a longer cooldown.
  await ctx.redis.eval(`
    if redis.call('GET',KEYS[1]) ~= ARGV[1] then return 0 end
    if ARGV[2] == 'rollback' then return redis.call('DEL',unpack(KEYS)) end
    for i=2,#KEYS do
      local ttl = redis.call('PTTL',KEYS[i])
      if ttl == -2 then redis.call('SET',KEYS[i],'1','EX',60)
      elseif ttl >= 0 and ttl < 60000 then redis.call('EXPIRE',KEYS[i],60) end
    end
    return 1`, 1 + rates.length, codeKey, ...rates, value, sent || plugin ? 'cooldown' : 'rollback')
  return { sent }
}

async function pluginMail(ctx) {
  const { email, type } = ctx.body
  const fail = (status, code, message, data) => {
    ctx.status(status)
    return { code, message, ...(data && { data }) }
  }
  if (!email || !type) return fail(400, 3001, '缺少必要参数: email, type')
  if (type !== 'verification_code') return fail(400, 3002, '不支持的邮件类型: ' + type + '，仅支持: verification_code')
  if (!validEmail(email)) return fail(400, 3003, '邮箱格式无效')
  const { sent, retry } = await sendCode(ctx, email, { plugin: true })
  if (retry) return fail(429, 3004, '发送过于频繁，请 ' + retry + ' 秒后再试', { retry_after: retry })
  if (!sent) return fail(500, 3005, '邮件发送失败，请稍后重试')
  return { code: 0, message: 'ok', data: { email, type } }
}

async function testMail(ctx) {
  const time = localDate(now())
  const to = ctx.env.MAILER_TEST_RECIPIENT || 'nethz@163.com'
  const sent = await deliver(ctx, to, {
    subject: '邮件服务测试 - ' + time,
    text: '这是一封测试邮件，发送时间：' + time,
    html: '<h2>邮件服务测试</h2><p>这是一封测试邮件</p><p>发送时间：' + time + '</p>',
  }, '测试')
  if (sent) return { success: true, message: '测试邮件发送成功', data: { from: sender(ctx), to, time: localDate(now()) } }
  ctx.status(500)
  return { success: false, error: { code: 'SEND_FAILED', message: '测试邮件发送失败' } }
}

export const mailRoutes = {
  'v1/plugin/send-email': pluginMail, 'v1/email/test': testMail,
  'v1/internal-identity/send-code-email': relayCodeEmail,
}
