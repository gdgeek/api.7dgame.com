import { randomUUID } from 'node:crypto'
import { phpJson } from '../format.js'
import { subtitlesEnabled } from './access.js'

// ResourceQuery::withSubtitleAvailability() applies only to resource
// view/index and Meta::getResources, never raw publication payloads.
export async function withSubtitleAvailability(ctx, rows) {
  const media = rows.filter(r => r.type === 'audio' || r.type === 'video')
  if (!media.length) return
  const matches = subtitlesEnabled(ctx.env ?? {}) ? await ctx.db.query(
    `SELECT b.media_resource_id FROM resource_subtitle b
     JOIN resource m ON m.id=b.media_resource_id
     JOIN resource s ON s.id=b.subtitle_resource_id AND s.author_id=m.author_id
     WHERE b.media_resource_id IN (?) AND s.type='subtitle'`, [media.map(r => r.id)]) : []
  const bound = new Set(matches.map(r => String(r.media_resource_id)))
  for (const r of media) r.hasSubtitle = bound.has(String(r.id))
}

// mysql2 is configured with jsonStrings and dateStrings. Decode each JSON column
// once, keeping scalar strings intact on read and preserving historical TEXT.
export function decoded(value, layers = 1) {
  for (let i = 0; i < layers && typeof value === 'string'; ++i) {
    try { value = JSON.parse(value) } catch { break }
  }
  return value
}

export function pick(row, columns) {
  return Object.fromEntries(columns.filter(key => Object.hasOwn(row, key)).map(key => [key, row[key]]))
}

function paths(value) {
  return Array.isArray(value) ? value : typeof value === 'string' ? value.split(/\s*,\s*/).filter(Boolean) : []
}

export function format(query) {
  const fields = paths(query.fields)
  const expand = paths(query.expand)
  const has = (keys, name) => keys.some(key => key === name || key.startsWith(name + '.'))
  function nested(keys, name) {
    return keys.filter(key => key.startsWith(name + '.')).map(key => key.slice(name.length + 1)).join(',')
  }
  return {
    child: name => ({ fields: nested(fields, name), expand: nested(expand, name) }),
    include: name => !fields.length || fields.includes('*') || has(fields, name) || has(expand, name),
    expand: name => has(expand, name),
    select(row) {
      if (!fields.length || fields.includes('*')) return row
      const result = pick(row, Object.keys(row).filter(key => has(fields, key) || has(expand, key)))
      return Object.keys(result).length ? result : []
    }
  }
}

export function file(ctx, row, query = {}) {
  if (!row) return null
  const result = pick(row, ['id', 'md5', 'type', 'url', 'filename', 'size', 'key'])
  const host = /^(\d+\.\d+\.\d+\.\d+)(?::\d+)?$/.exec(ctx.req?.headers?.host ?? '')
  // Yii File::getFilterUrl calls str_replace on numeric hosts. PHP
  // coerces a null legacy URL to the empty string in this branch only.
  if (host && result.url === null) result.url = ''
  if (host && typeof result.url === 'string') result.url = result.url.replaceAll('[ip]', host[1])
  return format(query).select(result)
}

export async function fileById(ctx, id, query, relations) {
  if (!id) return null
  const row = relations ? relations.files.get(id) : await ctx.db.one('SELECT * FROM file WHERE id=?', [id])
  return file(ctx, row, query)
}

async function author(ctx, id, query, relations) {
  if (relations) {
    const row = relations.authors.get(String(id))
    return row ? format(query).select(row) : null
  }
  const row = await ctx.db.one('SELECT nickname,username FROM user WHERE id=?', [id])
  if (!row) return null
  const roles = await ctx.db.query(
    'SELECT i.name FROM auth_assignment a JOIN auth_item i ON i.name=a.item_name WHERE i.type=1 AND a.user_id=?',
    [String(id)])
  return format(query).select({ ...row, roles: roles.map(role => role.name) })
}

export const defaultPolygenInfo = '{"size":{"x":1,"y":1,"z":1},"center":{"x":0,"y":0,"z":0},"anim":[],"faces":0}'
export function emptyInfo(value) {
  return value == null || value === '' || (typeof value === 'object' && !Object.keys(value).length)
}

