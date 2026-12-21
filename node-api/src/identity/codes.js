import { isIP } from 'node:net'
import { requireCredentials } from './auth.js'
import { digest, enabled, localDate, now, randomKey, throttle } from './common.js'
import { sharedWritePhase } from './provider.js'

export function normalizeCode(raw) {
  const input = typeof raw === 'string' ? raw.trim() : ''
  const match = /(?:^|[?&])web_([^&#\s]+)/.exec(input)
  return { wrapped: !!match || input.startsWith('web_'), key: match?.[1] ?? input.replace(/^web_/, '') }
}

const defaultPrefix = 'auth:login-code:v1'
const protocolFingerprint = prefix => digest(['login-code-v1', prefix, '60', '300'].join('\n'))
// The expected default is pinned in Yii's common/config/params.php, independently
// of the current prefix. A custom Redis namespace requires an explicit matching value.
const defaultFingerprint = protocolFingerprint(defaultPrefix)
const trim = value => String(value).replace(/^[ \t\n\r\v\0]+|[ \t\n\r\v\0]+$/g, '')
const integer = value => /^-?\d+$/.test(trim(value)) ? Number(trim(value)) : NaN

export function codeSettings(env) {
  const read = trim(env.LOGIN_CODE_READ_MODE ?? 'database').toLowerCase()
  const write = trim(env.LOGIN_CODE_WRITE_MODE ?? 'database').toLowerCase()
  const prefix = trim(env.LOGIN_CODE_REDIS_PREFIX ?? defaultPrefix).replace(/:+$/, '')
  const limit = integer(env.LOGIN_CODE_ISSUE_LIMIT ?? 5)
  const legacy = trim(env.LOGIN_CODE_LEGACY_DB_AVAILABLE ?? true)
  const fingerprint = protocolFingerprint(prefix)
  const expected = env.LOGIN_CODE_PROTOCOL_FINGERPRINT ?? defaultFingerprint
  if (!['database/database', 'database/dual', 'redis-first/dual', 'redis-first/redis', 'redis/redis'].includes(read + '/' + write) ||
      !/^[a-z][a-z0-9:_-]{0,127}$/.test(prefix) || !Number.isInteger(limit) || limit < 2 || limit > 20 ||
      integer(env.LOGIN_CODE_ACTIVE_WINDOW_SECONDS ?? 60) !== 60 || integer(env.LOGIN_CODE_RECORD_TTL_SECONDS ?? 300) !== 300 ||
      integer(env.LOGIN_CODE_ISSUE_WINDOW_SECONDS ?? 60) !== 60 ||
      !/^(0|1|true|false|yes|no|on|off)$/i.test(legacy) || (!enabled(legacy) && read !== 'redis')) {
    throw new Error('Invalid LOGIN_CODE configuration.')
  }
  if ((expected !== '' && !/^[a-f0-9]{64}$/.test(expected)) || (write !== 'database' && expected !== fingerprint)) {
    throw new Error('Invalid LOGIN_CODE_PROTOCOL_FINGERPRINT.')
  }
  return { read, write, limit, prefix, fingerprint }
}

function validDomain(name) {
  return typeof name === 'string' && name.length <= 253 && name.toLowerCase() === name &&
    (isIP(name) || name.split('.').every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)))
}

function frontendContext({ req, env }) {
  const { origin, referer } = req.headers
  const parse = (value, referrer) => {
    try {
      const url = new URL(value)
      if (url.username || url.password || !['http:', 'https:'].includes(url.protocol)) return
      if (!referrer && (url.search || url.hash || url.pathname !== '/')) return
      return url
    } catch {}
  }
  const url = parse(origin || referer, !origin)
  if (url && validDomain(url.hostname) && env.CORS_ALLOWED_ORIGINS?.split(',').some(x => parse(x.trim())?.origin === url.origin)) {
    return { frontend_domain: url.hostname }
  }
  return {}
}

function millis([s, us]) {
  if (!/^\d+$/.test(s) || !/^\d+$/.test(us) || +us >= 1000000) throw new Error('Invalid Redis TIME response')
  return Number(s) * 1000 + Math.floor(Number(us) / 1000)
}

