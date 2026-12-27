import { usesOwnerGuard } from './wechat-history.js'
import { randomBytes, randomInt } from 'node:crypto'
import { currentVersion, issue, userFromToken } from './auth.js'
import { digest, enabled, isId, randomKey, secretMatches, throttle } from './common.js'
import { accountSecret, providerAuth, sharedWritePhase, useIdentity } from './provider.js'
import { approveBinding, bindingRequest, devBinding, devBindingEnabled, finishBinding, offerAccountChoice } from './mini-dev-binding.js'
import { createMiniWechatClient } from './mini-wechat-client.js'

const lifetime = 180
const webOrigins = new Set(['https://bujiaban.com', 'https://www.bujiaban.com'])
const trialOrigin = 'https://d.dev.xrugc.com'
const preview = env => ['trial', 'develop'].includes(env.WECHAT_MINI_VERSION)
const scenePrefix = env => preview(env) ? 't_' : 'w_'
const appIdPattern = /^wx[a-f0-9]{16}$/
const expired = { status: 'expired' }
const fallback = { status: 'fallback' }

export function miniLoginEnabled(env) {
  // Enabling the transport alone must never turn on cross-app account matching.
  const id = env.WECHAT_MINI_APP_ID
  const upstreamReady = !useIdentity({ env }) || Boolean(env.IDENTITY_AUTH_BASE_URL?.trim() &&
    (env.IDENTITY_TOKEN_ISSUANCE_INTERNAL_API_TOKEN?.trim() || accountSecret(env)))
  return upstreamReady && enabled(env.ENABLE_WECHAT_MINI_LOGIN) && enabled(env.WECHAT_MINI_UNION_VERIFIED) &&
    appIdPattern.test(id) && id !== env.WECHAT_APP_ID && id !== env.WECHAT_APPID &&
    /^\S{16,128}$/.test(env.WECHAT_MINI_SECRET ?? '') &&
    ['release', 'trial', 'develop'].includes(env.WECHAT_MINI_VERSION || 'release')
}

const clients = new WeakMap()
function client(ctx) {
  if (ctx.miniWechatClient) return ctx.miniWechatClient
  const { env } = ctx
  if (!clients.has(env)) {
    clients.set(env, createMiniWechatClient({
      appId: env.WECHAT_MINI_APP_ID, secret: env.WECHAT_MINI_SECRET, version: env.WECHAT_MINI_VERSION || 'release',
    }))
  }
  return clients.get(env)
}

const keyFor = (env, scene) => 'auth:wechat-mini:v1:' + digest(
  JSON.stringify([env.WECHAT_MINI_APP_ID, env.WECHAT_MINI_VERSION || 'release', env.DEPLOYMENT_MODE || 'cloud',
    env.MYSQL_DB || env.MYSQL_DATABASE || 'bujiaban', useIdentity({ env }), sharedWritePhase(env),
    env.WECHAT_MINI_LEGACY_OFFICIAL_APP_ID || '', scene]))

// Exactly one transition wins, even when B0 and B1 see the same poll or
// a cancellation races a slow code exchange. Never revive an expired scene.
const transition = `
  if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end
  if ARGV[2] == '' then return redis.call('DEL', KEYS[1]) end
  local ttl = redis.call('PTTL', KEYS[1])
  if ttl <= 0 then return 0 end
  redis.call('SET', KEYS[1], ARGV[2], 'PX', ttl)
  return 1
`

async function storage(ctx, operation) {
  try { return await operation() } catch { ctx.error(503, 'Login storage temporarily unavailable.') }
}

