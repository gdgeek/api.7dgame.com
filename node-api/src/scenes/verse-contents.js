import { resource } from '../assets/models.js'
import { pageRelations } from '../assets/page-relations.js'

const verseMetas = 'SELECT * FROM meta WHERE id IN (SELECT meta_id FROM verse_meta WHERE verse_id=?)'
export const verseResources = `SELECT DISTINCT r.* FROM resource r JOIN meta_resource mr ON mr.resource_id=r.id
  JOIN verse_meta vm ON vm.meta_id=mr.meta_id WHERE vm.verse_id=?`

// Keep the detail selectors intact. Even a UNION of equivalent semijoins
// can change the order of a scene's entities. Only batch the projection.
async function contentsByVerse(db, ids, sql, project) {
  const references = new Map()
  const pending = new Map()
  const rendered = new Map()
  async function flush() {
    const rows = [...pending.values()]
    const items = await project(rows)
    rows.forEach((row, i) => rendered.set(row.id, items[i]))
    pending.clear()
  }
  for (const id of ids) {
    const rows = await db.query(sql, [id])
    references.set(id, rows.map(row => row.id))
    for (const row of rows) {
      if (!rendered.has(row.id)) pending.set(row.id, row)
      if (pending.size === 100) await flush()
    }
  }
  if (pending.size) await flush()
  const result = new Map()
  for (const [id, keys] of references) result.set(id, keys.map(key => rendered.get(key)))
  return result
}

export function metasByVerse(db, ids, project) {
  return contentsByVerse(db, ids, verseMetas, project)
}

export function resourcesByVerse(ctx, ids, query) {
  // Unlike a meta's resources, raw verse resources have no subtitle flag.
  return contentsByVerse(ctx.db, ids, verseResources, async rows => {
    const relations = await pageRelations(ctx.db, 'resource', rows, query)
    return Promise.all(rows.map(row => resource(ctx, row, query, relations)))
  })
}
