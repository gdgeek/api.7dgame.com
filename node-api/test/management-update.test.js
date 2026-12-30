import test from 'node:test'
import assert from 'node:assert/strict'
import { changeRole, remove, update } from '../src/management/commands.js'
import { actorRows } from './fixtures/management.js'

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
          const actor = actorRows(sql, args)
          if (actor) return actor
          if (/^(INSERT|UPDATE|DELETE)/.test(sql)) writes.push([sql, args])
          return []
        },
      })
    },
  }
  let status = 200
  const run = async body => {
    const data = await update({ db, user:{ id:2, roles:['admin'] }, body:{ id:7, ...body }, status:value => { status = value } })
    return { status, data }
  }
  return { run, writes }
}

test('all management writes protect the locked target before validation, side effects and deletion', async () => {
  for (const [actor, roles, code] of [
    ['admin', ['user', 'root'], 2006], ['root', ['root'], 2006],
    ['manager', ['user', 'admin'], 2004], ['user', ['manager'], 2004],
  ]) {
    for (const command of [update, remove, changeRole]) {
      const calls = []
      let status
      const db = {
        transaction:work => work(db),
        async one(sql) { calls.push(sql); return { id:7 } },
        async query(sql, args) {
          const rows = actorRows(sql, args, actor)
          if (rows) return rows
          calls.push(sql)
          assert.deepEqual(args, ['7'])
          return roles.map(name => ({ name, item_name:name }))
        },
      }
      const body = { id:'7', nickname:'edited', organization_ids:[0], role:'user' }
      const reply = await command({ db, body, user:{ id:2, roles:[actor] }, status:value => { status = value } })
      const message = code === 2004 ? '不能修改比自己角色级别高的用户' :
        command === changeRole ? 'root 用户角色不可修改' : 'root 用户不可修改或删除'
      assert.deepEqual([status, reply], [403, { code, message }])
      assert.equal(calls.length, 2)
      assert.match(calls[0], /FROM user WHERE id=\? FOR UPDATE$/)
      assert.match(calls[1], /FROM auth_assignment .* (FOR SHARE|LOCK IN SHARE MODE)$/)
    }
  }
})

test('protected password updates deny before preflight feedback and check again after hashing', async () => {
  for (const promoted of [false,true]) {
    const reads = []
    const db = {
      transaction:work => work(db),
      async one() { return { id:7, username:'fixture' } },
      async query(sql, args) {
        const actor = actorRows(sql, args)
        if (actor) return actor
        reads.push(sql)
        const name = promoted && reads.length === 1 ? 'user' : 'root'
        return [{ name, item_name:name }]
      },
    }
    let status
    const body = { id:7, password:promoted ? 'LocalSample!9-A73' : 'x' }
    const reply = await update({ db, body, user:{ id:2, roles:['admin'] }, status:value => { status = value } })
    assert.deepEqual([status, reply], [403, { code:2006, message:'root 用户不可修改或删除' }])
    assert.equal(reads.length, promoted ? 2 : 1)
    assert.ok(reads.every(sql => sql.includes('FROM auth_assignment')))
  }
})

test('a membership change during password hashing stops the whole managed update', async () => {
  for (const changedDuringHash of [false, true]) {
    const reads = []
    const db = {
      transaction:work => work(db),
      one:async () => ({ id:7, username:'fixture' }),
      async query(sql, args) {
        const actor = actorRows(sql, args)
        if (actor) return actor
        if (sql.includes('FROM auth_assignment')) return []
        assert.match(sql, /^SELECT organization_id FROM user_organization/)
        assert.deepEqual(args, [7])
        reads.push(sql.endsWith('FOR UPDATE'))
        return changedDuringHash && reads.length === 1 ? [] : [{ organization_id:3 }]
      },
    }
    let status
    const body = { id:7, nickname:'pending', password:changedDuringHash ? 'LocalSample!9-A73' : 'x',
      organization_ids:[], expected_organization_ids:[] }
    const reply = await update({ db, body, user:{ id:2, roles:['admin'] }, status:value => { status = value } })
    assert.deepEqual([status, reply], [409, { code:4090, message:'账号权限或组织已变更，请刷新后重试' }])
    assert.deepEqual(reads, changedDuringHash ? [false, true] : [false])
  }
})

test('password changes use both addresses in preflight and recheck the current address under lock', async () => {
  for (const phase of ['current', 'replacement', 'concurrent']) {
    const addresses = { current:'river@example.invalid', replacement:'other@example.invalid', concurrent:'third@example.invalid' }
    const preflight = { id:7, username:'learner', email:addresses[phase] }
    const current = phase === 'concurrent' ? { ...preflight, email:'river@example.invalid' } : preflight
    const db = {
      one:async () => preflight,
      query:async () => [],
      transaction:async work => {
        transactions++
        return work({
          one:async () => current,
          query:async (sql, args) => {
            assert.match(sql.trim(), /^(WITH|SELECT)/)
            return actorRows(sql, args) ?? []
          }
        })
      },
    }
    let status, transactions = 0
    const body = { id:7, password:'WarmRiver?2', email:phase === 'replacement' ? '  RIVER@example.invalid ' : 'new@example.invalid' }
    const result = await update({ db, body, user:{ id:2, roles:['admin'] }, status:n => { status = n } })
    assert.equal(status, 400)
    assert.deepEqual(result, { code:4003, message:'密码不符合要求', errors:['密码不能包含用户名或邮箱信息'] })
    assert.equal(transactions, phase === 'concurrent' ? 1 : 0)
  }
})

test('an invalid account state never changes the profile or organization memberships', async () => {
  for (const status of [null, '', [], true, 1, 10.5, '10x', '0x', 32768]) {
    const { run, writes } = fixture()
    assert.deepEqual(await run({ status, nickname:'not saved', organization_ids:[] }), {
      status:400, data:{ code:4001, message:'账号状态无效' }
    })
    assert.deepEqual(writes, [])
  }
})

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

test('reposting a trimmed legacy email leaves the original verified address untouched', async () => {
  const email = '  learner@example.invalid '
  for (const extra of [{}, { nickname: 'new' }]) {
    const { run, writes } = fixture({ current:{ id:7, email, status:10 } })
    const { status, data } = await run({ email:email.trim(), ...extra })
    assert.equal(status, 200)
    assert.equal(data.data.email, email)
    const updates = writes.filter(([sql]) => sql.startsWith('UPDATE user SET'))
    assert.equal(updates.length, Object.keys(extra).length)
    for (const [, [fields]] of updates) {
      assert.equal('email' in fields, false)
      assert.equal('email_verified_at' in fields, false)
    }
  }
})

test('non-text contact fields cannot erase data or apply other account changes', async () => {
  for (const field of ['email', 'nickname']) for (const bad of [false, 0, {}, [], ['name']]) {
    const current = { id:7, email:'learner@example.invalid', nickname:'old', status:10 }
    const { run, writes } = fixture({ current })
    const { status, data } = await run({ [field]:bad, status:0 })
    assert.equal(status, 400)
    assert.deepEqual(data, { code:4001, message:field === 'email' ? '邮箱无效' : '昵称无效' })
    assert.deepEqual(writes, [])
  }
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
