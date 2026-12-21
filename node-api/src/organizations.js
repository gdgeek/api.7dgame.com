import { now, isId } from './identity/common.js'
import { forwardSharedWrite, sharedWrite } from './identity/provider.js'
import { editable } from './scenes/models.js'

const ok = data => ({ code: 0, message: 'ok', data })
const parse = value => [...new Set((Array.isArray(value) ? value : String(value ?? '').split(','))
  .map(item => String(item).toLowerCase().trim()).filter(Boolean))]

async function organization(ctx, action) {
  const { body, db, query } = ctx
  const allowed = await ctx.authorize('organization.' + (action === 'unbind-user' ? 'bind-user' : action))
  if (ctx.probeEvidence) {
    ctx.header('X-Identity-IAM-AuthZ-Probe-Evidence', ctx.probeEvidence)
    ctx.header('Cache-Control', 'no-store, private')
    ctx.header('Pragma', 'no-cache')
  }
  function fail(status, code, message, extras) {
    ctx.status(status)
    return { code, message, ...extras }
  }
  const invalid = errors => fail(422, 4220, '参数校验失败', { errors })
  if (!allowed) return fail(403, 2003, '没有权限执行此操作', ctx.probeEvidence && { iamAuthzProbeEvidence: ctx.probeEvidence })
  if (sharedWrite(ctx)) return forwardSharedWrite(ctx)
  if (action === 'list') {
    const names = parse(query.names)
    return ok(await db.query('SELECT id,title,name FROM organization' + (names.length ? ' WHERE name IN (?)' : '') +
      ' ORDER BY title,id', names.length ? [names] : []))
  }
  if (action.endsWith('-user')) {
    if ([body.user_id, body.organization_id].some(v => v == null || v === '')) return fail(400,4000,'缺少必要参数: user_id, organization_id')
    const uid = Number(body.user_id), org = Number(body.organization_id)
    if (action === 'bind-user') {
      const errors = {}
      if (!isId(uid) || !await db.one('SELECT id FROM user WHERE id=?',[uid])) errors.user_id = ['User Id是无效的。']
      if (!isId(org) || !await db.one('SELECT id FROM organization WHERE id=?',[org])) errors.organization_id = ['Organization Id是无效的。']
      if (Object.keys(errors).length) return invalid(errors)
      await db.query('INSERT INTO user_organization (user_id,organization_id) VALUES (?,?) ON DUPLICATE KEY UPDATE user_id=user_id',[uid,org])
    } else {
      if (!isId(uid) || !isId(org)) return invalid({ user_id:['User Id是无效的。'] })
      await db.query('DELETE FROM user_organization WHERE user_id=? AND organization_id=?',[uid,org])
    }
    return ok({ user_id: uid, organization_id: org })
  }
  const title = typeof body.title === 'string' ? body.title.trim() : ''
  const name = typeof body.name === 'string' ? body.name.toLowerCase().trim() : ''
  const errors = {}
  if (!title || [...title].length > 255) errors.title = [title ? 'Title只能包含至多255个字符。' : 'Title不能为空。']
  if (action === 'create') {
    if ([...name].length > 64) errors.name = ['Name只能包含至多64个字符。']
    else if (!/^[a-z0-9][a-z0-9-]*$/.test(name)) errors.name = [name ? 'Name是无效的。' : 'Name不能为空。']
    // Yii validates uniqueness before INSERT. Avoid reserving an ID on a
    // known duplicate, while still handling races at the unique index.
    const occupied = ['Name的值"' + name + '"已经被占用了。']
    if (!errors.name && await db.one('SELECT id FROM organization WHERE name=?',[name])) errors.name = occupied
    if (Object.keys(errors).length) return invalid(errors)
    try {
      const { insertId } = await db.query('INSERT INTO organization (title,name,created_at,updated_at) VALUES (?,?,?,?)',[title,name,now(),now()])
      return ok({id: insertId, title, name})
    } catch (e) {
      if (e.errno !== 1062) throw e
      return invalid({ name:occupied })
    }
  }
  if (body.id == null || body.id === '') return fail(400,4000,'缺少必要参数: id')
  const row = await db.one('SELECT id,title,name FROM organization WHERE id=?',[body.id])
  if (!row) return fail(404,4004,'组织不存在')
  if (Object.keys(errors).length) return invalid(errors)
  await db.query('UPDATE organization SET title=?,updated_at=? WHERE id=?',[title,now(),row.id])
  return ok({ ...row, title })
}

async function bindings(ctx, action) {
  const {db, params, body, query, user} = ctx
  const ids = parse(action === 'bindings' ? query.verseIds : body.verseIds).filter(isId).map(Number)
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

export const routes = {}
for (const action of ['list','create','update','bind-user','unbind-user']) routes['v1/organization/' + action] = ctx => organization(ctx,action)
for (const action of ['bindings','create-bindings','delete-binding']) routes['v1/plugin-ar-slam-localization/' + action] = ctx => bindings(ctx,action)
