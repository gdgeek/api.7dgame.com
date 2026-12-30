import assert from 'node:assert/strict'
import { test } from 'node:test'
import { error } from '../src/http.js'
import { userRoutes } from '../src/identity/users.js'
import { accountTextValidator } from '../src/identity/account-text.js'
import { batch, create, update } from '../src/management/commands.js'
import { actorRows } from './fixtures/management.js'

function fixture(charset = 'utf8mb3') {
  let status = 200
  let lookups = 0
  const writes = []
  const db = {
    transaction: work => work(db),
    async one(sql) {
      if (sql.includes('information_schema.COLUMNS')) {
        lookups++
        assert.match(sql, /TABLE_SCHEMA\s*=\s*DATABASE\(\)/i)
        if (!charset) throw new Error('column lookup failed')
        return { charset, capacity: 255 }
      }
      if (sql.includes('WHERE username=')) return null
      if (sql.includes('FROM user_info')) return { id: 7 }
      if (sql.includes('FROM user WHERE')) return { id: 1, username: 'learner', nickname: 'old' }
      assert.fail(sql)
    },
    async query(sql, args) {
      const actor = actorRows(sql, args)
      if (actor) return actor
      if (!sql.startsWith('SELECT')) writes.push(sql)
      return []
    },
  }
  const context = body => ({
    db, env: {}, body, error, params: { id: '1' }, user: { id: 2, roles: ['admin'] },
    status: value => { status = value },
  })
  return { context, writes, status: () => status, lookups: () => lookups }
}

test('profile and person edits reject lossy input before any write', async () => {
  for (const route of ['v1/user/update', 'v1/person/update']) {
    for (const nickname of ['🚲', '𠮷', '字'.repeat(256), '\ud800', '\udc00']) {
      const { context, writes } = fixture()
      await assert.rejects(userRoutes[route]({ ...context({ nickname }), route }),
        { status: 400, message: '用户资料无效' })
      assert.deepEqual(writes, [])
    }
  }
})

test('management rejects unsupported nicknames before creating or changing any related data', async () => {
  for (const command of [update, create]) {
    const { context, writes, status } = fixture()
    const response = await command(context({
      id: 1, username: 'student', nickname: '🚲', email: 'later@example.invalid',
      ...(command === create ? { password: 'Fixture-Only5' } : {}),
    }))
    assert.equal(status(), 400)
    assert.deepEqual(response, { code: 4001, message: '昵称无效' })
    assert.deepEqual(writes, [])
  }
})

test('batch validation checks storage once, preserves row order and checks roles first', async () => {
  const { context, writes, status, lookups } = fixture()
  const users = ['user', 'root', 'user'].map((role, i) =>
    ({ username: 'student' + i, password: 'Fixture-Only5', nickname: '🚲', role }))
  const result = await batch(context({ users }))
  assert.equal(status(), 400)
  assert.equal(result.code, 4003)
  assert.deepEqual(result.data.results.map(r => r.error), ['昵称无效', '角色无效或不允许分配 root', '昵称无效'])
  assert.equal(lookups(), 1)
  assert.deepEqual(writes, [])
})

test('UTF-8 storage is checked only as needed, and a lookup failure remains a server error', async () => {
  for (const [nickname, count] of [['字'.repeat(255), 0], [null, 0], ['🚲'.repeat(255), 1]]) {
    const { context, status, lookups } = fixture('utf8mb4')
    const result = await update(context({ id: 1, nickname }))
    assert.equal(status(), 200)
    assert.equal(result.data.nickname, nickname ?? 'learner')
    assert.equal(lookups(), count)
  }
  const { context, writes, status } = fixture(null)
  const response = await update(context({ id: 1, nickname: '𠮷' }))
  assert.equal(response.code, 5000)
  assert.equal(status(), 500)
  assert.deepEqual(writes, [])
})

test('single account creation respects the legacy username width without applying it to email', async () => {
  const calls = []
  const accepts = accountTextValidator({ one: async (sql, args) => {
    calls.push(args)
    return args[1] === 'username' ? { charset: 'utf8mb4', capacity: 100 } : { charset: 'utf8mb3', capacity: 255 }
  } })
  assert.equal(await accepts.username('甲'.repeat(64)), true)
  assert.deepEqual(calls, [])
  assert.equal(await accepts.username('甲'.repeat(101)), false)
  assert.equal(await accepts.username('𠮷'.repeat(100)), true)
  assert.equal(await accepts.email('𠮷@a'), false)
  assert.equal(await accepts.email('📍@b'), false)
  assert.deepEqual(calls, [['user', 'username'], ['user', 'email']])
})

test('management validates each stored identifier before persistence or username lookup', async () => {
  for (const [field, label] of [['username', '用户名'], ['email', '邮箱']]) {
    const values = ['某𠮷', '\udc00', '字'.repeat(256)]
    if (field === 'email') values.push(false, [], {})
    for (const value of values) {
      for (const command of field === 'username' ? [create] : [create, update]) {
        const { context, writes, status } = fixture()
        const ctx = context({ id: 1, username: 'student', [field]: value, nickname: 'pending',
          ...(command === create ? { password: 'Fixture-Only5' } : {}) })
        const one = ctx.db.one
        ctx.db.one = async (sql, ...args) => {
          if (field === 'username') assert.doesNotMatch(sql, /WHERE username=/)
          return one(sql, ...args)
        }
        assert.deepEqual(await command(ctx), { code: 4001, message: label + '无效' })
        assert.equal(status(), 400)
        assert.deepEqual(writes, [])
      }
    }
  }
})

test('person and batch commands reject implicit conversions before writing', async () => {
  for (const nickname of [false, 42, [], { title: 'test' }]) {
    const { context, writes } = fixture()
    const route = 'v1/person/update'
    await assert.rejects(userRoutes[route]({ ...context({ nickname }), route }), { status: 400, message: '用户资料无效' })
    const result = await batch(context({ users: [{ username: 'member', password: 'Fixture-Only5', role: 'user', nickname }] }))
    assert.equal(result.data.results[0].error, '昵称无效')
    assert.deepEqual(writes, [])
  }
})

test('batch creation keeps independent column decisions, row order and role checks', async () => {
  const { context, writes, lookups } = fixture()
  const users = [
    { username: '𠮷一', email: 'normal' }, { username: '𠮷二', role: 'root' },
    { username: 'one', email: '📍@a' }, { username: 'two', email: '📍@b' },
    { username: '𠮷三' }, { username: 'three', email: '📍@c', nickname: '𠮷' },
    { username: '甲'.repeat(65) }
  ].map(row => ({ password: 'Fixture-Only5', role: 'user', ...row }))
  const result = await batch(context({ users }))
  assert.equal(result.code, 4003)
  assert.deepEqual(result.data.results.map(r => r.error), [
    '用户名无效', '角色无效或不允许分配 root', '邮箱无效', '邮箱无效', '用户名无效', '昵称无效', '用户名不能为空且不超过64字符'
  ])
  assert.equal(lookups(), 3)
  assert.deepEqual(writes, [])
})
