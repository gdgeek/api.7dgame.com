import { accountSaveOptions, ensureUserInfo } from './account-initialization.js'
import { requireCredentials, revokeUserSessions } from './auth.js'
import { hashPassword, localDate, now, passwordErrors, randomKey, secretMatches, verifyPassword } from './common.js'
import { mailKeys, sendCode, validEmail } from './mail.js'
import { proxyLifecycle } from './provider.js'

const trim = value => typeof value === 'string' ? value.trim() : ''
const changeKey = ctx => 'email:change:token:' + ctx.user.id
const bound = '该邮箱已被其他账号绑定'

class Failure extends Error {
  constructor(code, message, status = 400, extra = {}) {
    super(message)
    this.code = code
    this.status = status
    this.extra = extra
  }
}

function invalid(errors, custom = false) {
  if (!Object.keys(errors).length) return
  const first = Object.values(errors)[0][0]
  throw new Failure(first === bound ? 'EMAIL_ALREADY_BOUND' : 'VALIDATION_ERROR',
    custom ? first : '请求参数验证失败', 400, { details: errors })
}

function validateEmail(errors, email, label = '邮箱地址') {
  if (!email) errors.email = [label + '不能为空']
  else if (!validEmail(email)) errors.email = ['邮箱格式不正确']
}

function validateCode(errors, code, label = '验证码') {
  if (!code) errors.code = [label + '不能为空']
  else if (code.length !== 6) errors.code = ['验证码必须是 6 位']
  else if (!/^\d{6}$/.test(code)) errors.code = ['验证码必须是 6 位数字']
}

function validatePassword(errors, name, value, user) {
  if (!value) {
    errors[name] = ['新密码不能为空']
    return
  }
  const messages = passwordErrors(value, user)
  if (messages.length) errors[name] = messages[0].startsWith('密码长度') ? messages.slice(0, 1) : messages
}

function localeErrors(errors, body) {
  const pattern = /^[a-z]{2}-[A-Z]{2}$/
  if (body.locale && !pattern.test(trim(body.locale))) errors.locale = ['locale 必须为完整格式，如 en-US']
  if (body.i18n != null) {
    if (typeof body.i18n !== 'object') errors.i18n = ['i18n 必须是对象，key 为 locale。']
    else for (const [key, values] of Object.entries(body.i18n)) {
      if (!pattern.test(key)) errors.i18n = ['i18n 的 key 必须是完整 locale（如 en-US）。']
      else if (!values || typeof values !== 'object') errors.i18n = ['i18n 的每个 locale 文案必须是对象。']
      if (errors.i18n) break
    }
  }
}

function send(kind) {
  return async ctx => {
    const changing = kind === 'change'
    const reset = kind === 'reset'
    const email = changing ? ctx.user.email : trim(ctx.body.email)
    const errors = {}
    if (!changing) validateEmail(errors, email)
    let resetUser
    if (!errors.email && !changing) {
      const row = await ctx.db.one('SELECT id,email_verified_at FROM user WHERE email=?', [email])
      if (reset) {
        if (!row) errors.email = ['该邮箱未注册']
        else resetUser = row
      } else if (row && +row.id !== +ctx.user.id) errors.email = [bound]
    }
    // The current-email confirmation controller checks only the top-level
    // types. The binding/reset forms also validate each locale dictionary.
    if (changing) {
      const { locale = 'en-US', i18n = {} } = ctx.body
      if (typeof locale !== 'string' || !/^[a-z]{2}-[A-Z]{2}$/.test(locale)) {
        throw new Failure('VALIDATION_ERROR', 'locale 必须为完整格式，如 en-US')
      }
      if (!i18n || typeof i18n !== 'object') throw new Failure('VALIDATION_ERROR', 'i18n 必须是对象，key 为 locale')
    } else localeErrors(errors, ctx.body)
    invalid(errors, kind === 'verify')
    if (reset && !resetUser.email_verified_at) throw new Failure('EMAIL_NOT_VERIFIED', '邮箱未验证，无法重置密码')
    if (changing && !email) throw new Failure('INVALID_STATE', '当前账号未绑定邮箱')
    if (changing && !ctx.user.email_verified_at) throw new Failure('INVALID_STATE', '当前邮箱未验证，无需二次确认，可直接改绑')
    const { sent, retry } = await sendCode(ctx, email, { resetUser })
    if (retry) throw new Failure('RATE_LIMIT_EXCEEDED', '请求过于频繁，请 ' + retry + ' 秒后再试', 429, { retry_after: retry })
    if (!sent) throw new Failure('EMAIL_DELIVERY_FAILED', '发送验证码失败，请稍后重试', 500)
    return { success: true, message: changing ? '二次确认验证码已发送到当前绑定邮箱' :
      reset ? '找回密码验证码已发送到您的邮箱' : '验证码已发送到您的邮箱' }
  }
}

