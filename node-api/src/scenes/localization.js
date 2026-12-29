import { isId } from '../identity/common.js'
import { editableVerseIds } from './models.js'

const ok = data => ({ code:0, message:'ok', data })
const insertBatchSize = 200

function sceneIds(input) {
  const items = Array.isArray(input) ? input : String(input ?? '').split(',')
  return [...new Set(items.map(item => String(item).trim()).filter(isId))].map(Number)
}

async function removeBinding(ctx, tx) {
  const verseId = +ctx.params.verseId
  if (!verseId) ctx.error(400, 'verseId is required.')
  const link = await tx.one('SELECT vs.id,s.user_id FROM verse_space vs JOIN space s ON s.id=vs.space_id WHERE vs.verse_id=? FOR UPDATE', [verseId])
  if (link && +link.user_id !== +ctx.user.id) ctx.error(403, 'You do not have permission to unbind this verse.')
  if (link) await tx.query('DELETE FROM verse_space WHERE id=?', [link.id])
  return ok({ verseId })
}

async function addBindings(tx, spaceId, pending) {
  for (let start = 0; start < pending.length; start += insertBatchSize) {
    const part = pending.slice(start, start + insertBatchSize)
    const values = part.map(() => '(?,?,UTC_TIMESTAMP())').join(',')
    await tx.query('INSERT INTO verse_space (verse_id,space_id,created_at) VALUES ' + values,
      part.flatMap(id => [id, spaceId]))
  }
}

async function createBindings(ctx, tx, ids) {
  if (!isId(ctx.body.spaceId) || !ids.length) ctx.error(400, 'spaceId and verseIds are required.')
  const spaceId = +ctx.body.spaceId
  if (!await tx.one('SELECT id FROM space WHERE id=? AND user_id=? FOR UPDATE', [spaceId, ctx.user.id])) {
    ctx.error(403, 'You do not have permission to bind this space.')
  }
  const rows = await tx.query('SELECT id,author_id FROM verse WHERE id IN (?) ORDER BY id FOR UPDATE', [ids])
  if (rows.length !== ids.length) ctx.error(400, 'Verse not found.')

  // Authorize the entire selection before reporting any binding conflict.
  const editable = await editableVerseIds({ ...ctx, db:tx }, rows, { lock:true })
  if (rows.some(row => !editable.has(row.id))) ctx.error(403, 'You do not have permission to bind this verse.')
  const existing = await tx.query('SELECT verse_id,space_id FROM verse_space WHERE verse_id IN (?) ORDER BY verse_id FOR UPDATE', [ids])
  if (existing.some(row => +row.space_id !== spaceId)) ctx.error(409, 'Verse is already bound to another space.')
  const linked = new Set(existing.map(row => row.verse_id))
  await addBindings(tx, spaceId, rows.map(row => row.id).filter(id => !linked.has(id)))
  return ok({ spaceId, verseIds:ids })
}

export async function localization(ctx, action) {
  const { db, body, query, user } = ctx
  if (action === 'delete-binding') return db.transaction(tx => removeBinding(ctx, tx))
  const ids = sceneIds(action === 'bindings' ? query.verseIds : body.verseIds)
  if (action === 'bindings') {
    if (!ids.length) return []
    return db.query('SELECT vs.verse_id verseId,s.id spaceId,s.name spaceName FROM verse_space vs JOIN space s ON s.id=vs.space_id WHERE vs.verse_id IN (?) AND s.user_id=?', [ids, user.id])
  }
  // The parent rows serialize competing bindings. Avoid locking the empty
  // index gap shared by independent inserts.
  return db.transaction(tx => createBindings(ctx, tx, ids), { isolation:'READ COMMITTED' })
}
