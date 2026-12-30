import { isDeepStrictEqual } from 'node:util'
import { phpJson } from './format.js'
import { principalColumn, readSnapshot } from './database.js'
import { decoded } from './assets/models.js'
import { educationFields, models, references, table } from './education/fields.js'
import { fileLinkWrite, referenceWrite, validFileLink } from './assets/file-link-write.js'
import { list, model } from './education/listing.js'
import { enrollmentWrite, isEnrollment, validateEnrollment } from './education/enrollment.js'
import { filterFields } from './scenes/models.js'
import { create } from './scenes/writes.js'

const child = (db, type, id) => id ? db.one('SELECT * FROM ' + table(type) + ' WHERE id=?', [id]) : null

async function joined(ctx, row) {
  return +row.user_id === +ctx.user.id || !!await ctx.db.one('SELECT id FROM group_user WHERE group_id=? AND user_id=?',[row.id,ctx.user.id])
}

async function find(ctx, type, id, lock = false) {
  const row = await ctx.db.one('SELECT * FROM ' + table(type) + ' WHERE id=?' + (lock ? ' FOR UPDATE' : ''),[id])
  if (!row) {
    const rest = ctx.route !== 'v1/group/update' && /\/(view|update|delete)$/.test(ctx.route)
    ctx.error(404, rest ? 'Object not found: ' + id : type === 'group' ? 'Group not found.' : 'The requested page does not exist.')
  }
  return row
}

async function save(ctx,type,existing,body = ctx.body) {
  const { db } = ctx, config = models[type]
  const { fields, errors, invalid } = await educationFields(db, type, config, existing, body)
  // Yii runs the exist validators after required/integer, in rule order.
  if (isEnrollment(type)) {
    await validateEnrollment(db, type, fields, existing, errors, invalid)
  } else {
    for (const [field,target] of Object.entries(references)) {
      const value = fields[field]
      if (value == null || errors.some(e=>e.field===field)) continue
      const found = field === 'principal_id' ? ctx.referencedUsers?.has(+value) :
        target === 'file' ? await validFileLink(ctx, value) : await child(db,target,value)
      if (!found) invalid(field,'是无效的。')
    }
  }
  if (errors.length) { ctx.status(422); return { errors } }
  if (type === 'edu-school' && 'principal_id' in fields && await principalColumn(db) === 'principal') {
    fields.principal = fields.principal_id
    delete fields.principal_id
  }
  if (!existing && type === 'group') fields.user_id = ctx.user.id
  // Yii skips TimestampBehavior on clean records. Compare decoded JSON,
  // since the MySQL text representation adds spaces and reorders keys.
  if (existing && Object.entries(fields).every(([key,value]) =>
    key === 'info' ? isDeepStrictEqual(decoded(existing.info),decoded(value)) : value === existing[key])) {
    return {row:existing}
  }
  let id = existing?.id
  const set = [Object.keys(fields).length && '?', config.timestamps && 'updated_at=NOW()', !existing && config.timestamps && 'created_at=NOW()'].filter(Boolean)
  const values = Object.keys(fields).length ? [fields] : []
  if (set.length) {
    const sql = (existing ? 'UPDATE ' : 'INSERT INTO ') + table(type) + ' SET ' + set.join(',')
    if (existing) await db.query(sql + ' WHERE id=?',[...values,id])
    else id = (await db.query(sql,values)).insertId
  }
  const row = await child(db,type,id)
  // ActiveRecord keeps user-supplied numeric strings until a subsequent read.
  for (const key of Object.keys(references)) if (Object.hasOwn(fields,key)) row[key] = fields[key]
  if (config.timestamps) {
    row.updated_at = { expression: 'NOW()', params: [] }
    if (!existing) {
      row.created_at = row.updated_at
      if (type !== 'edu-class') {
        for (const key of config.fields) if (!Object.hasOwn(fields,key)) delete row[key]
      }
    }
  }
  return { row }
}

