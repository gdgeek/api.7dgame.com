import { randomBytes, randomInt } from 'node:crypto'
import { hashPassword, isId, now, organizations, passwordErrors, randomKey, roleNames, secretMatches } from './identity/common.js'
import { requireCredentials, revokeUserSessions } from './identity/auth.js'
import { forwardSharedWrite, proxyLifecycle, sharedWrite } from './identity/provider.js'
import { deliver, mailBody, validEmail } from './identity/mail.js'

const levels = new Map([['root', 4], ['admin', 3], ['manager', 2], ['user', 1]])
const level = roles => Math.max(0, ...roles.map(r => levels.get(r) ?? 0))
const assigned = role => role === 'user' ? ['user'] : ['user', role]
const string = value => typeof value === 'string' ? value : ''
const optional = value => string(value).trim() || null
const integer = value => ['string', 'number'].includes(typeof value) ? Number.parseInt(value, 10) || 0 : 0
const hasUser = (db, name) => db.one('SELECT id FROM user WHERE username=?', [name])
const hasEmail = (db, email) => db.one('SELECT id FROM user WHERE email=?', [email])

function fail(ctx, status, code, message, extra = {}) {
  ctx.status(status)
  return { code, message, ...extra }
}
const invalid = (ctx, msg) => fail(ctx, 400, 4001, msg)
const conflict = (ctx, msg) => fail(ctx, 409, 4002, msg)
const missing = ctx => fail(ctx, 404, 4004, '用户不存在')
const weak = (ctx, errors) => fail(ctx, 400, 4003, '密码不符合要求', { errors })

function profile(user, roles) {
  const { id, username, nickname, email, status } = user
  return { id, username, nickname: nickname ?? username, email, status, roles }
}

async function managed(db, user, roles) {
  const { created_at, updated_at } = user
  return { ...profile(user, roles ?? await roleNames(db, user.id)), created_at, updated_at, organizations: await organizations(db, user.id) }
}

async function users(ctx) {
  const { db, query } = ctx
  if (query.id && query.id !== '0') {
    const row = isId(query.id) && await db.one('SELECT * FROM user WHERE id=?', [query.id])
    return row ? { code: 0, data: await managed(db, row) } : missing(ctx)
  }
  const page = Math.max(1, integer(query.page ?? 1))
  const pageSize = Math.min(100, Math.max(1, integer(query.pageSize ?? 20)))
  const conditions = []
  const values = []
  if (string(query.search)) {
    const value = '%' + query.search.replace(/[\\_%]/g, '\\$&') + '%'
    conditions.push('(u.username LIKE ? OR u.email LIKE ?)')
    values.push(value, value)
  }
  if (query.status != null && query.status !== '') {
    conditions.push('u.status=?')
    values.push(integer(query.status))
  }
  const where = conditions.length ? ' WHERE ' + conditions.join(' AND ') : ''
  const total = Number((await db.one('SELECT COUNT(*) AS n FROM user u' + where, values)).n)
  const sort = ['id', 'username', 'nickname', 'email', 'created_at'].includes(query.sort) ? query.sort : 'id'
  const order = string(query.order).toLowerCase() === 'asc' ? ' ASC' : ' DESC'
  const sortBy = query.sort === 'roles'
    ? `COALESCE((SELECT MAX(CASE a.item_name WHEN 'root' THEN 4 WHEN 'admin' THEN 3 WHEN 'manager' THEN 2 WHEN 'user' THEN 1 ELSE 0 END)
        FROM auth_assignment a WHERE a.user_id=u.id), 0)`
    : 'u.' + sort
  const rows = await db.query('SELECT u.* FROM user u' + where + ' ORDER BY ' + sortBy + order + ' LIMIT ? OFFSET ?',
    [...values, pageSize, (page - 1) * pageSize])
  const data = []
  for (const row of rows) data.push(await managed(db, row))
  return { data, pagination: { page, pageSize, total, totalPages: Math.ceil(total / pageSize) } }
}

async function organizationIds(ctx, updating = false) {
  const raw = ctx.body.organization_ids
  if (raw === undefined) return updating ? null : []
  if (!Array.isArray(raw)) return fail(ctx, 422, 4220, 'organization_ids 必须为数组')
  if (raw.some(v => !['number', 'string'].includes(typeof v) || !/^\d+$/.test(v) || !Number.isSafeInteger(+v) || +v < 1)) {
    return fail(ctx, 422, 4220, 'organization_ids 仅允许正整数')
  }
  const ids = [...new Set(raw.map(Number))].sort((a, b) => a - b)
  if (ids.length && Number((await ctx.db.one('SELECT COUNT(*) AS n FROM organization WHERE id IN (?)', [ids])).n) !== ids.length) {
    return fail(ctx, 422, 4220, '存在无效的 organization_ids')
  }
  return ids
}

