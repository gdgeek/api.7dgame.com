import { setTimeout as sleep } from 'node:timers/promises'
import { validateFields } from '../assets/validation.js'
import { isId } from '../identity/common.js'
import { columnTextError } from '../mysql-text.js'
import { validMysqlTime } from '../mysql-time.js'
import { decoded, requestData } from './canonical.js'
import { assertEditable, editable, filterFields } from './models.js'
import { positive, requireRoot } from './listing.js'

async function scene(ctx, id, lock = false) {
  const row = await ctx.db.one('SELECT id, author_id FROM verse WHERE id=?' + (lock ? ' FOR UPDATE' : ''), [id])
  if (!row) ctx.error(404, 'Verse not found')
  return row
}

async function manager(ctx) {
  const root = await ctx.can('root')
  if (!root && !await ctx.can('admin')) ctx.error(403, 'Only admin or root can manage scene property associations')
  return root
}

function propertyValue(row) {
  return { id: row.id, key: row.key, info: decoded(row.info, true) }
}

export async function properties(ctx, action) {
  const { db, params } = ctx
  if (action === 'global-property-options' || action === 'property-usage') await requireRoot(ctx)
  else await manager(ctx)
  if (action !== 'global-property-options') await scene(ctx, params.id)
  if (action === 'property-usage') {
    const property = await db.one('SELECT id,`key`,info FROM property WHERE id=?', [params.propertyId])
    if (!property) ctx.error(404, 'Property not found')
    const usage = await db.one('SELECT COUNT(DISTINCT verse_id) AS n FROM verse_property WHERE property_id=?', [property.id])
    return { property: propertyValue(property), sceneCount: Number(usage.n) }
  }
  if (action === 'properties') {
    return (await db.query('SELECT id,`key`,info FROM property WHERE id IN (SELECT property_id FROM verse_property WHERE verse_id=?) ORDER BY id', [params.id])).map(propertyValue)
  }
  return (await db.query('SELECT id,`key`,info FROM property ORDER BY `key`,id')).map(propertyValue)
}

async function ensureNamedProperty(ctx, db, body) {
  const key = typeof body.key === 'string' ? body.key.trim() : ''
  if (!key || await columnTextError(db, 'property', 'key', key)) {
    ctx.error(400, 'key must be a non-empty string of at most 255 characters')
  }
  // Only the dictionary key inherits the legacy column charset. The JSON
  // value can contain supplementary characters even on older installations.
  const info = body.info ?? null
  if (info !== null && (typeof info !== 'string' || !info.isWellFormed() || Buffer.byteLength(info) > 65535)) {
    ctx.error(400, 'info must be null or a string of at most 65535 bytes')
  }
  await db.query('INSERT INTO property (`key`,info) VALUES (?,?) ON DUPLICATE KEY UPDATE id=id',
    [key, info === null ? null : JSON.stringify(info)])
  return key
}

