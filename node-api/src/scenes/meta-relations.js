import { format, resource, withSubtitleAvailability } from '../assets/models.js'
import { pageRelations } from '../assets/page-relations.js'

const batchSize = 200

async function resourceLinks(db, ids) {
  if (ids.length === 1) {
    // Preserve the detail query's order and avoid a second trip on a one-row page.
    const rows = await db.query('SELECT r.* FROM resource r JOIN meta_resource mr ON mr.resource_id=r.id WHERE mr.meta_id=?', ids)
    return {
      links: rows.map(row => ({ meta_id: ids[0], resource_id: row.id })),
      loaded: new Map(rows.map(row => [row.id, row]))
    }
  }
  const links = await db.query(
    'SELECT meta_id,resource_id FROM meta_resource WHERE meta_id IN (?) ORDER BY meta_id,id', [ids])
  return { links }
}

export async function metaResources(ctx, ids, query) {
  const { links, loaded } = await resourceLinks(ctx.db, ids)
  const resourceIds = [...new Set(links.map(link => link.resource_id))]
  const projected = new Map()
  const subtitles = format(query).include('hasSubtitle')
  for (let start = 0; start < resourceIds.length; start += batchSize) {
    const batch = resourceIds.slice(start, start + batchSize)
    const rows = loaded ? batch.map(id => loaded.get(id))
      : await ctx.db.query('SELECT * FROM resource WHERE id IN (?)', [batch])
    if (subtitles) await withSubtitleAvailability(ctx, rows)
    const relations = await pageRelations(ctx.db, 'resource', rows, query)
    for (const row of rows) projected.set(row.id, await resource(ctx, row, query, relations))
  }

  // A link represents one occurrence, even when the resource was already
  // rendered. As with the detail JOIN, omit targets that no longer exist.
  const result = new Map(ids.map(id => [id, []]))
  for (const { meta_id, resource_id } of links) {
    if (projected.has(resource_id)) result.get(meta_id).push(projected.get(resource_id))
  }
  return result
}

export async function verseMetaLinks(db, ids) {
  const rows = await db.query('SELECT * FROM verse_meta WHERE meta_id IN (?) ORDER BY meta_id,id', [ids])
  const result = new Map(ids.map(id => [id, []]))
  for (const row of rows) result.get(row.meta_id).push(row)
  return result
}
