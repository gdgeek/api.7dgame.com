import { containsPattern } from '../sql-pattern.js'
import { userOrder, userPage } from './user-list.js'
import { isId, organizations, roleNames } from '../identity/common.js'
import { userDetail } from '../identity/route-policy.js'
import { integer, missing, string } from './contract.js'

export function profile(user, roles) {
  const { id, username, nickname, email, status } = user
  return { id, username, nickname: nickname ?? username, email, status, roles }
}

function managedProfile(user, roles, memberships) {
  const { created_at, updated_at } = user
  return { ...profile(user, roles), created_at, updated_at, organizations:memberships }
}

export async function managed(db, user, roles) {
  return managedProfile(user, roles ?? await roleNames(db, user.id), await organizations(db, user.id))
}

// Keep pagination on user rows. Joining both collections before LIMIT would
// multiply users with several roles and memberships.
async function managedPage(db, rows) {
  if (!rows.length) return []
  const ids = rows.map(row => row.id)
  const users = new Map(rows.map(row => [String(row.id), managedProfile(row, [], [])]))
  const roles = await db.query(
    'SELECT a.user_id,a.item_name FROM auth_assignment a JOIN auth_item i ON i.name=a.item_name AND i.type=1 ' +
    'WHERE a.user_id IN (?) ORDER BY a.user_id,a.item_name', [ids.map(String)])
  // The legacy text column compares equal with trailing spaces. Only strip
  // that padding from SQL matches, never coerce a different ID such as '01'.
  for (const { user_id, item_name } of roles) users.get(String(user_id).replace(/ +$/, ''))?.roles.push(item_name)
  const memberships = await db.query(
    'SELECT u.user_id,o.id,o.name,o.title FROM organization o JOIN user_organization u ON o.id=u.organization_id ' +
    'WHERE u.user_id IN (?) ORDER BY u.user_id,o.title,o.id', [ids])
  for (const { user_id, id, name, title } of memberships) {
    users.get(String(user_id))?.organizations.push({ id, name, title })
  }
  return [...users.values()]
}

export async function users(ctx) {
  const { db, query } = ctx
  if (userDetail(query)) {
    const row = isId(query.id) && await db.one('SELECT * FROM user WHERE id=?', [query.id])
    return row ? { code: 0, data: await managed(db, row) } : missing(ctx)
  }
  const conditions = []
  const values = []
  if (string(query.search)) {
    const value = containsPattern(query.search)
    conditions.push('(u.username LIKE ? OR u.email LIKE ?)')
    values.push(value, value)
  }
  if (query.status != null && query.status !== '') {
    conditions.push('u.status=?')
    values.push(integer(query.status))
  }
  const where = conditions.length ? ' WHERE ' + conditions.join(' AND ') : ''
  const total = Number((await db.one('SELECT COUNT(*) AS n FROM user u' + where, values)).n)
  const pagination = userPage(query, total)
  const { page, pageSize, totalPages } = pagination
  if (page > totalPages) return { data:[], pagination }
  const rows = await db.query(
    'SELECT u.id,u.username,u.nickname,u.email,u.status,u.created_at,u.updated_at FROM user u' +
    where + ' ORDER BY ' + userOrder(query) + ' LIMIT ? OFFSET ?',
    [...values, pageSize, (page - 1) * pageSize])
  return { data:await managedPage(db, rows), pagination }
}
