import { test } from 'node:test'
import assert from 'node:assert/strict'
import { routes } from '../src/education.js'
import { educationFields } from '../src/education/fields.js'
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

test('optional covers accept null but reject blanks and arrays before writing', async t => {
  const { ctx, save } = school(t, { name:'学校', image_id:1 })
  for (const image_id of ['', ' ', '\t', []]) {
    assert.deepEqual(await save({ image_id }), [{ field:'image_id', message:'Image ID必须是整数。' }])
    assert.equal(ctx.code, 422)
  }
  assert.equal(ctx.db.query.mock.callCount(), 0)
  await save({ image_id:null })
  assert.equal(ctx.db.query.mock.calls[0].arguments[1][0].image_id, null)
})

test('invalid optional text does not create a group or a class link', async t => {
  const { ctx } = school(t)
  ctx.user = { id:1 }
  for (const route of ['v1/group/create', 'v1/edu-class/create-group']) {
    for (const body of [{ name:[] }, { description:[] }, { name:' '.repeat(256) }, { description:'\ud800' }]) {
      const result = await routes[route]({ ...ctx, route, body })
      assert.equal(ctx.code, 422)
      assert.equal(result[0].field, Object.keys(body)[0])
    }
  }
  assert.equal(ctx.db.query.mock.callCount(), 0)
})

test('JSON storage checks both keys and values without applying the text charset', async t => {
  const { ctx, save } = school(t, { name:'学校' })
  const nested = n => Array.from({ length:n }).reduce(value => [value], '𠮷')
  for (const info of [{ nested:['\ud800'] }, { ['\udfff']:1 }, nested(101)]) {
    const result = await save({ info })
    assert.equal(ctx.code, 422)
    assert.equal(result[0].field, 'info')
  }
  assert.equal(ctx.db.query.mock.callCount(), 0)
  const info = nested(100)
  await save({ info })
  assert.equal(ctx.db.query.mock.calls[0].arguments[1][0].info, JSON.stringify(info))
})

test('text follows the current column charset and description width without narrowing upgraded schemas', async t => {
  const config = { fields:['name','description'] }
  const db = { one:t.mock.fn(async (_, [, field]) => field === 'name'
    ? { charset:'utf8mb3', capacity:255 } : { charset:'utf8mb4', capacity:512 }) }
  const validate = async body => (await educationFields(db, 'group', config, null, body)).errors
  assert.deepEqual(await validate({ name:'班级', description:'文'.repeat(255) }), [])
  assert.equal(db.one.mock.callCount(), 0)
  assert.deepEqual(await validate({ name:'𠮷', description:'𠮷'.repeat(512) }), [
    { field:'name', message:'名字包含当前数据库不支持的字符。' }
  ])
  assert.deepEqual(db.one.mock.calls.map(call => call.arguments[1]), [['group','name'], ['group','description']])
  assert.deepEqual(await validate({ description:'字'.repeat(513) }), [
    { field:'description', message:'描述只能包含至多512个字符。' }
  ])
  db.one.mock.mockImplementation(async () => ({ charset:'utf8mb4', capacity:255 }))
  assert.deepEqual(await validate({ name:'𠮷'.repeat(255) }), [])
  assert.equal((await validate({ name:'𠮷'.repeat(256) }))[0].field, 'name')
})
