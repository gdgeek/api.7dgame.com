import { organizationsByUser } from '../identity/common.js'

const emptyCounts = () => ({ verse_count: 0, resource_count: 0, meta_count: 0 })

// Aggregate each collection before combining it. A join across collections
// would multiply counts for authors with more than one kind of content.
const countSql = [
  "SELECT author_id,'verse_count' AS metric,COUNT(*) AS amount FROM verse WHERE author_id IN (?) GROUP BY author_id",
  "SELECT author_id,'resource_count',COUNT(*) FROM resource WHERE author_id IN (?) GROUP BY author_id",
  "SELECT author_id,'meta_count',COUNT(*) FROM meta WHERE author_id IN (?) GROUP BY author_id"
].join(' UNION ALL ')

async function contentCounts(db, ids) {
  const counts = new Map(ids.map(id => [String(id), emptyCounts()]))
  // Unlike a page, a preview can cover the entire organization.
  const batchSize = 200
  for (let start = 0; start < ids.length; start += batchSize) {
    const batch = ids.slice(start, start + batchSize)
    for (const { author_id, metric, amount } of await db.query(countSql, [batch, batch, batch])) {
      counts.get(String(author_id))[metric] = amount
    }
  }
  return counts
}

export async function campusPage(db, query, users) {
  const page = Math.max(1, parseInt(query.page ?? 1, 10) || 1)
  const pageSize = Math.min(100, Math.max(1, parseInt(query.pageSize ?? query['per-page'] ?? 20, 10) || 1))
  const list = [...users.values()].slice((page - 1) * pageSize, page * pageSize)
  const ids = list.map(({ user }) => user.id)
  const memberships = await organizationsByUser(db, ids)
  const counts = await contentCounts(db, ids)
  const data = list.map(({ user, role }) => ({
    ...user, primary_role: role, organizations: memberships.get(String(user.id)),
    content_counts: counts.get(String(user.id))
  }))
  return { data, pagination: { total: users.size, page, pageSize } }
}

export async function campusPreview(db, users) {
  const counts = await contentCounts(db, users.map(user => user.id))
  const summary = { user_count: users.length, ...emptyCounts(), targets: [] }
  for (const user of users) {
    const amount = counts.get(String(user.id))
    for (const [key, value] of Object.entries(amount)) summary[key] += Number(value)
    summary.targets.push({ user_id: user.id, username: user.username, ...amount })
  }
  return summary
}