async function start(ctx, origin, bind) {
  const denied = await throttle(ctx, 'rate_limit:wechat-mini:start:' + digest(ctx.ip), 60, 60)
  if (denied) return denied
  const { linkOnMiss } = ctx.body
  if (linkOnMiss !== undefined) {
    if (!devBindingEnabled(ctx.env)) ctx.error(403, '开发站未启用微信绑定')
    if (linkOnMiss !== true || bind || ctx.body.register !== undefined || ctx.body.purpose !== undefined) {
      ctx.error(400, '请先扫码确认登录，再选择操作')
    }
  }
  const purpose = bind ? await bindingRequest(ctx) : undefined
  // Never overlap the AR device admin's unprefixed 32-character tickets.
  const scene = scenePrefix(ctx.env) + randomBytes(15).toString('hex')
  const browserKey = randomKey(32)
  const checkNumber = String(randomInt(1_000_000)).padStart(6, '0')
  let image
  try { image = await client(ctx).image(scene) } catch { ctx.error(503, '小程序码暂时不可用') }
  const record = { origin, ...purpose, linkOnMiss, browser: digest(browserKey), checkNumber, status: 'pending' }
  const ok = await storage(ctx, () => ctx.redis.set(keyFor(ctx.env, scene), JSON.stringify(record), 'EX', lifetime, 'NX'))
  if (!ok) ctx.error(503, '请重新获取小程序码')
  return { scene, browserKey, checkNumber, image, expiresIn: lifetime }
}

// Compare once via the index and again byte-for-byte. The production schema
// uses a case-insensitive collation. Never search by the mini app OpenID.
async function resolveBinding(ctx, { unionid, bindingId, fingerprint }) {
  const byId = bindingId !== undefined
  const rows = await ctx.db.query(
    'SELECT id,user_id,openid,unionid FROM wechat WHERE ' + (byId ? 'id' : 'unionid') + '=? LIMIT 2',
    [byId ? bindingId : unionid])
  const row = rows[0]
  if (rows.length !== 1 || !isId(row.id) || !row.openid?.trim() || !row.unionid?.trim()) return
  const mark = digest(JSON.stringify([row.openid, row.unionid, row.user_id]))
  if (byId ? mark !== fingerprint : row.unionid !== unionid) return
  const guarded = await usesOwnerGuard(ctx.db, ctx.env)
  let uid = row.user_id
  if (uid == null) {
    if (guarded) return
    // Optional one-generation bridge. An unbound official-account scan by
    // itself is never proof of account ownership. Require independent records.
    const official = ctx.env.WECHAT_MINI_LEGACY_OFFICIAL_APP_ID
    if (!appIdPattern.test(official) || official === ctx.env.WECHAT_MINI_APP_ID) return
    let matches
    try {
      matches = await ctx.db.query(
        "SELECT x.user_id FROM wx x JOIN user u ON u.id=x.user_id AND BINARY u.wx_openid=BINARY x.wx_openid " +
        "JOIN auth_identities a ON a.provider='wechat_official_account' AND BINARY a.provider_app_id=? " +
        'AND BINARY a.openid=BINARY x.wx_openid AND BINARY a.unionid=? ' +
        'WHERE x.wx_openid=? AND BINARY x.wx_openid=? AND u.status=10 LIMIT 2',
        [official, row.unionid, row.openid, row.openid])
    } catch (err) {
      // Fresh installations have no optional auth-service schema.
      if (['ER_NO_SUCH_TABLE', 'ER_TABLEACCESS_DENIED_ERROR'].includes(err.code)) return
      throw err
    }
    if (matches.length !== 1) return
    uid = matches[0].user_id
  }
  if (!isId(uid)) return
  const user = await ctx.db.one(
    'SELECT u.id FROM user u WHERE u.id=? AND u.status=10 ' +
    'AND NOT EXISTS (SELECT 1 FROM wechat WHERE user_id=u.id AND id<>?) ' +
    (guarded
      ? 'AND NOT EXISTS (SELECT 1 FROM wechat_dev_owner_guard WHERE open_hash=SHA2(LOWER(TRIM(?)),256)) '
      : 'AND NOT EXISTS (SELECT 1 FROM wx WHERE wx_openid=? AND user_id<>u.id) ') +
    'AND NOT EXISTS (SELECT 1 FROM user WHERE wx_openid=? AND id<>u.id)',
    [uid, row.id, row.openid, row.openid])
  if (user) return { uid: +user.id, bindingId: row.id, fingerprint: mark }
}

function ownsScan(record, phoneKey) {
  return record.status === 'scanned' && typeof phoneKey === 'string' && /^[A-Za-z0-9_-]{43}$/.test(phoneKey) &&
    secretMatches(digest(phoneKey), record.phone)
}

