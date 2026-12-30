import assert from 'node:assert/strict'
import { test } from 'node:test'
import { context } from '../src/http.js'
import { userRoutes } from '../src/identity/users.js'
import { validateBindings } from '../src/database.js'

function directory(query = {}, { role = 'admin', count = 3, phase = 'access', fail = false } = {}) {
  const calls = []
  const headers = {}
  const req = {
    method: 'GET', url: '/v1/people?' + new URLSearchParams(query),
    headers: { host: '127.0.0.1:8081' }, socket: {}
  }
  const rows = Array.from({ length: count }, (_, index) => ({ id: count - index, username: 'name' + index }))
  const connection = {
    async one(sql, args) {
      validateBindings(sql, args)
      calls.push({ sql, args })
      if (sql.startsWith('SELECT COUNT(*)')) return { total: count }
      throw new Error('Unexpected single-row query ' + sql)
    },
    async query(sql, args) {
      validateBindings(sql, args)
      calls.push({ sql, args })
      if (sql.startsWith('SELECT id,username')) return rows
      if (sql.includes('auth_assignment')) {
        assert.deepEqual(args, [rows.map(row => row.id)])
        assert.match(sql, /a.user_id=CAST\(u.id AS CHAR CHARACTER SET ascii\)/)
        assert.match(sql, /i.type=1/)
        return [
          { user_id: 1, item_name: 'manager', name: 'Manager' }, { user_id: '1', item_name: 'user' },
          { user_id: '02', item_name: 'admin' }, { user_id: '3', item_name: 'admin' }
        ]
      }
      if (sql.includes('user_info')) {
        assert.deepEqual(args, [rows.map(row => row.id)])
        if (fail) throw new Error('avatar query failed')
        return [{ user_id: 3, id: 17, url: 'https://[ip]/avatar', filename: 'avatar.png', private: 'hidden' }]
      }
      assert.match(sql, /FROM organization o/)
      return [{ user_id: 1, id: 12, name: 'org', title: 'Org' }]
    }
  }
  const db = {
    transaction(read, options) {
      assert.deepEqual(options, { isolation:'REPEATABLE READ', readOnly:true })
      return read(connection)
    }
  }
  const ctx = context(req, { setHeader(k, v) { headers[k] = v } }, { db, env: { IDENTITY_SHARED_WRITE_PHASE: phase } })
  ctx.user = { id: 200, roles: [role] }
  return { calls, headers, read: async () => userRoutes[ctx.route](ctx) }
}

test('people uses a unique final sort key while preserving explicit priorities and direction', async () => {
  for (const [sort, expected] of [
    ['', 'id'], ['unknown', 'id'], ['created_at', 'created_at,id'], ['-nickname', 'nickname DESC,id DESC'],
    ['nickname,-created_at', 'nickname,created_at DESC,id DESC'], ['-created_at,nickname', 'created_at DESC,nickname,id'],
    ['-id,nickname', 'id DESC,nickname'], ['email,-id', 'email,id DESC'], ['-status,username', 'username,id']
  ]) {
    const { calls, read } = directory({ sort, fields: 'id' }, { count: 0 })
    await read()
    const sql = calls[1].sql
    assert.equal(sql.split(' ORDER BY ')[1].split(' LIMIT ')[0].replaceAll(', ', ','), expected)
  }
})

test('only selected and expanded fields need related reads, with the same pagination headers', async () => {
  const { read, calls, headers } = directory({ fields: 'id,auth_key,password_hash', expand: 'organizations', 'per-page': 50 })
  assert.deepEqual(await read(), [{ id: 3 }, { id: 2 }, { id: 1 }])
  assert.equal(calls.length, 2)
  assert.equal(headers['X-Pagination-Total-Count'], '3')
  assert.equal(headers['X-Pagination-Per-Page'], '50')
  assert.match(headers.Link, /page=1>; rel=self,/)
  const noExpansion = directory({ fields: 'organizations' })
  assert.deepEqual(await noExpansion.read(), [{}, {}, {}])
  assert.equal(noExpansion.calls.length, 2)
  const empty = directory({ expand: 'organizations' }, { count: 0 })
  assert.deepEqual(await empty.read(), [])
  assert.equal(empty.calls.length, 2)
  assert.equal(empty.headers['X-Pagination-Page-Count'], '0')
})

test('people batches role, avatar and organization reads without mixing accounts or exposing file fields', async () => {
  for (const phase of ['off', 'accounts', 'access']) {
    const { calls, read } = directory({ expand: 'organizations' }, { phase, role: 'root' })
    const result = await read()
    assert.equal(calls.length, 5)
    assert.deepEqual(result, [
      { id: 3, username: 'name0', roles: ['admin'], avatar: { id: 17, url: 'https://127.0.0.1/avatar', filename: 'avatar.png' }, organizations: [] },
      { id: 2, username: 'name1', roles: [], avatar: null, organizations: [] },
      { id: 1, username: 'name2', roles: ['manager', 'user'], avatar: null, organizations: [{ id: 12, name: 'org', title: 'Org' }] }
    ])
  }
  const page = directory({ 'per-page': 50, expand: 'organizations' }, { count: 50 })
  assert.equal((await page.read()).length, 50)
  assert.equal(page.calls.length, 5)
})

test('access is checked before querying people, and failed reads cannot yield a partial page', async () => {
  for (const role of ['user', 'manager']) {
    const { calls, read } = directory({}, { role })
    await assert.rejects(read, { status: 403 })
    assert.equal(calls.length, 0)
  }
  await assert.rejects(directory({ fields: 'avatar' }, { fail: true }).read, /avatar query failed/)
})

test('person detail reads roles only for the selected fields on the account snapshot', async () => {
  const calls = []
  const account = async () => {
    calls.push('account')
    return { id:7, username:'person', nickname:'name' }
  }
  const db = {
    one:account,
    transaction(read, options) {
      assert.deepEqual(options, { isolation:'REPEATABLE READ', readOnly:true })
      calls.push('snapshot')
      return read({ one:account, async query() { calls.push('roles'); return [{ item_name:'user' }] } })
    },
  }
  const view = fields => userRoutes['v1/person/view']({
    db, query:{ fields }, params:{ id:'7' }, user:{ id:1, roles:['admin'] },
  })
  assert.deepEqual(await view('nickname'), { nickname:'name' })
  assert.deepEqual(await view('id,unknown'), {})
  assert.deepEqual(calls.splice(0), ['account','account'])
  assert.deepEqual(await view('roles'), { roles:['user'] })
  assert.deepEqual(calls.splice(0), ['snapshot','account','roles'])
  assert.deepEqual(await view(), { nickname:'name', username:'person', roles:['user'] })
  assert.deepEqual(calls, ['snapshot','account','roles'])
})
