import { containsPattern } from '../sql-pattern.js'
import { error } from '../http.js'
import { file, fileById } from '../assets/models.js'
import { accessToken, revokeUserSessions } from './auth.js'
import { enabled, ensureUserInfo, hashPassword, isId, localDate, now, organizations, passwordErrors, randomKey, roleNames, secretMatches } from './common.js'
import { forwardSharedWrite, iamSecret, revocationSecret, shadow, sharedWrite, sharedWritePhase } from './provider.js'

function parseInfo(value) {
  if (typeof value !== 'string') return value
  try { return JSON.parse(value) } catch { return value }
}

async function profile(ctx, id) {
  // Older schemas allow multiple profiles. Match the row Identity updates.
  const order = sharedWritePhase(ctx.env) === 'off' ? '' : ' ORDER BY id ASC'
  const row = await ctx.db.one('SELECT * FROM user_info WHERE user_id=?' + order + ' LIMIT 1', [id])
  if (!row) return null
  const { user_id, avatar_id, id: infoId, ...rest } = row
  return { ...rest, info: parseInfo(row.info), avatar: await fileById(ctx, avatar_id) }
}

const sorted = values => JSON.stringify(values.map(String).sort())
const orgSet = values => sorted(values.map(org => org.id))
async function compare(ctx, data, plugin) {
  const { env } = ctx
  if (!enabled(env.IDENTITY_IAM_SHADOW_COMPARE) && env.IDENTITY_IAM_PROVIDER !== 'identity-shadow') return
  const path = 'users/' + data.id
  let mismatch = 0
  let missing = false
  try {
    if (plugin) {
      const token = ctx.req.headers.authorization.replace(/^Bearer\s+/i, '')
      const remote = (await shadow(ctx, 'plugin/verify-token', { token }))?.user
      if (!remote) missing = true
      else {
        mismatch += Number(+(remote.uid ?? remote.id) !== +data.id)
        mismatch += Number(sorted(remote.roles) !== sorted(data.roles))
        mismatch += Number(orgSet(remote.organizations) !== orgSet(data.organizations))
      }
    } else {
      const [user, roles, orgs] = await Promise.all([shadow(ctx, path), shadow(ctx, path + '/roles'), shadow(ctx, path + '/organizations')])
      if (!user || !roles || !orgs) missing = true
      else {
        mismatch += Number(+user.legacyUserId !== +data.id)
        mismatch += Number((user.email ?? null) !== data.email)
        mismatch += Number(sorted(roles.roles.map(r => r.name)) !== sorted(data.roles))
        mismatch += Number(orgSet(orgs.organizations) !== orgSet(data.organizations))
      }
    }
  } catch (err) {
    if (!enabled(env.IDENTITY_IAM_FALLBACK, true)) throw err
    missing = true
  }
  console.info(JSON.stringify({ category: 'identity.iamShadowCompare', context: plugin ? 'plugin.verify-token' : 'user.info',
    status: missing ? 'incomplete' : 'completed', mismatchCount: mismatch }))
}

async function current(ctx, user = ctx.user) {
  const { id, username, nickname, email, email_verified_at: verifiedAt } = user
  const data = {
    id, userData: { nickname, username }, userInfo: await profile(ctx, id),
    roles: user.roles ?? await roleNames(ctx.db, id), organizations: await organizations(ctx.db, id),
    email, emailVerified: !!verifiedAt, emailVerifiedAt: verifiedAt,
    emailBind: email ? { email, verified: !!verifiedAt, verifiedAt, verifiedAtFormatted: verifiedAt ? localDate(verifiedAt) : null } : null,
  }
  await compare(ctx, data, false)
  return { success: true, message: 'ok', data }
}

async function verify(ctx) {
  const { id, username, nickname, roles } = ctx.user
  const data = { id, username, nickname, roles, organizations: await organizations(ctx.db, id) }
  await compare(ctx, data, true)
  return { code: 0, message: 'ok', data }
}

