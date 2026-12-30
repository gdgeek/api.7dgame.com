import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { Agent } from 'undici'
import { deviceHistory, devicePage, eligibleDeviceAccount, readDevice } from './device-directory.js'
import { deviceAssignmentsAllowed, digest, secretMatches, roleNames, isId } from './identity/common.js'
import { error } from './http.js'

const levels = ['user', 'manager', 'admin', 'root']
const scopes = ['auth-only', 'manager-only', 'admin-only', 'root-only']
// A deliberate deployment decision is distinct from an unavailable policy
// authority. The latter must still invalidate client capabilities with 503.
export const managementDisabled = env => env.DEVICE_SN_MANAGEMENT_ENABLED === 'false'

function policyEndpoint(env) {
  const base = env.PLUGIN_ACCESS_CONFIG_BASE_URL || ''
  if (!/^https?:\/\/[a-z0-9][a-z0-9.-]*(?::\d{1,5})?\/?$/i.test(base)) throw new Error()
  const url = new URL('/api/v1/plugin/access-config/sn-management', base)
  if (!/^https?:/.test(base) || url.port === '0') throw new Error()
  return url
}

// Yii uses strict integer checks and json_decode(..., true, 16, JSON_THROW_ON_ERROR).
// Do not accept a grant after replacing invalid UTF-8 or rounding a JSON number.
function decodePolicy(bytes) {
  const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
  const value = JSON.parse(text, (_, v, context) =>
    typeof v === 'number' && !/^-?\d+$/.test(context.source) ? null : v)
  function validate(v, depth) {
    if (typeof v === 'string' && !v.isWellFormed()) throw new Error()
    if (v == null || typeof v !== 'object') return
    if (depth >= 16) throw new Error()
    for (const [key, child] of Object.entries(v)) {
      if (!key.isWellFormed()) throw new Error()
      validate(child, depth + 1)
    }
  }
  validate(value, 1)
  return value
}

export function configured(env) {
  try {
    policyEndpoint(env)
    keys(env)
    return true
  } catch { return false }
}

export async function access(ctx) {
  const { env, user } = ctx
  if (managementDisabled(env) || user.status !== 10 || user.authContext?.device_sn_id) {
    return { allowed: false, access_scope: null }
  }
  // Match Yii's direct connection and 1 s connect / 5 s total deadlines.
  const dispatcher = new Agent({ connectTimeout: 1000 })
  try {
    const res = await fetch(policyEndpoint(env), {
      dispatcher, redirect: 'error', signal: AbortSignal.timeout(5000),
      headers: { Accept: 'application/json', 'Accept-Encoding': 'identity', 'Cache-Control': 'no-cache' },
    })
    // fetch transparently inflates compressed bodies. Yii expects raw JSON.
    const encoding = res.headers.get('content-encoding')
    if (encoding !== null && encoding.toLowerCase() !== 'identity') {
      await res.body?.cancel()
      throw new Error()
    }
    const chunks = []
    let size = 0
    for await (const part of res.body ?? []) {
      size += part.byteLength
      if (size > 16384) throw new Error()
      chunks.push(part)
    }
    if (res.status === 404) return { allowed: false, access_scope: null }
    const { code, data } = decodePolicy(Buffer.concat(chunks))
    if (res.status !== 200 || code !== 0 || data?.policy_version !== 1 || data.id !== 'sn-management' ||
      data.enabled !== true || !scopes.includes(data.access_scope)) throw new Error()
    const roles = await roleNames(ctx.db, user.id)
    return { allowed: roles.some(r => levels.indexOf(r) >= scopes.indexOf(data.access_scope)), access_scope: data.access_scope }
  } catch {
    error(503, 'Plugin access configuration is unavailable.', { error_code: 'PLUGIN_ACCESS_CONFIG_UNAVAILABLE' })
  } finally {
    await dispatcher.destroy()
  }
}

function keys(env) {
  let config
  try { config = JSON.parse(env.DEVICE_SN_KEYS) } catch {}
  if (!config || !Object.hasOwn(config, env.DEVICE_SN_ACTIVE_KEY_ID)) error(503, 'SN encryption keys are not configured.')
  const ring = new Map()
  for (const [id, value] of Object.entries(config)) {
    if (!/^[\w-]{1,64}$/.test(id) || typeof value !== 'string' || !/^[A-Za-z0-9+/]{43}=?$/.test(value) ||
        Buffer.from(value, 'base64').length !== 32) error(503, 'SN encryption keys are invalid.')
    ring.set(id, Buffer.from(value, 'base64'))
  }
  return ring
}

const format = sn => sn.match(/.{4}/g).join('-')
const aad = (key, hash) => Buffer.from('device-sn:v1:' + key + ':' + hash)
export function generate(env) {
  const sn = [...randomBytes(16)].map(n => '0123456789ABCDEFGHJKMNPQRSTVWXYZ'[n & 31]).join('')
  const sn_hash = digest(sn)
  const key_id = env.DEVICE_SN_ACTIVE_KEY_ID
  const nonce = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', keys(env).get(key_id), nonce)
  cipher.setAAD(aad(key_id, sn_hash))
  const ciphertext = Buffer.concat([cipher.update(sn), cipher.final()])
  return { sn: format(sn), sn_hash, key_id, sn_tail: sn.slice(-4),
    sn_ciphertext: Buffer.concat([nonce, cipher.getAuthTag(), ciphertext]).toString('base64') }
}