// Run this after the SQL update but before committing. A rejected update
// leaves the code usable. Losing the one-time claim rolls back the SQL write.
async function consumeVerified(ctx, key, raw, errorCode, attempts) {
  const keys = attempts ? [key, attempts] : [key]
  const changed = await ctx.redis.eval(`
    if redis.call('GET',KEYS[1]) ~= ARGV[1] then return 0 end
    if KEYS[2] and tonumber(redis.call('GET',KEYS[2]) or '0') >= 5 then return 0 end
    return redis.call('DEL', unpack(KEYS))
  `, keys.length, ...keys, raw)
  if (!changed) throw new Failure(errorCode, '验证码不存在或已过期')
}

async function checkCode(ctx, email, reset, errorCode = 'INVALID_CODE') {
  const keys = mailKeys(email, reset)
  const raw = await ctx.redis.get(keys.code)
  const data = raw && JSON.parse(raw)
  const correct = secretMatches(data?.code, trim(ctx.body.code))
  // Attempt counting and consumption are conditional on the very same code,
  // even while a replacement request is in flight from another worker.
  const result = await ctx.redis.eval(`
    if tonumber(redis.call('GET',KEYS[2]) or '0') >= 5 then return math.max(1, redis.call('TTL',KEYS[2])) end
    if redis.call('GET',KEYS[1]) ~= ARGV[1] then return -2 end
    if ARGV[2] == '0' then
      if redis.call('INCR',KEYS[2]) == 1 then redis.call('EXPIRE',KEYS[2],900) end
      return -1
    end
    return 0
  `, 2, keys.code, keys.attempts, raw ?? '', correct ? 1 : 0)
  if (result > 0) throw new Failure('ACCOUNT_LOCKED', '验证失败次数过多，账户已被锁定，请 ' + result + ' 秒后再试', 429, { retry_after: result })
  if (result === -2) throw new Failure(errorCode, '验证码不存在或已过期')
  if (result !== 0 || !correct) throw new Failure(errorCode, '验证码不正确')
  return { data, consume: () => consumeVerified(ctx, keys.code, raw, errorCode, keys.attempts) }
}

async function verifyEmail(ctx) {
  const email = trim(ctx.body.email)
  const code = trim(ctx.body.code)
  const change = trim(ctx.body.change_token)
  const errors = {}
  validateEmail(errors, email)
  validateCode(errors, code)
  invalid(errors)
  const { id, username } = ctx.user
  const verified = now()
  await ctx.db.transaction(async db => {
    const row = await db.one('SELECT email,email_verified_at FROM user WHERE id=? FOR UPDATE', [id])
    if (!row) throw new Failure('BIND_FAILED', '邮箱绑定失败，请稍后重试', 500)
    if (row.email && row.email !== email && row.email_verified_at) {
      if (!change) throw new Failure('INVALID_CODE', '改绑邮箱需先完成旧邮箱验证')
      if (!secretMatches(await ctx.redis.get(changeKey(ctx)), change)) throw new Failure('INVALID_CODE', '改绑确认已失效，请重新验证旧邮箱')
    }
    const verification = await checkCode(ctx, email, false)
    try {
      await db.query('UPDATE user SET email=?,email_verified_at=? WHERE id=?', [email, verified, id])
    } catch (err) {
      if (err.code === 'ER_DUP_ENTRY') throw new Failure('INVALID_CODE', bound)
      throw err
    }
    await ensureUserInfo(db, id)
    await verification.consume()
    await ctx.redis.del(changeKey(ctx))
  }, accountSaveOptions)
  return { success: true, message: '邮箱验证并绑定成功', data: { user: { id, username, email, email_verified_at: verified } } }
}

