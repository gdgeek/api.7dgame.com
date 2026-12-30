import { readSnapshot } from '../database.js'
import { containsPattern } from '../sql-pattern.js'
import { filterFields, organizationReader, publicScene, serialize, serializePage, sharedOrganization, viewable } from './models.js'

const empty = v => v == null || (typeof v === 'string' && !v.trim())

export function positive(ctx, value, name, max = Number.MAX_SAFE_INTEGER) {
  if (!['string', 'number'].includes(typeof value) || !/^[1-9]\d*$/.test(value) || Number(value) > max) {
    ctx.error(400, name + ' must be a positive integer within its allowed range')
  }
  return Number(value)
}

function text(ctx, value, name, limit) {
  if (typeof value !== 'string' || !value.isWellFormed() || Array.from(value).length > limit) {
    ctx.error(400, name + ' must be a valid string of at most ' + limit + ' characters')
  }
  return value.trim()
}

export async function requireRoot(ctx) {
  if (!await ctx.can('root')) ctx.error(403, 'Only root can manage scene properties')
}

async function requireOrganization(ctx) {
  if (!await organizationReader(ctx) || !await ctx.db.one(sharedOrganization + ' LIMIT 1', [ctx.user.id])) {
    ctx.error(403, 'Organization scenes require a manager or admin with organization membership')
  }
}

function validate(ctx) {
  const q = ctx.query
  const filters = q.VerseSearch ?? {}
  if (typeof filters !== 'object') ctx.error(400, 'VerseSearch must be an object')
  for (const [key, max] of Object.entries({ name: 255, created_at: 64, updated_at: 64, info: 4096, data: 4096 })) {
    if (filters[key] != null) text(ctx, filters[key], 'VerseSearch[' + key + ']', max)
  }
  if ('page' in q) positive(ctx, q.page, 'page', 1000000)
  if ('per-page' in q) positive(ctx, q['per-page'], 'per-page', 100)
  for (const [key, max] of Object.entries({ sort: 255, fields: 1024, expand: 1024 })) {
    if (key in q) text(ctx, q[key], key, max)
  }
  if ('tags' in q) {
    const tags = text(ctx, q.tags, 'tags', 2048)
    if (tags && (!/^[1-9]\d*(,[1-9]\d*)*$/.test(tags) || tags.split(',').length > 100)) {
      ctx.error(400, 'tags must contain at most 100 comma-separated positive IDs')
    }
    if (tags) for (const tag of tags.split(',')) positive(ctx, tag, 'tags')
  }
}

function search(ctx, type, strict, add) {
  const tags = type === 'tags'
  const form = { tags: 'TagsSearch', meta: 'MetaSearch', verse: 'VerseSearch' }[type]
  const filters = ctx.query[form] ?? {}
  const integer = tags ? ['id'] : ['id', 'author_id', 'updater_id', 'image_id']
  if (type === 'meta') integer.push('prefab')
  if (integer.some(k => !empty(filters[k]) && (typeof filters[k] === 'object' || !/^\s*[-+]?\d+\s*$/.test(filters[k])))) {
    if (strict) ctx.error(400, 'Invalid scene search filters')
    return
  }
  const exact = tags ? integer : [...integer, 'created_at', 'updated_at']
  const partial = tags ? ['name', 'key'] : [type === 'meta' ? 'title' : 'name', 'info', 'data']
  for (const key of exact) {
    if (empty(filters[key])) continue
    if (typeof filters[key] === 'object') ctx.error(400, 'Invalid scene search filters')
    add(`${type}.\`${key}\`=?`, filters[key])
  }
  for (const key of partial) {
    if (!empty(filters[key])) add(`${type}.\`${key}\` LIKE ?`, containsPattern(filters[key]))
  }
}

const sortFields = {
  verse: ['id', 'author_id', 'updater_id', 'image_id', 'info', 'data', 'name', 'description', 'uuid', 'created_at', 'updated_at'],
  meta: ['id', 'author_id', 'updater_id', 'image_id', 'info', 'data', 'title', 'uuid', 'prefab', 'events', 'created_at', 'updated_at'],
  tags: ['id', 'name', 'key'],
  verse_space: ['id', 'created_at', 'verse_id', 'space_id']
}

// MySQL can choose different plans for successive LIMIT offsets. Finish
// every non-unique sort with the primary key in the same direction.
function pageOrder(type, managed, sort) {
  if (type === 'verse_space') return 'verse_space.id DESC'
  const fields = typeof sort === 'string' ? sort.split(',') : []
  for (const field of fields) {
    const key = field.replace(/^-/, '')
    if (!sortFields[type].includes(key)) continue
    const direction = field.startsWith('-') ? 'DESC' : 'ASC'
    const column = type + '.`' + key + '` ' + direction
    return key === 'id' ? column : column + ', ' + type + '.id ' + direction
  }
  return type + (managed ? '.id DESC' : '.id ASC')
}

