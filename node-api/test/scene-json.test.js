import test from 'node:test'
import assert from 'node:assert/strict'
import { error } from '../src/http.js'
import { create, write } from '../src/scenes/writes.js'

const uuid = '281e4f52-58a8-461c-a36a-6344b2dd3cad'
const nested = (depth, value = 1) => Array.from({ length: depth }).reduce(item => [item], value)
function fixture(body, headers = {}) {
  const db = {
    transaction: work => work(db),
    one: async sql => sql.startsWith('SELECT * FROM meta WHERE') ? { id: 1, author_id: 7 } : null,
    query: async () => assert.fail('unexpected mutation or placement query')
  }
  return { db, body, error, req: { headers }, params: { id: '1' }, user: { id: 7 }, can: async () => false }
}

test('validate each editor field before writing or checking placements', async () => {
  const info = { ['a'.repeat(65536)]: true }
  const ctx = fixture({ info, events: ['\ud800'] })
  assert.deepEqual(await create(ctx, 'meta'), {
    info: ['Info必须是有效的 JSON。'], events: ['Events必须是有效的 JSON。']
  })
  for (const data of [nested(101), { '\udc00': 1 }, '{"v":1e400}', JSON.stringify(nested(511))]) {
    await assert.rejects(write(fixture({ data }), 'meta', 'save'), { status: 422 })
  }
  await assert.rejects(write({ ...ctx, user: { id: 3 } }, 'meta', 'save'), { status: 403 })
})

test('decode and fingerprint range failures return an input error before recording a key', async () => {
  const headers = { 'content-type': 'application/json', 'idempotency-key': uuid }
  const ctx = fixture({ uuid, data: nested(514) }, headers)
  await assert.rejects(create(ctx, 'meta'), { status: 400 })
  const edit = fixture({ data: nested(514) }, { ...headers, 'if-match': '"sha256:' + '0'.repeat(64) + '"' })
  await assert.rejects(write(edit, 'meta', 'save'), { status: 400 })
  ctx.rawBody = Buffer.from('{"uuid":"' + uuid + '","info":{"n":1e400}}')
  ctx.body = JSON.parse(ctx.rawBody)
  await assert.rejects(create(ctx, 'meta'), { status: 400 })
})

test('a storage range failure remains a server error', async () => {
  const ctx = fixture({ info: { v: 1 } })
  const storage = new RangeError('database adapter failure')
  ctx.db.query = async () => { throw storage }
  await assert.rejects(write(ctx, 'meta', 'save'), err => err === storage)
})
