import { file, fileById } from '../assets/models.js'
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
