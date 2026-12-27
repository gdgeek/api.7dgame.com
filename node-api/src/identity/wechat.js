import { usesOwnerGuard } from './wechat-history.js'
import { phpJson } from '../format.js'
import { issue } from './auth.js'
import { hashPassword, localDate, now, passwordErrors, randomKey } from './common.js'
import { proxyLifecycle } from './provider.js'
import { createAccount } from './users.js'

const appId = env => env.WECHAT_APP_ID && env.WECHAT_APP_ID !== '0' ? env.WECHAT_APP_ID : env.WECHAT_APPID

export function wechatLoginEnabled(env) {
  // Both Yii controllers compare the flag literally. Trimming it could
  // enable login for a deployment that rejects the same configuration.
  const flag = env.ENABLE_WECHAT_LOGIN
  const active = flag == null || flag === ''
    ? !['local', 'private'].includes(env.DEPLOYMENT_MODE?.toLowerCase())
    : /^(1|true|yes|on)$/i.test(flag)
  return active && [appId(env), env.WECHAT_SECRET, env.WECHAT_TOKEN].every(v => typeof v === 'string' && v.trim())
}

function disabled(ctx) {
  if (wechatLoginEnabled(ctx.env)) return
  ctx.status(403)
  return { code: 'FEATURE_DISABLED', feature: 'wechat-login', message: '微信登录在当前部署模式下已禁用' }
}

async function wechatApi(path, query, body) {
  const response = await fetch('https://api.weixin.qq.com/cgi-bin/' + path + '?' + new URLSearchParams(query), {
    method: body ? 'POST' : 'GET', body: body && JSON.stringify(body), headers: { 'Content-Type': 'application/json' },
    redirect: 'error', signal: AbortSignal.timeout(5000),
  })
  if (!response.ok) throw new Error('WeChat API unavailable.')
  return response.json()
}

async function token(ctx, name) {
  const { db, env } = ctx
  const row = await db.one('SELECT * FROM token WHERE name=?', [name])
  // The legacy token table allows NULL expiry. Yii treats it as expired.
  if (row?.overdue_at && Date.parse(row.overdue_at.replace(' ', 'T') + '+08:00') > Date.now() + 600000) return row
  const time = now()
  const ticket = name === 'jsapi_ticket'
  const result = ticket
    ? await wechatApi('ticket/getticket', { type: 'jsapi', access_token: (await token(ctx, 'access_token')).token })
    : await wechatApi('token', { appid: appId(env), secret: env.WECHAT_SECRET, grant_type: 'client_credential' })
  const value = ticket ? result.ticket : result.access_token
  if (!value || !(result.expires_in > 0)) throw new Error('WeChat token unavailable.')
  await db.query('INSERT INTO token(name,token,updated_at,overdue_at) VALUES(?,?,?,?) ON DUPLICATE KEY UPDATE token=VALUES(token),updated_at=VALUES(updated_at),overdue_at=VALUES(overdue_at)',
    [name, value, localDate(time), localDate(time + Number(result.expires_in))])
  return db.one('SELECT * FROM token WHERE name=?', [name])
}

async function ticket(ctx) {
  // Both legacy names request the JSAPI ticket. Validate before reading any
  // cached material, and never return the service's private access token.
  if (!['access_token', 'jsapi_ticket'].includes(ctx.query.name ?? 'access_token')) ctx.error(400, 'Unsupported token name.')
  if (!appId(ctx.env)?.trim() || !ctx.env.WECHAT_SECRET?.trim()) {
    ctx.status(403)
    return { code: 'FEATURE_DISABLED', feature: 'wechat-jsapi', message: '微信 JSAPI 票据在当前部署模式下不可用' }
  }
  return { ...await token(ctx, 'jsapi_ticket'), appid: appId(ctx.env) }
}

