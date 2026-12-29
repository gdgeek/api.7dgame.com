import { userOrder, userPage } from './user-list.js'
import { isId, organizations, roleNames } from '../identity/common.js'
import { userDetail } from '../identity/route-policy.js'
import { integer, missing, string } from './contract.js'

export function profile(user, roles) {
  const { id, username, nickname, email, status } = user
  return { id, username, nickname: nickname ?? username, email, status, roles }
}

export async function managed(db, user, roles) {
  const { created_at, updated_at } = user
  return { ...profile(user, roles ?? await roleNames(db, user.id)), created_at, updated_at, organizations: await organizations(db, user.id) }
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
  const pagination = userPage(query, total)
  const { page, pageSize, totalPages } = pagination
  if (page > totalPages) return { data:[], pagination }
  const rows = await db.query('SELECT u.* FROM user u' + where + ' ORDER BY ' + userOrder(query) + ' LIMIT ? OFFSET ?',
    [...values, pageSize, (page - 1) * pageSize])
  const data = []
  for (const row of rows) data.push(await managed(db, row))
  return { data, pagination }
}
