import assert from 'node:assert/strict'
import test from 'node:test'
import { error } from '../src/http.js'
import { importScene, remap } from '../src/assets/packages.js'

const nested = n => Array.from({ length: n }).reduce(value => [value], 1)
const exact = 9223372036854775807n
const scene = () => ({ verse: { name: '测试', version: 1, data: null, uuid: 'v' } })

function context(owner = 1) {
  const writes = []
  const db = {
    async one(sql) {
      assert.match(sql, /FROM file WHERE id=\? FOR SHARE/)
      return { user_id: owner }
    },
    async query(sql, args) {
      writes.push([sql, args[0]])
      return { insertId: writes.length }
    },
    transaction: fn => fn(db)
  }
  return { user: { id: 1 }, db, error, writes }
}

test('import checks native and decoded JSON before converting numbers or cloning', async () => {
  for (const value of [Infinity, { n: -Infinity }, '\ud800', { ['\ud800']: 1 }, { ['字'.repeat(21846)]: 1 },
    nested(101), nested(6000), '['.repeat(6000) + exact + ']'.repeat(6000),
    '1e400', '[1e400]', JSON.stringify(nested(101))]) {
    const data = scene()
    data.verse.data = value
    await assert.rejects(importScene(context(), data), { status: 400 })
  }
  for (const field of ['data', 'events']) {
    const data = scene()
    data.metas = [{ title: '实体', uuid: 'm', [field]: '[1e400]' }]
    await assert.rejects(importScene(context(), data), { status: 400 })
  }
})

test('remapping keeps signed 64-bit values, plain text, legacy scalars and unchanged inputs', () => {
  const original = { resource: exact, value: exact, author: -9223372036854775808n }
  const map = new Map([[String(exact), 12]])
  assert.deepEqual(remap(original, map), { ...original, resource: 12 })
  assert.equal(original.resource, exact)
  assert.deepEqual(remap('{"resource":9223372036854775807,"n":9223372036854775807}', map), { resource: 12, n: exact })
  for (const text of ['{old data}', '1e4', 'true', null]) assert.equal(remap(text, map), text)
  assert.deepEqual(remap(nested(100), map), nested(100))
})

test('resource info respects ownership and distinguishes measured strings from native JSON', async () => {
  const data = scene()
  const resource = { originalUuid: 'image', name: '课件', type: 'file', fileId: 7, info: { value: Infinity } }
  data.resourceFileMappings = [resource]
  await assert.rejects(importScene(context(2), data), { status: 403 })
  await assert.rejects(importScene(context(), data), { status: 400 })
  resource.info = nested(101)
  await assert.rejects(importScene(context(), data), { status: 400 })
  resource.info = { value: exact }
  const plain = context()
  await importScene(plain, data)
  assert.equal(plain.writes[0][1].info, '{"value":9223372036854775807}')
  resource.type = 'picture'
  resource.info = { size: { x: 3, y: 4 }, nested: nested(101), extra: exact }
  const measured = context()
  await importScene(measured, data)
  assert.match(JSON.parse(measured.writes[0][1].info), /"extra":9223372036854775807/)
  resource.info.extra = Infinity
  await assert.rejects(importScene(context(), data), { status: 400 })
  resource.info.extra = nested(12000)
  await assert.rejects(importScene(context(), data), { status: 400 })
})
