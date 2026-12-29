import test from 'node:test'
import assert from 'node:assert/strict'
import { error } from '../src/http.js'
import { fileLinkWrite, referenceWrite, validFileLink } from '../src/assets/file-link-write.js'

function fixture({ locked = [3, 7], file = { id:9, user_id:7 } } = {}) {
  const calls = []
  const db = {
    async query(sql, [ids]) {
      assert.equal(sql, 'SELECT id,user_id FROM file WHERE id IN (?)')
      calls.push(['candidates', ids])
      return [{ id:9, user_id:7 }, { id:11, user_id:3 }, { id:12, user_id:7 }]
    },
    async transaction(work, options) {
      calls.push(['begin', options])
      return work({
        transaction:fn => fn({}),
        async query(sql, [owners]) {
          assert.equal(sql, 'SELECT id FROM user WHERE id IN (?) ORDER BY id FOR SHARE')
          calls.push(['lock', owners])
          return locked.map(id => ({ id }))
        },
        async one(sql, [id]) {
          assert.equal(sql, 'SELECT id,user_id FROM file WHERE id=? FOR SHARE')
          calls.push(['file', id])
          return file
        },
      })
    },
  }
  return { ctx:{ db, error }, calls }
}

test('lock each owner once before the target, then check the current file in the same transaction', async () => {
  const { ctx, calls } = fixture()
  const options = { isolation:'REPEATABLE READ' }
  const ok = await fileLinkWrite(ctx, [' +09 ', 9, 11, '12', null, {}, '', 1.1, '2147483648'], async tx => {
    calls.push(['target'])
    await fileLinkWrite(tx, [9], nested => assert.equal(nested.fileOwners, tx.fileOwners))
    return validFileLink(tx, 9)
  }, options)
  assert.equal(ok, true)
  assert.deepEqual(calls, [
    ['candidates', [9, 11, 12]], ['begin', options], ['lock', [3, 7]], ['target'], ['file', 9]
  ])
})

test('lock direct account references and cover owners together, without assuming every account exists', async () => {
  const { ctx, calls } = fixture()
  await referenceWrite(ctx, { files:[9,11,12], users:[' +03 ', 2, 7, 2] }, tx => {
    assert.deepEqual([...tx.referencedUsers], [3, 7])
    assert.equal(tx.referencedUsers.has(2), false)
  })
  assert.deepEqual(calls.at(-1), ['lock', [2, 3, 7]])
  calls.length = 0
  await referenceWrite(ctx, { users:[7, 3] }, tx => assert.equal(tx.referencedUsers.has(7), true))
  assert.deepEqual(calls, [['begin', undefined], ['lock', [3, 7]]])
})

test('a disappeared owner, removed file or owner change conflicts, even if the new owner was also locked', async () => {
  for (const state of [{ locked:[3] }, { file:null }, { file:{ id:9, user_id:3 } }]) {
    const { ctx } = fixture(state)
    await assert.rejects(fileLinkWrite(ctx, [9, 11, 12], tx => validFileLink(tx, 9)), { status:409 })
  }
})

test('absent and malformed input adds no owner lookup, and missing links keep normal validation', async () => {
  const { ctx, calls } = fixture()
  await fileLinkWrite(ctx, [null, undefined, [], {}, '', '1.0'], () => {})
  assert.deepEqual(calls, [['begin', undefined]])
  ctx.db.query = async () => []
  assert.equal(await fileLinkWrite(ctx, [9], tx => validFileLink(tx, 9)), false)
})
