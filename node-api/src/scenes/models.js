import { metaResources, verseMetaLinks } from './meta-relations.js'
import { spacesByVerse } from './space-relations.js'
import { metasByVerse, resourcesByVerse } from './verse-contents.js'
import { definedRolesByUser } from '../identity/role-queries.js'
import { resourceCounts, moduleCounts } from './dependencies.js'
import { decoded, revision } from './canonical.js'
import { tagRelations } from './tag-relations.js'
import { file, space } from '../assets/models.js'

export { verseResources } from './verse-contents.js'

export const publicScene = `EXISTS (SELECT 1 FROM verse_property vp
  JOIN property p ON p.id=vp.property_id WHERE vp.verse_id=verse.id AND p.\`key\`='public')`
export const sharedOrganization = `SELECT scene_member.user_id FROM user_organization scene_member
  JOIN organization org ON org.id=scene_member.organization_id
  JOIN user_organization viewer ON viewer.organization_id=org.id WHERE viewer.user_id=?`

export async function organizationReader(ctx) {
  if (ctx.user?.roles) return ctx.user.roles.some(role => role === 'admin' || role === 'manager')
  return Boolean(ctx.user && await ctx.db.one(`SELECT 1 FROM auth_assignment a JOIN auth_item i ON i.name=a.item_name
    WHERE a.user_id=? AND i.type=1 AND i.name IN ('admin','manager') LIMIT 1`, [String(ctx.user.id)]))
}

export async function editable(ctx, type, row) {
  if (!ctx.user || !row || Number(ctx.user.id) <= 0) return false
  if (Number(ctx.user.id) === Number(row.author_id)) return true
  return type === 'verse' && Boolean(await ctx.db.one(`SELECT 1 FROM group_user u
    JOIN group_verse v ON v.group_id=u.group_id WHERE u.user_id=? AND v.verse_id=? LIMIT 1`, [ctx.user.id, row.id]))
}

// Both list pages and bulk writes use the same owner and group rules.
// A writer must hold the relevant memberships until its transaction ends.
export async function editableVerseIds(ctx, rows, { groups = true, lock = false } = {}) {
  if (!ctx.user || Number(ctx.user.id) <= 0) return new Set()
  const owned = rows.filter(row => Number(row.author_id) === Number(ctx.user.id))
  const ids = new Set(owned.map(row => row.id))
  if (!groups || owned.length === rows.length) return ids
  const sql = `SELECT DISTINCT v.verse_id FROM group_verse v JOIN group_user u ON u.group_id=v.group_id
    WHERE u.user_id=? AND v.verse_id IN (?)`
  const shared = await ctx.db.query(sql + (lock ? ' LOCK IN SHARE MODE' : ''), [ctx.user.id, rows.map(row => row.id)])
  for (const row of shared) ids.add(row.verse_id)
  return ids
}

export async function assertEditable(ctx, type, row) {
  if (!await editable(ctx, type, row)) {
    ctx.error(403, 'You are not allowed to modify this ' + (type === 'verse' ? 'scene' : 'entity'))
  }
}

async function isPublic(ctx, row) {
  return Boolean(await ctx.db.one(`SELECT 1 FROM verse WHERE id=? AND ${publicScene}`, [row.id]))
}

export async function viewable(ctx, row, edit, visibility) {
  if (!row) return false
  if ((visibility ?? await isPublic(ctx, row)) || (edit ?? await editable(ctx, 'verse', row))) return true
  return await organizationReader(ctx) && Boolean(await ctx.db.one(
    sharedOrganization + ' AND scene_member.user_id=? LIMIT 1', [ctx.user.id, row.author_id]))
}

export async function codeRow(ctx, type, id) {
  const code = await ctx.db.one(`SELECT * FROM ${type}_code WHERE ${type}_id=?`, [id])
  if (!code) return null
  if (code.lua == null && code.js == null && code.code_id) {
    const legacy = await ctx.db.one('SELECT lua,js FROM code WHERE id=?', [code.code_id])
    if (legacy) Object.assign(code, legacy)
  }
  return code
}

function split(value) {
  return typeof value === 'string' ? value.split(',').map(v => v.trim()).filter(Boolean) : []
}

function topLevel(value) {
  return split(value).map(path => path.split('.', 1)[0])
}

// A nested path selects its parent both in the query plan and in the response.
function selectedFields(query) {
  const fields = topLevel(query?.fields)
  return !fields.length || fields.includes('*') ? null : new Set(fields)
}

export function filterFields(object, query) {
  const fields = selectedFields(query)
  if (!fields) return object
  return Object.fromEntries(Object.entries(object).filter(([key]) => fields.has(key)))
}

function nested(query, name) {
  const select = value => split(value).filter(k => k.startsWith(name + '.')).map(k => k.slice(name.length + 1)).join(',')
  return { fields: select(query.fields), expand: select(query.expand) }
}

