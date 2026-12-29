import assert from 'node:assert/strict'
import { test } from 'node:test'
import { error } from '../src/http.js'
import { batch, changeRole, create, remove, update } from '../src/management/commands.js'

const commands = { 'update-user':update, 'delete-user':remove, 'change-role':changeRole }

test('invalid status is a validation error before hashing or creating any account', async () => {
  let status = 200
  const entry = { username:'learner', role:'user', password:'Fixture-Only5', status:'10x' }
  const ctx = { db:{ one:async () => null, transaction:assert.fail }, user:{ id:2, roles:['admin'] },
    status:n => { status = n }, body:entry }
  assert.deepEqual(await create(ctx), { code:4001, message:'账号状态无效' })
  assert.equal(status, 400)
  const result = await batch({ ...ctx, body:{ users:[entry] } })
  assert.equal(result.code, 4003)
  assert.deepEqual(result.data.results, [{ index:0, username:'learner', success:false, error:'账号状态无效' }])
})

test('single and batch creation stop when access is withdrawn during preparation', async () => {
  for (const command of [create, batch]) {
    const statements = []
    let status = 200
    const db = {
      transaction:fn => fn(db), one:async () => null,
      async query(sql, args) {
        statements.push(sql)
        if (sql.startsWith('SELECT id,status FROM user ')) {
          assert.deepEqual(args, [[9]])
          return [{ id:9, status:10 }]
        }
        return []
      },
    }
    const entry = { username:'learner', role:'user', password:'Fixture-Only5' }
    const result = await command({ db, error, user:{ id:9, roles:['admin'] }, status:n => { status = n },
      body:{ id:42, ...entry, users:[entry] } })
    assert.equal(status, 403)
    assert.deepEqual(result, { code:2003, message:'没有权限执行此操作' })
    assert.equal(statements.filter(sql => /^(INSERT|DELETE|UPDATE)/.test(sql)).length, 0)
  }
})

test('local target writes recheck the operator before touching target data', async () => {
  for (const [name, command] of Object.entries(commands)) {
    for (const state of ['removed', 'inactive', 'revoked']) {
      let status = 200
      const queries = []
      const db = {
        transaction:fn => fn(db),
        one:async () => assert.fail('Target read before checking operator'),
        async query(sql, args) {
          queries.push(sql)
          if (sql.startsWith('SELECT id,status FROM user ')) {
            assert.deepEqual(args, [[2,9]])
            return state === 'removed' ? [] : [{ id:9, status:state === 'inactive' ? 0 : 10 }]
          }
          assert.match(sql, /LOCK IN SHARE MODE$/)
          return []
        },
      }
      const ctx = { route:'v1/plugin-user/' + name, db, error, user:{ id:9, roles:['admin'] },
        env:{}, body:{ id:2, nickname:'edited', role:'manager' }, status:n => { status = n } }
      if (state === 'revoked') {
        assert.deepEqual(await command(ctx), { code:2003, message:'没有权限执行此操作' })
        assert.equal(status, 403)
      } else {
        await assert.rejects(command(ctx), { status:401 })
      }
      assert.match(queries[0], /ORDER BY id FOR UPDATE$/)
    }
  }
})
