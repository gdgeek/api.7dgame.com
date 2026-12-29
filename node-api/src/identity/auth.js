import { accountSaveOptions, ensureUserInfo } from './account-initialization.js'
import { createPrivateKey, createPublicKey } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { jwtVerify, SignJWT } from 'jose'
import { deviceAssignmentsAllowed, digest, isId, localDate, now, randomKey, roleNames, throttle, verifyPassword } from './common.js'
import { auditLogin, canFallback, providerAuth, sharedWritePhase, touchSharedUser, useIdentity } from './provider.js'
import { claimCodeVersion, normalizeCode, resolveCode } from './codes.js'

function deviceId(record) {
  if (record.auth_method === undefined && record.device_sn_id === undefined) return null
  if (record.auth_method !== 'device_sn' || !isId(record.device_sn_id)) return false
  return +record.device_sn_id
}

async function findUser(ctx, id, sn, refresh) {
  if (!isId(id) || sn === false) return null
  const user = await ctx.db.one('SELECT * FROM user WHERE id=?', [+id])
  if (!user || (sharedWritePhase(ctx.env) !== 'off' && +user.status !== 10)) return null
  user.roles = await roleNames(ctx.db, id)
  if (sn !== null) {
    const binding = await ctx.db.one(
      'SELECT device_uuid,enabled FROM device_sn WHERE id=? AND user_id=? AND activated_at IS NOT NULL', [sn, +id])
    if (!binding || (refresh && +binding.enabled !== 1) || !/^[a-z0-9][a-z0-9._:-]{0,254}$/.test(binding.device_uuid ?? '') ||
        +user.status !== 10 || !await deviceAssignmentsAllowed(ctx.db, id, { roles: user.roles })) return null
    Object.defineProperty(user, 'authContext', { value: { auth_method: 'device_sn', device_sn_id: sn } })
  }
  return user
}

export async function authenticate(ctx) {
  const token = /^Bearer\s+(\S+)$/i.exec(ctx.req.headers.authorization ?? '')?.[1]
  return userFromToken(ctx, token)
}

export async function userFromToken(ctx, token) {
  if (!token) return null
  let payload
  try {
    const key = createPublicKey(await readFile(ctx.env.JWT_PUB_KEY || '/var/www/.ssh/jwt-key-pub.pem'))
    ;({ payload } = await jwtVerify(token, key, {
      algorithms: ['ES256'], clockTolerance: 10, requiredClaims: ['exp'],
    }))
  } catch {
    return null
  }
  if (payload.iat > now() + 10 || (payload.uid != null && payload.sub != null && String(payload.uid) !== payload.sub)) return null
  const user = await findUser(ctx, payload.uid ?? payload.sub, deviceId(payload), false)
  if (user && sharedWritePhase(ctx.env) !== 'off') {
    const version = Object.hasOwn(payload, 'session_version') ? payload.session_version : 0
    if (!Number.isSafeInteger(version) || version < 0 || version !== await currentVersion(ctx, user.id)) return null
    Object.defineProperty(user, 'sessionVersion', { value: version })
  }
  return user
}

export async function currentVersion(ctx, uid) {
  try {
    const value = await ctx.redis.get('auth:session-version:v1:' + uid) ?? '0'
    if (/^(0|[1-9]\d*)$/.test(value) && Number.isSafeInteger(+value)) return +value
  } catch {
    // Do not authenticate against an unavailable version store.
  }
  ctx.error(503, 'Session verification is temporarily unavailable.')
}

export function requireCredentials(ctx) {
  if (ctx.user?.authContext?.auth_method === 'device_sn') {
    ctx.error(403, 'Device SN sessions cannot create or change account credentials.')
  }
}

