import { rolesByUser } from '../identity/role-queries.js'

const batchSize = 200

// IDs can still be numeric strings in the response to a write. Compare
// normalized keys without changing the attributes returned to the caller.
function batches(ids) {
  const unique = [...new Set(ids.filter(id => id != null && id !== '').map(Number))]
  const pages = []
  for (let i = 0; i < unique.length; i += batchSize) pages.push(unique.slice(i, i + batchSize))
  return pages
}

export async function relatedRows(db, sql, ids) {
  const result = []
  for (const page of batches(ids)) {
    for (const row of await db.query(sql, [page])) result.push(row)
  }
  return result
}

export async function accountsById(db, ids, withRoles) {
  const result = new Map()
  for (const page of batches(ids)) {
    const users = await db.query('SELECT id,username,nickname FROM user WHERE id IN (?)', [page])
    const roles = withRoles && await rolesByUser(db, users.map(user => user.id))
    for (const { id, username, nickname } of users) {
      const user = { username, nickname }
      if (roles) user.roles = roles.get(String(id))
      result.set(id, user)
    }
  }
  return result
}

export function byParent(rows, key, values) {
  const groups = new Map()
  rows.forEach((row, index) => {
    if (!groups.has(row[key])) groups.set(row[key], [])
    groups.get(row[key]).push(values[index])
  })
  return groups
}