// A group or space may have hundreds of links. Bound all secondary queries
// by page size and restore repeated links after projecting distinct scenes.
export async function relatedVerses(ctx, rows, query) {
  const unique = [...new Map(rows.map(row => [row.id, row])).values()]
  const projected = new Map()
  for (let start = 0; start < unique.length; start += 100) {
    const batch = unique.slice(start, start + 100)
    const values = await serializePage(ctx, 'verse', batch, { query, detail:true })
    batch.forEach(({ id }, index) => projected.set(id, values[index]))
  }
  return rows.map(row => projected.get(row.id))
}

function projectedMetas(ctx, ids, query) {
  return metasByVerse(ctx.db, ids, rows => serializePage(ctx, 'meta', rows, { query, detail:true }))
}

// List pages can include up to 100 scenes. Prefetch only the requested relations,
// with a per-page lifetime so another user's permission decisions cannot leak.
export async function serializePage(ctx, type, rows, { query = ctx.query, detail = false } = {}) {
  if (!rows.length) return []
  const cache = {}
  const { db } = ctx
  const ids = rows.map(row => row.id)
  const authorIds = [...new Set(rows.map(row => row.author_id))]
  const fields = selectedFields(query)
  const extra = topLevel(query.expand)
  const includes = key => !fields || fields.has(key)
  if (includes('serverRevision') || extra.some(k => ['verseCode','metaCode','lua','js','code','blockly'].includes(k))) {
    const codeRows = await db.query(`SELECT * FROM ${type}_code WHERE ${type}_id IN (?)`, [ids])
    const old = codeRows.filter(c => c.lua == null && c.js == null && c.code_id)
    if (old.length) {
      const scripts = await db.query('SELECT id,lua,js FROM code WHERE id IN (?)', [old.map(row => row.code_id)])
      const legacy = new Map(scripts.map(({ id, lua, js }) => [id, { lua, js }]))
      for (const row of old) Object.assign(row, legacy.get(row.code_id))
    }
    cache.codes = new Map(codeRows.map(row => [row[type + '_id'], row]))
  }
  if (type === 'verse') {
    cache.editable = await editableVerseIds(ctx, rows, { groups:includes('editable') || includes('viewable') })
    if (extra.includes('tags') || extra.includes('verseTags')) cache.tagRelations = await tagRelations(db, ids, extra)
    if (extra.includes('space')) cache.spaces = await spacesByVerse(ctx, ids, nested(query, 'space'))
    if (extra.includes('metas')) cache.metas = await projectedMetas(ctx, ids, nested(query, 'metas'))
    if (extra.includes('resources')) cache.resources = await resourcesByVerse(ctx, ids, nested(query, 'resources'))
    cache.public = new Set()
    if (extra.includes('public') || (includes('viewable') && cache.editable.size < rows.length)) {
      const visible = await db.query(`SELECT id FROM verse WHERE id IN (?) AND ${publicScene}`, [ids])
      cache.public = new Set(visible.map(row => row.id))
    }
    cache.organization = new Set()
    if (includes('viewable') && cache.editable.size < rows.length && await organizationReader(ctx)) {
      const members = await db.query(sharedOrganization + ' AND scene_member.user_id IN (?)', [ctx.user.id, authorIds])
      cache.organization = new Set(members.map(row => row.user_id))
    }
  }
  if (type === 'meta') {
    if (includes('resources')) {
      cache.resources = await metaResources(ctx, ids, nested(query, 'resources'))
    }
    if (extra.includes('verseMetas')) cache.verseMetas = await verseMetaLinks(db, ids)
  }
  if (extra.includes('author')) {
    const authors = await db.query('SELECT id,nickname,username FROM user WHERE id IN (?)', [authorIds])
    const roles = await definedRolesByUser(db, authors.map(row => row.id))
    // Prefabs and nested scenes use the detail projection (nickname first).
    cache.authors = new Map(authors.map(({ id, username, nickname }) => {
      const names = detail ? { nickname, username } : { username, nickname }
      return [id, { ...names, roles: roles.get(String(id)) }]
    }))
  }
  if (extra.includes('image')) {
    const imageIds = rows.map(row => row.image_id).filter(Boolean)
    const images = imageIds.length ? await db.query('SELECT * FROM file WHERE id IN (?)', [imageIds]) : []
    cache.images = new Map(images.map(row => [row.id, row]))
  }
  const items = []
  for (const row of rows) items.push(await serialize(ctx, type, row, query, cache))
  return items
}