export async function accessToken(ctx, user, session = randomKey(), issued = now(), version) {
  const key = createPrivateKey(await readFile(ctx.env.JWT_KEY || '/var/www/.ssh/jwt-key.pem'))
  const origin = (ctx.req.socket?.encrypted ? 'https://' : 'http://') + ctx.req.headers.host
  // A legacy refresh can land on either API host. Use the canonical Identity
  // claims only when explicitly configured for newly issued shared-mode JWTs.
  const shared = sharedWritePhase(ctx.env) !== 'off'
  const issuer = (shared && ctx.env.IDENTITY_SHARED_JWT_ISSUER?.trim()) || origin
  const audience = (shared && ctx.env.IDENTITY_SHARED_JWT_AUDIENCE?.trim()) || ctx.env.JWT_AUDIENCE || origin
  const claims = { uid: +user.id, session_id: session, ...user.authContext }
  if (shared) claims.session_version = version ?? await currentVersion(ctx, user.id)
  return new SignJWT(claims)
    .setProtectedHeader({ typ: 'JWT', alg: 'ES256' })
    .setIssuer(issuer).setAudience(audience)
    .setJti(randomKey()).setSubject(String(user.id))
    .setIssuedAt(issued).setNotBefore(issued).setExpirationTime(issued + 10800)
    .sign(key)
}

// Yii Redis ActiveRecord uses a list of primary keys, a counter and one hash per session.
// Keep the layout for both PHP and Node. Compare the current record inside the rotation
// script so a concurrent logout or another rotation cannot mint a second token.
const rotate = `
local prefix = KEYS[1]
if KEYS[2] and (redis.call('GET',KEYS[2]) or '0') ~= ARGV[3] then return 0 end
if ARGV[1] ~= '' then
  local old = prefix .. ':a:' .. ARGV[1]
  if redis.call('HGET',old,'key') ~= ARGV[2] or redis.call('HEXISTS',old,'revoked_at') == 1 then return 0 end
  local exp = tonumber(redis.call('HGET',old,'expires_at'))
  if exp and exp <= tonumber(redis.call('TIME')[1]) then return 0 end
  redis.call('DEL',old)
  redis.call('LREM',prefix,0,ARGV[1])
end
local id = redis.call('INCR', prefix .. ':s:id')
redis.call('HSET',prefix .. ':a:' .. id,'id',id,unpack(ARGV,KEYS[2] and 4 or 3))
redis.call('RPUSH',prefix,id)
return id
`

export async function issue(ctx, user, { session = randomKey(), old, captureRequest = true, sessionVersion } = {}) {
  // SessionService reauthorizes an SN session at issuance. A disablement
  // or role change can happen while the legacy refresh saves the user.
  const sn = deviceId(user.authContext ?? {})
  const shared = sharedWritePhase(ctx.env) !== 'off'
  const version = shared ? sessionVersion ?? await currentVersion(ctx, user.id) : undefined
  if (sn !== null || shared) {
    const fresh = await findUser(ctx, user.id, sn, true)
    if (!fresh || (shared && user.password_hash && user.password_hash !== fresh.password_hash)) {
      ctx.error(401, sn !== null ? 'Device SN authorization is unavailable or invalid.' : 'Account is unavailable.')
    }
  }
  const issued = now()
  const refreshToken = randomKey(48)
  const ttl = Number(ctx.env.JWT_REFRESH_TOKEN_EXPIRY)
  const record = {
    user_id: user.id, key: digest(refreshToken), session_id: session,
    created_at: issued, expires_at: issued + (Number.isSafeInteger(ttl) && ttl > 0 ? ttl : 604800),
    // WeChat uses User::token() without SessionService's HTTP context.
    ...(captureRequest && { ip: ctx.ip, user_agent: ctx.req.headers['user-agent'] }),
    ...user.authContext,
  }
  const access = await accessToken(ctx, user, session, issued, version)
  const keys = shared ? ['refresh_token', 'auth:session-version:v1:' + user.id] : ['refresh_token']
  const id = await ctx.redis.eval(rotate, keys.length, ...keys, old?.id ?? '', old?.key ?? '', ...(shared ? [version] : []),
    ...Object.entries(record).filter(([, value]) => value != null).flat())
  if (!id) ctx.error(401, 'Refresh token is invalid.')
  return { accessToken: access, expires: localDate(issued + 10800), refreshToken }
}