export async function loginCodeClockError(ctx, settings) {
  if (settings.write === 'database') return
  const start = Date.now()
  const time = millis(await ctx.redis.time())
  if (Math.abs(Math.floor((start + Date.now()) / 2) - time) > 1000) return 'application_clock_skew'
  if (settings.read === 'redis-first') {
    const { ms } = await ctx.db.one("SELECT TIMESTAMPDIFF(MICROSECOND,'1970-01-01 00:00:00',UTC_TIMESTAMP(3))/1000 ms")
    if (ms == null || !Number.isFinite(+ms) || +ms < 0) throw new Error('Invalid MySQL UTC time')
    if (Math.abs(+ms - time) > 1000) return 'mysql_clock_skew'
  }
}

async function ready(ctx, settings) {
  const error = await loginCodeClockError(ctx, settings)
  if (error) throw new Error(error)
}

const unavailable = ctx => ctx.error(503, 'Login code storage is temporarily unavailable.')

// One claim across B0/B1 and all sources. In particular, deleting only the
// Redis record could expose the same code again through the dual-write DB.
// Do not release a claim after an ambiguous upstream token issuance.
const claimedKey = raw => 'auth:login-code:claimed:v1:' + digest(raw)
const codeVersion = raw => 'auth:login-code:version:v1:' + digest(raw)
const sessionVersion = user => 'auth:session-version:v1:' + user
const versionMatches = `
  local version = redis.call('GET', KEYS[3]) or '0'
  if not string.match(version, '^%d+$') or version ~= (redis.call('GET', KEYS[2]) or '0') then return 0 end
`
export async function claimCode(ctx, raw, record) {
  return Boolean(await claimCodeVersion(ctx, raw, record))
}

export async function claimCodeVersion(ctx, raw, record) {
  if (sharedWritePhase(ctx.env) === 'off') return {}
  if (!Number.isSafeInteger(+record.user_id) || +record.user_id <= 0 || !(record.expires_at > now())) return false
  try {
    const claimed = await ctx.redis.eval(versionMatches +
      "if redis.call('SET', KEYS[1], '1', 'EX', 300, 'NX') then return version end",
      3, claimedKey(raw), codeVersion(raw), sessionVersion(record.user_id))
    if (typeof claimed !== 'string' || !Number.isSafeInteger(+claimed) || record.expires_at <= now()) return false
    return { sessionVersion: +claimed }
  } catch {
    unavailable(ctx)
  }
}

export async function resolveCode(ctx, raw, userId) {
  if (!raw) return null
  try {
    const settings = codeSettings(ctx.env)
    const hash = digest(raw)
    let current = now()
    if (settings.read !== 'database') {
      await ready(ctx, settings)
      const key = settings.prefix + ':code:' + hash
      const results = await ctx.redis.multi().get(key).pttl(key).time().exec()
      if (!results || results.some(([error]) => error)) throw new Error('Unreadable code')
      const [payload, ttl, time] = results.map(([, result]) => result)
      const ms = millis(time)
      current = Math.floor(ms / 1000)
      if (payload !== null && ttl !== -2) {
        if (ttl < 0 || ttl > 300000 || Buffer.byteLength(payload) > 2048) throw new Error('Invalid record')
        const row = JSON.parse(payload)
        if (row.v !== 1 || !Number.isSafeInteger(row.user_id) || row.user_id <= 0 ||
            !Number.isSafeInteger(row.issued_at) || row.issued_at > current || row.issued_at <= 0 ||
            row.expires_at !== row.issued_at + 60 || row.purpose !== 'web-device-login' || row.issuer !== 'main-api' ||
            !row.context || typeof row.context !== 'object' || Array.isArray(row.context) ||
            ('frontend_domain' in row.context && !validDomain(row.context.frontend_domain))) throw new Error('Invalid record')
        const seconds = Math.max(0, Math.ceil(Math.min(row.expires_at * 1000 - ms, ttl - 240000) / 1000))
        return { user_id: row.user_id, expires_at: row.expires_at, expires_in: seconds }
      }
      if (ttl !== -2) throw new Error('Inconsistent record')
      if (settings.read !== 'redis-first') return null
    }
    const row = await ctx.db.one(
      "SELECT l.user_id, TIMESTAMPDIFF(SECOND,'1970-01-01 08:00:00',l.created_at) AS issued FROM user_linked l " +
      "WHERE l.`key`=? " + (userId ? 'AND l.user_id=? ' : '') +
      'AND NOT EXISTS (SELECT 1 FROM user_linked n WHERE n.user_id=l.user_id AND n.id>l.id) ORDER BY l.id DESC LIMIT 1',
      userId ? [hash, userId] : [hash])
    if (!row || !(+row.issued > 0) || !(+row.user_id > 0) || (settings.read === 'redis-first' && current >= +row.issued + 300)) return null
    return { user_id: +row.user_id, expires_at: +row.issued + 60,
      expires_in: +row.issued > current ? 0 : Math.max(0, +row.issued + 60 - current) }
  } catch {
    unavailable(ctx)
  }
}