async function replaceOrganizations(db, id, ids) {
  await db.query('DELETE FROM user_organization WHERE user_id=?', [id])
  for (const org of ids) await db.query('INSERT INTO user_organization(user_id,organization_id) VALUES (?,?)', [id, org])
}

async function grantRoles(db, id, roles, existing = []) {
  for (const role of roles) {
    if (existing.includes(role)) continue
    await db.query('INSERT INTO auth_assignment(item_name,user_id,created_at) SELECT name,?,? FROM auth_item WHERE name=? AND type=1',
      [String(id), now(), role])
  }
}

async function insertUser(db, fields, role, ids = []) {
  const { insertId: id } = await db.query('INSERT INTO user SET ?', [fields])
  await db.query('INSERT INTO user_info(user_id) VALUES (?)', [id])
  await grantRoles(db, id, assigned(role))
  if (ids.length) await replaceOrganizations(db, id, ids)
  return { ...fields, id }
}

async function userFields(body) {
  const time = now()
  return { username: body.username, nickname: optional(body.nickname), email: optional(body.email), password_hash: await hashPassword(body.password),
    auth_key: randomKey(), status: integer(body.status ?? 10), created_at: time, updated_at: time }
}

async function create(ctx) {
  const { body, db } = ctx
  const ids = await organizationIds(ctx)
  if (!Array.isArray(ids)) return ids
  if (!string(body.username) || !string(body.password)) return invalid(ctx, '用户名和密码不能为空')
  const errors = passwordErrors(body.password, { username: body.username, email: optional(body.email) })
  if (errors.length) return weak(ctx, errors)
  if (await hasUser(db, body.username)) return conflict(ctx, '用户名已存在')
  try {
    const fields = await userFields(body)
    const row = await db.transaction(tx => insertUser(tx, fields, 'user', ids))
    return { code: 0, data: await managed(db, row, ['user']) }
  } catch {
    return fail(ctx, 500, 5000, '创建用户失败')
  }
}

async function batch(ctx) {
  const ids = await organizationIds(ctx)
  if (!Array.isArray(ids)) return ids
  const inputs = ctx.body.users
  if (!Array.isArray(inputs) || inputs.length < 1 || inputs.length > 100) return invalid(ctx, '用户数组长度必须在 1-100 之间')
  const operator = level(ctx.user.roles)
  const results = []
  let success = 0
  // Each row commits independently. Preserve input order even if validation fails.
  for (const [index, entry] of inputs.entries()) {
    const username = string(entry?.username).trim()
    const role = entry?.role
    const problem = error => results.push({ index, username, success: false, error })
    if (!username || Array.from(username).length > 64) {
      problem('用户名不能为空且不超过64字符')
      continue
    }
    const errors = passwordErrors(entry.password, { username, email: optional(entry.email) })
    if (errors.length) problem(errors.join('；'))
    else if (!levels.has(role) || role === 'root') problem('角色无效或不允许分配 root')
    else if (levels.get(role) > operator) problem('不能分配高于自身的角色')
    else if (await hasUser(ctx.db, username)) problem('用户名已存在')
    else {
      try {
        const fields = await userFields({ ...entry, username })
        const { id } = await ctx.db.transaction(tx => insertUser(tx, fields, role, ids))
        results.push({ index, username, success: true, id })
        success++
      } catch {
        problem('创建用户失败')
      }
    }
  }
  const data = { total: inputs.length, success, failed: inputs.length - success, results }
  return success ? { code: 0, data } : fail(ctx, 400, 4003, '批量创建失败，请查看失败详情', { data })
}