export async function changeProperty(ctx, action) {
  const body = ctx.body ?? {}
  const adding = action === 'add-property'
  const global = action === 'delete-property-globally'
  const idOnly = Object.hasOwn(body, 'propertyId') && !Object.hasOwn(body, 'key') && !Object.hasOwn(body, 'info')
  if (global || (adding && !idOnly)) await requireRoot(ctx)
  const root = await manager(ctx)
  const id = ctx.params.id
  // VerseController checks an admin's scene access before validating or
  // looking up the property. Recheck under lock below in case access changed.
  if (!root) await assertEditable(ctx, 'verse', await scene(ctx, id))
  let propertyId = ctx.params.propertyId
  const byKey = adding && !Object.hasOwn(body, 'propertyId')
  if (adding && !byKey) {
    propertyId = requestData(ctx).propertyId
    if (!Number.isSafeInteger(propertyId) || propertyId < 1) ctx.error(400, 'propertyId must be a positive integer')
    if (!idOnly) ctx.error(400, 'Use propertyId or key with optional info, not both')
  }

  // Lock properties before their scenes, including concurrent dictionary creation.
  for (let attempt = 1; ; attempt++) {
    try {
      return await ctx.db.transaction(async db => {
        const key = byKey ? await ensureNamedProperty(ctx, db, body) : undefined
        const property = await db.one('SELECT id,`key`,info FROM property WHERE ' + (key ? '`key`' : 'id') + '=? FOR UPDATE', [key ?? propertyId])
        if (!property) ctx.error(404, 'Property not found')
        const row = await scene({ ...ctx, db }, id, true)
        if (!root) await assertEditable({ ...ctx, db }, 'verse', row)
        if (global) {
          const usages = await db.query('SELECT verse_id FROM verse_property WHERE property_id=? FOR UPDATE', [property.id])
          await db.query('DELETE FROM verse_property WHERE property_id=?', [property.id])
          if ((await db.query('DELETE FROM property WHERE id=?', [property.id])).affectedRows !== 1) ctx.error(500, 'Property could not be deleted')
          return { success: true, property: propertyValue(property), affectedSceneCount: new Set(usages.map(v => v.verse_id)).size }
        }
        const args = [id, property.id]
        if (adding) {
          if (!await db.one('SELECT id FROM verse_property WHERE verse_id=? AND property_id=? LIMIT 1 FOR UPDATE', args)) {
            await db.query('INSERT INTO verse_property (verse_id,property_id) VALUES (?,?)', args)
          }
        } else {
          await db.query('DELETE FROM verse_property WHERE verse_id=? AND property_id=?', args)
        }
        return { success: true, property: propertyValue(property) }
      })
    } catch (e) {
      if (![1205, 1213].includes(e.errno) || attempt >= 3) throw e
      await sleep(attempt * 10)
    }
  }
}

async function removeTag(ctx, db, verseId, tagId) {
  const result = await db.query('DELETE FROM verse_tags WHERE verse_id=? AND tags_id=? LIMIT 1', [verseId, tagId])
  if (!result.affectedRows) ctx.error(404, 'VerseTags not found')
}

async function checkTag(ctx, db, tagId) {
  const tag = await db.one('SELECT `key` FROM tags WHERE id=?', [tagId])
  if (!tag) ctx.error(404, 'Tags not found')
  if (tag.key === 'public') ctx.error(400, 'Public visibility is a scene property; use the public endpoint.')
}

export async function changeTag(ctx, adding, legacy = false) {
  // VerseTagsController checks the independent route permission in guard()
  // and looks up just the association, without loading a scene or tag.
  if (legacy && (!isId(ctx.body?.verse_id) || !isId(ctx.body?.tags_id))) {
    ctx.error(400, 'verse_id and tags_id are required.')
  }
  if (legacy && !adding) {
    await removeTag(ctx, ctx.db, ctx.body.verse_id, ctx.body.tags_id)
    return { success: true, message: 'success' }
  }
  const id = legacy ? ctx.body?.verse_id : positive(ctx, ctx.params.id, 'verse_id')
  if (!legacy && ctx.query.tags_id === undefined) ctx.error(400, '缺少参数：tags_id')
  const tagId = legacy ? ctx.body?.tags_id : positive(ctx, ctx.query.tags_id, 'tags_id')
  // guard() already checked the dedicated verse-tags permission used by
  // VerseTagsController. Only VerseController also checks metadata access.
  const needsEdit = !legacy && !await ctx.can('root')
  return ctx.db.transaction(async db => {
    if (legacy) {
      // Legacy create checks the public tag before validating the association.
      await checkTag(ctx, db, tagId)
      await scene({ ...ctx, db }, id, true)
    } else {
      const tx = { ...ctx, db }
      const row = await scene(tx, id, true)
      if (needsEdit) await assertEditable(tx, 'verse', row)
      if (adding) await checkTag(ctx, db, tagId)
    }
    if (adding) {
      // Both routes hold the same scene lock. A plain read can still see a
      // pre-lock snapshot (legacy reads the tag first). The schema has no
      // unique key on the pair, so use a current read after authorization.
      if (await db.one('SELECT id FROM verse_tags WHERE verse_id=? AND tags_id=? LIMIT 1 FOR UPDATE', [id, tagId])) {
        ctx.error(422, 'Tag already attached to this scene.')
      }
      await db.query('INSERT INTO verse_tags (verse_id,tags_id) VALUES (?,?)', [id, tagId])
    } else {
      await removeTag(ctx, db, id, tagId)
    }
    return { success: true, message: legacy ? 'success' : adding ? 'Tag added' : 'Tag removed' }
  })
}

