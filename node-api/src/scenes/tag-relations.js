// Keep the detail query's semijoin for each scene. A direct join can change
// tag order and duplicate tags when legacy links repeat. Bound the SQL size.
const batchSize = 50
const visibleTags = `SELECT ? AS verse_id,t.* FROM tags t
  WHERE t.id IN (SELECT tags_id FROM verse_tags WHERE verse_id=?)
  AND (t.\`key\`<>'public' OR t.\`key\` IS NULL)`

export async function tagRelations(db, ids, expand) {
  const result = new Map(ids.map(id => [id, { tags:[], verseTags:[] }]))
  if (expand.includes('tags')) {
    for (let start = 0; start < ids.length; start += batchSize) {
      const page = ids.slice(start, start + batchSize)
      const sql = page.map(() => visibleTags).join(' UNION ALL ')
      const rows = await db.query(sql, page.flatMap(id => [id,id]))
      for (const { verse_id, ...tag } of rows) result.get(verse_id).tags.push(tag)
    }
  }
  // The raw relation exposes tags_id only, including repeats and public.
  if (ids.length && expand.includes('verseTags')) {
    const rows = await db.query('SELECT verse_id,tags_id FROM verse_tags WHERE verse_id IN (?) ORDER BY verse_id,id', [ids])
    for (const { verse_id, tags_id } of rows) result.get(verse_id).verseTags.push({ tags_id })
  }
  return result
}
