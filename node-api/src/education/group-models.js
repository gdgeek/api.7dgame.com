import { decoded } from '../assets/models.js'
import { filterFields, relatedVerses } from '../scenes/models.js'
import { accountsById, byParent, extras, imagesById, lookup, nested } from './relations.js'

async function joinedGroups(ctx, rows, users) {
  const owns = row => Number(row.user_id) === Number(ctx.user.id)
  const joined = new Set(rows.filter(owns).map(row => row.id))
  if (users) {
    for (const link of users) if (owns(link)) joined.add(link.group_id)
  } else {
    const ids = rows.map(row => row.id).filter(id => !joined.has(id))
    if (ids.length) {
      const members = await ctx.db.query(
        'SELECT DISTINCT group_id FROM group_user WHERE group_id IN (?) AND user_id=?', [ids,ctx.user.id])
      for (const member of members) joined.add(member.group_id)
    }
  }
  return joined
}

export async function groupPage(ctx, rows, query = ctx.query) {
  if (!rows.length) return []
  const keys = extras(query)
  const ids = rows.map(row => row.id)
  const results = rows.map(row => {
    const item = { ...row }
    if (Object.hasOwn(item, 'info')) item.info = decoded(item.info)
    return filterFields(item, query)
  })
  const attach = (name, links, values = links) => {
    const grouped = byParent(links, 'group_id', values)
    rows.forEach((row, i) => { results[i][name] = grouped.get(row.id) ?? [] })
  }
  if (keys.has('image')) {
    const images = await imagesById(ctx, rows, nested(query, 'image'))
    rows.forEach((row, i) => { results[i].image = lookup(images, row.image_id) })
  }
  if (keys.has('user')) {
    const accounts = await accountsById(ctx.db, rows.map(row => row.user_id), true)
    rows.forEach((row, i) => { results[i].user = lookup(accounts, row.user_id) })
  }
  const users = keys.has('groupUsers') && await ctx.db.query(
    'SELECT * FROM group_user WHERE group_id IN (?) ORDER BY group_id,id', [ids])
  if (keys.has('joined')) {
    const joined = await joinedGroups(ctx, rows, users)
    rows.forEach((row, i) => { results[i].joined = joined.has(row.id) })
  }
  if (users) attach('groupUsers', users)
  if (keys.has('groupVerses')) {
    attach('groupVerses', await ctx.db.query(
      'SELECT * FROM group_verse WHERE group_id IN (?) ORDER BY group_id,id', [ids]))
  }
  if (keys.has('verses')) {
    const links = await ctx.db.query(
      'SELECT gv.group_id AS linked_group,v.* FROM verse v JOIN group_verse gv ON gv.verse_id=v.id ' +
      'WHERE gv.group_id IN (?) ORDER BY gv.group_id,gv.id', [ids])
    const verses = links.map(({ linked_group, ...verse }) => verse)
    const values = await relatedVerses(ctx, verses, nested(query, 'verses'))
    attach('verses', links.map(row => ({ group_id:row.linked_group })), values)
  }
  return results
}
