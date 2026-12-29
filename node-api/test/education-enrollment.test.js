import test from 'node:test'
import assert from 'node:assert/strict'
import { routes } from '../src/education.js'
import { error } from '../src/http.js'
import { validateBindings } from '../src/database.js'

function fixture(path, { missing, duplicate, removed = 1 } = {}) {
  const calls = []
  let isolation
  const db = {
    transaction(work, options) { isolation = options?.isolation; return work(db) },
    async one(sql, args) {
      validateBindings(sql, args)
      calls.push({ sql, args })
      if (sql.startsWith('SELECT id FROM edu_teacher WHERE class_id=? AND user_id=?') && !sql.includes('<>')) {
        return path.endsWith('/remove-teacher') ? { id:71 } : null
      }
      if (sql.includes('id<>?')) return duplicate ? { id:72 } : null
      if (sql.includes('FROM edu_student WHERE user_id=?')) return null
      if (sql.includes('FROM `edu_teacher`') || sql.includes('FROM `edu_student`')) {
        return { id:71, class_id:2, user_id:7 }
      }
      if (missing && sql.includes(missing)) return null
      return { id:args[0] }
    },
    async query(sql, args) {
      validateBindings(sql, args)
      calls.push({ sql, args })
      if (sql.startsWith('DELETE')) return { affectedRows:removed }
      assert.fail('Unexpected write ' + sql)
    },
  }
  const ctx = {
    route:'v1/' + path, db, user:{ id:7 }, params:{ id:2 }, query:{}, body:{ user_id:7, class_id:2 },
    error, status(code) { ctx.code = code },
  }
  return { ctx, calls, run:() => routes[ctx.route](ctx), isolation:() => isolation }
}

test('enrollment writers lock the class then account and check membership without an index gap lock', async () => {
  for (const path of ['edu-student/create','edu-student/join','edu-teacher/create','edu-class/teacher']) {
    const { run, isolation, calls, ctx } = fixture(path, { duplicate:true })
    const result = await run()
    assert.equal(ctx.code, 422)
    assert.equal(result[0].field, 'user_id')
    assert.equal(isolation(), 'READ COMMITTED')
    const student = path.startsWith('edu-student')
    const locks = calls.filter(c => /FOR UPDATE|LOCK IN SHARE MODE/.test(c.sql))
    assert.match(locks.at(-2).sql, student ? /edu_class.*LOCK IN SHARE MODE/ : /edu_class.*FOR UPDATE/)
    assert.match(locks.at(-1).sql, student ? /user.*FOR UPDATE/ : /user.*LOCK IN SHARE MODE/)
    const check = calls.find(c => c.sql.includes('id<>?'))
    assert.doesNotMatch(check.sql, /FOR UPDATE|LOCK IN SHARE MODE/)
  }
})

test('removing a teacher cannot delete a link moved to another class or user', async () => {
  for (const removed of [0,1]) {
    const { run, ctx, calls } = fixture('edu-class/remove-teacher', { removed })
    if (removed) {
      await run()
      assert.equal(ctx.code, 204)
    } else await assert.rejects(run, { status:404, message:'This teacher is not in this class' })
    const del = calls.at(-1)
    assert.match(del.sql, /DELETE FROM edu_teacher WHERE id=\? AND class_id=\? AND user_id=\?/)
    assert.deepEqual(del.args, [71,2,7])
    assert.ok(calls.every(call => !call.sql.includes('FOR UPDATE')))
  }
})

test('missing enrollment parents still produce field errors before inserting', async () => {
  for (const target of ['edu_class','user']) for (const path of ['edu-teacher/create','edu-student/create']) {
    const { run, ctx } = fixture(path, { missing:target })
    const result = await run()
    assert.equal(ctx.code, 422)
    assert.equal(result[0].field, target === 'user' ? 'user_id' : 'class_id')
  }
})
