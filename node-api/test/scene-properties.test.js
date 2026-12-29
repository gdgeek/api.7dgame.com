import test from 'node:test'
import assert from 'node:assert/strict'
import { changeProperty } from '../src/scenes/bindings.js'

function fixture(charset, root = true) {
  const calls = []
  const row = { id: 7, key: 'known', info: '"kept"' }
  const db = {
    async one(sql, args) {
      if (sql.includes('information_schema.COLUMNS')) {
        calls.push('column')
        assert.deepEqual(args, ['property', 'key'])
        return { capacity: 255, charset }
      }
      if (sql.includes('FROM verse WHERE')) return { id: 11, author_id: 1 }
      if (sql.includes('FROM property WHERE')) return row
      if (sql.includes('FROM verse_property')) return undefined
      assert.fail(sql)
    },
    async query(sql, args) {
      if (sql.startsWith('INSERT INTO property ')) {
        calls.push('upsert')
        if (args[0] !== row.key) Object.assign(row, { key: args[0], info: args[1] })
      } else if (sql.startsWith('INSERT INTO verse_property ')) calls.push('link')
      else assert.fail(sql)
    },
    transaction: fn => fn(db)
  }
  const add = body => changeProperty({
    db, body, user: { id: 1 }, params: { id: 11 }, can: async role => root || role === 'admin',
    error(code, message) { throw Object.assign(new Error(message), { code }) }
  }, 'add-property')
  return { calls, add }
}

test('unsupported dictionary keys fail before attempting to write a property or association', async () => {
  const { add, calls } = fixture('utf8mb3')
  await assert.rejects(add({ key: '𠮷野家' }), { code: 400 })
  assert.deepEqual(calls, ['column'])
})

test('upgraded dictionaries store supplementary characters while JSON info remains independent', async () => {
  for (const [charset, key] of [['utf8mb3', '主题'], ['utf8mb4', '📍'.repeat(255)]]) {
    const { add, calls } = fixture(charset)
    const result = await add({ key: '  ' + key + ' ', info: '🙂' })
    assert.deepEqual(result.property, { id: 7, key, info: '🙂' })
    assert.deepEqual(calls, charset === 'utf8mb3' ? ['upsert', 'link'] : ['column', 'upsert', 'link'])
  }
})

test('only root may submit keys and reuse keeps the original info', async () => {
  const admin = fixture('utf8mb3', false)
  await assert.rejects(admin.add({ key: '🌍' }), { code: 403 })
  assert.deepEqual(admin.calls, [])
  const byId = await admin.add({ propertyId: 7 })
  assert.deepEqual(admin.calls, ['link'])
  const { add, calls } = fixture('utf8mb3')
  const byKey = await add({ key: 'known', info: 'new' })
  assert.deepEqual(byId, byKey)
  assert.equal(byKey.property.info, 'kept')
  assert.deepEqual(calls, ['upsert', 'link'])
})