// Resource::fields() intentionally returns info as a JSON string, even on MySQL JSON columns.
function resourceInfo(row) {
  const info = decoded(row.info)
  if (row.type === 'polygen' && emptyInfo(info)) return defaultPolygenInfo
  if (info == null || typeof info === 'string') return info ?? null
  return phpJson(info)
}

// Older records predate resource UUIDs. Yii Resource::afterFind repairs
// them as it loads the row. Do this only after the read has been authorized,
// and never mutate an unrelated owner's resource during a permission check.
async function ensureResourceUuid(ctx,row) {
  if (row.uuid || !ctx.user || +ctx.user.id !== +row.author_id) return
  const values = { uuid:randomUUID(), updater_id:ctx.user.id }
  const result = await ctx.db.query(
    "UPDATE resource SET ? WHERE id=? AND author_id=? AND (uuid IS NULL OR uuid='')",
    [values,row.id,ctx.user.id])
  if (result.affectedRows) Object.assign(row,values)
  else {
    const current = await ctx.db.one('SELECT uuid,info FROM resource WHERE id=? AND author_id=?',[row.id,ctx.user.id])
    if (current) Object.assign(row,current)
  }
}

export async function resource(ctx, row, query = {}, relations) {
  if (!row) return null
  if (['v1/resource/view','v1/resource/index'].includes(ctx.route)) await ensureResourceUuid(ctx,row)
  const f = format(query)
  const out = { ...pick(row, ['id', 'name', 'uuid', 'type', 'image_id', 'created_at']), info: resourceInfo(row) }
  if (typeof row.hasSubtitle === 'boolean') out.hasSubtitle = row.hasSubtitle
  if (f.include('file')) out.file = await fileById(ctx, row.file_id, f.child('file'), relations)
  if (f.include('image')) out.image = await fileById(ctx, row.image_id, f.child('image'), relations)
  if (f.expand('author')) out.author = await author(ctx, row.author_id, f.child('author'), relations)
  return f.select(out)
}

export function compactData(input, thumbnail) {
  const data = decoded(input, 3)
  if (data == null || typeof data !== 'object') return input
  if (data.source !== 'ar-slam-localization') return data
  const keys = ['source', 'provider', 'zipMd5', 'zipName', 'thumbnailFileId']
  const out = pick(data, keys.filter(key => data[key] != null && data[key] !== ''))
  if (!Object.hasOwn(out, 'thumbnailFileId') && thumbnail) out.thumbnailFileId = Number(thumbnail)
  return out
}

export async function space(ctx, row, query = {}, relations) {
  if (!row) return null
  const f = format(query)
  const out = { ...row, data: compactData(decoded(row.data), row.image_id) }
  for (const key of ['mesh', 'file', 'image']) {
    if (f.expand(key)) out[key] = await fileById(ctx, row[key + '_id'], f.child(key), relations)
  }
  if (f.expand('user')) out.user = await author(ctx, row.user_id, f.child('user'), relations)
  if (f.expand('verses')) {
    const { serialize } = await import('../scenes/models.js')
    const rows = await ctx.db.query('SELECT v.* FROM verse v JOIN verse_space s ON s.verse_id=v.id WHERE s.space_id=?', [row.id])
    out.verses = await Promise.all(rows.map(v => serialize(ctx, 'verse', v, f.child('verses'))))
  }
  return f.select(out)
}

export async function phototype(ctx, row, query = {}, relations) {
  const f = format(query)
  const out = { ...row }
  for (const key of ['data', 'schema']) {
    if (Object.hasOwn(row, key)) out[key] = decoded(row[key])
  }
  if (f.expand('image')) out.image = await fileById(ctx, row.image_id, f.child('image'), relations)
  if (f.expand('author')) out.author = await author(ctx, row.author_id, f.child('author'), relations)
  if (f.expand('resource')) {
    const linked = relations ? relations.resources.get(row.resource_id)
      : row.resource_id && await ctx.db.one('SELECT * FROM resource WHERE id=?', [row.resource_id])
    out.resource = await resource(ctx, linked, f.child('resource'), relations)
  }
  return f.select(out)
}
