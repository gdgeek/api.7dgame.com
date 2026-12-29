import { isDeepStrictEqual } from 'node:util'
import { containsPattern } from './sql-pattern.js'
import { phpJson } from './format.js'
import { principalColumn } from './database.js'
import { fileById, decoded, pick } from './assets/models.js'
import { roleNames } from './identity/common.js'
import { serialize, filterFields } from './scenes/models.js'
import { create } from './scenes/writes.js'

const models = {
  'edu-school': { fields: ['name','image_id','info','principal_id'], required: ['name'], timestamps: true },
  'edu-class': { fields: ['name','image_id','info','school_id'], required: ['school_id'], timestamps: true },
  group: { fields: ['name','image_id','info','description'], timestamps: true },
  'edu-student': { fields: ['user_id','class_id'], required: ['user_id','class_id'] },
  'edu-teacher': { fields: ['user_id','class_id'], required: ['user_id','class_id'] },
  'group-verse': { fields: ['group_id','verse_id'], required: ['verse_id','group_id'] },
}
const table = type => '`' + type.replace('-', '_') + '`'
const expand = query => String(query.expand || '').split(/\s*,\s*/)
const nested = (query, key) => ({ expand: expand(query).filter(k => k.startsWith(key + '.')).map(k => k.slice(key.length + 1)).join(',') })
const child = (db, type, id) => id ? db.one('SELECT * FROM ' + table(type) + ' WHERE id=?', [id]) : null

async function account(db, id, withRoles = false) {
  const user = await db.one('SELECT username,nickname FROM user WHERE id=?', [id])
  if (user && withRoles) user.roles = await roleNames(db,id)
  return user
}

async function joined(ctx, row) {
  return +row.user_id === +ctx.user.id || !!await ctx.db.one('SELECT id FROM group_user WHERE group_id=? AND user_id=?',[row.id,ctx.user.id])
}

async function model(ctx, type, row, query = ctx.query) {
  if (!row) return null
  const { db } = ctx
  const extras = new Set(expand(query).map(s => s.split('.')[0]))
  const many = async (childType, key, sql) => {
    const values = await db.query(sql, [row.id])
    return Promise.all(values.map(value => model(ctx, childType, value, nested(query,key))))
  }
  if (type === 'verse') return serialize(ctx, type, row, query)
  if (type === 'edu-teacher' || type === 'edu-student') {
    const result = { id: row.id, user: await account(db, row.user_id) }
    if (type === 'edu-student' || extras.has('class')) {
      result.class = await model(ctx,'edu-class',await child(db,'edu-class',row.class_id),
        type === 'edu-student' ? {fields:'id,name,info',expand:'image,school'} : nested(query,'class'))
    }
    return filterFields(result, query)
  }
  if (Object.hasOwn(row, 'info')) row.info = decoded(row.info)
  const defaults = type === 'edu-class' ? pick(row,['id','name','created_at','updated_at','info','school_id']) : row
  const result = filterFields(defaults, query)
  if (models[type].timestamps && extras.has('image')) result.image = await fileById(ctx,row.image_id,nested(query,'image'))
  if (type === 'edu-class') {
    if (extras.has('school')) result.school = await model(ctx,'edu-school',await child(db,'edu-school',row.school_id),nested(query,'school'))
    for (const name of ['student','teacher']) {
      const key = 'edu' + name[0].toUpperCase() + name.slice(1) + 's'
      if (extras.has(key)) result[key] = await many('edu-' + name,key,'SELECT * FROM edu_' + name + ' WHERE class_id=?')
      if (extras.has(name+'s')) {
        const members = await db.query('SELECT user_id FROM edu_' + name + ' WHERE class_id=?',[row.id])
        result[name+'s'] = await Promise.all(members.map(m => account(db,m.user_id,true)))
      }
    }
  } else if (type === 'edu-school') {
    for (const key of ['eduClasses','classes']) {
      if (extras.has(key)) result[key] = await many('edu-class',key,'SELECT * FROM edu_class WHERE school_id=?')
    }
    if (extras.has('principal')) result.principal = await account(db,row.principal_id ?? row.principal ?? null,true)
  } else if (type === 'group') {
    if (extras.has('user')) result.user = await account(db,row.user_id,true)
    if (extras.has('joined')) result.joined = await joined(ctx,row)
    if (extras.has('groupUsers')) result.groupUsers = await db.query('SELECT * FROM group_user WHERE group_id=?',[row.id])
    if (extras.has('groupVerses')) result.groupVerses = await db.query('SELECT * FROM group_verse WHERE group_id=?',[row.id])
    if (extras.has('verses')) result.verses = await many('verse','verses','SELECT v.* FROM verse v JOIN group_verse gv ON gv.verse_id=v.id WHERE gv.group_id=?')
  }
  return result
}

