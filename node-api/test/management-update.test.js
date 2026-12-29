import test from 'node:test'
import assert from 'node:assert/strict'
import { update } from '../src/management/commands.js'

function fixture({ missingGroup = false, current = { id:7, nickname:'current', status:10 } } = {}) {
  const writes = []
  const row = { id:7, nickname:'initial', status:10 }
  const db = {
    async one(sql, args) {
      if (sql.includes('COUNT(*)')) return { n:args[0].length }
      return row
    },
    async query() { return [] },
    async transaction(work) {
      return work({
        async one(sql, args) {
          if (sql.includes('COUNT(*)')) {
            assert.match(sql, /LOCK IN SHARE MODE$/)
            return { n:missingGroup ? 0 : args[0].length }
          }
          assert.match(sql, /FROM user WHERE id=\? FOR UPDATE$/)
          return current
        },
        async query(sql, args) {
          if (/^(INSERT|UPDATE|DELETE)/.test(sql)) writes.push([sql, args])
          return []
        },
      })
    },
  }
  let status = 200
  const run = async body => {
    const data = await update({ db, body:{ id:7, ...body }, status:value => { status = value } })
    return { status, data }
  }
  return { run, writes }
}

test('an account removed before the membership write returns the existing missing-user response', async () => {
  const { run, writes } = fixture({ current:null })
  assert.deepEqual(await run({ organization_ids:[] }), { status:404, data:{ code:4004, message:'用户不存在' } })
  assert.deepEqual(writes, [])
})

test('membership changes return the locked profile and use bounded parameterized inserts', async () => {
  const ids = Array.from({ length:501 }, (_, i) => i + 1)
  const { run, writes } = fixture()
  const result = await run({ organization_ids:[...ids].reverse().concat('1', 42) })
  assert.equal(result.status, 200)
  assert.equal(result.data.data.nickname, 'current')
  const [deletion, ...inserts] = writes
  assert.deepEqual(deletion, ['DELETE FROM user_organization WHERE user_id=?', [7]])
  assert.deepEqual(inserts.map(([, values]) => values.length), [400, 400, 202])
  assert.deepEqual(inserts.flatMap(([, values]) => values), ids.flatMap(id => [7, id]))
  for (const [sql, args] of inserts) assert.equal(sql.match(/\?/g).length, args.length)
})

test('an organization removed before the write rejects the entire profile change', async () => {
  const { run, writes } = fixture({ missingGroup:true })
  const result = await run({ nickname:'uncommitted', organization_ids:[1] })
  assert.deepEqual(result, { status:422, data:{ code:4220, message:'存在无效的 organization_ids' } })
  assert.deepEqual(writes, [])
})

test('a changed or removed address loses its verification in the same update', async () => {
  const email = 'current@example.invalid'
  for (const [given, expected] of [[' new@example.invalid ', 'new@example.invalid'], [email.toUpperCase(), email.toUpperCase()], [' ', null], [null, null]]) {
    const { run, writes } = fixture({ current:{ id:7, email, status:10 } })
    const { status, data } = await run({ email:given })
    assert.equal(status, 200)
    assert.equal(data.data.email, expected)
    assert.equal('email_verified_at' in data.data, false)
    const updates = writes.filter(([sql]) => sql.startsWith('UPDATE user SET'))
    assert.equal(updates.length, 1)
    const [fields, id] = updates[0][1]
    assert.equal(id, 7)
    assert.equal(fields.email, expected)
    assert.equal(fields.email_verified_at, null)
  }
})

test('an omitted or unchanged address keeps its verification', async () => {
  const email = 'current@example.invalid'
  for (const patch of [{ email }, { email:' ' + email + ' ' }, { nickname:'updated' }, { organization_ids:[] }]) {
    const { run, writes } = fixture({ current:{ id:7, email, status:10 } })
    const { status, data } = await run(patch)
    assert.equal(status, 200)
    assert.equal(data.data.email, email)
    for (const [sql, [fields]] of writes) {
      if (!sql.startsWith('UPDATE user SET')) continue
      assert.equal('email' in fields, false)
      assert.equal('email_verified_at' in fields, false)
    }
  }
})
