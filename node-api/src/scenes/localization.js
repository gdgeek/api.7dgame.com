import { isId } from '../identity/common.js'
import { editable } from './models.js'

const ok = data => ({ code:0, message:'ok', data })

export async function localization(ctx, action) {
  const {db, params, body, query, user} = ctx
  const input = action === 'bindings' ? query.verseIds : body.verseIds
  const items = Array.isArray(input) ? input : String(input ?? '').split(',')
  const ids = [...new Set(items.map(item => String(item).trim()).filter(isId))].map(Number)
  if (action === 'bindings') {
    if (!ids.length) return []
    return db.query('SELECT vs.verse_id verseId,s.id spaceId,s.name spaceName FROM verse_space vs JOIN space s ON s.id=vs.space_id WHERE vs.verse_id IN (?) AND s.user_id=?',[ids,user.id])
  }
  return db.transaction(async tx => {
    if (action === 'delete-binding') {
      const verseId = +params.verseId
      if (!verseId) ctx.error(400,'verseId is required.')
      const link = await tx.one('SELECT vs.id,s.user_id FROM verse_space vs JOIN space s ON s.id=vs.space_id WHERE vs.verse_id=? FOR UPDATE',[verseId])
      if (link && +link.user_id !== +user.id) ctx.error(403,'You do not have permission to unbind this verse.')
      if (link) await tx.query('DELETE FROM verse_space WHERE id=?',[link.id])
      return ok({ verseId })
    }
    if (!isId(body.spaceId) || !ids.length) ctx.error(400,'spaceId and verseIds are required.')
    const spaceId = +body.spaceId
    if (!await tx.one('SELECT id FROM space WHERE id=? AND user_id=? FOR UPDATE',[spaceId,user.id])) ctx.error(403,'You do not have permission to bind this space.')
    const rows = await tx.query('SELECT id,author_id FROM verse WHERE id IN (?) ORDER BY id FOR UPDATE',[ids])
    if (rows.length !== ids.length) ctx.error(400,'Verse not found.')
    const pending = []
    for (const row of rows) {
      if (!await editable({...ctx,db:tx},'verse',row)) ctx.error(403,'You do not have permission to bind this verse.')
      const existing = await tx.one('SELECT space_id FROM verse_space WHERE verse_id=? FOR UPDATE',[row.id])
      if (existing && +existing.space_id !== spaceId) ctx.error(409,'Verse is already bound to another space.')
      if (!existing) pending.push(row.id)
    }
    for (const id of pending) {
      await tx.query('INSERT INTO verse_space (verse_id,space_id,created_at) VALUES (?,?,UTC_TIMESTAMP())',[id,spaceId])
    }
    return ok({ spaceId, verseIds: ids })
  })
}