const findRefresh = `
local prefix = KEYS[1]
local legacy = nil
for _,id in ipairs(redis.call('LRANGE',prefix,0,-1)) do
  local key = prefix .. ':a:' .. id
  local value = redis.call('HGET',key,'key')
  if value == ARGV[1] then return redis.call('HGETALL',key) end
  if value == ARGV[2] then legacy = key end
end
if legacy then return redis.call('HGETALL',legacy) end
return {}
`

async function lookup(ctx, raw) {
  if (!raw) return null
  // Pre-hash sessions may contain a plaintext token. A hex digest is never a valid
  // legacy token as the stored digest itself must not be accepted for authentication.
  const legacy = /^[a-f0-9]{64}$/.test(raw) ? '' : raw
  const values = await ctx.redis.eval(findRefresh, 1, 'refresh_token', digest(raw), legacy)
  if (!values.length) return null
  const record = Object.create(null)
  for (let i = 0; i < values.length; i += 2) record[values[i]] = values[i + 1]
  return isId(record.id) && record.key ? record : null
}

export async function revokeUserSessions(ctx, userId) {
  const shared = sharedWritePhase(ctx.env) !== 'off'
  const keys = shared ? ['refresh_token', 'auth:session-version:v1:' + userId] : ['refresh_token']
  return ctx.redis.eval(`
    if KEYS[2] then redis.call('INCR',KEYS[2]) end
    local removed = 0
    for _,id in ipairs(redis.call('LRANGE',KEYS[1],0,-1)) do
      local key = KEYS[1] .. ':a:' .. id
      if redis.call('HGET',key,'user_id') == ARGV[1] then
        removed = removed + redis.call('DEL',key)
        redis.call('LREM',KEYS[1],0,id)
      end
    end
    return removed
  `, keys.length, ...keys, userId)
}

async function login(ctx) {
  const { username, password } = ctx.body
  if (typeof username !== 'string' || !username || username === '0') ctx.error(400, 'username is required')
  if (typeof password !== 'string' || !password || password === '0') ctx.error(400, 'password is required')
  if (useIdentity(ctx)) return providerAuth(ctx, 'login', { username, password })
  const user = await ctx.db.one('SELECT * FROM user WHERE username=?', [username])
  if (sharedWritePhase(ctx.env) !== 'off' && +user?.status !== 10) ctx.error(401, 'Invalid credentials.')
  if (!user) ctx.error(400, 'no user')
  if (!await verifyPassword(password, user.password_hash)) ctx.error(400, 'wrong password')
  const sessionId = randomKey()
  const token = await issue(ctx, user, { session: sessionId })
  await auditLogin(ctx, user, username, sessionId)
  return token
}

async function logout(ctx) {
  const refreshToken = typeof ctx.body.refreshToken === 'string' && ctx.body.refreshToken || null
  let providerError
  if (useIdentity(ctx)) {
    try {
      const revoked = await providerAuth(ctx, 'logout', { refreshToken })
      // Identity logout is idempotent. Even a token stored only in legacy
      // Redis gets a successful response without matching an Identity row.
      if (revoked !== null && sharedWritePhase(ctx.env) === 'off') return revoked
    } catch (err) {
      if (sharedWritePhase(ctx.env) !== 'off') providerError = err
    }
  }
  const record = await lookup(ctx, refreshToken)
  if (!record && providerError) throw providerError
  if (record && !record.revoked_at) {
    await ctx.redis.eval(`
      if redis.call('HGET',KEYS[1],'key') == ARGV[1] then redis.call('HSET',KEYS[1],'revoked_at',ARGV[2]) end
      return 1
    `, 1, 'refresh_token:a:' + record.id, record.key, now())
  }
  return true
}

export async function issueUserToken(ctx, user, sessionVersion) {
  if (useIdentity(ctx)) {
    let token
    try {
      token = await providerAuth(ctx, 'issue-user-token', { legacyUserId: +user.id, sessionVersion })
    } catch (err) {
      if (!canFallback(ctx) || sharedWritePhase(ctx.env) !== 'off') throw err
    }
    if (token === null) ctx.error(401, 'Identity provider rejected device authorization.')
    if (token) return token
  }
  return issue(ctx, user, { sessionVersion })
}