async function verifyChange(ctx) {
  const errors = {}
  validateCode(errors, trim(ctx.body.code))
  invalid(errors)
  const { email, email_verified_at } = ctx.user
  if (!email || !email_verified_at) throw new Failure('INVALID_CODE', '当前账号未绑定已验证邮箱')
  const verification = await checkCode(ctx, email, false)
  await verification.consume()
  const token = randomKey(36)
  await ctx.redis.setex(changeKey(ctx), 600, token)
  return { success: true, message: '旧邮箱验证成功，请在 10 分钟内完成新邮箱绑定', data: { change_token: token, expires_in: 600 } }
}

async function unbind(ctx) {
  const { id, email, email_verified_at } = ctx.user
  if (!email) throw new Failure('INVALID_REQUEST', '当前账号未绑定邮箱')
  let verification
  if (email_verified_at) {
    const errors = {}
    validateCode(errors, trim(ctx.body.code))
    invalid(errors)
    verification = await checkCode(ctx, email, false, 'INVALID_REQUEST')
  }
  await ctx.db.transaction(async db => {
    const result = await db.query('UPDATE user SET email=NULL,email_verified_at=NULL WHERE id=? AND email=? AND email_verified_at <=> ?', [id, email, email_verified_at])
    if (!result.affectedRows) throw new Failure('UNBIND_FAILED', '邮箱解绑失败，请稍后重试', 500)
    await ensureUserInfo(db, id)
    if (verification) await verification.consume()
    await ctx.redis.del(changeKey(ctx))
  }, accountSaveOptions)
  return { success: true, message: '邮箱解绑成功', data: { user: { id, email: null, email_verified_at: null } } }
}

async function cooldown(ctx) {
  const email = trim(ctx.query.email || ctx.user.email)
  const errors = {}
  validateEmail(errors, email)
  invalid(errors)
  const retry = Math.max(0, await ctx.redis.ttl(mailKeys(email).rate))
  return { success: true, data: { email, can_send: !retry, retry_after: retry, limit_seconds: 60 } }
}

function status(ctx) {
  const { id, username, email, email_verified_at: verified } = ctx.user
  return { success: true, data: { user_id: id, username, email, email_verified: !!verified, email_verified_at: verified,
    email_verified_at_formatted: verified ? localDate(verified) : null } }
}

async function verifyReset(ctx) {
  const email = trim(ctx.body.email)
  const errors = {}
  validateEmail(errors, email, 'Email')
  validateCode(errors, trim(ctx.body.code), 'Code')
  invalid(errors)
  await checkCode(ctx, email, true)
  return { success: true, valid: true, message: '验证码有效' }
}

