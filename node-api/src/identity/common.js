import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import bcrypt from 'bcryptjs'

// Keep old bookmarks and clients on a stable error without dispatching a write.
export function registrationDisabled(ctx) {
  ctx.status(403)
  return { code: 'FEATURE_DISABLED', feature: 'web-registration', message: '请通过微信小程序完成注册' }
}

export const now = () => Math.floor(Date.now() / 1000)
export const localDate = seconds => new Date((Number(seconds) + 8 * 3600) * 1000).toISOString().slice(0, 19).replace('T', ' ')
export const randomKey = (bytes = 24) => randomBytes(bytes).toString('base64url')
export const digest = value => createHash('sha256').update(value).digest('hex')
export const enabled = (value, fallback = false) => value == null || value === '' ? fallback : /^(1|true|yes|on)$/i.test(String(value).trim())
export const isId = value => ['number', 'string'].includes(typeof value) && /^[1-9]\d*$/.test(value) && Number.isSafeInteger(+value)
export const secretMatches = (a, b) => typeof a === 'string' && typeof b === 'string' && !!a && timingSafeEqual(Buffer.from(digest(a)), Buffer.from(digest(b)))
export const hashPassword = async value => (await bcrypt.hash(value, 12)).replace(/^\$2b\$/, '$2y$')
export const verifyPassword = async (value, hash) => typeof value === 'string' && typeof hash === 'string' &&
  /^\$2[aby]\$/.test(hash) && bcrypt.compare(value, hash).catch(() => false)

const weak = new Set([
  'password123', 'password123!', 'Admin123456!', 'Qwerty123!', 'Qwerty123456!',
  'Abc123456789!', 'Welcome12345!', 'Changeme1234!', 'Letmein12345!', 'Master123456!',
  'Dragon123456!', 'Monkey123456!', 'Shadow123456!', 'Sunshine12345', 'Princess1234!',
  'Football1234!', 'Charlie12345!', 'Password1234!', 'Passw0rd1234!', 'Iloveyou1234!',
  'Trustno12345!', '123456789Aa!', 'Abcdef123456!', 'Qwerty!@#$12', 'Admin!@#$1234',
  'P@ssw0rd1234', 'P@$$w0rd1234', 'Test12345678!', 'Hello1234567!',
].map(x => x.toLowerCase()))

export function passwordErrors(value, { username, email } = {}) {
  const errors = []
  const password = typeof value === 'string' ? value : ''
  if ([...password].length < 8) errors.push('密码长度不能少于 8 个字符')
  if ([...password].length > 64) errors.push('密码长度不能超过 64 个字符')
  if (password.includes('\0') || [/[A-Z]/, /[a-z]/, /\d/, /[\W_]/].filter(re => re.test(password)).length < 3) {
    errors.push('密码必须在大写字母、小写字母、数字、特殊字符中至少包含 3 类')
  }
  if (weak.has(password.toLowerCase())) errors.push('该密码过于常见，请选择更安全的密码')
  if ([username, email].some(id => {
    const full = String(id ?? '').trim().toLowerCase()
    return [full, full.split('@')[0]].some(part => [...part].length >= 3 && password.toLowerCase().includes(part))
  })) errors.push('密码不能包含用户名或邮箱信息')
  return errors
}

export async function roleNames(db, id) {
  const roles = await db.query('SELECT a.item_name FROM auth_assignment a JOIN auth_item i ON i.name=a.item_name AND i.type=1 WHERE a.user_id=?', [String(id)])
  return roles.map(r => r.item_name)
}

export async function rolesByUser(db, ids) {
  const result = new Map(ids.map(id => [String(id), []]))
  if (!ids.length) return result
  const roles = await db.query(
    'SELECT a.user_id,a.item_name FROM auth_assignment a JOIN auth_item i ON i.name=a.item_name AND i.type=1 ' +
    'WHERE a.user_id IN (?) ORDER BY a.user_id,a.item_name', [ids.map(String)])
  // The legacy text column compares equal with trailing spaces. Only strip
  // that padding from SQL matches, never coerce a different ID such as '01'.
  for (const { user_id, item_name } of roles) result.get(String(user_id).replace(/ +$/, ''))?.push(item_name)
  return result
}

// DeviceSnService rejects any privileged assignment, even if the item is
// missing from the normal role view. Fold spelling only for this denial.
// Never use folded names to grant RBAC roles or SN management privileges.
const deviceRoleCompare = new Intl.Collator('en', { sensitivity: 'base' })
function privilegedDeviceName(name) {
  if (typeof name !== 'string') return true
  const folded = name.normalize('NFKD').replace(/[\p{M}\p{Cf}]/gu, '')
    .replace(/^[\s\0]+|[\s\0]+$/g, '').toLowerCase().replaceAll('ı', 'i').replaceAll('ŧ', 't')
  return ['root', 'admin', 'manager'].some(role => deviceRoleCompare.compare(folded, role) === 0)
}

