import test from 'node:test'
import assert from 'node:assert/strict'
import { error } from '../src/http.js'
import { write } from '../src/scenes/writes.js'

function fixture(body, charset = 'utf8mb3', bytes = 65535) {
  const columns = []
  const writes = []
  const db = {
    transaction: work => work(db),
    one: async (sql, params) => {
      if (sql.includes('information_schema.COLUMNS')) {
        columns.push(params)
        return { charset, bytes, capacity: bytes }
      }
      if (/SELECT \* FROM (meta|verse) WHERE id=/.test(sql)) return { id: 3, author_id: 7, name: 'scene' }
      return null
    },
    query: async (sql, params) => { writes.push({ sql, params }) }
  }
  const ctx = { db, body, error, req: { headers: {} }, params: { id: '3' }, user: { id: 7 }, can: async () => false }
  return { ctx, columns, writes }
}

test('scene text uses the destination column after editor permission and version checks', async () => {
  const { ctx, columns, writes } = fixture({ title: '作业📚' })
  await assert.rejects(write({ ...ctx, user: { id: 6 } }, 'meta', 'save'), { status: 403 })
  const headers = { 'if-match': '"sha256:' + 'f'.repeat(64) + '"', 'idempotency-key': '281e4f52-58a8-461c-a36a-6344b2dd3cad' }
  await assert.rejects(write({ ...ctx, req: { headers } }, 'meta', 'save'), { status: 409 })
  assert.deepEqual(columns, [])
  await assert.rejects(write(ctx, 'meta', 'save'), { status: 400 })
  assert.deepEqual(columns, [['meta', 'title']])
  assert.deepEqual(writes, [])
})

test('invalid script text and overflowing TEXT values never issue a write', async () => {
  for (const body of [{ blockly: '字'.repeat(21845) + 'x' }, { js: '\udc00' }, { lua: '😂' }]) {
    const { ctx, writes } = fixture(body)
    await assert.rejects(write(ctx, 'verse', 'save_code'), { status: 400, message: 'Invalid script; nothing was saved' })
    assert.deepEqual(writes, [])
  }
})

test('preserve accepted long scripts, exact byte limits, and empty language overrides', async () => {
  for (const [blockly, bytes] of [['字'.repeat(21845), 65535], ['🌇'.repeat(16383) + 'abc', 65535], ['x'.repeat(65536), 16777215]]) {
    const { ctx, writes } = fixture({ blockly, js: '', lua: null }, 'utf8mb4', bytes)
    await write(ctx, 'verse', 'save_code')
    assert.equal(writes.length, 1)
    assert.deepEqual(writes[0].params, [3, blockly, '', null])
  }
})
