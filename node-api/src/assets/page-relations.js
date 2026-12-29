import { definedRolesByUser } from '../identity/role-queries.js'
import { format } from './models.js'

async function byId(db, sql, ids) {
  const keys = [...ids]
  const result = new Map()
  for (let start = 0; start < keys.length; start += 200) {
    const rows = await db.query(sql, [keys.slice(start, start + 200)])
    for (const row of rows) result.set(row.id, row)
  }
  return result
}

function filesById(db, ids) {
  return byId(db, 'SELECT * FROM file WHERE id IN (?)', ids)
}

export function sceneFiles(db, scene, { metas = [], resources, subtitles = [], space }) {
  const fileIds = new Set()
  if (scene.image_id) fileIds.add(scene.image_id)
  for (const meta of metas) if (meta.image_id) fileIds.add(meta.image_id)
  for (const group of [resources, subtitles]) {
    for (const asset of group) {
      if (asset.file_id) fileIds.add(asset.file_id)
      if (asset.image_id) fileIds.add(asset.image_id)
    }
  }
  for (const id of [space?.image_id, space?.mesh_id, space?.file_id]) {
    if (id) fileIds.add(id)
  }
  return filesById(db, fileIds)
}

async function authorsById(db, ids, roleIds) {
  const users = await byId(db, 'SELECT id,nickname,username FROM user WHERE id IN (?)', ids)
  const authors = new Map()
  for (const { id, nickname, username } of users.values()) {
    authors.set(String(id), { nickname, username, roles: [] })
  }
  const assigned = [...roleIds].filter(id => authors.has(String(id)))
  const roles = await definedRolesByUser(db, assigned)
  for (const [id, names] of roles) authors.get(id).roles = names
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
  const files = await filesById(db, fileIds)
  const authors = await authorsById(db, userIds, roleIds)
  return { files, authors, resources }
}
