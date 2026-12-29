import { roleUserMatch } from '../identity/role-queries.js'
import { integer, string } from './contract.js'

const roleRank = `COALESCE((SELECT MAX(CASE a.item_name WHEN 'root' THEN 4 WHEN 'admin' THEN 3 WHEN 'manager' THEN 2 WHEN 'user' THEN 1 ELSE 0 END)
  FROM auth_assignment a JOIN auth_item i ON i.name=a.item_name AND i.type=1
  WHERE ${roleUserMatch}), 0)`

// Tied values must not move between pages when MySQL changes its LIMIT plan.
export function userOrder({ sort, order }) {
  const direction = string(order).toLowerCase() === 'asc' ? 'ASC' : 'DESC'
  const byId = 'u.id ' + direction
  if (sort === 'roles') return roleRank + ' ' + direction + ', ' + byId
  if (!['username', 'nickname', 'email', 'created_at'].includes(sort)) return byId
  return 'u.' + sort + ' ' + direction + ', ' + byId
}

export function userPage(query, total) {
  const page = Math.max(1, integer(query.page ?? 1))
  const pageSize = Math.min(100, Math.max(1, integer(query.pageSize ?? 20)))
  return { page, pageSize, total, totalPages: Math.ceil(total / pageSize) }
}
