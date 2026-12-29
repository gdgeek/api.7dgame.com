import assert from 'node:assert/strict'
import { test } from 'node:test'
import { generateKeyPairSync } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { jwtVerify } from 'jose'
import { error } from '../src/http.js'
import { verifyPassword } from '../src/identity/common.js'
import { can } from '../src/identity/rbac.js'
import { createAccount, userRoutes } from '../src/identity/users.js'
import { actorRows } from './fixtures/management.js'

const create = userRoutes['v1/person/create']
const body = { username: 'new_local_person', password: 'Fixture-Only5' }
const root = { roles: ['root'] }

test('a denied PersonRule stops before wildcard grants and any target lookup', async () => {
  const name = 'api\\modules\\v1\\components\\PersonRule'
  const rule = { rule_name: '用户增加删除', rule_data: 'O:' + name.length + ':"' + name + '":0:{}' }
  for (const method of ['GET','HEAD','PATCH','PUT','DELETE','POST']) {
    const route = method === 'POST' ? 'v1/person/create' : 'v1/person/delete'
    const rows = [
      { name: '@restful/' + route, parent: 'legacy' },
      { name: 'legacy', ...rule, parent: 'admin' },
      { name: 'admin', item_name: 'admin' },
      { name: '/*', item_name: '/*' },
    ]
    for (const role of ['root','admin','manager','developer','user']) {
      const ctx = {
        route, req: {method}, user: { id: 1, roles: [role] }, params: {id: '123'}, query: {}, error,
        db: { query: async () => rows },
      }
      if (method === 'POST' && ['root','admin','manager'].includes(role)) {
        assert.equal(await can(ctx,route),true)
      } else {
        await assert.rejects(can(ctx,route), {status:403, message:'权限不足'})
      }
    }
  }
})

test('profile validation rejects invalid input before opening a write transaction', async () => {
  const ctx = { error, user: { id: 1 }, db: { one: async () => null } }
  for (const input of [{ avatar_id: 9 }, { avatar_id: {} }, { nickname: '测'.repeat(256) },
    { nickname: [] }, { info: '{' }, { info: 'null' }, { info:' null ' }, { info: 2 }]) {
    await assert.rejects(userRoutes['v1/user/update']({...ctx,body:input}), {status:400, message:'用户资料无效'})
  }
})

test('person writes require the current account, route grant and administrator role under lock', async () => {
  for (const action of ['auth', 'update', 'delete']) {
    const route = 'v1/person/' + action
    for (const change of ['inactive', 'revoked', 'demoted']) {
      const db = {
        transaction:work => work(db),
        one:async () => assert.fail('unexpected target read'),
        async query(sql, args) {
          if (sql.startsWith('SELECT id,status FROM user WHERE id IN')) {
            assert.match(sql, /ORDER BY id FOR UPDATE$/)
            assert.deepEqual(args, [[1, 2]])
            return [{ id:1, status:10 }, { id:2, status:change === 'inactive' ? 0 : 10 }]
          }
          if (sql.includes('WITH RECURSIVE ancestors')) {
            assert.deepEqual(args[0], ['@restful/' + route, '@restful/v1/person/*', '@restful/v1/*', '@restful/*', '/*'])
            if (change === 'revoked') return []
          }
          return actorRows(sql, args, change === 'demoted' ? 'manager' : 'admin') ?? assert.fail(sql)
        },
      }
      const ctx = { route, db, error, env:{ IDENTITY_IAM_AUTHZ_ROUTE_INTEGRATION_ENABLED:'1' },
        user:{ id:2, roles:['admin'] }, params:{ id:'1' }, body:{ id:1, auth:'manager', nickname:'edited' },
        status:n => assert.equal(n, 403) }
      if (change === 'revoked') {
        assert.deepEqual(await userRoutes[route](ctx), { code:2003, message:'没有权限执行此操作' })
      } else {
        await assert.rejects(userRoutes[route](ctx), { status:change === 'inactive' ? 401 : 403 })
      }
    }
  }
})

