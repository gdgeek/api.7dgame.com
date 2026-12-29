import assert from 'node:assert/strict'
import { test } from 'node:test'
import { error } from '../src/http.js'
import { userRoutes } from '../src/identity/users.js'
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
        return { charset }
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