export async function deviceAssignmentsAllowed(db, id, { lock = false, roles = [] } = {}) {
  if (roles.some(privilegedDeviceName)) return false
  const assignments = await db.query(
    'SELECT a.item_name,i.name AS role_name FROM auth_assignment a ' +
    'LEFT JOIN auth_item i ON i.name=a.item_name AND i.type=1 WHERE a.user_id=?' + (lock ? ' FOR UPDATE' : ''), [String(id)])
  return !assignments.some(({ item_name, role_name }) =>
    privilegedDeviceName(item_name) || (role_name != null && privilegedDeviceName(role_name)))
}

export const organizations = (db, id) => db.query(
  'SELECT o.id,o.name,o.title FROM organization o JOIN user_organization u ON o.id=u.organization_id WHERE u.user_id=? ORDER BY o.title,o.id', [id])

export async function organizationsByUser(db, ids) {
  const memberships = new Map(ids.map(id => [String(id), []]))
  if (!ids.length) return memberships
  const rows = await db.query(
    'SELECT u.user_id,o.id,o.name,o.title FROM organization o JOIN user_organization u ON o.id=u.organization_id ' +
    'WHERE u.user_id IN (?) ORDER BY u.user_id,o.title,o.id', [ids])
  for (const { user_id, id, name, title } of rows) {
    memberships.get(String(user_id))?.push({ id, name, title })
  }
  return memberships
}

// Yii User::afterSave creates a missing profile even for partial updates.
// user_info.user_id is not unique. Call after locking or updating the user
// row in the same transaction to avoid duplicate profiles.
export async function ensureUserInfo(db, id) {
  if (!await db.one('SELECT id FROM user_info WHERE user_id=? LIMIT 1 FOR UPDATE', [id])) {
    await db.query('INSERT INTO user_info(user_id) VALUES(?)', [id])
  }
}

// Keep one sliding window per account or address, even across Node replicas.
const consume = `
local clock = redis.call('TIME')
local ms = tonumber(clock[1])*1000 + math.floor(tonumber(clock[2])/1000)
local window = tonumber(ARGV[2])*1000
redis.call('ZREMRANGEBYSCORE',KEYS[1],'-inf',ms-window)
local count = redis.call('ZCARD',KEYS[1])
local allowed = count < tonumber(ARGV[1])
if allowed then
  redis.call('ZADD',KEYS[1],ms,ARGV[3])
  redis.call('PEXPIRE',KEYS[1],window)
  count = count+1
end
local first = redis.call('ZRANGE',KEYS[1],0,0,'WITHSCORES')
local reset = tonumber(first[2])+window
return {allowed and 1 or 0, count, math.ceil(reset/1000), math.max(1,math.ceil((reset-ms)/1000))}
`

export async function throttle(ctx, key, limit, seconds, member = randomKey(16)) {
  // Yii uses request-scoped InMemoryRateLimiterStorage for the legacy
  // limiter in local PHP. Keep shared Redis as the default. Login codes
  // always use their own atomic limiter, even in compatibility mode.
  if (ctx.env?.DEPLOYMENT_MODE === 'local' && ctx.env.LEGACY_RATE_LIMIT_STORAGE === 'yii-request'
      && /^rate_limit:(?:ip|login):/.test(key) && !key.includes(':issue-rate:')) {
    ctx.header('X-RateLimit-Limit', String(limit))
    ctx.header('X-RateLimit-Remaining', String(limit - 1))
    ctx.header('X-RateLimit-Reset', String(now() + seconds))
    return
  }
  let result
  try {
    result = await ctx.redis.eval(consume, 1, key, limit, seconds, member)
  } catch {
    ctx.error(503, 'Rate limit service is temporarily unavailable.')
  }
  const [ok, count, reset, retry] = result
  ctx.header('X-RateLimit-Limit', String(limit))
  ctx.header('X-RateLimit-Remaining', String(Math.max(limit - count, 0)))
  ctx.header('X-RateLimit-Reset', String(reset))
  if (ok) return
  ctx.status(429)
  ctx.header('Retry-After', String(retry))
  return { error: { code: 'RATE_LIMIT_EXCEEDED', message: 'Too many requests. Please try again later.', retry_after: retry } }
}
