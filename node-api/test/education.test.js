import { test } from 'node:test'
import assert from 'node:assert/strict'
import { routes } from '../src/education.js'
import { error } from '../src/http.js'

function school(t, existing) {
  const db = {
    transaction: work => work(db),
    one: async sql => {
      if (sql.startsWith('SHOW COLUMNS')) return null
      if (sql.includes('FROM `user`')) return { id:11 }
      return { id:7, ...existing, ...db.query.mock.calls.at(-1)?.arguments[1][0] }
    },
    query: t.mock.fn(async () => ({ insertId:7 })),
  }
  const route = 'v1/edu-school/' + (existing ? 'update' : 'create')
  const ctx = {
    route, db, error, params:{ id:7 }, query:{}, header() {},
    status(code) { ctx.code = code },
  }
  return { ctx, save: body => routes[route]({ ...ctx, body }) }
}

test('schools reject missing or blank names without saving a partial record', async t => {
  for (const row of [null, { name:'学校' }]) {
    const { ctx, save } = school(t, row)
    for (const body of [...(row ? [] : [{}]), { name:null }, { name:'' }, { name:'   ' }]) {
      assert.deepEqual(await save(body), [{ field:'name', message:'名字不能为空。' }])
      assert.equal(ctx.code, 422)
    }
    assert.equal(ctx.db.query.mock.callCount(), 0)
  }
})

test('schools accept named creates and partial updates on the legacy principal schema', async t => {
  const create = school(t)
  const result = await create.save({ name:'学校', principal_id:11 })
  assert.equal(create.ctx.code, 201)
  assert.equal(result.name, '学校')
  assert.equal(result.principal, 11)
  const update = school(t, { name:'学校' })
  assert.equal((await update.save({ info:{ grade:3 } })).name, '学校')
})