// Lock the first scanner without asking WeChat for an identity before consent.
// The phone can re-inspect with the same in-memory key after a background switch.
async function inspect(ctx, key, record, commit) {
  let { phoneKey } = ctx.body
  if (record.status === 'pending' && phoneKey === undefined) {
    phoneKey = randomKey(32)
    if (!await commit({ ...record, phone: digest(phoneKey), status: 'scanned' })) return expired
  } else if (!ownsScan(record, phoneKey)) return expired
  const ttl = await storage(ctx, () => ctx.redis.pttl(key))
  if (ttl <= 0) return expired
  return {
    ...(record.linkOnMiss ? { linkOnMiss: true } : {}),
    ...(record.purpose === 'bind' ? { purpose: 'bind', accountHint: record.accountHint, ...(record.register ? { register: true } : {}) } : {}),
    status: 'scanned', site: new URL(record.origin).host, checkNumber: record.checkNumber,
    expiresIn: Math.ceil(ttl / 1000), phoneKey,
  }
}

async function confirm(ctx, key, record, commit) {
  const { approved, phoneKey, checkNumber, code } = ctx.body
  if (!ownsScan(record, phoneKey) || !secretMatches(checkNumber, record.checkNumber)) return expired
  if (ctx.body.linkOnMiss !== undefined && (ctx.body.linkOnMiss !== true || !record.linkOnMiss || !approved)) {
    ctx.error(400, '请核对本次登录请求')
  }
  if (typeof approved !== 'boolean') ctx.error(400, '请明确确认或取消登录')
  if (!approved) {
    if (code !== undefined) ctx.error(400, '取消登录无需微信凭证')
    return await commit({ ...record, status: 'cancelled' }) ? { status: 'cancelled' } : expired
  }
  if (ctx.body.purpose !== record.purpose || ctx.body.register !== record.register) ctx.error(400, '请使用新版小程序确认操作')
  if (typeof code !== 'string' || !/^[A-Za-z0-9_-]{8,128}$/.test(code)) ctx.error(400, '无效的微信登录凭证')
  const denied = await throttle(ctx, 'rate_limit:wechat-mini:confirm:' + key, 5, 180)
  if (denied) return denied
  let identity
  try { identity = await client(ctx).identity(code) } catch (err) {
    if (err.code === 'WECHAT_CODE_REJECTED') ctx.error(400, '微信登录凭证已失效，请重试')
    ctx.error(503, '微信登录暂时不可用')
  }
  if (record.purpose === 'bind') return approveBinding(ctx, key, record, identity, commit)
  const unionid = identity.unionid
  let binding = devBindingEnabled(ctx.env) ? await devBinding(ctx, identity) : undefined
  if (binding === undefined && typeof unionid === 'string' && /^[A-Za-z0-9_-]{16,128}$/.test(unionid)) {
    binding = await resolveBinding(ctx, { unionid })
  }
  // Older phones may approve login only. Never upgrade that approval to
  // permission to link an account, nor offer linking after a conflict.
  if (binding === undefined && record.linkOnMiss && ctx.body.linkOnMiss === true) {
    return offerAccountChoice(ctx, record, identity, commit)
  }
  if (record.linkOnMiss && !binding) {
    console.info(binding === null ? 'mini.trial grant_conflict' : 'mini.trial login_only')
  }
  const status = binding ? 'confirmed' : 'fallback'
  const sessionVersion = binding && sharedWritePhase(ctx.env) !== 'off' ? await currentVersion(ctx, binding.uid) : undefined
  if (!await commit({ ...record, ...binding, status, sessionVersion })) return expired
  return { status }
}

// Issue through the same authority that will receive refresh and logout.
// A failed Identity exchange must never leave a second, local session.
async function sessionToken(ctx, uid, sessionVersion) {
  if (!useIdentity(ctx)) return issue(ctx, { id: uid }, { captureRequest: false, sessionVersion })
  const token = await providerAuth(ctx, 'issue-user-token', { legacyUserId: uid, sessionVersion })
  if (!token || typeof token.accessToken !== 'string' || !token.accessToken ||
      typeof token.refreshToken !== 'string' || !token.refreshToken || typeof token.expires !== 'string' || !token.expires) {
    ctx.error(401, '登录会话不可用')
  }
  const user = await userFromToken(ctx, token.accessToken)
  if (!user || +user.id !== uid || +user.status !== 10 || user.authContext) ctx.error(401, '登录账号未通过校验')
  return { accessToken: token.accessToken, refreshToken: token.refreshToken, expires: token.expires }
}

