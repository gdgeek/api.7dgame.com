import { format, space } from '../assets/models.js'
import { pageRelations } from '../assets/page-relations.js'

export async function versesBySpace(ctx, ids, query) {
  const result = new Map(ids.map(id => [id, []]))
  if (!ids.length) return result
  const rows = await ctx.db.query(
    'SELECT s.space_id AS linked_space,v.* FROM verse v JOIN verse_space s ON s.verse_id=v.id ' +
    'WHERE s.space_id IN (?) ORDER BY s.space_id,s.id', [ids])
  if (!rows.length) return result

  // A single space can contain more than a page of scenes. Keep the same
  // upper bound as the scene list for every permission and relation lookup.
  const { serializePage } = await import('./models.js')
  for (let start = 0; start < rows.length; start += 100) {
    const batch = rows.slice(start, start + 100)
    const verses = batch.map(({ linked_space, ...verse }) => verse)
    const items = await serializePage(ctx, 'verse', verses, { query, detail:true })
    batch.forEach(({ linked_space }, index) => result.get(linked_space).push(items[index]))
  }
  return result
}

export async function spacePage(ctx, rows, query = ctx.query) {
  if (!rows.length) return []
  const relations = await pageRelations(ctx.db, 'space', rows, query)
  const projection = format(query)
  if (projection.expand('verses')) {
    relations.verses = await versesBySpace(ctx, rows.map(row => row.id), projection.child('verses'))
  }
  return Promise.all(rows.map(row => space(ctx, row, query, relations)))
}

export async function spacesByVerse(ctx, ids, query) {
  const rows = await ctx.db.query(
    'SELECT v.verse_id AS linked_verse,s.* FROM space s JOIN verse_space v ON s.id=v.space_id ' +
    'WHERE v.verse_id IN (?)', [ids])
  const unique = new Map()
  for (const { linked_verse, ...row } of rows) unique.set(row.id, row)
  const projected = await spacePage(ctx, [...unique.values()], query)
  const byId = new Map([...unique.keys()].map((id, index) => [id, projected[index]]))
  return new Map(rows.map(row => [row.linked_verse, byId.get(row.id)]))
}