async function update(ctx) {
  if (sharedWrite(ctx)) {
    const response = await forwardSharedWrite(ctx)
    const profile = response.data?.userInfo
    if (profile?.avatar) profile.avatar = file(ctx, profile.avatar)
    return response
  }
  const { body, user } = ctx
  // Validate before starting a write. Keep form errors independent of
  // database details and of the values supplied by the caller.
  const invalid = () => ctx.error(400, '用户资料无效')
  const nickname = body.nickname === undefined ? user.nickname : body.nickname
  if (nickname != null && (typeof nickname !== 'string' || [...nickname].length > 255)) invalid()
  if (body.avatar_id != null && body.avatar_id !== '' && (!isId(body.avatar_id) || !await ctx.db.one('SELECT id FROM file WHERE id=?', [body.avatar_id]))) {
    invalid()
  }
  let value = body.info
  if (typeof value === 'string') {
    value = parseInfo(value.replaceAll("'", '"'))
    // Yii validates the decoded string as a JSON array/object. Only an
    // actual null in the request can clear the existing profile.
    if (value === null) invalid()
  }
  if (value != null && typeof value !== 'object') invalid()
  await ctx.db.transaction(async db => {
    await db.query('UPDATE user SET nickname=?, updated_at=? WHERE id=?', [nickname, now(), user.id])
    const existing = await db.one('SELECT * FROM user_info WHERE user_id=? LIMIT 1 FOR UPDATE', [user.id])
    const fields = [value === undefined ? existing?.info ?? null : value === null ? null : JSON.stringify(value),
      body.avatar_id === undefined ? existing?.avatar_id ?? null : body.avatar_id || null]
    if (existing) await db.query('UPDATE user_info SET info=?, avatar_id=? WHERE id=?', [...fields, existing.id])
    else await db.query('INSERT INTO user_info(info,avatar_id,user_id) VALUES(?,?,?)', [...fields, user.id])
  })
  user.nickname = nickname
  return current(ctx)
}

async function creation(ctx) {
  const counts = {
    pictureCount: ["resource WHERE type='picture' AND author_id"], polygenCount: ["resource WHERE type='polygen' AND author_id"],
    videoCount: ["resource WHERE type='video' AND author_id"], verseCount: ['verse WHERE author_id'],
    likeCount: ['`like` WHERE user_id'], postCount: ['message WHERE author_id'],
  }
  const expanded = String(ctx.query.expand ?? '').split(',')
  const data = {}
  for (const [name, [table]] of Object.entries(counts)) {
    if (expanded.includes(name)) data[name] = Number((await ctx.db.one('SELECT COUNT(*) total FROM ' + table + '=?', [ctx.user.id])).total)
  }
  return Object.keys(data).length ? data : []
}

function internal(probe) {
  return async ctx => {
    const secret = probe ? iamSecret(ctx.env) : revocationSecret(ctx.env)
    if (!secret?.trim()) ctx.error(404, probe ? 'IAM shadow probe is not configured.' : 'Internal identity endpoint is not configured.')
    if (!secretMatches(secret.trim(), ctx.req.headers['x-identity-internal-token'])) ctx.error(403, 'Invalid internal token.')
    if (probe && !enabled(ctx.env.IDENTITY_IAM_SHADOW_COMPARE)) ctx.error(404, 'IAM shadow probe is not enabled.')
    const id = ctx.body.legacyUserId ?? ctx.body.legacy_user_id
    if (!isId(id)) ctx.error(400, 'legacyUserId must be a positive integer.')
    if (!probe) return { success: true, data: { legacy_user_id: +id, revoked: await revokeUserSessions(ctx, +id) } }
    const subject = await ctx.db.one('SELECT * FROM user WHERE id=?', [id])
    if (!subject) ctx.error(404, 'Shadow probe subject was not found.')
    await current(ctx, subject)
    return { success: true, data: { context: 'user.info', comparisonRequested: true } }
  }
}

