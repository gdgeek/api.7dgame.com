import assert from 'node:assert/strict'
import test from 'node:test'
import { crudRoutes } from '../src/assets/crud.js'
import { validateAssetJson } from '../src/assets/validation.js'
import { error } from '../src/http.js'

async function update(domain, body, extra = {}) {
  const row = { id: 1, author_id: 5, user_id: 5, name: 'name', title: 'title', file_id: 2, mesh_id: 2, type: 'file', ...extra }
  const db = {
    transaction: work => work(db),
    one: async sql => sql.startsWith('SELECT * FROM ') ? row : null,
    query: async sql => {
      assert.match(sql, /^SELECT id,user_id,file.key FROM file/)
      return [{ id: 2, user_id: 5 }]
    }
  }
  let status = 200
  const result = await crudRoutes['v1/' + domain + '/update']({
    db, params: { id: 1 }, user: { id: 5 }, error, status: s => { status = s }, body
  })
  return { status, result }
}

test('space defaults, explicit null, and JSON strings encoded by Yii remain valid', () => {
  const wrapped = { ['k'.repeat(65536)]: [1, 2] }
  for (const data of [undefined, null, wrapped]) {
    validateAssetJson({ table: 'space', json: ['data'] }, {}, { data }, assert.fail)
  }
  validateAssetJson({ table: 'resource', json: ['info'] }, { type: 'picture' }, { info: wrapped }, assert.fail)
  const text = '['.repeat(510) + '1' + ']'.repeat(510)
  validateAssetJson({ table: 'meta', json: ['data'] }, {}, { data: text }, assert.fail)
})

test('native JSON errors keep the model response shape and prevent all writes', async () => {
  const deep = Array.from({ length: 101 }).reduce(value => [value], 0)
  for (const value of [deep, { ['🧡'.repeat(16384)]: 1 }, { nested: ['\udc00'] }, { '\ud800': true }, { n: Infinity }]) {
    const message = '必须是有效的 JSON。'
    assert.deepEqual(await update('prefab', { info: value, data: value, events: value }), {
      status: 200, result: { info: ['Info' + message], data: ['Data' + message], events: ['Events' + message] }
    })
    assert.deepEqual(await update('phototype', { data: value, schema: value }), {
      status: 422, result: [{ field: 'data', message: 'Data' + message }, { field: 'schema', message: 'Schema' + message }]
    })
    assert.deepEqual(await update('resource', { info: value }), {
      status: 422, result: [{ field: 'info', message: 'Info' + message }]
    })
  }
})

test('check numbers before encoding measured resources and spaces as JSON strings', async () => {
  const info = { size: { x: 2, y: 2 }, extra: [null, -Infinity] }
  assert.equal((await update('resource', { info }, { type: 'picture' })).status, 422)
  assert.equal((await update('space', { data: info })).status, 422)
  assert.equal((await update('space', { data: '{"nested":[1e400]}' })).status, 422)
  await assert.rejects(update('prefab', { data: info }, { author_id: 7 }), { status: 403 })
})

test('scalar JSON and encoded revision values fail before storage, even for a partial response', async () => {
  const bad = '{"size":{"x":1,"y":1},"value":"\ud800"}'
  assert.equal((await update('space', { data: '\ud800' })).status, 422)
  assert.equal((await update('resource', { info: bad }, { type: 'picture' })).status, 422)
  const invalidMeasurement = await update('resource', { info: Infinity }, { type: 'picture' })
  assert.equal(invalidMeasurement.result[0].message, 'Initialize this resource and provide its info.')
  for (const value of ['{"n":1e400}', '['.repeat(511) + '1' + ']'.repeat(511)]) {
    const { result } = await update('prefab', { info: value, events: value })
    assert.deepEqual(Object.keys(result), ['info', 'events'])
  }
})
