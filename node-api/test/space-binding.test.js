import test from 'node:test'
import assert from 'node:assert/strict'
import { spaceBinding } from '../src/scenes/bindings.js'

async function bind(action, created_at, { seconds = 1, duplicate = false, owned = true } = {}) {
  const writes = []
  let checks = 0
  let status = 200
  const tx = {
    async one(sql, args) {
      if (sql.startsWith('SELECT * FROM verse_space')) return { id: 8, verse_id: 2, space_id: 4 }
      if (sql.includes('FROM verse_space')) return duplicate ? { id: 7 } : undefined
      if (sql.includes('FROM space WHERE')) return owned ? { id: 3 } : undefined
      if (sql.includes('FROM verse WHERE')) return { id: 2, author_id: 1 }
      assert.match(sql, /UNIX_TIMESTAMP/)
      assert.deepEqual(args, [created_at])
      checks++
      return { normalized: '2024-03-01 00:00:00', seconds }
    },
    async query(sql, args) {
      if (sql === 'SHOW WARNINGS') return created_at.endsWith('extra') ? [{ Code: 1292 }] : []
      assert.match(sql, /^(INSERT INTO|UPDATE) verse_space/)
      writes.push(args[0])
      return { insertId: 8 }
    }
  }
  const ctx = {
    db: { transaction: run => run(tx) }, user: { id: 1 }, params: { id: 8 }, query: {},
    req: { headers: { host: 'localhost' } }, header() {}, status(code) { status = code },
    error(code, message) { throw Object.assign(new Error(message), { code }) },
    body: { verse_id: 2, space_id: 3, created_at }
  }
  const result = await spaceBinding(ctx, action)
  return { status, result, writes, checks }
}

test('space bindings reject invalid timestamps before inserting or moving a link', async () => {
  for (const action of ['create', 'update']) {
    for (const [time, seconds] of [['2024-03-01extra', 1], ['2038-01-19 03:14:08', 2147483648], [' ', 1]]) {
      const { status, result, writes } = await bind(action, time, { seconds })
      assert.equal(status, 422)
      assert.deepEqual(result, [{ field: 'created_at', message: 'Created At是无效的。' }])
      assert.deepEqual(writes, [])
    }
  }
})

test('space bindings preserve accepted input and leave missing timestamps to the database', async () => {
  for (const time of ['2024-03-01', undefined, null]) {
    const { status, writes, checks, result } = await bind('create', time)
    assert.equal(status, 201)
    assert.equal(checks, time ? 1 : 0)
    assert.equal(writes.length, 1)
    assert.equal(Object.hasOwn(writes[0], 'created_at'), !!time)
    assert.equal(result.created_at, time ?? undefined)
  }
})

test('space ownership and an existing binding take precedence over timestamp validation', async () => {
  await assert.rejects(bind('create', 'invalid', { owned: false }), { code: 403 })
  const { checks, writes, result } = await bind('create', 'invalid', { duplicate: true })
  assert.equal(result[0].field, 'verse_id')
  assert.equal(checks, 0)
  assert.deepEqual(writes, [])
})