async function issue(ctx) {
  requireCredentials(ctx)
  const settings = codeSettings(ctx.env)
  const user = +ctx.user.id
  try {
    await ready(ctx, settings)
  } catch {
    unavailable(ctx)
  }
  if (settings.write !== 'database') {
    const limited = await throttle(ctx, settings.prefix + ':issue-rate:user-linked-issue:user_' + user, settings.limit, 60)
    if (limited) return limited
  }
  for (let attempt = 0; attempt < 5; attempt++) {
    const key = randomKey(48)
    if (key.startsWith('web_')) continue
    const hash = digest(key)
    const redisKey = settings.prefix + ':code:' + hash
    let redisWritten = false
    const save = async db => {
      if (db && !await db.one('SELECT id FROM user WHERE id=? FOR UPDATE', [user])) throw new Error('No user')
      const issued = settings.write === 'database' ? now() : Number((await ctx.redis.time())[0])
      if (sharedWritePhase(ctx.env) !== 'off') {
        // All readers, including Y1, check the same version before consuming.
        // Record it before either store can expose the code.
        const saved = await ctx.redis.eval(`
          local version = redis.call('GET', KEYS[2]) or '0'
          if not string.match(version, '^%d+$') then return redis.error_reply('Bad session version') end
          if version ~= ARGV[1] then return redis.error_reply('Session expired') end
          return redis.call('SET', KEYS[1], version, 'EX', 300, 'NX')
        `, 2, codeVersion(key), sessionVersion(user), ctx.user.sessionVersion ?? 0)
        if (saved !== 'OK') return null
      }
      if (settings.write !== 'database') {
        const payload = JSON.stringify({ v: 1, user_id: user, issued_at: issued, expires_at: issued + 60,
          purpose: 'web-device-login', issuer: 'main-api', context: frontendContext(ctx) })
        if (!await ctx.redis.set(redisKey, payload, 'PX', 300000, 'NX')) return null
        redisWritten = true
      }
      if (db) {
        const row = await db.one('SELECT id FROM user_linked WHERE user_id=? ORDER BY id DESC LIMIT 1', [user])
        if (row) await db.query('UPDATE user_linked SET `key`=?,created_at=? WHERE id=?', [hash, localDate(issued), row.id])
        else await db.query('INSERT INTO user_linked (user_id,`key`,created_at) VALUES (?,?,?)', [user, hash, localDate(issued)])
      }
      return { success: true, message: 'user-linked', key, expires_at: issued + 60, expires_in: 60 }
    }
    try {
      const result = settings.write === 'redis' ? await save(null) : await ctx.db.transaction(save)
      if (result) return result
    } catch {
      if (redisWritten) await ctx.redis.del(redisKey).catch(() => {})
      unavailable(ctx)
    }
  }
  unavailable(ctx)
}

async function status(ctx) {
  if (!await ctx.can('/v1/tools/user-linked')) ctx.error(403, '您没有执行此操作的权限。')
  const { key } = normalizeCode(ctx.query.key)
  if (!key) ctx.error(400, 'key is required')
  const row = await resolveCode(ctx, key, ctx.user.id)
  const base = { success: true, message: 'user-linked-status' }
  if (!row || row.user_id !== +ctx.user.id) return { ...base, active: false, reason: 'not_found' }
  if (sharedWritePhase(ctx.env) !== 'off') {
    try {
      const valid = await ctx.redis.eval(versionMatches + "return 1 - redis.call('EXISTS', KEYS[1])",
        3, claimedKey(key), codeVersion(key), sessionVersion(row.user_id))
      if (valid !== 1) return { ...base, active: false, reason: 'not_found' }
    } catch {
      unavailable(ctx)
    }
  }
  return { ...base, active: !!row.expires_in, reason: row.expires_in ? 'active' : 'expired',
    expires_at: row.expires_at, expires_in: row.expires_in }
}

export const codeRoutes = { 'v1/tools/user-linked': issue, 'v1/tools/user-linked-status': status }
