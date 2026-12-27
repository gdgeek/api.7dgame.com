import { randomInt } from 'node:crypto'
import { authRoutes, currentVersion, userFromToken } from './auth.js'
import { digest, isId, secretMatches, throttle } from './common.js'
import { iamSecret, request, sharedWritePhase, useIdentity } from './provider.js'

// Only the isolated development database can opt in, via a separate table.
// Production, generic preview deployments and legacy WeChat data are untouched.
export function devBindingEnabled(env) {
  return env.WECHAT_MINI_VERSION === 'trial' &&
    (env.MYSQL_DB || env.MYSQL_DATABASE) === 'bujiaban_development'
}

const identifier = /^[A-Za-z0-9_-]{16,128}$/
const missing = err => err.code === 'ER_NO_SUCH_TABLE'
const reject = ctx => ctx.error(409, '未能绑定，请使用原账号登录。')
const validUsername = name => typeof name === 'string' && name === name.trim() &&
  name.length > 0 && [...name].length <= 255 && !/[\p{Cc}\p{Cf}]/u.test(name)
const proof = (key, value) => digest(JSON.stringify([key, value]))

export async function bindingRequest(ctx) {
  const { username, register } = ctx.body
  if (register !== undefined && register !== true) ctx.error(400, '请明确选择注册方式')
  if (register) registrationAuthority(ctx)
  if (!validUsername(username)) ctx.error(400, '请输入原账号')
  try { await ctx.db.query('SELECT user_id,subject_hash,union_hash FROM wechat_mini_dev_binding LIMIT 0') }
  catch (err) {
    if (!missing(err)) throw err
    ctx.error(403, '开发站未启用微信绑定')
  }
  const chars = [...username]
  const ends = chars[0] + chars.at(-1)
  const accountHint = chars.length >= 3 && /^[a-zA-Z0-9_.\-\u4e00-\u9fff]{2}$/.test(ends)
    ? chars[0] + '***' + chars.at(-1) : '***'
  return { purpose: 'bind', ...(register ? { register } : {}), accountHint, accountHash: digest(username) }
}

function subjects(env, { openid, unionid }) {
  if (typeof openid !== 'string' || !identifier.test(openid) ||
    (unionid !== undefined && (typeof unionid !== 'string' || !identifier.test(unionid)))) return
  // An explicit grant uses the mini-program identity, never an official OpenID.
  return {
    subject: digest(JSON.stringify([env.WECHAT_MINI_APP_ID, openid])),
    union: unionid ? digest(unionid.toLowerCase()) : null,
  }
}

// A new grant cannot take ownership of any existing public-account identity.
// The development dataset is small. Compare digests without storing raw IDs.
async function conflict(db, uid, union) {
  return db.one(
    'SELECT 1 FROM wechat WHERE user_id=? OR SHA2(LOWER(TRIM(unionid)),256)=? LIMIT 1',
    [uid, union])
}

export async function approveBinding(ctx, key, record, identity, commit) {
  const subject = subjects(ctx.env, identity)
  if (!subject) return await commit({ ...record, status: 'fallback' }) ? { status: 'fallback' } : { status: 'expired' }
  let bindingCode
  do { bindingCode = String(randomInt(1_000_000)).padStart(6, '0') }
  while (bindingCode === record.checkNumber)
  // Only the approving phone sees this second code. Scanning somebody
  // else's QR or possessing the web polling key alone cannot bind an account.
  const next = { ...record, ...subject, status: 'binding', codeHash: proof(key, bindingCode) }
  return await commit(next) ? { status: 'binding', bindingCode } : { status: 'expired' }
}

// Return undefined only when no explicit grant exists, allowing the original
// official-account lookup. A conflicting grant must stop resolution.
export async function devBinding(ctx, identity, previous) {
  const subject = previous ? { subject: previous.subject, union: previous.union } : subjects(ctx.env, identity)
  if (!subject) return
  let rows
  try {
    rows = await ctx.db.query(
      'SELECT user_id,subject_hash,union_hash FROM wechat_mini_dev_binding WHERE subject_hash=? OR union_hash=? LIMIT 2',
      [subject.subject, subject.union])
  } catch (err) {
    if (missing(err)) return
    throw err
  }
  if (!rows.length) return
  const row = rows[0], uid = +row.user_id
  if (rows.length !== 1 || row.subject_hash !== subject.subject || !isId(uid) ||
      (row.union_hash && row.union_hash !== subject.union) ||
      !await ctx.db.one('SELECT id FROM user WHERE id=? AND status=10', [uid]) ||
      await conflict(ctx.db, uid, subject.union)) return null
  return { uid, ...subject }
}

function registrationAuthority(ctx) {
  const internal = iamSecret(ctx.env)
  if (!internal || !useIdentity(ctx) || sharedWritePhase(ctx.env) !== 'access') ctx.error(503, '注册暂不可用')
  return internal
}

// Registration is an explicit, separate operation. Only Identity can
// create a shared account, assign the ordinary user role and bind atomically.
async function register(ctx, record, username, password) {
  const internal = registrationAuthority(ctx)
  const blocked = await throttle(ctx, 'rate_limit:wechat-mini:register:' + ctx.ip, 5, 900)
  if (blocked) return blocked
  const { data, status } = await request(ctx, '/internal/account/mini-dev-register', {
    username, password, subjectHash: record.subject, unionHash: record.union,
  }, { internal, timeout: 12000 })
  if (status === 409 || status === 400) ctx.error(status, '注册未完成，请检查账号、密码和绑定状态。')
  if (![200, 201].includes(status) || data.success !== true || !isId(data.uid) ||
    !data.token?.accessToken || !data.token.refreshToken || !data.token.expires) {
    ctx.error(503, '未能确认注册结果，请尝试密码登录。')
  }
  const { accessToken, refreshToken, expires } = data.token
  try {
    const user = await userFromToken(ctx, accessToken)
    const binding = await devBinding(ctx, null, record)
    if (!user || user.authContext || +user.status !== 10 || user.username !== username ||
      +user.id !== +data.uid || binding?.uid !== +user.id) reject(ctx)
    return { status: 'confirmed', token: { accessToken, refreshToken, expires } }
  } catch (err) {
    await authRoutes['v1/auth/logout']({ ...ctx, body: { refreshToken } })
    throw err
  }
}