async function handle(ctx, action) {
  ctx.header('Cache-Control', 'no-store, private')
  ctx.format = 'json'
  if (!miniLoginEnabled(ctx.env)) ctx.error(403, '小程序登录未启用')
  const bind = action === 'bind-start' || action === 'bind-finish'
  if (bind && !devBindingEnabled(ctx.env)) ctx.error(403, '开发站未启用微信绑定')
  const web = bind || ['start', 'poll', 'cancel'].includes(action)
  const origin = ctx.req.headers.origin
  const local = ctx.env.DEPLOYMENT_MODE === 'local' && origin === 'http://localhost:3001'
  const allowed = preview(ctx.env) ? origin === trialOrigin : webOrigins.has(origin) || local
  if (web && !allowed) ctx.error(403, '不支持此登录来源')
  if (ctx.req.url.includes('?') || !ctx.body || typeof ctx.body !== 'object' || Array.isArray(ctx.body)) {
    ctx.error(400, '请使用 JSON 请求正文')
  }
  if (action === 'start' || action === 'bind-start') return start(ctx, origin, bind)
  const { scene, browserKey } = ctx.body
  if (typeof scene !== 'string' || !scene.startsWith(scenePrefix(ctx.env)) || !/^[wt]_[a-f0-9]{30}$/.test(scene)) {
    ctx.error(400, '小程序码格式错误')
  }
  const key = keyFor(ctx.env, scene)
  const raw = await storage(ctx, () => ctx.redis.get(key))
  if (!raw) return expired
  const record = JSON.parse(raw)
  if ((record.purpose === 'bind' || record.subject || record.linkOnMiss) && !devBindingEnabled(ctx.env)) return expired
  const commit = (next, expected = raw) => storage(ctx, () => ctx.redis.eval(
    transition, 1, key, expected, next ? JSON.stringify(next) : ''))
  if (action === 'inspect') return inspect(ctx, key, record, commit)
  if (action === 'confirm') return confirm(ctx, key, record, commit)
  if (record.origin !== origin || typeof browserKey !== 'string' || !secretMatches(digest(browserKey), record.browser)) return expired
  // A submitted form has already claimed this scan. Neither a stale poll
  // nor a second submit may clear the claim during the account transaction.
  if (record.status === 'submitting') return expired
  if (action === 'bind-finish') return finishBinding(ctx, key, record, commit)
  if (action === 'cancel') {
    // Between the read and delete a phone can scan and then decide. Retry only
    // on these two possible transitions, always checking the browser binding.
    let current = raw
    for (let attempt = 0; attempt < 3; attempt++) {
      if (await storage(ctx, () => ctx.redis.eval(transition, 1, key, current, ''))) break
      current = await storage(ctx, () => ctx.redis.get(key))
      if (!current) break
      const latest = JSON.parse(current)
      if (latest.browser !== record.browser || latest.status === 'submitting') break
    }
    return expired
  }
  if (record.status === 'unbound' && record.ownerProof) return { status: 'unbound', existingOnly: true }
  if (['pending', 'scanned', 'binding', 'unbound'].includes(record.status)) return { status: record.status }
  if (!await commit()) return expired
  if (record.status === 'cancelled') return { status: 'cancelled' }
  if (record.status !== 'confirmed') return fallback
  // Check binding, status and revocation again at the actual session handoff.
  const binding = record.subject ? await devBinding(ctx, null, record) : await resolveBinding(ctx, record)
  if (!binding || binding.uid !== record.uid ||
      (sharedWritePhase(ctx.env) !== 'off' && record.sessionVersion !== await currentVersion(ctx, binding.uid))) {
    if (record.linkOnMiss) console.info('mini.trial recheck_failed')
    return fallback
  }
  const token = await sessionToken(ctx, binding.uid, record.sessionVersion)
  return { status: 'confirmed', token }
}

export const miniLoginRoutes = Object.fromEntries(['start', 'inspect', 'confirm', 'poll', 'cancel', 'bind-start', 'bind-finish'].map(action =>
  ['v1/wechat/mini/' + action, ctx => handle(ctx, action)]))