async function qr(ctx) {
  const off = disabled(ctx)
  if (off) return off
  const scene = randomKey()
  const lifetime = 6 * 86400
  let result
  try {
    const access = await token(ctx, 'access_token')
    result = await wechatApi('qrcode/create', { access_token: access.token }, {
      expire_seconds: lifetime, action_name: 'QR_STR_SCENE', action_info: { scene: { scene_str: scene } },
    })
  } catch {
    ctx.error(503, 'wechat qrcode service unavailable')
  }
  if (result?.ticket == null) ctx.error(503, 'wechat qrcode ticket missing')
  const ticket = String(result.ticket)
  // PHP rawurlencode follows RFC 3986 even for punctuation left by encodeURIComponent.
  const encoded = encodeURIComponent(ticket).replace(/[!'()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase())
  const url = 'https://mp.weixin.qq.com/cgi-bin/showqrcode?ticket=' + encoded
  return { qrcode: { url, ticket }, token: scene, lifetime }
}

async function find(db, env, value, lock) {
  const suffix = lock ? ' FOR UPDATE' : ''
  // The legacy wx index is non-unique, and both tables can use a
  // case-insensitive collation. A credential must have exactly one owner.
  let record
  const tables = await usesOwnerGuard(db, env) ? ['wechat'] : ['wechat', 'wx']
  for (const table of tables) {
    const rows = await db.query('SELECT * FROM ' + table + ' WHERE token=? LIMIT 2' + suffix, [value])
    if (!rows.length) continue
    if (record || rows.length !== 1 || rows[0].token !== value) return
    record = { table, row: rows[0] }
  }
  if (!record) return
  if (record.row.user_id != null) {
    record.user = await db.one('SELECT id FROM user WHERE id=? AND status=10' + suffix, [record.row.user_id])
    // A dangling or disabled binding is not available for re-registration.
    if (!record.user) return
  }
  return record
}

function available(ctx, record) {
  if (!record) ctx.error(400, 'no wechat')
  if (record.user) ctx.error(400, 'already registered,' + record.user.id)
  if (record.table === 'wechat' && !record.row.openid?.trim()) {
    ctx.error(400, phpJson({ openid: ['Openid不能为空。'] }))
  }
}

const duplicate = username => ['Username的值"' + username + '"已经被占用了。']
async function validateRegistration(ctx, username, password) {
  const errors = {}
  if ([...username].length > 255) errors.username = ['Username只能包含至多255个字符。']
  else if (!username.trim()) errors.username = ['Username不能为空。']
  else if (await ctx.db.one('SELECT id FROM user WHERE username=?', [username])) errors.username = duplicate(username)
  const policy = passwordErrors(password, { username })
  if (policy.length) errors.password = policy
  if (Object.keys(errors).length) ctx.error(400, phpJson(errors))
}

function resolve(action) {
  return async ctx => {
    const off = disabled(ctx)
    if (off) return off
    if (action === 'register') {
      const response = await proxyLifecycle(ctx, 'register', '/v1/wechat/register')
      if (response) return response
    }
    const value = action === 'refresh' ? ctx.query.token : ctx.body.token
    if (typeof value !== 'string' || !value || value === '0') ctx.error(400, 'token is required')
    if (action === 'register') {
      const { username, password } = ctx.body
      if (typeof username !== 'string' || !username || username === '0') ctx.error(400, 'username is required')
      if (typeof password !== 'string' || !password || password === '0') ctx.error(400, 'password is required')
      available(ctx, await find(ctx.db, ctx.env, value))
      await validateRegistration(ctx, username, password)
      const hash = await hashPassword(password)
      return ctx.db.transaction(async db => {
        const record = await find(db, ctx.env, value, true)
        available(ctx, record)
        if (await db.one('SELECT id FROM user WHERE username=?', [username])) ctx.error(400, phpJson({ username: duplicate(username) }))
        const openid = record.row.wx_openid
        const user = await createAccount(db, username, hash, openid && openid !== '0' ? openid : null)
        await db.query(record.table === 'wechat' ? 'UPDATE wechat SET user_id=?,updated_at=NOW() WHERE id=?' : 'UPDATE wx SET user_id=? WHERE id=?', [user.id, record.row.id])
        // Do not commit a new binding if signing or writing the session fails.
        const token = await issue(ctx, user, { captureRequest: false })
        return { success: true, message: 'register', uid: user.id, token }
      })
    }
    const record = await find(ctx.db, ctx.env, value)
    if (action === 'refresh') return record
      ? { success: true, message: record.user ? 'signin' : 'signup', token: value }
      : { success: false, message: 'pending' }
    if (!record) ctx.error(400, 'no wechat')
    if (!record.user) ctx.error(400, 'Login failed')
    return { success: true, message: 'login', token: await issue(ctx, record.user, { captureRequest: false }) }
  }
}

export const wechatRoutes = {
  'v1/token/index': ticket, 'v1/wechat/qrcode': qr,
  'v1/wechat/refresh': resolve('refresh'), 'v1/wechat/login': resolve('login'), 'v1/wechat/register': resolve('register'),
}
