import { test } from 'node:test'
import assert from 'node:assert/strict'
import { routes } from '../src/education.js'
import { error } from '../src/http.js'

function school(t, existing) {
  let fields
  const db = {
    transaction: work => work(db),
    one: async sql => {
      if (sql.startsWith('SHOW COLUMNS')) return null
      return { id:7, ...existing, ...fields }
    },
    query: t.mock.fn(async (sql, [value]) => {
      if (sql === 'SELECT id FROM user WHERE id IN (?) ORDER BY id FOR SHARE') {
        return value.includes(11) ? [{ id:11 }] : []
      }
      assert.match(sql, /^(INSERT INTO|UPDATE) `edu_school` SET /)
      fields = value
      return { insertId:7 }
    }),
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

test('principal assignment requires a current user and only null clears the link', async t => {
  const { ctx, save } = school(t, { name:'学校', principal:11 })
  for (const principal_id of ['', ' ', [], 'missing', 99]) {
    const result = await save({ principal_id, name:'changed' })
    assert.equal(ctx.code, 422)
    assert.equal(result[0].field, 'principal_id')
  }
  assert.deepEqual(ctx.db.query.mock.calls.map(call => call.arguments), [
    ['SELECT id FROM user WHERE id IN (?) ORDER BY id FOR SHARE', [[99]]]
  ])
  assert.equal((await save({ name:'new' })).principal, 11)
  assert.equal((await save({ principal_id:null })).principal, null)
})
