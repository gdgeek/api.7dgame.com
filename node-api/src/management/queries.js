import { containsPattern } from '../sql-pattern.js'
import { readSnapshot } from '../database.js'
import { userOrder, userPage } from './user-list.js'
import { isId, organizations, organizationsByUser, roleNames, rolesByUser } from '../identity/common.js'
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
  const roles = await rolesByUser(db, ids)
  const memberships = await organizationsByUser(db, ids)
  return rows.map(row => managedProfile(row, roles.get(String(row.id)), memberships.get(String(row.id))))
}

export function users(ctx) {
  return readSnapshot(ctx.db, db => readUsers(ctx, db))
}

async function readUsers(ctx, db) {
  const { query } = ctx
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
