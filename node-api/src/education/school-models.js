import { decoded, file, pick } from '../assets/models.js'
import { filterFields } from '../scenes/models.js'
import { accountsById, byParent, relatedRows } from './relations.js'

const expand = query => String(query.expand || '').split(/\s*,\s*/)
const extras = query => new Set(expand(query).map(path => path.split('.')[0]))
const nested = (query, key) => ({
  expand: expand(query).filter(path => path.startsWith(key + '.')).map(path => path.slice(key.length + 1)).join(','),
})
const lookup = (map, id) => id == null ? null : map.get(Number(id)) ?? null
const principal = row => row.principal_id ?? row.principal

async function linked(ctx, type, ids, query) {
  const sql = type === 'edu-class' ? 'SELECT * FROM edu_class WHERE id IN (?)' : 'SELECT * FROM edu_school WHERE id IN (?)'
  const rows = await relatedRows(ctx.db, sql, ids)
  const values = await schoolPage(ctx, type, rows, query)
  return new Map(rows.map((row, i) => [row.id, values[i]]))
}

// Enrollment records return a compact account. The separate students and
// teachers lists include roles, even when both projections are requested.
async function enrollments(ctx, type, rows, query, accounts) {
  const student = type === 'edu-student'
  const includeClass = student || extras(query).has('class')
  const classQuery = student ? { fields:'id,name,info', expand:'image,school' } : nested(query, 'class')
  const classes = includeClass && await linked(ctx, 'edu-class', rows.map(row => row.class_id), classQuery)
  return rows.map(row => {
    const account = lookup(accounts, row.user_id)
    const item = { id:row.id, user:account && pick(account, ['username','nickname']) }
    if (includeClass) item.class = lookup(classes, row.class_id)
    return filterFields(item, query)
  })
}

async function addMembers(ctx, rows, results, query, keys) {
  for (const [name, key, table] of [['student','eduStudents','edu_student'], ['teacher','eduTeachers','edu_teacher']]) {
    const list = name + 's'
    if (!keys.has(key) && !keys.has(list)) continue
    const members = await relatedRows(ctx.db,
      'SELECT * FROM ' + table + ' WHERE class_id IN (?) ORDER BY class_id,id', rows.map(row => row.id))
    const accounts = await accountsById(ctx.db, members.map(row => row.user_id), keys.has(list))
    if (keys.has(key)) {
      const values = await enrollments(ctx, 'edu-' + name, members, nested(query, key), accounts)
      const groups = byParent(members, 'class_id', values)
      rows.forEach((row, i) => { results[i][key] = groups.get(row.id) ?? [] })
    }
    if (keys.has(list)) {
      const groups = byParent(members, 'class_id', members.map(row => lookup(accounts, row.user_id)))
      rows.forEach((row, i) => { results[i][list] = groups.get(row.id) ?? [] })
    }
  }
}

async function addClasses(ctx, rows, results, query, keys) {
  const names = ['eduClasses','classes'].filter(key => keys.has(key))
  if (!names.length) return
  const classes = await relatedRows(ctx.db,
    'SELECT * FROM edu_class WHERE school_id IN (?) ORDER BY school_id,id', rows.map(row => row.id))
  for (const key of names) {
    const values = await schoolPage(ctx, 'edu-class', classes, nested(query, key))
    const groups = byParent(classes, 'school_id', values)
    rows.forEach((row, i) => { results[i][key] = groups.get(row.id) ?? [] })
  }
}

export async function schoolPage(ctx, type, rows, query = ctx.query) {
  if (!rows.length) return []
  if (type === 'edu-student' || type === 'edu-teacher') {
    const accounts = await accountsById(ctx.db, rows.map(row => row.user_id), false)
    return enrollments(ctx, type, rows, query, accounts)
  }
  const keys = extras(query)
  const results = rows.map(row => {
    const item = type === 'edu-class' ? pick(row, ['id','name','created_at','updated_at','info','school_id']) : { ...row }
    if (Object.hasOwn(item, 'info')) item.info = decoded(item.info)
    return filterFields(item, query)
  })
  if (keys.has('image')) {
    const files = await relatedRows(ctx.db, 'SELECT * FROM file WHERE id IN (?)', rows.map(row => row.image_id))
    const images = new Map(files.map(row => [row.id, file(ctx, row, nested(query, 'image'))]))
    rows.forEach((row, i) => { results[i].image = lookup(images, row.image_id) })
  }
  if (type === 'edu-class') {
    if (keys.has('school')) {
      const schools = await linked(ctx, 'edu-school', rows.map(row => row.school_id), nested(query, 'school'))
      rows.forEach((row, i) => { results[i].school = lookup(schools, row.school_id) })
    }
    await addMembers(ctx, rows, results, query, keys)
  } else {
    await addClasses(ctx, rows, results, query, keys)
    if (keys.has('principal')) {
      const accounts = await accountsById(ctx.db, rows.map(principal), true)
      rows.forEach((row, i) => { results[i].principal = lookup(accounts, principal(row)) })
    }
  }
  return results
}
