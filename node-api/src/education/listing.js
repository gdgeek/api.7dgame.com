import { containsPattern } from '../sql-pattern.js'
import { principalColumn } from '../database.js'
import { serializePage, filterFields } from '../scenes/models.js'
import { models, table } from './fields.js'
import { groupPage } from './group-models.js'
import { schoolPage } from './school-models.js'

async function project(ctx, type, rows) {
  if (type === 'group') return groupPage(ctx, rows)
  if (type === 'verse') return serializePage(ctx, type, rows, { detail:true })
  if (type === 'group-verse') return rows.map(row => filterFields(row, ctx.query))
  return schoolPage(ctx, type, rows)
}

export async function model(ctx, type, row) {
  return row ? (await project(ctx, type, [row]))[0] : null
}

export async function list(ctx, type, action) {
  const { db, query, params, user } = ctx
  const conditions = [], values = []
  const add = (sql, value) => { conditions.push(sql); values.push(value) }
  let sort, principal
  if (type === 'edu-class') {
    if (action === 'by-teacher' || action === 'by-student') {
      const link = action === 'by-student' ? 'edu_student' : 'edu_teacher'
      const rows = await db.query('SELECT c.* FROM edu_class c JOIN ' + link +
        ' t ON t.class_id=c.id WHERE t.user_id=?',[user.id])
      return schoolPage(ctx, type, rows)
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
    principal = await principalColumn(db)
    add(principal + '=?',user.id)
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
    if (columns.includes(key)) {
      // Different LIMIT offsets can otherwise skip rows tied on the sort key.
      const direction = order.startsWith('-') ? ' DESC' : ' ASC'
      const column = key === 'principal_id' ? principal ?? await principalColumn(db) : key
      suffix = ' ORDER BY ' + column + direction + (key === 'id' ? '' : ', id' + direction)
    }
    const { n } = await db.one('SELECT COUNT(*) n' + sql,values)
    const { limit, offset } = ctx.paginate(n, 20, 50, type === 'edu-class' && action === 'index')
    suffix += ' LIMIT ? OFFSET ?'
    values.push(limit,offset)
  }
  const rows = await db.query('SELECT *' + sql + suffix,values)
  if (type === 'edu-student' && action === 'me') return model(ctx,type,rows[0])
  return project(ctx, type, rows)
}