export async function createAccount(db, username, passwordHash, wxOpenId = null) {
  const result = await db.query('INSERT INTO user(username,password_hash,auth_key,status,created_at,updated_at,wx_openid) VALUES(?,?,?,10,?,?,?)',
    [username, passwordHash, randomKey(), now(), now(), wxOpenId])
  const id = result.insertId
  // Some legacy grants outlive the user. Both callers run inside a
  // transaction, so reject an occupied ID without deleting old grants.
  if (await db.one('SELECT item_name FROM auth_assignment WHERE user_id=? LIMIT 1 FOR UPDATE', [String(id)]) ||
      await db.one('SELECT user_id FROM user_organization WHERE user_id=? LIMIT 1 FOR UPDATE', [id])) {
    error(403, 'Account registration unavailable.')
  }
  await db.query('INSERT INTO user_info(user_id) VALUES(?)', [id])
  await db.query("INSERT INTO auth_assignment(item_name,user_id,created_at) VALUES ('user',?,?)", [String(id), now()])
  return { id, username }
}

async function create(ctx) {
  // Even an administrator must not create accounts through a disabled API.
  if (sharedWritePhase(ctx.env) !== 'off' || !enabled(ctx.env.ENABLE_LEGACY_PERSON_CREATE)) ctx.error(403, '旧版人员创建已停用')
  const username = typeof ctx.body.username === 'string' ? ctx.body.username.trim() : ''
  if ([...username].length < 2 || [...username].length > 255) ctx.error(400, 'Invalid username.')
  if (await ctx.db.one('SELECT id FROM user WHERE username=?', [username])) ctx.error(400, 'This username has already been taken.')
  const errors = passwordErrors(ctx.body.password, { username })
  if (errors.length) ctx.error(400, errors[0])
  const hash = await hashPassword(ctx.body.password)
  return ctx.db.transaction(async db => {
    const user = await createAccount(db, username, hash)
    return { access_token: await accessToken(ctx, user), code: 20000 }
  })
}

function admin(handler) {
  return ctx => {
    if (!ctx.user.roles.some(r => r === 'root' || r === 'admin')) ctx.error(403, '权限不足')
    return handler(ctx)
  }
}

function selectFields(ctx, row) {
  const fields = String(ctx.query.fields ?? '').split(',').filter(Boolean)
  return fields.length ? Object.fromEntries(Object.entries(row).filter(([key]) => fields.includes(key))) : row
}

async function people(ctx) {
  const search = ctx.query.PersonSearch ?? {}
  const filters = []
  const params = []
  for (const name of ['id', 'status', 'created_at', 'updated_at']) {
    if (/^\d+$/.test(search[name])) { filters.push(name + '=?'); params.push(+search[name]) }
  }
  for (const name of ['username', 'nickname', 'email']) {
    if (typeof search[name] === 'string' && search[name]) {
      filters.push(name + ' LIKE ?')
      params.push(containsPattern(search[name]))
    }
  }
  const where = filters.length ? ' WHERE ' + filters.join(' AND ') : ''
  const total = await ctx.db.one('SELECT COUNT(*) total FROM user' + where, params)
  const { limit, offset } = ctx.paginate(+total.total)
  const columns = 'id,username,nickname,email,created_at,email_verified_at'
  const order = String(ctx.query.sort ?? '').split(',').filter(x => columns.split(',').includes(x.replace(/^-/, '')))
    .map(x => x[0] === '-' ? x.slice(1) + ' DESC' : x).join(',') || 'id'
  const rows = await ctx.db.query('SELECT ' + columns + ' FROM user' + where + ' ORDER BY ' + order + ' LIMIT ? OFFSET ?', [...params, limit, offset])
  for (const row of rows) {
    row.roles = await roleNames(ctx.db, row.id)
    row.avatar = (await profile(ctx, row.id))?.avatar ?? null
    if (String(ctx.query.expand ?? '').split(',').includes('organizations')) row.organizations = await organizations(ctx.db, row.id)
  }
  return rows.map(row => selectFields(ctx, row))
}

