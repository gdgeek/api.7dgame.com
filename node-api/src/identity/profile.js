import { file, fileById } from '../assets/models.js'
import { isId, localDate, now, organizations, roleNames } from './common.js'
import { sharedWritePhase } from './route-policy.js'

export function parseInfo(value) {
  if (typeof value !== 'string') return value
  try { return JSON.parse(value) } catch { return value }
}

// Older schemas allow multiple profiles. In shared mode, match the row
// Identity updates. Keep the original unordered lookup in legacy mode.
const firstProfile = env => (sharedWritePhase(env) === 'off' ? '' : ' ORDER BY id ASC') + ' LIMIT 1'

export async function profile(ctx, id) {
  const row = await ctx.db.one('SELECT * FROM user_info WHERE user_id=?' + firstProfile(ctx.env), [id])
  if (!row) return null
  const { user_id, avatar_id, id: infoId, ...rest } = row
  return { ...rest, info: parseInfo(row.info), avatar: await fileById(ctx, avatar_id) }
}

export async function avatarsByUser(ctx, ids) {
  // Choose the profile before joining the file. A null first avatar must
  // not fall through to an older duplicate profile with a file.
  const rows = await ctx.db.query(
    'SELECT u.id AS user_id,f.id,f.md5,f.type,f.url,f.filename,f.size,f.key FROM user u ' +
    'JOIN file f ON f.id=(SELECT avatar_id FROM user_info WHERE user_id=u.id' +
    firstProfile(ctx.env) + ') WHERE u.id IN (?)', [ids])
  return new Map(rows.map(row => [String(row.user_id), file(ctx, row)]))
}

export async function accountData(ctx, user) {
  const { id, username, nickname, email, email_verified_at: verifiedAt } = user
  return {
    id, userData: { nickname, username }, userInfo: await profile(ctx, id),
    roles: user.roles ?? await roleNames(ctx.db, id), organizations: await organizations(ctx.db, id),
    email, emailVerified: !!verifiedAt, emailVerifiedAt: verifiedAt,
    emailBind: email ? { email, verified: !!verifiedAt, verifiedAt, verifiedAtFormatted: verifiedAt ? localDate(verifiedAt) : null } : null,
  }
}

function invalid(ctx) {
  ctx.error(400, '用户资料无效')
}

// Omission preserves a field. An explicit null clears it. Never merge the
// request with the account snapshot taken earlier during authentication.
async function profilePatch(ctx) {
  const { nickname, avatar_id, info } = ctx.body
  if (nickname != null && (typeof nickname !== 'string' || [...nickname].length > 255)) invalid(ctx)
  const changes = {}
  if (avatar_id !== undefined) {
    if (avatar_id != null && avatar_id !== '' &&
        (!isId(avatar_id) || !await ctx.db.one('SELECT id FROM file WHERE id=?', [avatar_id]))) invalid(ctx)
    changes.avatar_id = avatar_id || null
  }
  if (info !== undefined) {
    const value = typeof info === 'string' ? parseInfo(info.replaceAll("'", '"')) : info
    if (typeof value !== 'object' || (value === null && info !== null)) invalid(ctx)
    changes.info = value === null ? null : JSON.stringify(value)
  }
  return { nickname, changes }
}

export async function updateProfile(ctx) {
  const { nickname, changes } = await profilePatch(ctx)
  // The account serializes first writes for this user. READ COMMITTED avoids
  // locking the same empty user_info index gap for unrelated accounts.
  return ctx.db.transaction(async db => {
    const user = await db.one(
      'SELECT id,username,nickname,email,email_verified_at FROM user WHERE id=? FOR UPDATE', [ctx.user.id])
    if (!user) ctx.error(401, 'Your request was made with invalid credentials.')
    if (changes.avatar_id && !await db.one('SELECT id FROM file WHERE id=? LOCK IN SHARE MODE', [changes.avatar_id])) {
      invalid(ctx)
    }
    const fields = { updated_at: now() }
    if (nickname !== undefined) {
      fields.nickname = nickname
      user.nickname = nickname
    }
    await db.query('UPDATE user SET ? WHERE id=?', [fields, user.id])
    const existing = await db.one('SELECT id FROM user_info WHERE user_id=?' + firstProfile(ctx.env) + ' FOR UPDATE', [user.id])
    if (!existing) await db.query('INSERT INTO user_info SET ?', [{ user_id: user.id, ...changes }])
    else if (Object.keys(changes).length) await db.query('UPDATE user_info SET ? WHERE id=?', [changes, existing.id])
    return accountData({ ...ctx, db }, user)
  }, { isolation: 'READ COMMITTED' })
}