async function update(ctx) {
  const { body, db } = ctx
  const row = isId(body.id) && await db.one('SELECT * FROM user WHERE id=?', [body.id])
  if (!row) return missing(ctx)
  const ids = await organizationIds(ctx, true)
  if (ids !== null && !Array.isArray(ids)) return ids
  if (!body.password && ids == null && !['nickname', 'email', 'status'].some(k => Object.hasOwn(body, k))) {
    return invalid(ctx, '没有要更新的字段')
  }
  const changed = {}
  if (body.password) {
    const errors = passwordErrors(body.password, row)
    if (errors.length) return weak(ctx, errors)
    changed.password_hash = await hashPassword(body.password)
  }
  for (const key of ['nickname', 'email', 'status']) {
    if (!Object.hasOwn(body, key)) continue
    const value = key === 'status' ? integer(body.status) : optional(body[key])
    if (value !== row[key]) changed[key] = value
  }
  try {
    await db.transaction(async tx => {
      if (Object.keys(changed).length) {
        changed.updated_at = now()
        await tx.query('UPDATE user SET ? WHERE id=?', [changed, row.id])
        await tx.query('INSERT INTO user_info(user_id) SELECT ? WHERE NOT EXISTS (SELECT 1 FROM user_info WHERE user_id=?)', [row.id, row.id])
      }
      if (ids !== null) await replaceOrganizations(tx, row.id, ids)
      if (changed.password_hash) await revokeUserSessions({ ...ctx, db: tx }, row.id)
    })
  } catch {
    return fail(ctx, 500, 5000, '更新用户失败')
  }
  return { code: 0, data: await managed(db, { ...row, ...changed }) }
}

async function remove(ctx) {
  const { id } = ctx.body
  if (!isId(id)) return missing(ctx)
  if (+id === +ctx.user.id) return fail(ctx, 403, 2007, '不能删除当前登录用户')
  const result = await ctx.db.query('DELETE FROM user WHERE id=?', [id])
  return result.affectedRows ? { code: 0, message: '删除成功' } : missing(ctx)
}

function roleEvidence(ctx) {
  const headers = ctx.req.headers
  const supplied = string(headers['x-identity-iam-role-write-correlation']).trim()
  const proxy = headers['x-identity-iam-role-write-proxy'] != null
  const prefix = 'X-Identity-IAM-Role-Write'
  ctx.header(prefix, proxy ? 'legacy-upstream' : 'legacy-direct')
  ctx.header(prefix + '-Decision', proxy ? 'identity_legacy_proxy_upstream' : 'legacy_api_direct')
  ctx.header(prefix + '-Correlation', /^[A-Za-z0-9._:-]{8,128}$/.test(supplied) ? supplied : randomBytes(16).toString('hex'))
  ctx.header(prefix + '-Route', '/api/v1/plugin-user/change-role')
  ctx.header(prefix + '-Entry', proxy ? 'identity-legacy-proxy' : 'legacy-direct')
}

async function changeRole(ctx) {
  const { id, role } = ctx.body
  if (!levels.has(role)) return invalid(ctx, '无效的角色，有效值: root, admin, manager, user')
  if (role === 'root') return invalid(ctx, '不允许通过此接口分配 root 角色')
  if (!isId(id)) return missing(ctx)
  try {
    return await ctx.db.transaction(async db => {
      const target = await db.one('SELECT id,username,email,status,created_at,updated_at FROM user WHERE id=? FOR UPDATE', [id])
      if (!target) return missing(ctx)
      const roles = await roleNames(db, id)
      const operator = level(ctx.user.roles)
      if (roles.includes('root')) return fail(ctx, 403, 2006, 'root 用户角色不可修改')
      if (level(roles) > operator) return fail(ctx, 403, 2004, '不能修改比自己角色级别高的用户')
      if (levels.get(role) > operator) return fail(ctx, 403, 2005, '不能赋予高于自己角色级别的角色')
      const next = assigned(role)
      await db.query("DELETE FROM auth_assignment WHERE user_id=? AND item_name IN ('manager','admin') AND item_name<>?", [String(id), role])
      await grantRoles(db, id, next, roles)
      return { code: 0, data: { ...target, roles: next } }
    })
  } catch {
    return fail(ctx, 500, 5000, '角色修改失败')
  }
}

async function invitations(ctx) {
  let cursor = '0'
  const keys = new Set()
  do {
    const [next, rows] = await ctx.redis.scan(cursor, 'MATCH', 'invite:*', 'COUNT', 100)
    cursor = next
    for (const key of rows) keys.add(key)
  } while (cursor !== '0')
  const results = []
  for (const key of keys) {
    const data = await ctx.redis.hgetall(key)
    if (data.quota == null) continue
    const expiresAt = +data.expiresAt || 0
    const remaining = +data.remaining || 0
    results.push({ code: key.slice('invite:'.length), quota: +data.quota, remaining, expiresAt,
      creatorId: data.creatorId ?? '', creatorName: data.creatorName ?? '', note: data.note ?? '',
      createdAt: +data.createdAt || 0, status: expiresAt <= now() ? 'expired' : remaining <= 0 ? 'used_up' : 'active' })
  }
  return results.sort((a, b) => b.createdAt - a.createdAt)
}