async function exchangeCode(ctx, code, failure) {
  const record = await resolveCode(ctx, code)
  if (record?.expires_in) {
    const user = await findUser(ctx, record.user_id, null, true)
    if (user) {
      const claim = await claimCodeVersion(ctx, code, record)
      if (claim) return issueUserToken(ctx, user, claim.sessionVersion)
    }
  }
  ctx.error(401, failure)
}

// Match User::save and afterSave on legacy refresh. Node reads profiles
// directly and has no Yii FileCache to expire.
async function saveOnRefresh(ctx, user) {
  if (sharedWritePhase(ctx.env) !== 'off') return touchSharedUser(ctx, user.id)
  await ctx.db.transaction(async db => {
    const row = await db.one('SELECT username FROM user WHERE id=? FOR UPDATE', [user.id])
    if (!row?.username?.trim()) ctx.error(400, 'save error')
    await db.query('UPDATE user SET updated_at=? WHERE id=?', [now(), user.id])
    await ensureUserInfo(db, user.id)
  }, accountSaveOptions)
}

async function refresh(ctx) {
  const raw = ctx.body.refreshToken
  if (typeof raw !== 'string' || !raw) ctx.error(400, 'refreshToken is required')
  const { key, wrapped } = normalizeCode(raw)
  if (wrapped) return exchangeCode(ctx, key, 'Login code is invalid or expired.')
  if (useIdentity(ctx)) {
    let token
    try {
      token = await providerAuth(ctx, 'refresh', { refreshToken: key })
    } catch (err) {
      if (!canFallback(ctx)) throw err
    }
    if (token === null) ctx.error(401, 'Identity provider rejected device authorization.')
    if (token) return token
  }
  const record = await lookup(ctx, key)
  const invalid = 'Refresh token is invalid.'
  if (!record) return exchangeCode(ctx, key, invalid)
  let failure = record.revoked_at ? invalid : +record.expires_at <= now() ? 'Refresh token is expired.' : null
  if (!failure) {
    const sn = deviceId(record)
    const user = await findUser(ctx, record.user_id, sn, true)
    if (user) {
      await saveOnRefresh(ctx, user)
      return issue(ctx, user, { old: record })
    }
    if (sn !== null) ctx.error(401, 'Device SN authorization is unavailable or invalid.')
    failure = 'User is not found.'
  }
  await ctx.redis.multi().del('refresh_token:a:' + record.id).lrem('refresh_token', 0, record.id).exec()
  return exchangeCode(ctx, key, failure)
}

function auth(action, handler, passwordFailuresOnly = false) {
  return async ctx => {
    const login = action === 'login'
    const key = 'rate_limit:' + (login ? 'login:' : 'ip:') + ctx.ip
    const reservation = passwordFailuresOnly ? randomKey(16) : undefined
    const blocked = await throttle(ctx, key, login ? 5 : 100, login ? 900 : 60, reservation)
    if (blocked) return blocked
    const result = await handler(ctx)
    if (result === null) ctx.error(401, 'Identity provider rejected device authorization.')
    if (action !== 'logout' && ((useIdentity(ctx) && sharedWritePhase(ctx.env) !== 'off') || reservation) &&
        !await userFromToken(ctx, result.accessToken)) ctx.error(401, 'Account is unavailable.')
    // The development QR has its own per-scan budget. After a verified
    // password release only this request's slot, never another login's.
    if (reservation) await ctx.redis.zrem(key, reservation).catch(() => {})
    return { success: true, message: action, [action === 'logout' ? 'revoked' : 'token']: result }
  }
}

export const loginForDevBinding = auth('login', login, true)

export const authRoutes = {
  'v1/auth/login': auth('login', login),
  'v1/auth/refresh': auth('refresh', refresh),
  'v1/auth/logout': auth('logout', logout),
  'v1/auth/sn-activate': ctx => ctx.error(410, "SN activation has moved to the y1 service. Use this environment's y1 /v1/auth/sn-activate endpoint."),
  'v1/auth/sn-login': ctx => ctx.error(410, "SN login has moved to the y1 service. Use this environment's y1 /v1/auth/sn-login endpoint."),
}