export function created(ctx, path, id) {
  ctx.status(201)
  const scheme = ctx.req.socket?.encrypted ? 'https' : 'http'
  ctx.header('Location', `${scheme}://${ctx.req.headers.host}/v1/${path}/${id}`)
}

export async function spaceBinding(ctx, action) {
  const body = ctx.body ?? {}
  if (action === 'create') {
    // Yii REST returns each field's first validation error in rule order.
    const labels = { verse_id: 'Verse ID', space_id: 'Space ID' }
    const ids = Object.keys(labels)
    const errors = new Map()
    validateFields(body, { required: ids, numbers: ids }, (field, message) => {
      if (!errors.has(field)) errors.set(field, labels[field] + message)
    })
    if (errors.size) {
      ctx.status(422)
      return [...errors].map(([field, message]) => ({ field, message }))
    }
  }
  return ctx.db.transaction(async db => {
    const id = ctx.params.id
    const create = action === 'create'
    const deny = () => ctx.error(403, 'You do not have permission to access this space binding.')
    let row
    if (!create) {
      row = await db.one('SELECT * FROM verse_space WHERE id=? FOR UPDATE', [id])
      if (!row) ctx.error(404, 'Object not found: ' + id)
      if (!await db.one('SELECT id FROM space WHERE id=? AND user_id=?', [row.space_id, ctx.user.id])) deny()
      if (action === 'view') return filterFields(row, ctx.query)
      if (action === 'delete') {
        await db.query('DELETE FROM verse_space WHERE id=?', [id])
        ctx.status(204)
        return null
      }
    }
    const verseId = positive(ctx, Object.hasOwn(body, 'verse_id') ? body.verse_id : row?.verse_id, 'verse_id')
    const spaceId = positive(ctx, Object.hasOwn(body, 'space_id') ? body.space_id : row?.space_id, 'space_id')
    if (!await db.one('SELECT id FROM space WHERE id=? AND user_id=? FOR UPDATE', [spaceId, ctx.user.id])) deny()
    const verse = await db.one('SELECT id,author_id FROM verse WHERE id=? FOR UPDATE', [verseId])
    if (!await editable({ ...ctx, db }, 'verse', verse)) ctx.error(403, 'You do not have permission to bind this verse.')
    // ActiveRecord retains the submitted scalar types until the next GET.
    const fields = { verse_id: body.verse_id ?? verseId, space_id: body.space_id ?? spaceId }
    const duplicate = () => {
      ctx.status(422)
      return [{ field: 'verse_id', message: 'Verse ID的值"' + verseId + '"已经被占用了。' }]
    }
    // Yii validates uniqueness before INSERT, so a rejected binding never
    // consumes a generated ID. The parent lock also serializes new bindings.
    if (create || row.verse_id !== verseId) {
      if (await db.one('SELECT id FROM verse_space WHERE verse_id=? FOR UPDATE', [verseId])) return duplicate()
    }
    if (typeof body.created_at === 'string') {
      if (!await validMysqlTime(db, body.created_at, { timestamp: true })) {
        ctx.status(422)
        return [{ field: 'created_at', message: 'Created At是无效的。' }]
      }
      fields.created_at = body.created_at
    }
    try {
      if (create) {
        const { insertId } = await db.query('INSERT INTO verse_space SET ?', [fields])
        created(ctx, 'verse-spaces', insertId)
        return filterFields({ ...fields, id: insertId }, ctx.query)
      }
      await db.query('UPDATE verse_space SET ? WHERE id=?', [fields, id])
      return filterFields({ ...row, ...fields }, ctx.query)
    } catch (e) {
      if (e.errno !== 1062) throw e
      return duplicate()
    }
  })
}