export async function list(ctx, type, scope = 'index') {
  const detail = scope.endsWith('-scene') || scope === 'view'
  const action = scope.replace(/-scene$/, '')
  // ctx.can uses the request pool. Check it before reserving the reader connection.
  if (['all', 'by-property'].includes(action)) await requireRoot(ctx)
  if (type === 'verse' || type === 'meta') {
    // The attributes, script and projected relations must describe the same revision.
    return readSnapshot(ctx.db, db => readList({ ...ctx, db }, type, action, detail))
  }
  return readList(ctx, type, action, detail)
}

async function readList(ctx, type, action, detail) {
  const { db, query: q, params, user } = ctx
  const managed = action === 'all' || action === 'organization'
  if (action === 'organization') await requireOrganization(ctx)
  if (managed && !detail) validate(ctx)

  const where = []
  const values = []
  function add(condition, ...params) {
    where.push(condition)
    values.push(...params)
  }

  if (type !== 'verse_space' && !(detail && (managed || (action === 'view' && type === 'verse')))) search(ctx, type, managed, add)
  if (type === 'verse_space') {
    add('space.user_id=?', user.id)
  } else if (type === 'tags') {
    add("(tags.\`key\`<>'public' OR tags.\`key\` IS NULL)")
  } else if (type === 'meta') {
    add('meta.prefab=0')
    if (!detail) add('meta.author_id=?', user.id)
  } else {
    if (action === 'index') add('verse.author_id=?', user.id)
    if (action === 'public') add(publicScene)
    if (action === 'organization') add(`verse.author_id IN (${sharedOrganization})`, user.id)
    if (action === 'by-property' || (managed && !detail && 'propertyId' in q)) {
      const property = positive(ctx, q.propertyId, 'propertyId')
      if (!await db.one('SELECT id FROM property WHERE id=?', [property])) ctx.error(404, 'Property not found')
      add('EXISTS (SELECT 1 FROM verse_property vp WHERE vp.verse_id=verse.id AND vp.property_id=?)', property)
    }
    if (managed && !detail) {
      if ('authorId' in q) add('verse.author_id=?', positive(ctx, q.authorId, 'authorId'))
      if ('authorSearch' in q) {
        const author = text(ctx, q.authorSearch, 'authorSearch', 255)
        if (author) add('EXISTS (SELECT 1 FROM user u WHERE u.id=verse.author_id AND (u.username LIKE ? OR u.nickname LIKE ?))', containsPattern(author), containsPattern(author))
      }
    }
    if (!detail || action === 'by-property') {
      if ('public' in q) {
        if (['true', '1', 1, true].includes(q.public)) add(publicScene)
        else if (['false', '0', 0, false].includes(q.public)) add('NOT ' + publicScene)
        else ctx.error(400, 'public must be 1, 0, true or false.')
      }
      if (q.tags && q.tags !== '0') {
        const tags = String(q.tags).split(',').map(t => Number.parseInt(t, 10) || 0)
        add(`EXISTS (SELECT 1 FROM verse_tags vt JOIN tags t ON t.id=vt.tags_id
          WHERE vt.verse_id=verse.id AND vt.tags_id IN (?) AND (t.\`key\`<>'public' OR t.\`key\` IS NULL))`, tags)
      }
    }
  }

  if (detail) add(type + '.id=?', managed ? positive(ctx, params.id, 'id') : params.id)
  const join = type === 'verse_space' ? ' JOIN space ON space.id=verse_space.space_id' : ''
  const from = ' FROM ' + type + join + (where.length ? ' WHERE ' + where.join(' AND ') : '')
  const select = 'SELECT ' + type + '.*' + from
  if (detail) {
    const row = await db.one(select + ' LIMIT 1', values)
    if (!row) {
      const reason = { organization: 'Organization scene not found', 'by-property': 'Scene not associated with property' }[action]
      ctx.error(404, reason ?? (type === 'meta' ? 'Meta not found' : managed ? 'Verse not found' : 'Object not found: ' + params.id))
    }
    if (action === 'view' && type === 'verse' && !await viewable(ctx, row)) ctx.error(403, 'You are not allowed to view this scene')
    return serialize(ctx, type, row)
  }
  const total = Number((await db.one('SELECT COUNT(*) AS total' + from, values)).total)
  const { limit, offset } = ctx.paginate(total, 20, managed ? 100 : 50)
  if (!total) return []
  const order = ' ORDER BY ' + pageOrder(type, managed, q.sort)
  const rows = await db.query(select + order + ' LIMIT ? OFFSET ?', [...values, limit, offset])
  if (type === 'verse' || type === 'meta') return serializePage(ctx, type, rows)
  return rows.map(row => filterFields(row, q))
}