test('legacy assignment rejects unsupported roles without mutating permissions', async () => {
  const db = {
    transaction: async fn => fn(db),
    one: async () => ({ id: 42, username: 'example' }),
    query: async (sql, args) => {
      const actor = actorRows(sql, args, 'root')
      if (actor) return actor
      assert.match(sql,/^SELECT a.item_name,i.name FROM auth_assignment .* LOCK IN SHARE MODE$/)
      return [{item_name:'user', name:'user'}]
    },
  }
  for (const auth of ['root','unknown','',true,[]]) {
    const ctx = { db, error, user: { id:2, ...root }, body: {id:42,auth} }
    await assert.rejects(userRoutes['v1/person/auth'](ctx), { status: 400, message: '无效的权限' })
  }
})

test('disabled legacy person creation denies administrators before validation or writes', async () => {
  for (const flag of [undefined, '', '0', 'false', 'unknown']) {
    const env = { ENABLE_LEGACY_PERSON_CREATE: flag }
    const ctx = { env, error, user: root }
    for (const input of [{}, { username: body.username }, body]) {
      await assert.rejects(create({ ...ctx, body: input }), { status: 403, message: '旧版人员创建已停用' })
    }
    assert.throws(() => create({ ...ctx, body, user: { roles: ['user'] } }), { status: 403 })
  }
})

test('opt-in person creation requires admin privileges and validates the account before writes', async () => {
  const env = { ENABLE_LEGACY_PERSON_CREATE: '1' }
  const ctx = { env, error, user: root, body, db: { async one() { return null } } }
  for (const role of ['user', 'manager']) {
    assert.throws(() => create({ ...ctx, user: { roles: [role] } }), { status: 403 })
  }
  for (const input of [{ username: ' ' }, { username: 'x' }, { username: 'a'.repeat(256) },
    { password: '' }, { password: 'abcdefghi' }, { password: body.username + '-9A' }]) {
    await assert.rejects(create({ ...ctx, body: { ...body, ...input } }), { status: 400 })
  }
  ctx.db.one = async () => ({ id: 99 })
  await assert.rejects(create(ctx), { status: 400, message: 'This username has already been taken.' })
})

test('opt-in creation commits an ordinary user only after token signing succeeds', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'xrugc-person-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const inserts = []
  const ctx = {
    env: { ENABLE_LEGACY_PERSON_CREATE: '1', JWT_KEY: join(dir, 'key.pem') },
    req: { headers: { host: '127.0.0.1' } }, error,
    user: { roles: ['admin'] },
    body: { ...body, username: '  ' + body.username + '  ', auth: 'root', roles: ['admin'] },
    db: {
      async one() { return null },
      async transaction(fn, options) {
        assert.deepEqual(options, { isolation: 'READ COMMITTED' })
        const pending = []
        const result = await fn({
          async one(sql, params) {
            assert.match(sql, /FROM (auth_assignment|user_organization|user_info) WHERE user_id=\? LIMIT 1 FOR UPDATE$/)
            assert.equal(String(params[0]), '29')
            return null
          },
          async query(sql, params) {
            pending.push({ table: sql.match(/^INSERT INTO (\w+)/)[1], sql, params })
            return { insertId: 29, affectedRows: 1 }
          },
        })
        inserts.push(...pending)
        return result
      },
    },
  }
  await assert.rejects(create(ctx), { code: 'ENOENT' })
  assert.deepEqual(inserts, [])
  const pair = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  await writeFile(ctx.env.JWT_KEY, pair.privateKey.export({ type: 'sec1', format: 'pem' }), { mode: 0o600 })
  const result = await create(ctx)
  assert.deepEqual(inserts.map(row => row.table), ['user', 'user_info', 'auth_assignment'])
  assert.equal(inserts[0].params[0], body.username)
  assert.ok(await verifyPassword(body.password, inserts[0].params[1]))
  assert.deepEqual(inserts[1].params, [29])
  assert.match(inserts[2].sql, /FROM auth_item WHERE name=\? AND type=1/)
  assert.equal(inserts[2].params[2], 'user')
  assert.equal(inserts[2].params[0], '29')
  assert.equal(result.code, 20000)
  const { payload } = await jwtVerify(result.access_token, pair.publicKey, { algorithms: ['ES256'] })
  assert.equal(payload.uid, 29)
})

test('ordinary account creation fails if the base role was not written', async () => {
  const db = {
    async one() { return null },
    async query(sql) {
      if (sql.startsWith('INSERT INTO auth_assignment')) return { affectedRows: 0 }
      return { insertId: 29, affectedRows: 1 }
    },
  }
  await assert.rejects(createAccount(db, 'fixture', '!'), /Missing role configuration/)
})
