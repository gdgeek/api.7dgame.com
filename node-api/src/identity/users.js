import { accountSaveOptions, ensureUserInfo, ExistingAccountDataError, initializeAccount } from './account-initialization.js'
import { deleteLockedAccount, deletionOptions } from './account-deletion.js'
import { AccountConflict, findUsername, writeAccountRow } from './account-conflict.js'
import { replaceAccountRoles } from './role-assignment.js'
import { targetRoles } from './role-queries.js'
import { matchesExpectedRoles } from '../management/role-policy.js'
import { stale } from '../management/contract.js'
import { personWrite } from '../management/actor.js'
import { isStorableJson } from '../mysql-json.js'
import { error } from '../http.js'
import { file } from '../assets/models.js'
import { people, person } from './people.js'
import { optionalAccountText, validNickname } from './account-text.js'
import { accountData, updateProfile } from './profile.js'
import { accessToken, revokeUserSessions } from './auth.js'
import { enabled, hashPassword, isId, now, organizations, passwordErrors, randomKey, secretMatches } from './common.js'
import { forwardSharedWrite, iamSecret, revocationSecret, shadow, sharedWrite, sharedWritePhase } from './provider.js'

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
  return profileResponse(ctx, await accountData(ctx, user))
}

async function profileResponse(ctx, data) {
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
    // Structured values are serialized again before reaching Identity.
    if (ctx.body.info !== undefined && !isStorableJson(ctx.body.info)) ctx.error(400, '用户资料无效')
    const response = await forwardSharedWrite(ctx)
    const profile = response.data?.userInfo
    if (profile?.avatar) profile.avatar = file(ctx, profile.avatar)
    return response
  }
  const data = await updateProfile(ctx)
  ctx.user.nickname = data.userData.nickname
  return profileResponse(ctx, data)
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
  const result = await writeAccountRow(db, { username },
    'INSERT INTO user(username,password_hash,auth_key,status,created_at,updated_at,wx_openid) VALUES(?,?,?,10,?,?,?)',
    [username, passwordHash, randomKey(), now(), now(), wxOpenId])
  const id = result.insertId
  try {
    await initializeAccount(db, id, 'user')
  } catch (cause) {
    if (cause instanceof ExistingAccountDataError) error(403, 'Account registration unavailable.')
    throw cause
  }
  return { id, username }
}

async function create(ctx) {
  // Even an administrator must not create accounts through a disabled API.
  if (sharedWritePhase(ctx.env) !== 'off' || !enabled(ctx.env.ENABLE_LEGACY_PERSON_CREATE)) ctx.error(403, '旧版人员创建已停用')
  const username = typeof ctx.body.username === 'string' ? ctx.body.username.trim() : ''
  if ([...username].length < 2 || [...username].length > 255) ctx.error(400, 'Invalid username.')
  const taken = () => ctx.error(400, 'This username has already been taken.')
  if (await findUsername(ctx.db, username)) taken()
  const errors = passwordErrors(ctx.body.password, { username })
  if (errors.length) ctx.error(400, errors[0])
  const hash = await hashPassword(ctx.body.password)
  try {
    return await ctx.db.transaction(async db => {
      const user = await createAccount(db, username, hash)
      return { access_token: await accessToken(ctx, user), code: 20000 }
    }, accountSaveOptions)
  } catch (error) {
    if (error instanceof AccountConflict) taken()
    throw error
  }
}

function requireAdmin(ctx) {
  if (!ctx.user.roles.some(r => r === 'root' || r === 'admin')) ctx.error(403, '权限不足')
}

function admin(handler) {
  return ctx => {
    requireAdmin(ctx)
    return handler(ctx)
  }
}

async function assign(ctx, db, id, roles) {
  const role = ctx.body.auth
  if (ctx.user.roles.includes('admin') && ['root', 'admin'].includes(role)) ctx.error(400, '权限不足')
  if (!['manager', 'admin', 'user'].includes(role)) ctx.error(400, '无效的权限')
  if (!matchesExpectedRoles(roles, ctx.body.expected_roles)) return stale(ctx)
  const { success } = await replaceAccountRoles(db, id, role, roles)
  const rows = await db.query("SELECT i.name,i.type,a.user_id FROM auth_item i LEFT JOIN auth_assignment a ON a.item_name=i.name AND a.user_id=? WHERE i.name NOT LIKE '/%' ORDER BY i.name", [String(id)])
  const group = assigned => {
    const entries = rows.filter(item => !!item.user_id === assigned).map(item => [item.name, +item.type === 1 ? 'role' : 'permission'])
    return entries.length ? Object.fromEntries(entries) : []
  }
  return { available: group(false), assigned: group(true), success }
}

function mutate(action) {
  return admin(async request => {
    if (sharedWrite(request)) return forwardSharedWrite(request)
    const id = action === 'auth' ? request.body.id : request.params.id
    if (!isId(id)) request.error(400, '缺乏 id 数据')
    if (action === 'auth' && request.body.auth == null) request.error(400, '缺乏 auth 数据')
    const deleting = action === 'delete'
    return personWrite(request, action, id, async ctx => {
      requireAdmin(ctx)
      const { db } = ctx
      const target = await db.one('SELECT id,username FROM user WHERE id=? FOR UPDATE', [id])
      if (!target) ctx.error(400, '没有user')
      if (+id === +ctx.user.id && action !== 'auth') ctx.error(400, deleting ? '不能删除自己' : '不能修改自己')
      const { defined:roles } = await targetRoles(db, target.id)
      if (roles.includes('root')) ctx.error(400, deleting ? 'root用户不可删除' : 'root用户不可修改')
      if (action === 'auth') return assign(ctx, db, id, roles)
      if (!ctx.user.roles.includes('root') && (roles.includes('admin') || (!deleting && roles.includes('manager')))) ctx.error(400, '权限不足')
      if (deleting) {
        const blocked = await deleteLockedAccount(db, target.id)
        if (blocked) ctx.error(409, blocked.message)
        return { success: true }
      }
      if (!Object.hasOwn(ctx.body, 'nickname')) ctx.error(400, '缺乏 nickname 数据')
      const nickname = optionalAccountText(ctx.body.nickname)
      if (nickname === undefined || !await validNickname(db, nickname)) ctx.error(400, '用户资料无效')
      await db.query('UPDATE user SET nickname=? WHERE id=?', [nickname, id])
      await ensureUserInfo(db, id)
      return { success: true, data: { ...target, nickname, organizations: await organizations(db, id) } }
    }, deleting ? deletionOptions : action === 'update' ? accountSaveOptions : undefined)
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
