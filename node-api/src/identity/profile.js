import { accountSaveOptions } from './account-initialization.js'
import { validNickname } from './nickname.js'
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
  if (!await validNickname(ctx.db, nickname)) invalid(ctx)
  const changes = {}
  let avatarOwner
  if (avatar_id !== undefined) {
    if (avatar_id != null && avatar_id !== '') {
      if (!isId(avatar_id)) invalid(ctx)
      avatarOwner = (await ctx.db.one('SELECT user_id FROM file WHERE id=?', [avatar_id]))?.user_id
      if (!avatarOwner) invalid(ctx)
    }
    changes.avatar_id = avatar_id || null
  }
  if (info !== undefined) {
    const value = typeof info === 'string' ? parseInfo(info.replaceAll("'", '"')) : info
    if (typeof value !== 'object' || (value === null && info !== null)) invalid(ctx)
    changes.info = value === null ? null : JSON.stringify(value)
  }
  return { nickname, changes, avatarOwner }
}

// Serialize with account deletion. Take account locks in id order so two
// people can select each other's files without waiting on each other.
async function lockProfile(ctx, db, avatarId, owner) {
  const actor = +ctx.user.id
  const lockOwner = () => db.one('SELECT id FROM user WHERE id=? LOCK IN SHARE MODE', [owner])
  const ownerPresent = avatarId && owner < actor ? await lockOwner() : true
  const user = await db.one(
    'SELECT id,username,nickname,email,email_verified_at FROM user WHERE id=? FOR UPDATE', [actor])
  if (!user) ctx.error(401, 'Your request was made with invalid credentials.')
  if (avatarId) {
    if (!ownerPresent || (owner > actor && !await lockOwner())) invalid(ctx)
    if (!await db.one('SELECT id FROM file WHERE id=? AND user_id=? LOCK IN SHARE MODE', [avatarId, owner])) invalid(ctx)
  }
  return user
}

export async function updateProfile(ctx) {
  const { nickname, changes, avatarOwner } = await profilePatch(ctx)
  return ctx.db.transaction(async db => {
    const user = await lockProfile(ctx, db, changes.avatar_id, avatarOwner)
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
  }, accountSaveOptions)
}