async function invite(ctx) {
  const { user, body } = ctx
  const quota = Math.trunc(Number(string(body.quota) || (typeof body.quota === 'number' ? body.quota : 0)))
  if (!Number.isSafeInteger(quota) || quota < 1) return invalid(ctx, '可注册人数必须为正整数')
  const ttl = integer(body.expiresIn) > 0 ? integer(body.expiresIn) : 604800
  const createdAt = now()
  const data = { quota, remaining: quota, expiresAt: createdAt + ttl, creatorId: user.id,
    creatorName: user.nickname ?? user.username ?? '', note: string(body.note), createdAt }
  // Claim the random code and set its expiry atomically, so a collision cannot replace an active invitation.
  for (let i = 0; i < 4; i++) {
    const code = randomBytes(4).toString('hex')
    const saved = await ctx.redis.eval(`
      if redis.call('EXISTS', KEYS[1]) > 0 then return 0 end
      redis.call('HSET', KEYS[1], unpack(ARGV,2))
      return redis.call('EXPIRE', KEYS[1], ARGV[1])`,
    1, 'invite:' + code, ttl, ...Object.entries(data).flat())
    if (saved) return { code: 0, data: { code, ...data } }
  }
  return fail(ctx, 500, 5000, '创建邀请失败')
}

async function revokeInvitation(ctx) {
  const count = await ctx.redis.del('invite:' + string(ctx.body.code))
  return count ? { code: 0, message: '邀请已撤销' } : fail(ctx, 404, 4004, '邀请码不存在或已过期')
}

function invitationError(invite, checkQuota = true) {
  if (invite.quota == null) return '邀请码不存在或已过期'
  if (!(Number(invite.expiresAt) > now())) return '邀请码已过期'
  if (checkQuota && !(Number(invite.remaining) > 0)) return '邀请名额已用完'
}

async function check(ctx) {
  const data = await ctx.redis.hgetall('invite:' + string(ctx.query.code))
  const reason = invitationError(data)
  return reason ? { valid: false, reason } : { valid: true, remaining: +data.remaining, expiresAt: +data.expiresAt }
}

async function records(ctx) {
  return ctx.db.query(`SELECT ir.id,ir.invite_code,ir.inviter_id,ir.invitee_id,ir.created_at,u.username,u.email
    FROM invitation_record ir JOIN user u ON u.id=ir.invitee_id WHERE ir.invite_code=? ORDER BY ir.created_at DESC`, [string(ctx.query.code)])
}

async function registrationCode(ctx) {
  const { body, redis } = ctx
  if (!string(body.inviteCode) || !string(body.email)) return invalid(ctx, '邀请码和邮箱不能为空')
  if (!validEmail(body.email)) return invalid(ctx, '邮箱格式无效')
  const email = body.email.trim().toLowerCase()
  const problem = invitationError(await redis.hgetall('invite:' + body.inviteCode))
  if (problem) return invalid(ctx, problem)
  if (await hasEmail(ctx.db, email)) return conflict(ctx, '该邮箱已注册')
  const rateKey = 'register:rate:' + email
  if (!await redis.set(rateKey, 1, 'EX', 60, 'NX')) {
    return fail(ctx, 429, 4003, '发送过于频繁，请 ' + await redis.ttl(rateKey) + ' 秒后再试')
  }
  const code = String(randomInt(1000000)).padStart(6, '0')
  const codeKey = 'register:code:' + email
  const data = JSON.stringify({ code, created_at: now() })
  await redis.setex(codeKey, 900, data)
  if (!await deliver(ctx, email, mailBody(code, {}, false))) {
    await redis.eval("if redis.call('GET',KEYS[1])==ARGV[1] then redis.call('DEL',KEYS[1]) end", 1, codeKey, data)
    return fail(ctx, 500, 5000, '邮件发送失败，请稍后重试')
  }
  return { code: 0, message: '验证码已发送到您的邮箱' }
}