export function reveal(env, { key_id, sn_hash, sn_ciphertext }) {
  const key = keys(env).get(key_id)
  try {
    const bytes = Buffer.from(sn_ciphertext, 'base64')
    if (![44,60].includes(bytes.length)) throw new Error()
    const cipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0,12))
    cipher.setAuthTag(bytes.subarray(12,28))
    cipher.setAAD(aad(key_id, sn_hash))
    const sn = Buffer.concat([cipher.update(bytes.subarray(28)), cipher.final()]).toString()
    if (!secretMatches(digest(sn), sn_hash)) throw new Error()
    return format(sn)
  } catch { error(503, 'SN decryption is unavailable.') }
}

function positive(value, field) {
  if (!isId(value) || +value > 2147483647) error(400, field + ' must be a positive integer.')
  return +value
}
async function account(db, id) {
  if (!await db.one('SELECT 1 FROM user u WHERE u.id=? AND ' + eligibleDeviceAccount + ' FOR UPDATE', [id]) ||
      !await deviceAssignmentsAllowed(db, id, { lock: true })) {
    error(400, 'Selected account is unavailable or not an eligible ordinary account.')
  }
}

async function listing({ db, query }, accounts) {
  const page = Math.min(1000000, positive(query.page ?? 1, 'page'))
  const size = Math.min(100, positive(query.page_size ?? 20, 'page_size'))
  if (query.q !== undefined && (typeof query.q !== 'string' || [...query.q].length > 255)) error(400, 'Invalid search query.')
  const userId = !accounts && query.user_id ? positive(query.user_id, 'user_id') : undefined
  return devicePage(db, { accounts, page, size, q:query.q?.trim(), userId, status:query.status })
}

function remark(value) {
  if (typeof value !== 'string' || !value.isWellFormed()) error(400, 'Remark must be a string.')
  const note = value.trim()
  if (note.length > 1000 || [...note].length > 500) error(400, 'Remark must be at most 500 characters.')
  return note
}

async function manage(ctx, action) {
  const { body, env, params, user } = ctx
  ctx.header('Cache-Control','no-store')
  ctx.header('Pragma','no-cache')
  if (!user || user.status !== 10) error(401, 'Authentication is required.')
  const permission = await access(ctx)
  if (action === 'access') return permission
  if (!permission.allowed) error(403, 'SN management access is not allowed.')
  if (action === 'index' || action === 'accounts') return listing(ctx, action === 'accounts')
  if (action === 'view') return deviceHistory(ctx.db, positive(params.id,'id'))
  if (!body || typeof body !== 'object' || Array.isArray(body)) error(400, 'A JSON object is required.')
  const fields = Object.keys(body)
  if (action === 'update') {
    if (!fields.length || fields.some(k => !['enabled','remark'].includes(k))) error(400, 'Only enabled and remark may be changed.')
    if ('enabled' in body && typeof body.enabled !== 'boolean') error(400,'Enabled must be a boolean.')
    if ('remark' in body) body.remark = remark(body.remark)
  }
  return ctx.db.transaction(async db => {
    // Yii binds an already serialized string to a JSON column. Keep that
    // representation so old and new readers see the same audit context.
    const audit = (id, operation, context = []) => db.query(`INSERT INTO audit_log
      (event_type,user_id,ip_address,action,resource,context,created_at) VALUES ('device_sn',?,?,?,?,?,UTC_TIMESTAMP())`,
      [user.id,ctx.ip,operation,'device_sn/' + id,JSON.stringify(JSON.stringify(context))])
    const items = []
    if (action === 'generate') {
      if (fields.some(k => !['user_id','count','remark'].includes(k))) error(400, 'Unexpected generation field.')
      const uid = positive(body.user_id, 'user_id')
      const count = positive(body.count ?? 1, 'count')
      if (count > 100) error(400, 'Count must be between 1 and 100.')
      const note = remark(body.remark ?? '')
      await account(db, uid)
      for (let n = 0; n < count; n++) {
        const {sn, ...credential} = generate(env)
        const {insertId} = await db.query('INSERT INTO device_sn SET ?,created_at=UTC_TIMESTAMP(),updated_at=UTC_TIMESTAMP()',
          [{...credential,user_id:uid,original_user_id:uid,enabled:1,created_by:user.id,remark:note}])
        await audit(insertId, 'generate')
        items.push({ ...await readDevice(db, insertId), sn })
      }
      ctx.status(201)
      return { items }
    }
    const ids = action === 'export' ? body.ids : [positive(params.id,'id')]
    if (!Array.isArray(ids) || (action === 'export' && fields.length !== 1)) error(400, 'An ids array is required.')
    if (ids.length < 1 || ids.length > 100) error(400, 'Select between 1 and 100 SN records.')
    if (!ids.every(v => Number.isSafeInteger(v) && v > 0)) error(400, 'SN IDs must be positive integers.')
    for (const id of new Set(ids)) {
      const row = await db.one('SELECT * FROM device_sn WHERE id=? FOR UPDATE',[id])
      if (!row) error(404, 'SN not found.')
      if (action === 'update') {
        if (row.user_id === null && 'enabled' in body) error(409,'This SN is permanently revoked because its account was deleted.')
        if (body.enabled) await account(db, row.user_id)
        await db.query('UPDATE device_sn SET ?,updated_at=UTC_TIMESTAMP() WHERE id=?',[body,id])
        await audit(id, 'enabled' in body ? body.enabled ? 'enable' : 'disable' : 'update', { fields })
        return readDevice(db, id)
      }
      const sn = reveal(env, row)
      await audit(id, action)
      if (action === 'reveal') return { id, sn }
      items.push({ ...await readDevice(db,id), sn })
    }
    return { items }
  })
}
export const routes = Object.fromEntries(['index','access','accounts','generate','export','view','update','reveal'].map(action =>
  ['v1/plugin-sn/' + action, async ctx => ({ success: true, data: await manage(ctx, action) })]))