async function mutate(ctx,type,action) {
  const files = action !== 'delete' && models[type].fields.includes('image_id') ? [ctx.body.image_id] : []
  const users = action !== 'delete' && type === 'edu-school' ? [ctx.body.principal_id] : []
  return referenceWrite(ctx, { files, users }, async tx => {
    const { db } = tx
    const row = action === 'create' ? null : await find(tx,type,ctx.params.id,true)
    if (type === 'group' && row && +row.user_id !== +ctx.user.id) ctx.error(403,'Only the group owner can modify this group.')
    if (action === 'delete') {
      await db.query('DELETE FROM ' + table(type) + ' WHERE id=?',[row.id])
      ctx.status(204)
      return
    }
    const result = await save(tx,type,row)
    if (result.errors) return result.errors
    if (!row) {
      ctx.status(201)
      ctx.header('Location',ctx.host + ctx.path + '/' + result.row.id)
    }
    return model(tx,type,result.row)
  }, isEnrollment(type) && action !== 'delete' ? enrollmentWrite : undefined)
}

async function membership(ctx,action) {
  const { db, params, body, query, user } = ctx
  if (action === 'join') {
    if (!body.class_id) ctx.error(400,'class_id is required')
    if (!await child(db,'edu-class',body.class_id)) ctx.error(400,'Class not found')
    if (await db.one('SELECT id FROM edu_student WHERE user_id=?',[user.id])) ctx.error(400,'You are already in a class')
    const result = await save(ctx,'edu-student',null,{user_id:user.id,class_id:body.class_id})
    return result.errors ?? model(ctx,'edu-student',result.row)
  }
  const schoolClass = await find(ctx,'edu-class',params.id,action !== 'remove-teacher')
  if (action === 'create-group') {
    const { row, errors } = await save(ctx,'group',null)
    if (errors) return errors
    await db.query('INSERT INTO edu_class_group (class_id,group_id) VALUES (?,?)',[schoolClass.id,row.id])
    await db.query('INSERT INTO group_user (group_id,user_id) VALUES (?,?)',[row.id,user.id])
    return model(ctx,'group',row)
  }
  const uid = (action === 'remove-teacher' && +query.user_id > 0) ? query.user_id : +body.user_id > 0 ? body.user_id : user.id
  const link = await db.one('SELECT id FROM edu_teacher WHERE class_id=? AND user_id=?',[schoolClass.id,uid])
  if (action === 'remove-teacher') {
    // An update may have moved this record since the lookup.
    const result = link && await db.query('DELETE FROM edu_teacher WHERE id=? AND class_id=? AND user_id=?',
      [link.id,schoolClass.id,uid])
    if (!result?.affectedRows) ctx.error(404,'This teacher is not in this class')
    ctx.status(204)
    return
  }
  if (link) ctx.error(409,'This teacher is already in this class')
  const result = await save(ctx,'edu-teacher',null,{user_id:uid,class_id:schoolClass.id})
  if (result.errors) return result.errors
  ctx.status(201)
  return model(ctx,'edu-teacher',result.row)
}