async function list(ctx,type,action) {
  const { db, query, params, user } = ctx
  const conditions = [], values = []
  const add = (sql, value) => { conditions.push(sql); values.push(value) }
  let sort
  if (type === 'edu-class') {
    if (action === 'by-teacher' || action === 'by-student') {
      const link = action === 'by-student' ? 'edu_student' : 'edu_teacher'
      const rows = await db.query('SELECT c.* FROM edu_class c JOIN ' + link +
        ' t ON t.class_id=c.id WHERE t.user_id=?',[user.id])
      return Promise.all(rows.map(row=>model(ctx,type,row)))
    }
    if (action === 'teacher-me') add('id IN (SELECT class_id FROM edu_teacher WHERE user_id=?)',user.id)
    if (action === 'teacher-me' || action === 'index') {
      if (query.school_id) add('school_id=?',query.school_id)
      sort = '-created_at'
    }
    if (action === 'index') {
      for (const field of ['id','image_id']) if (query[field]) add(field + '=?',query[field])
      for (const field of ['info','name']) if (query[field]) add(field + ' LIKE ?',containsPattern(query[field]))
    }
  } else if (action === 'principal') {
    add((await principalColumn(db)) + '=?',user.id)
    if (query.search) add('name LIKE ?',containsPattern(query.search))
    sort = '-created_at'
  } else if (action === 'get-groups') {
    add('id IN (SELECT group_id FROM edu_class_group WHERE class_id=?)',params.id)
    const filter = query.GroupSearch || {}
    for (const field of ['id','user_id','image_id','created_at','updated_at']) if (filter[field]) add(field + '=?',filter[field])
    for (const field of ['name','description','info']) if (filter[field]) add(field + ' LIKE ?',containsPattern(filter[field]))
  } else if (action === 'get-verses') {
    add('id IN (SELECT verse_id FROM group_verse WHERE group_id=?)',params.id)
    const filter = query.VerseSearch || {}
    for (const field of ['name','info','data']) if (filter[field]) add(field + ' LIKE ?',containsPattern(filter[field]))
    sort = '-id'
  } else if (action === 'me') add('user_id=?',user.id)
  const sql = ' FROM ' + table(type) + (conditions.length ? ' WHERE ' + conditions.join(' AND ') : '')
  const unpaged = action === 'me'
  let suffix = ''
  if (!unpaged) {
    const order = String(query.sort || sort || '').split(',')[0]
    const key = order.replace(/^-/,'')
    const columns = ['id', ...(models[type]?.fields ?? ['name','author_id'])]
    if (models[type]?.timestamps || type === 'verse') columns.push('created_at','updated_at')
    if (columns.includes(key)) suffix += ' ORDER BY ' + key + (order.startsWith('-') ? ' DESC' : ' ASC')
    const { n } = await db.one('SELECT COUNT(*) n' + sql,values)
    const { limit, offset } = ctx.paginate(n, 20, 50, type === 'edu-class' && action === 'index')
    suffix += ' LIMIT ? OFFSET ?'
    values.push(limit,offset)
  }
  const rows = await db.query('SELECT *' + sql + suffix,values)
  if (type === 'edu-student' && action === 'me') return model(ctx,type,rows[0])
  return Promise.all(rows.map(row => model(ctx,type,row)))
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
  const fields = pick(body,config.fields)
  const errors = []
  const labels = { name:'名字',description:'描述',image_id:'Image ID',user_id:'User ID',principal_id:'Principal ID',
    group_id:'Group ID',class_id:'Class ID',school_id:'School ID',verse_id:'Verse ID' }
  const references = { image_id:'file',class_id:'edu-class',user_id:'user',principal_id:'user',group_id:'group',school_id:'edu-school',verse_id:'verse' }
  const invalid = (field,message) => errors.push({field,message:labels[field] + message})
  const empty = v => v == null || typeof v === 'string' && !v.trim() || Array.isArray(v) && !v.length
  for (const field of config.required ?? []) {
    if (empty((Object.hasOwn(fields,field) ? fields : existing)?.[field])) invalid(field,'不能为空。')
  }
  for (const field of config.fields) {
    const value = fields[field]
    if (field === 'info' && value != null) fields.info = JSON.stringify(value)
    else if (empty(value)) continue
    else if (Object.hasOwn(references,field)) {
      if (!['string','number'].includes(typeof value) || !/^\s*[+-]?\d+\s*$/.test(value)) invalid(field,'必须是整数。')
    } else if (typeof value !== 'string') invalid(field,'必须是一条字符串。')
    else if (field === 'name' && [...value].length > 255) invalid(field,'只能包含至多255个字符。')
  }
  // Yii runs the exist validators after required/integer, in rule order.
  for (const [field,target] of Object.entries(references)) {
    const value = fields[field]
    if (empty(value) || errors.some(e=>e.field===field)) continue
    if (!await child(db,target,value)) invalid(field,'是无效的。')
  }
  if (type === 'edu-student' && !errors.some(e=>e.field==='user_id')) {
    const uid = fields.user_id ?? existing.user_id
    await db.one('SELECT id FROM user WHERE id=? FOR UPDATE',[uid])
    if (await db.one('SELECT id FROM edu_student WHERE user_id=? AND id<>? FOR UPDATE',[uid,existing?.id ?? 0])) {
      errors.push({field:'user_id',message:'This student is already in a class'})
    }
  }
  if (type === 'edu-teacher' && !errors.length) {
    const classId = fields.class_id ?? existing?.class_id
    const userId = fields.user_id ?? existing?.user_id
    // Match EduTeacher's composite unique validator. Older schemas only have
    // separate indexes, so serialize with the class-specific teacher endpoint.
    await find(ctx,'edu-class',classId,true)
    const duplicate = await db.one(
      'SELECT id FROM edu_teacher WHERE class_id=? AND user_id=? AND id<>? LIMIT 1 FOR UPDATE',
      [classId,userId,existing?.id ?? 0])
    if (duplicate) errors.push({field:'user_id',message:'This teacher is already in this class'})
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

async function crud(ctx,type,action) {
  if (action === 'index') return list(ctx,type,action)
  if (action === 'view') return model(ctx,type,await find(ctx,type,ctx.params.id))
  return ctx.db.transaction(async db => {
    const tx = {...ctx,db}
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
  })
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
  const schoolClass = await find(ctx,'edu-class',params.id,true)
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
    if (!link) ctx.error(404,'This teacher is not in this class')
    await db.query('DELETE FROM edu_teacher WHERE id=?',[link.id])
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

const transaction = handler => ctx => ctx.db.transaction(db => handler({...ctx,db}))
export const routes = {}
for (const type of Object.keys(models)) {
  for (const action of ['index','view','create','update','delete']) routes['v1/' + type + '/' + action] = ctx => crud(ctx,type,action)
}
for (const [type, actions] of Object.entries({
  'edu-class':['by-teacher','by-student','teacher-me','get-groups'], 'edu-school':['principal'], 'edu-student':['me'], 'edu-teacher':['me'],
})) {
  for (const action of actions) routes['v1/' + type + '/' + action] = ctx => list(ctx, action === 'get-groups' ? 'group' : type, action)
}
for (const action of ['teacher','remove-teacher','create-group','join']) {
  const path = action === 'join' ? 'edu-student' : 'edu-class'
  routes['v1/' + path + '/' + action] = transaction(ctx => membership(ctx,action))
}
for (const action of ['join','leave','get-verses','create-verse','delete-verse']) routes['v1/group/' + action] = transaction(ctx => group(ctx,action))