// A trial login can offer the two choices only after the original phone
// explicitly approved that intent. Keep only opaque identity hashes and
// the original browser pairing until the existing three-minute deadline.
export async function offerAccountChoice(ctx, record, identity, commit) {
  const subject = subjects(ctx.env, identity)
  if (subject && (!subject.union || !await conflict(ctx.db, null, subject.union))) {
    try {
      await ctx.db.query('SELECT user_id,subject_hash,union_hash FROM wechat_mini_dev_binding LIMIT 0')
      const next = { origin: record.origin, browser: record.browser, linkOnMiss: true, ...subject, status: 'unbound' }
      return { status: await commit(next) ? 'unbound' : 'expired' }
    } catch (err) {
      if (!missing(err)) throw err
    }
  }
  return { status: await commit({ ...record, status: 'fallback' }) ? 'fallback' : 'expired' }
}

async function submitChoice(ctx, key, record, commit) {
  if (record.status !== 'unbound' || !record.subject) return { status: 'expired' }
  const { linkOnMiss, approved, username, password, register: signup, bindingCode, purpose } = ctx.body
  if (approved !== true || linkOnMiss !== true || purpose !== undefined || bindingCode !== undefined ||
      (signup !== undefined && signup !== true) || !validUsername(username) ||
      typeof password !== 'string' || !password || password.length > 1024) ctx.error(400, '请确认账号和密码')

  // Reserve before asking Identity to perform any work. Bad credentials
  // may be corrected within the same scan. Never retry ambiguous writes.
  const locked = { ...record, status: 'submitting', attempt: (record.attempt || 0) + 1 }
  const expected = JSON.stringify(locked)
  if (!await commit(locked)) return { status: 'expired' }
  let retry = false
  try {
    const limited = await throttle(ctx, 'rate_limit:wechat-mini:choice:' + key, 5, 180)
    if (limited) return limited
    return signup ? await register(ctx, record, username, password) : await link(ctx, record, username, password)
  } catch (err) {
    retry = [400, 401, 409].includes(err.status)
    if (!signup && [400, 401].includes(err.status)) ctx.error(401, '账号或密码不正确')
    throw err
  } finally {
    // The claimed state is already terminal even when cleanup is unavailable.
    // Never let a Redis cleanup error hide a successful session from its owner.
    await commit(retry ? { ...locked, status: 'unbound' } : undefined, expected).catch(() => {})
  }
}

export async function finishBinding(ctx, key, record, commit) {
  if (record.linkOnMiss) return submitChoice(ctx, key, record, commit)
  if (ctx.body.linkOnMiss !== undefined) return { status: 'expired' }
  // A legacy dedicated binding QR still needs its one-time phone code.
  if (record.purpose !== 'bind' || record.status !== 'binding' || !await commit()) return { status: 'expired' }
  const { username, password, approved, bindingCode } = ctx.body
  if (ctx.body.register !== record.register || approved !== true || !validUsername(username) || !secretMatches(record.accountHash, digest(username)) ||
    typeof password !== 'string' || !password || password.length > 1024 ||
    typeof bindingCode !== 'string' || !/^\d{6}$/.test(bindingCode) ||
    !secretMatches(record.codeHash, proof(key, bindingCode))) reject(ctx)

  if (record.register === true) return register(ctx, record, username, password)
  return link(ctx, record, username, password)
}

async function link(ctx, record, username, password) {
  // Use the existing login handler with its shared rate limit and authoritative
  // Identity provider. Never send any of the mini-program proofs to Identity.
  const result = await authRoutes['v1/auth/login']({ ...ctx, body: { username, password } })
  const token = result?.token
  if (!token) return result // throttled
  try {
    const user = await userFromToken(ctx, token.accessToken)
    if (!user || user.authContext || +user.status !== 10 || user.username !== username ||
      !token.refreshToken || !token.expires) reject(ctx)
    await ctx.db.transaction(async db => {
      const row = await db.one('SELECT username,status FROM user WHERE id=? FOR UPDATE', [user.id])
      if (!row || +row.status !== 10 || row.username !== username ||
          (sharedWritePhase(ctx.env) !== 'off' && user.sessionVersion !== await currentVersion(ctx, user.id)) ||
          await conflict(db, user.id, record.union)) reject(ctx)
      // Unique indexes enforce one user per identity across both API nodes.
      // No UPDATE, replacement or write to an existing identity is allowed.
      await db.query('INSERT INTO wechat_mini_dev_binding (user_id,subject_hash,union_hash) VALUES (?,?,?)',
        [user.id, record.subject, record.union])
    })
    return { status: 'confirmed', token }
  } catch (err) {
    if (token.refreshToken) {
      await authRoutes['v1/auth/logout']({ ...ctx, body: { refreshToken: token.refreshToken } })
    }
    if (err.code === 'ER_DUP_ENTRY' || missing(err)) reject(ctx)
    throw err
  }
}
