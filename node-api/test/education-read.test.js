import test from 'node:test'
import assert from 'node:assert/strict'
import { routes } from '../src/education.js'
import { schoolPage } from '../src/education/school-models.js'
import { validateBindings } from '../src/database.js'

const classes = [
  { id:7, name:'A', school_id:4, image_id:1, info:'{"grade":2}' },
  { id:8, name:'B', school_id:null, image_id:null, info:null },
]

function fixture(query, size = 501) {
  const statements = []
  const students = Array.from({ length:size }, (_, i) => ({ id:i + 1, class_id:7, user_id:size - i }))
  const db = {
    async one(sql, args) { return (await this.query(sql, args))[0] ?? null },
    async query(sql, args = []) {
      validateBindings(sql, args)
      statements.push({ sql, args })
      if (sql.includes('COUNT(*)')) return [{ n:2 }]
      if (sql.includes('FROM `edu_class`') && sql.includes('LIMIT')) return classes
      if (sql.includes('FROM edu_student')) return students
      if (sql.includes('FROM edu_teacher')) return [
        { id:1, class_id:7, user_id:1 }, { id:2, class_id:7, user_id:1 }, { id:3, class_id:7, user_id:2 },
      ]
      if (sql.includes('FROM edu_class')) return classes.slice(0, 1)
      if (sql.includes('FROM edu_school')) return [{ id:4, name:'S', principal:1 }]
      if (sql.includes('FROM file')) return [{ id:1, url:'https://[ip]/school' }]
      if (sql.includes('FROM user WHERE')) {
        assert.ok(Array.isArray(args[0]) && args[0].length <= 200)
        return args[0].filter(id => id !== 2).map(id => ({ id, username:'u' + id, nickname:'U' + id }))
      }
      if (sql.includes('FROM auth_assignment')) {
        assert.ok(args[0].length <= 200)
        return args[0].filter(id => id % 2).map(id => ({ user_id:id, item_name:'Admin', name:'admin' }))
      }
      assert.fail('Unexpected statement ' + sql)
    },
  }
  const ctx = { db, query, user:{ id:1 }, req:{ headers:{ host:'127.0.0.1' } }, params:{},
    paginate:() => ({ limit:50, offset:0 }) }
  return { ctx, statements, load:() => routes['v1/edu-class/index'](ctx) }
}

test('class rosters batch large lists and keep separate account and enrollment projections', async () => {
  const { statements, load } = fixture({ fields:'id', expand:'students,eduStudents' })
  const [first, second] = await load()
  assert.equal(first.students.length, 501)
  assert.deepEqual(first.students[0], { username:'u501', nickname:'U501', roles:['Admin'] })
  assert.deepEqual(first.students[1].roles, [])
  assert.equal(first.students[499], null)
  assert.deepEqual(first.eduStudents[0], {
    id:1, user:{ username:'u501', nickname:'U501' },
    class:{ id:7, name:'A', info:{ grade:2 }, image:{ id:1, url:'https://127.0.0.1/school' },
      school:{ id:4, name:'S', principal:1 } },
  })
  assert.equal(first.eduStudents[499].user, null)
  assert.deepEqual(second, { id:8, students:[], eduStudents:[] })
  assert.equal(statements.filter(x => x.sql.includes('FROM edu_student')).length, 1)
  assert.equal(statements.filter(x => x.sql.includes('FROM user WHERE')).length, 3)
  assert.equal(statements.filter(x => x.sql.includes('FROM auth_assignment')).length, 3)
  assert.equal(statements.filter(x => x.sql.includes('FROM edu_school')).length, 1)
  assert.equal(statements.filter(x => x.sql.includes('FROM file')).length, 1)
})

test('duplicate teacher links keep their order and an unexpanded class needs no lookups', async () => {
  const user = { username:'u1', nickname:'U1' }
  const { load } = fixture({ fields:'id', expand:'teachers,eduTeachers' })
  const [first, second] = await load()
  const teacher = { ...user, roles:['Admin'] }
  assert.deepEqual(first.teachers, [teacher,teacher,null])
  assert.deepEqual(first.eduTeachers, [{ id:1,user },{ id:2,user },{ id:3,user:null }])
  assert.deepEqual(second, { id:8, teachers:[], eduTeachers:[] })
  const plain = fixture({ fields:'id' })
  assert.deepEqual(await plain.load(), [{ id:7 },{ id:8 }])
  assert.equal(plain.statements.length, 2)
})

test('school writes preserve numeric strings and project the principal with the stored user ID', async () => {
  const { ctx } = fixture({ expand:'principal' })
  const principal = { username:'u1', nickname:'U1', roles:['Admin'] }
  const rows = [{ id:4, principal_id:'001' }, { id:5, principal:1 }, { id:6, principal_id:null }]
  assert.deepEqual(await schoolPage(ctx, 'edu-school', rows), [
    { id:4, principal_id:'001', principal },
    { id:5, principal },
    { id:6, principal_id:null, principal:null },
  ])
  assert.equal(rows[1].principal, 1)
})
