import { rolesByUser } from '../identity/role-queries.js'
import { file } from '../assets/models.js'

const batchSize = 200
const expand = query => String(query.expand || '').split(/\s*,\s*/)
export const extras = query => new Set(expand(query).map(path => path.split('.')[0]))
export const nested = (query, key) => ({
  expand: expand(query).filter(path => path.startsWith(key + '.')).map(path => path.slice(key.length + 1)).join(','),
})
export const lookup = (map, id) => id == null ? null : map.get(Number(id)) ?? null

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

export async function imagesById(ctx, rows, query) {
  const files = await relatedRows(ctx.db, 'SELECT * FROM file WHERE id IN (?)', rows.map(row => row.image_id))
  return new Map(files.map(row => [row.id, file(ctx, row, query)]))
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