async function group(ctx,action) {
  const { db, params, body, user } = ctx
  const id = params.id ?? ctx.query.id ?? body.group_id
  if (!id) ctx.error(400,'Group ID is required.')
  const row = await find(ctx,'group',id,action !== 'get-verses')
  if (action === 'get-verses') return list(ctx,'verse',action)
  if (action === 'join' || action === 'leave') {
    const link = await db.one('SELECT id FROM group_user WHERE group_id=? AND user_id=?',[id,user.id])
    if (action === 'join') {
      if (link) ctx.error(409,'You have already joined this group.')
      const result = await db.query('INSERT INTO group_user (group_id,user_id) VALUES (?,?)',[row.id,user.id])
      return {id:result.insertId,user_id:user.id,group_id:id}
    }
    if (+row.user_id === +user.id) ctx.error(403,'Group creator cannot leave the group.')
    if (!link) ctx.error(404,'You are not a member of this group.')
    await db.query('DELETE FROM group_user WHERE id=?',[link.id])
    ctx.status(204)
    return
  }
  if (action === 'create-verse') {
    if (!await joined(ctx,row)) ctx.error(403,'You must join the group before changing its scenes.')
    const headers = { 'content-type': ctx.req.headers['content-type'] }
    const { fields, expand } = ctx.query
    const scene = await create({...ctx,req:{headers,socket:ctx.req.socket},query:{expand},header(){},status(){}},'verse')
    if (Array.isArray(scene)) {
      const errors = Object.fromEntries(scene.map(({field,message})=>[field,[message]]))
      ctx.error(500,'Failed to create verse: ' + phpJson(errors))
    }
    if (!scene?.id) ctx.error(500,'Failed to create verse.')
    await db.query('INSERT INTO group_verse (group_id,verse_id) VALUES (?,?)',[row.id,scene.id])
    return fields ? filterFields(scene,ctx.query) : scene
  }
  const verseId = params.verseId ?? ctx.query.verseId
  if (verseId == null) ctx.error(400,'Missing required parameters: verseId')
  const link = await db.one('SELECT id FROM group_verse WHERE group_id=? AND verse_id=? FOR UPDATE',[id,verseId])
  if (!link) ctx.error(404,'Verse not found in this group.')
  const verse = await find(ctx,'verse',verseId,true)
  if (+row.user_id !== +user.id && +verse.author_id !== +user.id) ctx.error(403,'Only the group owner or scene author may remove this scene.')
  await db.query('DELETE FROM group_verse WHERE id=?',[link.id])
  if (+verse.author_id === +user.id && !await db.one('SELECT id FROM group_verse WHERE verse_id=?',[verse.id])) {
    await db.query('DELETE FROM verse WHERE id=?',[verse.id])
  }
  ctx.status(204)
}

const transaction = (handler, options) => ctx => ctx.db.transaction(db => handler({...ctx,db}), options)
const snapshot = read => ctx => readSnapshot(ctx.db, db => read({ ...ctx, db }))
export const routes = {}
for (const type of Object.keys(models)) {
  const view = async ctx => model(ctx, type, await find(ctx, type, ctx.params.id))
  routes['v1/' + type + '/index'] = snapshot(ctx => list(ctx, type, 'index'))
  // A group-verse link has no related records to load.
  routes['v1/' + type + '/view'] = type === 'group-verse' ? view : snapshot(view)
  for (const action of ['create','update','delete']) routes['v1/' + type + '/' + action] = ctx => mutate(ctx,type,action)
}
for (const [type, actions] of Object.entries({
  'edu-class':['by-teacher','by-student','teacher-me','get-groups'], 'edu-school':['principal'], 'edu-student':['me'], 'edu-teacher':['me'],
})) {
  for (const action of actions) {
    routes['v1/' + type + '/' + action] = snapshot(ctx => list(ctx, action === 'get-groups' ? 'group' : type, action))
  }
}
for (const action of ['teacher','remove-teacher','create-group','join']) {
  const path = action === 'join' ? 'edu-student' : 'edu-class'
  const options = action === 'join' || action === 'teacher' ? enrollmentWrite : undefined
  routes['v1/' + path + '/' + action] = action === 'create-group'
    ? ctx => fileLinkWrite(ctx, [ctx.body.image_id], tx => membership(tx,action))
    : transaction(ctx => membership(ctx,action), options)
}
routes['v1/group/get-verses'] = snapshot(ctx => group(ctx, 'get-verses'))
for (const action of ['join','leave','create-verse','delete-verse']) {
  routes['v1/group/' + action] = action === 'create-verse'
    ? ctx => fileLinkWrite(ctx, [ctx.body.image_id], tx => group(tx,action))
    : transaction(ctx => group(ctx,action))
}