export async function serialize(ctx, type, row, query = ctx.query, cache = {}) {
  if (!row) return null
  const { db } = ctx
  const { id, uuid, image_id, author_id, created_at, updated_at } = row
  const verse = type === 'verse'
  const extra = topLevel(query.expand)
  const info = decoded(row.info, true)
  const data = decoded(row.data, true)
  const values = verse
    ? { id, author_id, created_at, name: row.name, uuid, description: row.description, info, data: decoded(data) }
    : { id, image_id, uuid, events: decoded(row.events, true), title: row.title, prefab: row.prefab, data, info, created_at, updated_at }
  const result = filterFields({ ...values, serverRevision: null, editable: null, viewable: null, ...(!verse && { resources: [] }) }, query)
  const codeKey = verse ? 'verseCode' : 'metaCode'
  if ('serverRevision' in result || [codeKey, 'lua', 'js', 'code', 'blockly'].some(k => extra.includes(k))) {
    const code = cache.codes ? cache.codes.get(id) : await codeRow(ctx, type, id)
    if ('serverRevision' in result) result.serverRevision = revision(row, code)
    for (const name of verse ? [codeKey] : [codeKey, 'code']) {
      if (extra.includes(name)) result[name] = code ? filterFields({ blockly: code.blockly, lua: code.lua, js: code.js }, nested(query, name)) : null
    }
    for (const name of verse ? ['lua', 'js'] : ['lua', 'js', 'blockly']) {
      if (extra.includes(name)) result[name] = code?.[name] ?? ''
    }
  }
  if ('editable' in result) result.editable = cache.editable?.has(id) ?? await editable(ctx, type, row)
  if (verse && extra.includes('public')) result.public = cache.public?.has(id) ?? await isPublic(ctx, row)
  if ('viewable' in result) {
    if (!verse) result.viewable = Boolean(ctx.user)
    else if (cache.editable) result.viewable = cache.editable.has(id) || cache.public.has(id) || cache.organization.has(author_id)
    else result.viewable = await viewable(ctx, row, result.editable, result.public)
  }
  if (extra.includes('image')) {
    const image = cache.images ? cache.images.get(image_id) : image_id && await db.one('SELECT * FROM file WHERE id=?', [image_id])
    result.image = image ? await file(ctx, image, nested(query, 'image')) : null
  }
  if (extra.includes('author')) {
    const author = cache.authors ? cache.authors.get(author_id) : await db.one('SELECT nickname,username FROM user WHERE id=?', [author_id])
    if (author && !cache.authors) {
      const roles = await db.query('SELECT i.name FROM auth_item i JOIN auth_assignment a ON i.name=a.item_name WHERE i.type=1 AND a.user_id=?', [String(author_id)])
      author.roles = roles.map(r => r.name)
    }
    result.author = author ? filterFields(author, nested(query, 'author')) : null
  }
  if (verse && extra.includes('description')) result.description = row.description
  if (verse && (extra.includes('tags') || extra.includes('verseTags'))) {
    const relations = cache.tagRelations ?? await tagRelations(db, [id], extra)
    for (const name of ['tags', 'verseTags']) {
      if (!extra.includes(name)) continue
      const selection = nested(query, name)
      result[name] = relations.get(id)[name].map(row => filterFields(row, selection))
    }
  }
  if (!verse && extra.includes('verseMetas')) {
    const links = cache.verseMetas?.get(id) ?? await db.query('SELECT * FROM verse_meta WHERE meta_id=?', [id])
    const fields = nested(query, 'verseMetas')
    result.verseMetas = links.map(link => filterFields(link, fields))
  }
  if (verse && extra.includes('space')) {
    if (cache.spaces) result.space = cache.spaces.get(id) ?? null
    else {
      const s = await db.one('SELECT s.* FROM space s JOIN verse_space v ON s.id=v.space_id WHERE v.verse_id=?', [id])
      result.space = s ? await space(ctx, s, nested(query, 'space')) : null
    }
  }
  if (verse && extra.includes('metas')) {
    const metas = cache.metas ?? await projectedMetas(ctx, [id], nested(query, 'metas'))
    result.metas = metas.get(id)
  }
  if (!verse && 'resources' in result) {
    const resources = cache.resources ?? await metaResources(ctx, [id], nested(query, 'resources'))
    result.resources = resources.get(id)
  }
  if (verse && extra.includes('resources')) {
    const resources = cache.resources ?? await resourcesByVerse(ctx, [id], nested(query, 'resources'))
    result.resources = resources.get(id)
  }
  return Object.keys(result).length ? result : []
}

export const metaIds = data => [...moduleCounts(data).keys()]
export const resourceIds = data => [...resourceCounts(data).keys()]

// Keep stable relation ids for unchanged references. The editor may save an unresolved module.
async function sync(ctx, owner, target, row, references) {
  const join = owner + '_' + target
  const values = references.length ? [row.id, references] : [row.id]
  await ctx.db.query(`DELETE FROM ${join} WHERE ${owner}_id=?` + (references.length ? ` AND ${target}_id NOT IN (?)` : ''), values)
  if (references.length) {
    await ctx.db.query(`INSERT INTO ${join} (${owner}_id,${target}_id)
      SELECT ?,t.id FROM ${target} t LEFT JOIN ${join} j ON j.${target}_id=t.id AND j.${owner}_id=?
      WHERE t.id IN (?) AND j.id IS NULL`, [row.id, row.id, references])
  }
}

export const syncMetaResources = (ctx, row) => sync(ctx, 'meta', 'resource', row, resourceIds(row.data))
export const syncVerseMetas = (ctx, row) => sync(ctx, 'verse', 'meta', row, metaIds(row.data))