async function register(ctx) {
  const { body, redis, db } = ctx
  const { inviteCode, username, password, verificationCode } = body
  if (![inviteCode, username, password, body.email, verificationCode].every(string)) return invalid(ctx, '所有字段均为必填')
  const email = body.email.trim().toLowerCase()
  const inviteKey = 'invite:' + inviteCode
  const invite = await redis.hgetall(inviteKey)
  const reason = invitationError(invite, false)
  if (reason) return invalid(ctx, reason)
  const codeKey = 'register:code:' + email
  const data = await redis.get(codeKey)
  if (!data) return invalid(ctx, '验证码已过期或未发送，请重新获取')
  let code
  try { code = JSON.parse(data)?.code } catch {}
  if (!secretMatches(code, verificationCode)) return invalid(ctx, '邮箱验证码不正确')
  if (await hasUser(db, username)) return conflict(ctx, '用户名已存在')
  if (await hasEmail(db, email)) return conflict(ctx, '该邮箱已注册')
  const errors = passwordErrors(password, { username, email })
  if (errors.length) return weak(ctx, errors)
  const fields = await userFields({ username, password, email })
  const reserved = await redis.eval(`
    if redis.call('GET',KEYS[2]) ~= ARGV[1] then return -2 end
    if redis.call('HGET',KEYS[1],'creatorId') ~= ARGV[2] or tonumber(redis.call('HGET',KEYS[1],'expiresAt') or '0') <= tonumber(ARGV[3]) then return -1 end
    if tonumber(redis.call('HGET',KEYS[1],'remaining') or '0') <= 0 then return 0 end
    redis.call('HINCRBY',KEYS[1],'remaining',-1)
    return 1`, 2, inviteKey, codeKey, data, invite.creatorId ?? '', now())
  if (reserved === -2) return invalid(ctx, '验证码已过期或未发送，请重新获取')
  if (reserved === -1) return invalid(ctx, '邀请码已过期')
  if (!reserved) return invalid(ctx, '邀请名额已用完')
  let user
  try {
    user = await db.transaction(async tx => {
      const created = await insertUser(tx, fields, 'user')
      await tx.query('INSERT INTO invitation_record(invite_code,inviter_id,invitee_id,created_at) VALUES (?,?,?,?)',
        [inviteCode, +invite.creatorId, created.id, fields.created_at])
      return created
    })
  } catch {
    await redis.eval(`
      if redis.call('HGET',KEYS[1],'createdAt') == ARGV[1] and redis.call('HGET',KEYS[1],'creatorId') == ARGV[2] then
        redis.call('HINCRBY',KEYS[1],'remaining',1)
      end`, 1, inviteKey, invite.createdAt ?? '', invite.creatorId ?? '')
    return fail(ctx, 500, 5000, '注册失败')
  }
  await redis.eval("if redis.call('GET',KEYS[1])==ARGV[1] then redis.call('DEL',KEYS[1]) end", 1, codeKey, data)
  ctx.status(201)
  return { code: 0, message: '注册成功', data: { id: user.id, username, email, roles: ['user'] } }
}

function action(name, handler, permission = null, lifecycle = false) {
  return async ctx => {
    const delegated = sharedWrite(ctx)
    if (name === 'change-role' && !delegated) roleEvidence(ctx)
    if (name === 'update-user' && ['email', 'password'].some(k => Object.hasOwn(ctx.body, k))) requireCredentials(ctx)
    const required = typeof permission === 'function' ? permission(ctx) : permission
    if (required && !await ctx.authorize('user-management.' + required)) return fail(ctx, 403, 2003, '没有权限执行此操作')
    if (delegated) return forwardSharedWrite(ctx)
    if (lifecycle) {
      const response = await proxyLifecycle(ctx, 'invitation', '/v1/plugin-user/' + name)
      if (response != null) return response
    }
    return handler(ctx)
  }
}

export const routes = {
  'v1/plugin-user/me': async ctx => profile(ctx.user, ctx.user.roles),
  'v1/plugin-user/users': action('users', users, ctx => ctx.query.id && ctx.query.id !== '0' ? 'view-user' : 'list-users'),
  'v1/plugin-user/create-user': action('create-user', create, 'create-user'),
  'v1/plugin-user/batch-create-users': action('batch-create-users', batch, 'create-user'),
  'v1/plugin-user/update-user': action('update-user', update, 'update-user'),
  'v1/plugin-user/delete-user': action('delete-user', remove, 'delete-user'),
  'v1/plugin-user/change-role': action('change-role', changeRole, 'change-role'),
  'v1/plugin-user/invitations': action('invitations', invitations, 'manage-invitations', true),
  'v1/plugin-user/create-invitation': action('create-invitation', invite, 'manage-invitations', true),
  'v1/plugin-user/delete-invitation': action('delete-invitation', revokeInvitation, 'manage-invitations', true),
  'v1/plugin-user/invitation-records': action('invitation-records', records, 'manage-invitations', true),
  'v1/plugin-user/check-invitation': action('check-invitation', check, null, true),
  'v1/plugin-user/register-send-code': action('register-send-code', registrationCode, null, true),
  'v1/plugin-user/register': action('register', register, null, true)
}
