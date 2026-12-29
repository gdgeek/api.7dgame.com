import { format } from './models.js'

async function byId(db, sql, ids) {
  const rows = ids.size ? await db.query(sql, [[...ids]]) : []
  return new Map(rows.map(row => [row.id, row]))
}

async function authorsById(db, ids, roleIds) {
  const users = await byId(db, 'SELECT id,nickname,username FROM user WHERE id IN (?)', ids)
  const authors = new Map()
  for (const { id, nickname, username } of users.values()) {
    authors.set(String(id), { nickname, username, roles: [] })
  }
  const assigned = [...roleIds].map(String).filter(id => authors.has(id))
  if (assigned.length) {
    const roles = await db.query(`SELECT a.user_id,i.name FROM auth_assignment a JOIN auth_item i ON i.name=a.item_name
      WHERE i.type=1 AND a.user_id IN (?) ORDER BY a.user_id,a.item_name`, [assigned])
    for (const role of roles) authors.get(role.user_id.trimEnd())?.roles.push(role.name)
  }
  return authors
}

// Collect references only from the authorized page. Cache raw rows so one file
// can appear under different paths and projections in the same response.
export async function pageRelations(db, table, rows, query) {
  if (!rows.length || !['resource', 'space', 'phototype'].includes(table)) return
  const fileIds = new Set(), userIds = new Set(), roleIds = new Set()
  function collect(items, projection, key, authorKey, files) {
    const expandAuthor = projection.expand(key)
    const roles = expandAuthor && format(projection.child(key)).include('roles')
    for (const row of items) {
      for (const field of files) {
        const id = row[field + '_id']
        if (id) fileIds.add(id)
      }
      if (expandAuthor && row[authorKey] != null) {
        userIds.add(row[authorKey])
        if (roles) roleIds.add(row[authorKey])
      }
    }
  }
  function collectResources(items, projection) {
    collect(items, projection, 'author', 'author_id', ['file', 'image'].filter(projection.include))
  }

  const f = format(query)
  let resources
  if (table === 'resource') collectResources(rows, f)
  if (table === 'space') collect(rows, f, 'user', 'user_id', ['mesh', 'file', 'image'].filter(f.expand))
  if (table === 'phototype') {
    collect(rows, f, 'author', 'author_id', ['image'].filter(f.expand))
    if (f.expand('resource')) {
      const ids = new Set(rows.map(row => row.resource_id).filter(Boolean))
      resources = await byId(db, 'SELECT * FROM resource WHERE id IN (?)', ids)
      collectResources(resources.values(), format(f.child('resource')))
    }
  }
  const files = await byId(db, 'SELECT * FROM file WHERE id IN (?)', fileIds)
  const authors = await authorsById(db, userIds, roleIds)
  return { files, authors, resources }
}
