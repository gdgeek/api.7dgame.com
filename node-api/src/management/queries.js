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
