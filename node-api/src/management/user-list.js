import { integer, string } from './contract.js'

// Match the text IDs and role type used by rolesByUser. Numeric comparison
// would give a user the rank of unrelated legacy IDs such as '01' or '1e0'.
// Convert only the numeric side so MySQL can look up the indexed text ID.
const roleRank = `COALESCE((SELECT MAX(CASE a.item_name WHEN 'root' THEN 4 WHEN 'admin' THEN 3 WHEN 'manager' THEN 2 WHEN 'user' THEN 1 ELSE 0 END)
  FROM auth_assignment a JOIN auth_item i ON i.name=a.item_name AND i.type=1
  WHERE a.user_id=CAST(u.id AS CHAR CHARACTER SET ascii)), 0)`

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