async function person(ctx) {
  const row = await ctx.db.one('SELECT nickname,username,id FROM user WHERE id=?', [ctx.params.id])
  if (!row) return null
  return selectFields(ctx, { nickname: row.nickname, username: row.username, roles: await roleNames(ctx.db, row.id) })
}

async function assign(ctx, db, id) {
  const role = ctx.body.auth
  if (ctx.user.roles.includes('admin') && ['root', 'admin'].includes(role)) ctx.error(400, '权限不足')
  if (!['manager', 'admin', 'user'].includes(role)) ctx.error(400, '无效的权限')
  await db.query("DELETE FROM auth_assignment WHERE user_id=? AND item_name IN ('admin','manager') AND item_name<>?", [String(id), role])
  let success = 0
  for (const name of new Set([role, 'user'])) {
    success += (await db.query('INSERT IGNORE INTO auth_assignment(item_name,user_id,created_at) VALUES (?,?,?)', [name, String(id), now()])).affectedRows
  }
  const rows = await db.query("SELECT i.name,i.type,a.user_id FROM auth_item i LEFT JOIN auth_assignment a ON a.item_name=i.name AND a.user_id=? WHERE i.name NOT LIKE '/%' ORDER BY i.name", [String(id)])
  const group = assigned => {
    const entries = rows.filter(item => !!item.user_id === assigned).map(item => [item.name, +item.type === 1 ? 'role' : 'permission'])
    return entries.length ? Object.fromEntries(entries) : []
  }
  return { available: group(false), assigned: group(true), success }
}

function mutate(action) {
  return admin(async ctx => {
    if (sharedWrite(ctx)) return forwardSharedWrite(ctx)
    const id = action === 'auth' ? ctx.body.id : ctx.params.id
    if (!isId(id)) ctx.error(400, '缺乏 id 数据')
    if (action === 'auth' && ctx.body.auth == null) ctx.error(400, '缺乏 auth 数据')
    const deleting = action === 'delete'
    return ctx.db.transaction(async db => {
      const target = await db.one('SELECT id,username FROM user WHERE id=? FOR UPDATE', [id])
      if (!target) ctx.error(400, '没有user')
      if (+id === +ctx.user.id && action !== 'auth') ctx.error(400, deleting ? '不能删除自己' : '不能修改自己')
      const roles = await roleNames(db, id)
      if (roles.includes('root')) ctx.error(400, deleting ? 'root用户不可删除' : 'root用户不可修改')
      if (action === 'auth') return assign(ctx, db, id)
      if (!ctx.user.roles.includes('root') && (roles.includes('admin') || (!deleting && roles.includes('manager')))) ctx.error(400, '权限不足')
      if (deleting) {
        await db.query('DELETE FROM user WHERE id=?', [id])
        return { success: true }
      }
      if (!Object.hasOwn(ctx.body, 'nickname')) ctx.error(400, '缺乏 nickname 数据')
      const nickname = String(ctx.body.nickname ?? '').trim() || null
      await db.query('UPDATE user SET nickname=? WHERE id=?', [nickname, id])
      await ensureUserInfo(db, id)
      return { success: true, data: { ...target, nickname, organizations: await organizations(db, id) } }
    })
  })
}

export const userRoutes = {
  'v1/user/info': current, 'v1/user/update': update, 'v1/user/creation': creation,
  'v1/plugin/verify-token': verify,
  'v1/internal-identity/revoke-sessions': internal(false),
  'v1/internal-identity/iam-shadow-user-info-probe': internal(true),
  'v1/person/index': admin(people), 'v1/person/view': admin(person), 'v1/person/create': admin(create),
  'v1/person/update': mutate('update'), 'v1/person/delete': mutate('delete'), 'v1/person/auth': mutate('auth'),
}
