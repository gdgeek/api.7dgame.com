import test from 'node:test'
import assert from 'node:assert/strict'
import { crudRoutes } from '../src/assets/crud.js'
import { error } from '../src/http.js'

function fixture(body, columns = {}) {
  const row = { id: 8, author_id: 5, title: 'Old', uuid: 'valid' }
  const consulted = []
  const db = {
    transaction: work => work(db),
    one: async (sql, args) => {
      if (sql.startsWith('SELECT * FROM meta')) return row
      assert.match(sql, /information_schema.COLUMNS/)
      consulted.push(args)
      return { charset: columns[args[1]] ?? 'utf8mb3', capacity: 255 }
    },
    query: async () => assert.fail('invalid fields must not be written or used for file lookup')
  }
  const ctx = { db, body, error, header() {}, user: { id: 5 }, params: { id: 8 }, env: { DEPLOYMENT_MODE: 'local',
    LEGACY_RATE_LIMIT_STORAGE: 'yii-request' }, status: status => { ctx.code = status } }
  return { ctx, consulted }
}

test('prefab text follows each column and checks ownership before storage metadata', async () => {
  const { ctx, consulted } = fixture({ title: '🌇'.repeat(255), uuid: '𠮷' }, { title: 'utf8mb4' })
  const update = crudRoutes['v1/prefab/update']
  await assert.rejects(update({ ...ctx, user: { id: 4 } }), { status: 403 })
  assert.deepEqual(consulted, [])
  assert.deepEqual(await update(ctx), { uuid: ['Uuid包含当前数据库不支持的字符。'] })
  assert.deepEqual(consulted, [['meta', 'title'], ['meta', 'uuid']])
})

test('ordinary, malformed and overlong fields do not need schema lookups', async () => {
  const { ctx, consulted } = fixture({ title: '\ud800', uuid: '🌇'.repeat(256) })
  assert.deepEqual(await crudRoutes['v1/prefab/update'](ctx), {
    title: ['Title必须是一条字符串。'], uuid: ['Uuid只能包含至多255个字符。']
  })
  assert.deepEqual(consulted, [])
})

test('a key that cannot be represented never reaches the file deduplication query', async () => {
  for (const key of ['坏\udc00', '📄', '📄'.repeat(256)]) {
    const { ctx } = fixture({ key, url: '/a', filename: 'a' })
    const result = await crudRoutes['v1/file/create'](ctx)
    assert.equal(ctx.code, 422)
    assert.deepEqual(result.map(x => x.field), ['key'])
  }
})

test('preserve trimmed duplicate lookups even when other create fields are absent', async () => {
  for (const key of ['existing', ' existing ', ' '.repeat(256) + 'existing']) {
    const { ctx, consulted } = fixture({ key })
    ctx.db.query = async (sql, params) => {
      assert.match(sql, /^SELECT \* FROM file WHERE user_id=/)
      assert.deepEqual(params, [5, 'existing'])
      return [{ id: 41, user_id: 5, key: 'existing', filename: 'original' }]
    }
    assert.deepEqual(await crudRoutes['v1/file/create'](ctx), { id: 41, key: 'existing', filename: 'original' })
    assert.deepEqual(consulted, [])
  }
})