async function changePassword(ctx) {
  const { old_password: old, new_password: next, confirm_password: confirm } = ctx.body
  const errors = {}
  if (typeof old !== 'string' || !old) errors.old_password = ['旧密码不能为空']
  validatePassword(errors, 'new_password', next, ctx.user)
  if (!confirm) errors.confirm_password = ['确认新密码不能为空']
  else if (typeof confirm !== 'string' || [...confirm].length < 8) errors.confirm_password = ['密码长度不能少于 8 个字符']
  else if ([...confirm].length > 64) errors.confirm_password = ['密码长度不能超过 64 个字符']
  if (next && next !== confirm && !errors.new_password) errors.new_password = ['两次输入的新密码不一致']
  invalid(errors)
  const { id, email_verified_at, password_hash } = ctx.user
  if (!email_verified_at) throw new Failure('INVALID_REQUEST', '邮箱未验证，请先完成邮箱验证后再修改密码')
  if (!await verifyPassword(old, password_hash)) throw new Failure('INVALID_REQUEST', '旧密码不正确')
  if (old === next) throw new Failure('INVALID_REQUEST', '新密码不能与旧密码相同')
  const hash = await hashPassword(next)
  await ctx.db.transaction(async db => {
    const result = await db.query('UPDATE user SET password_hash=? WHERE id=? AND password_hash=?', [hash, id, password_hash])
    if (!result.affectedRows) throw new Failure('CHANGE_FAILED', '修改密码失败，请稍后重试', 500)
    await ensureUserInfo(db, id)
  }, accountSaveOptions)
  await revokeUserSessions(ctx, id)
  return { success: true, message: '密码修改成功，请重新登录' }
}

async function reset(ctx) {
  const email = trim(ctx.body.email)
  const code = trim(ctx.body.code)
  const token = trim(ctx.body.token)
  const errors = {}
  validatePassword(errors, 'password', ctx.body.password, { email })
  if (token) {
    if (!/^[a-zA-Z0-9_-]{32,255}$/.test(token)) errors.token = ['令牌格式不正确']
  } else if (!email && !code) errors.token = ['重置令牌不能为空']
  else {
    validateEmail(errors, email)
    validateCode(errors, code)
  }
  invalid(errors)
  let verification
  if (token) {
    const key = 'password:reset:' + token
    const raw = await ctx.redis.get(key)
    const data = raw && JSON.parse(raw)
    if (!data?.user_id || !data.email) throw new Failure('INVALID_CODE', '重置令牌不存在或已过期')
    verification = { data, consume: () => consumeVerified(ctx, key, raw, 'INVALID_CODE') }
  } else verification = await checkCode(ctx, email, true)
  const record = verification.data
  const hash = await hashPassword(ctx.body.password)
  await ctx.db.transaction(async db => {
    const result = await db.query('UPDATE user SET password_hash=?,updated_at=? WHERE id=? AND email=? AND email_verified_at IS NOT NULL',
      [hash, now(), record.user_id, record.email])
    if (!result.affectedRows) throw new Failure('INVALID_CODE', '用户不存在')
    await ensureUserInfo(db, record.user_id)
    await verification.consume()
  }, accountSaveOptions)
  await revokeUserSessions(ctx, record.user_id)
  return { success: true, message: '密码重置成功，请使用新密码登录' }
}

const actions = {
  'v1/email/status': [status, '查询状态失败'],
  'v1/email/cooldown': [cooldown, '查询状态失败'],
  'v1/email/send-verification': [send('verify'), '发送验证码失败', true],
  'v1/email/send-change-confirmation': [send('change'), '发送二次确认验证码失败', true],
  'v1/email/verify': [verifyEmail, '验证失败', true],
  'v1/email/verify-change-confirmation': [verifyChange, '验证失败', true],
  'v1/email/unbind': [unbind, '解绑失败', true],
  'v1/password/request-reset': [send('reset'), '发送验证码失败'],
  'v1/password/verify-code': [verifyReset, '验证验证码失败'],
  'v1/password/reset': [reset, '密码重置失败'],
  'v1/password/change': [changePassword, '修改密码失败', true],
}

export const lifecycleRoutes = Object.fromEntries(Object.entries(actions).map(([path, [handle, fallback, guard]]) => [
  path, async ctx => {
    if (guard) requireCredentials(ctx)
    const proxy = await proxyLifecycle(ctx, path.split('/')[1], '/' + path)
    if (proxy) return proxy
    try { return await handle(ctx) }
    catch (err) {
      const failure = err instanceof Failure ? err : new Failure('INTERNAL_ERROR', fallback + '，请稍后重试', 500)
      ctx.status(failure.status)
      return { success: false, error: { code: failure.code, message: failure.message, ...failure.extra } }
    }
  },
]))
