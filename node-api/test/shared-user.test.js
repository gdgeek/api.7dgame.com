import { test } from 'node:test'
import assert from 'node:assert/strict'
import { generateKeyPairSync } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { decodeJwt } from 'jose'
import { routes } from '../src/app.js'
import { authorize, guard } from '../src/access.js'
import { cors, error, match } from '../src/http.js'
import { accessToken, authenticate } from '../src/identity/auth.js'
import { digest, now } from '../src/identity/common.js'
import { providerAuth, sharedWrite, sharedWriteConfigErrors } from '../src/identity/provider.js'

function fixture(t, phase = 'accounts') {
  const requests = []
  const response = { status: 200, data: { success: true } }
  const fetch = t.mock.method(globalThis, 'fetch', async (url, options) => {
    requests.push({ url, method: options.method, headers: new Headers(options.headers),
      body: options.body && JSON.parse(options.body), redirect: options.redirect })
    return Response.json(response.data, { status: response.status })
  })
  const ctx = {
    env: {
      IDENTITY_SHARED_WRITE_PHASE: phase, IDENTITY_AUTH_BASE_URL: 'https://identity.example.test/',
      IDENTITY_IAM_INTERNAL_API_TOKEN: 'iam-fixture', IDENTITY_INTERNAL_API_TOKEN: 'not-iam',
      IDENTITY_ACCOUNT_LIFECYCLE_FALLBACK: '1', IDENTITY_IAM_AUTHZ_FALLBACK_ENABLED: '1',
    },
    req: { method: 'POST', url: '/v1/user/update', headers: {
      host: '127.0.0.1:8081', authorization: 'Bearer original',
      'x-identity-internal-token': 'untrusted', 'x-identity-lifecycle-proxy': '1',
      'x-identity-iam-role-write-proxy': '1', 'idempotency-key': 'operation-001',
    } },
    user: { id: 7, roles: ['admin'] }, body: {}, params: {}, query: {},
    db: { transaction: t.mock.fn(() => assert.fail('Local write attempted')) },
    authorize: async () => true, can: async () => true,
    error, header() {}, status(value) { this.responseStatus = value },
  }
  const call = (method, path, body = {}) => {
    Object.assign(ctx, match(method, path), { body })
    ctx.req.method = method
    ctx.req.url = path
    return routes[ctx.route](ctx)
  }
  return { ctx, call, requests, response, fetch }
}

async function tokens(t, ctx) {
  const dir = await mkdtemp(join(tmpdir(), 'shared-user-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const pair = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  ctx.env.JWT_KEY = join(dir, 'test.pem')
  ctx.env.JWT_PUB_KEY = join(dir, 'test.pub')
  await writeFile(ctx.env.JWT_KEY, pair.privateKey.export({ type: 'sec1', format: 'pem' }), { mode: 0o600 })
  await writeFile(ctx.env.JWT_PUB_KEY, pair.publicKey.export({ type: 'spki', format: 'pem' }))
  ctx.db.one = async () => ({ id: 7, status: 10 })
  ctx.db.query = async () => []
  ctx.redis = { get: async () => null, eval: async () => [1, 1, now() + 60, 60] }
  const token = await accessToken(ctx, ctx.user)
  ctx.req.headers.authorization = 'Bearer ' + token
  return token
}

test('shared ownership is explicit and configuration mistakes cannot silently enable a local writer', () => {
  const ctx = { route: 'v1/plugin-user/update-user', env: {} }
  assert.equal(sharedWrite(ctx), false)
  assert.deepEqual(sharedWriteConfigErrors(ctx.env), [])
  ctx.env.IDENTITY_SHARED_WRITE_PHASE = 'typo'
  assert.deepEqual(sharedWriteConfigErrors(ctx.env), ['IDENTITY_SHARED_WRITE_PHASE'])
  ctx.env.IDENTITY_SHARED_WRITE_PHASE = 'accounts'
  assert.deepEqual(sharedWriteConfigErrors(ctx.env), [
    'IDENTITY_AUTH_BASE_URL', 'IDENTITY_IAM_INTERNAL_API_TOKEN', 'IDENTITY_ACCOUNT_INTERNAL_TOKEN',
  ])
  assert.equal(sharedWrite(ctx), true)
  ctx.route = 'v1/plugin-user/change-role'
  assert.equal(sharedWrite(ctx), false)
  ctx.env.IDENTITY_SHARED_WRITE_PHASE = 'access'
  assert.equal(sharedWrite(ctx), true)
  ctx.route = 'v1/user/info'
  assert.equal(sharedWrite(ctx), false)
  assert.equal(match('POST', '/v1/auth/touch'), undefined)
  const headers = {}
  cors({ route: 'v1/user/update', env: { CORS_ALLOWED_ORIGINS: 'https://web.example.test' },
    req: { method: 'OPTIONS', headers: { origin: 'https://web.example.test',
      'access-control-request-method': 'PUT', 'access-control-request-headers': 'Idempotency-Key, X-Identity-Internal-Token' } },
    header: (key, value) => { headers[key] = value } })
  assert.equal(headers['Access-Control-Allow-Headers'], 'Idempotency-Key')
})

test('shared profile reads select the smallest id across duplicate rows without updating any of them', async t => {
  const { ctx, call } = fixture(t)
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  db.exec(`
    CREATE TABLE user_info(id INT UNIQUE, user_id INT, info TEXT, gold INT, points INT, avatar_id INT);
    CREATE TABLE file(id INT, url TEXT, md5 TEXT, type TEXT, filename TEXT, size INT, key TEXT);
    CREATE TABLE user(id INT, username TEXT, nickname TEXT, email TEXT, created_at INT, email_verified_at INT);
    INSERT INTO user VALUES(7, 'fixture', NULL, NULL, 0, NULL);
    INSERT INTO user VALUES(8, 'no-avatar', NULL, NULL, 0, NULL);
    INSERT INTO user_info VALUES(1, 8, NULL, 1, 1, NULL);
    INSERT INTO user_info VALUES(9, 8, NULL, 1, 1, 3);
  `)
  for (let id = 8; id >= 2; id--) {
    db.prepare('INSERT INTO user_info VALUES(?, 7, ?, ?, ?, ?)').run(id, JSON.stringify({ id }), id, 10 * id, id)
    db.prepare('INSERT INTO file(id,url) VALUES(?, ?)').run(id, 'avatar-' + id)
  }
  const before = db.prepare('SELECT * FROM user_info ORDER BY id').all()
  db.exec('PRAGMA query_only=ON')
  ctx.db.transaction = async (read, options) => {
    assert.deepEqual(options, { isolation:'REPEATABLE READ', readOnly:true })
    db.exec('BEGIN')
    try {
      return await read(ctx.db)
    } finally {
      db.exec('ROLLBACK')
    }
  }
  ctx.paginate = () => ({ limit: 10, offset: 0 })
  ctx.db.one = async (sql, args) => db.prepare(sql).get(...args)
  ctx.db.query = async (sql, args) => {
    if (sql.startsWith('SELECT id,username,')) return db.prepare(sql).all(...args)
    if (sql.includes('FROM user_info')) {
      // SQLite requires one placeholder per ID where mysql2 expands the array.
      const [ids] = args
      return db.prepare(sql.replace('IN (?)', 'IN (' + ids.map(() => '?').join(',') + ')')).all(...ids)
    }
    return []
  }
  for (const phase of ['accounts', 'access']) {
    ctx.env.IDENTITY_SHARED_WRITE_PHASE = phase
    for (const path of ['/v1/user/info', '/v1/user/get-data']) {
      const { userInfo } = (await call('GET', path)).data
      assert.deepEqual(userInfo.info, { id: 2 })
      assert.equal(userInfo.avatar.url, 'avatar-2')
      assert.deepEqual([userInfo.gold, userInfo.points], [2, 20])
    }
    const people = await call('GET', '/v1/people')
    assert.equal(people[0].avatar.url, 'avatar-2')
    assert.equal(people[1].avatar, null)
  }
  assert.deepEqual(db.prepare('SELECT * FROM user_info ORDER BY id').all(), before)
  ctx.env.IDENTITY_SHARED_WRITE_PHASE = 'off'
  ctx.db.one = async sql => { assert.equal(sql, 'SELECT * FROM user_info WHERE user_id=? LIMIT 1'); return null }
  assert.equal((await call('GET', '/v1/user/info')).data.userInfo, null)
})

test('shared startup rejects a missing revocation callback credential before opening the listener', () => {
  const child = spawnSync(process.execPath, [fileURLToPath(new URL('../src/index.js', import.meta.url))], {
    env: {
      IDENTITY_AUTH_BASE_URL: 'https://identity.example.test', IDENTITY_SHARED_WRITE_PHASE: 'access',
      IDENTITY_IAM_INTERNAL_API_TOKEN: 'fixture-not-printed', PORT: '-1',
    }, encoding: 'utf8', timeout: 5000,
  })
  assert.equal(child.status, 1)
  assert.match(child.stderr, /Invalid Identity configuration: IDENTITY_ACCOUNT_INTERNAL_TOKEN/)
  assert.doesNotMatch(child.stderr, /fixture-not-printed/)
})

test('IAM token reuse is opt-in for shared revocation only, with explicit credentials taking precedence', async t => {
  const { ctx, call, requests } = fixture(t)
  const env = ctx.env
  delete env.IDENTITY_INTERNAL_API_TOKEN
  let revoked = 0
  ctx.redis = { eval: async (_, count, key, version, uid) => {
    assert.deepEqual([count, key, version, uid], [2, 'refresh_token', 'auth:session-version:v1:12', 12])
    revoked++
    return 1
  } }
  const revoke = token => {
    ctx.req.headers['x-identity-internal-token'] = token
    return call('POST', '/v1/internal-identity/revoke-sessions', { legacyUserId: 12 })
  }
  for (const phase of ['accounts', 'access']) {
    env.IDENTITY_SHARED_WRITE_PHASE = phase
    for (const flag of ['', 'false', 'typo']) {
      env.IDENTITY_SHARED_REVOKE_USE_IAM_TOKEN = flag
      assert.deepEqual(sharedWriteConfigErrors(env), ['IDENTITY_ACCOUNT_INTERNAL_TOKEN'])
      await assert.rejects(revoke('iam-fixture'), { status: 404 })
    }
    env.IDENTITY_SHARED_REVOKE_USE_IAM_TOKEN = 'true'
    assert.deepEqual(sharedWriteConfigErrors(env), [])
    await assert.rejects(revoke('wrong'), { status: 403 })
    assert.equal((await revoke('iam-fixture')).data.revoked, 1)
    await assert.rejects(providerAuth(ctx, 'issue-user-token', { legacyUserId: 12 }), { status: 500 })
    assert.equal(requests.length, 0)
    env.IDENTITY_INTERNAL_API_TOKEN = 'generic'
    env.IDENTITY_ACCOUNT_INTERNAL_TOKEN = '  '
    await assert.rejects(revoke('iam-fixture'), { status: 403 })
    await revoke('generic')
    env.IDENTITY_ACCOUNT_INTERNAL_TOKEN = 'specific'
    await assert.rejects(revoke('generic'), { status: 403 })
    await assert.rejects(revoke('iam-fixture'), { status: 403 })
    await revoke('specific')
    delete env.IDENTITY_INTERNAL_API_TOKEN
    delete env.IDENTITY_ACCOUNT_INTERNAL_TOKEN
  }
  env.IDENTITY_SHARED_WRITE_PHASE = 'off'
  assert.deepEqual(sharedWriteConfigErrors(env), [])
  await assert.rejects(revoke('iam-fixture'), { status: 404 })
  assert.equal(revoked, 6)
})

test('profile writes reject numeric overflow before forwarding would change it to null', async t => {
  const { call, requests } = fixture(t)
  const input = JSON.parse('{"info":{"amount":1e400}}')
  for (const [method, path] of [['PUT', 'user/update'], ['PUT', 'user/7'], ['PATCH', 'user/7']]) {
    await assert.rejects(call(method, '/v1/' + path, input), { status:400, message:'用户资料无效' })
  }
  assert.equal(requests.length, 0)
})

test('write aliases preserve action, original body, URL params, subject, idempotency key and business status', async t => {
  const { ctx, call, requests, response } = fixture(t)
  const input = { id: 13, expected_roles: ['user'], expected_organization_ids: [3], action: 'v1/auth/touch' }
  response.status = 409
  response.data = { code: 4090, message: 'conflict' }
  for (const [method, path, phase = 'accounts'] of [
    ['PUT', 'user/update'], ['PATCH', 'user/13'], ['PUT', 'people/13'], ['DELETE', 'people/13'],
    ...['create-user','batch-create-users','update-user','delete-user','create-invitation','delete-invitation']
      .map(name => ['POST', 'plugin-user/' + name]),
    ['PUT', 'people/auth', 'access'], ['POST', 'plugin-user/change-role', 'access'],
    ...['organization','organization/create','organization/update','organization/bind-user','organization/unbind-user']
      .map(name => ['POST', name, 'access']),
  ]) {
    ctx.env.IDENTITY_SHARED_WRITE_PHASE = phase
    assert.deepEqual(await call(method, '/v1/' + path, input), response.data)
    assert.equal(ctx.responseStatus, 409)
    assert.equal(requests.length, 1)
    const request = requests.pop()
    assert.equal(request.method, 'POST')
    assert.equal(request.url, 'https://identity.example.test/internal/shared-user/execute')
    assert.equal(request.redirect, 'manual')
    assert.deepEqual(request.body, { action: ctx.route, body: input, params: path.endsWith('/13') ? { id: '13' } : {} })
    assert.equal(request.headers.get('authorization'), 'Bearer original')
    assert.equal(request.headers.get('idempotency-key'), 'operation-001')
    assert.equal(request.headers.get('x-identity-internal-token'), 'iam-fixture')
    assert.equal(request.headers.get('x-identity-shared-phase'), phase)
    assert.equal(request.headers.has('x-identity-lifecycle-proxy'), false)
  }
  response.status = 200
  response.data = { data: { userInfo: { avatar: { id: 4, url: 'http://[ip]/file' } } } }
  assert.equal((await call('PUT', '/v1/user/update')).data.userInfo.avatar.url, 'http://127.0.0.1/file')
  assert.equal(ctx.db.transaction.mock.callCount(), 0)
})

test('no local retry after shared errors, redirect, malformed reply or outage', async t => {
  const { ctx, call, fetch, response } = fixture(t)
  const update = () => call('PUT', '/v1/user/update', { nickname: 'example' })
  response.status = 503
  response.data = { code: 'UNAVAILABLE' }
  assert.deepEqual(await update(), response.data)
  assert.equal(ctx.responseStatus, 503)
  response.status = 307
  await assert.rejects(update(), { status: 502 })
  fetch.mock.mockImplementation(async () => new Response('invalid'))
  await assert.rejects(update(), { status: 500 })
  fetch.mock.mockImplementation(async () => { throw new Error('disconnected') })
  await assert.rejects(update(), { status: 503 })
  assert.equal(fetch.mock.callCount(), 4)
  assert.equal(ctx.db.transaction.mock.callCount(), 0)
})

test('campus password delegation keeps the original IDs and scope for independent rechecking', async t => {
  const { ctx, call, requests } = fixture(t)
  ctx.db.one = async () => ({ id: 1 })
  ctx.db.query = async sql => sql.includes('auth_assignment')
    ? [{ user_id: 23, name: 'user' }, { user_id: 24, name: 'manager' }]
    : [{ id: 23 }, { id: 24 }]
  const body = { organization_id: 1, user_ids: '24,23,23', operation_scope: ' BULK ', password: 'test-only' }
  await call('POST', '/v1/plugin-campus/users/password', { ...body })
  assert.deepEqual(requests[0].body.body, body)
  assert.equal(requests.length, 1)
  assert.equal(ctx.db.transaction.mock.callCount(), 0)
})

test('local route, named permission, device and campus scope checks precede delegation', async t => {
  const { ctx, call, requests } = fixture(t, 'access')
  ctx.env.ENABLE_LEGACY_PERSON_CREATE = '1'
  await assert.rejects(call('POST', '/v1/people'), { status: 403 })
  ctx.authorize = async () => false
  assert.equal((await call('POST', '/v1/plugin-user/create-user')).code, 2003)
  assert.equal((await call('POST', '/v1/organization/create')).code, 2003)
  ctx.user.authContext = { auth_method: 'device_sn' }
  await assert.rejects(call('POST', '/v1/plugin-user/update-user', { password: 'fixture' }), { status: 403 })
  await assert.rejects(call('POST', '/v1/plugin-campus/users/password'), { status: 403 })
  delete ctx.user.authContext
  const campus = (id = 23) => call('POST', '/v1/plugin-campus/users/password',
    { organization_id: 1, user_ids: [id], password: 'test-only' })
  ctx.db.one = async sql => sql.includes('user_organization') ? null : { id: 1 }
  assert.equal((await campus()).code, 2003)
  ctx.db.one = async () => ({ id: 1 })
  ctx.db.query = async sql => sql.includes('auth_assignment') ? [{ user_id: 23, name: 'user' }] : [{ id: 23 }]
  assert.equal((await campus(25)).code, 2003)
  assert.equal(requests.length, 0)
  await campus()
  assert.equal(requests[0].body.action, 'v1/plugin-campus/password')
  assert.deepEqual(requests[0].body.body.user_ids, [23])
  await tokens(t, ctx)
  ctx.env.IDENTITY_IAM_AUTHZ_ROUTE_INTEGRATION_ENABLED = '1'
  ctx.route = 'v1/plugin-user/create-user'
  await assert.rejects(guard(ctx), { status: 403 })
  assert.equal(requests.length, 1)
})

test('access read permission requires explicit approval by both services', async t => {
  const { ctx, requests, response, fetch } = fixture(t, 'access')
  for (const [action, permission] of [
    ['v1/plugin-user/users', 'user-management.list-users'],
    ['v1/plugin-user/users', 'user-management.view-user'],
    ['v1/plugin-user/invitations', 'user-management.manage-invitations'],
    ['v1/plugin-user/invitation-records', 'user-management.manage-invitations'],
    ['v1/organization/list', 'organization.list'],
  ]) {
    ctx.route = action
    response.data = { allowed: true }
    ctx.can = async () => false
    assert.equal(await authorize(ctx, permission), false)
    assert.equal(requests.length, 0)
    ctx.can = async () => true
    assert.equal(await authorize(ctx, permission), true)
    const request = requests.pop()
    assert.equal(request.url, 'https://identity.example.test/internal/shared-user/authorize')
    assert.deepEqual(request.body, { action, permission })
    assert.equal(request.headers.get('authorization'), 'Bearer original')
    assert.equal(request.headers.get('x-identity-internal-token'), 'iam-fixture')
    for (const allowed of [false, 'true', undefined]) {
      response.data = { allowed }
      assert.equal(await authorize(ctx, permission), false)
      requests.pop()
    }
  }
  fetch.mock.mockImplementation(async () => { throw new Error('offline') })
  await assert.rejects(authorize(ctx, 'organization.list'), { status: 503 })
})

test('shared invitations retain local reads even with legacy proxy settings', async t => {
  const { ctx, call, requests } = fixture(t)
  delete ctx.req.headers['x-identity-lifecycle-proxy']
  Object.assign(ctx.env, {
    IDENTITY_ACCOUNT_LIFECYCLE_PROVIDER: 'identity', IDENTITY_ACCOUNT_LIFECYCLE_ENABLED: '1',
    IDENTITY_ACCOUNT_INVITATION_ENABLED: '1', IDENTITY_ACCOUNT_LIFECYCLE_FALLBACK: '0',
  })
  ctx.redis = { scan: async () => ['0', []] }
  ctx.db.query = async () => [{ id: 5 }]
  for (const phase of ['accounts', 'access']) {
    ctx.env.IDENTITY_SHARED_WRITE_PHASE = phase
    assert.deepEqual(await call('GET', '/v1/plugin-user/invitations'), [])
    assert.deepEqual(await call('GET', '/v1/plugin-user/invitation-records'), [{ id: 5 }])
    assert.equal(requests.length, 0)
    await call('POST', '/v1/plugin-user/create-invitation', { quota: 1 })
    assert.equal(requests.pop().url, 'https://identity.example.test/internal/shared-user/execute')
  }
  ctx.env.IDENTITY_SHARED_WRITE_PHASE = 'off'
  await call('GET', '/v1/plugin-user/invitations')
  assert.equal(requests.pop().url, 'https://identity.example.test/v1/plugin-user/invitations')
})

test('retired registration routes never call a provider, read invitations or write accounts', async t => {
  const { ctx, call, requests } = fixture(t)
  delete ctx.req.headers['x-identity-lifecycle-proxy']
  Object.assign(ctx.env, {
    IDENTITY_ACCOUNT_LIFECYCLE_PROVIDER: 'identity', IDENTITY_ACCOUNT_LIFECYCLE_ENABLED: '1',
    IDENTITY_ACCOUNT_INVITATION_ENABLED: '1', WECHAT_APP_ID: 'fixture', WECHAT_TOKEN: 'fixture', WECHAT_SECRET: 'fixture',
  })
  for (const phase of ['off', 'accounts', 'access']) for (const flag of ['0', '1']) {
    ctx.env.IDENTITY_SHARED_WRITE_PHASE = phase
    ctx.env.ENABLE_WECHAT_LOGIN = flag
    for (const [method, path] of [
      ['GET', '/v1/plugin-user/check-invitation'], ['POST', '/v1/plugin-user/register-send-code'],
      ['POST', '/v1/plugin-user/register'], ['POST', '/v1/wechat/register'],
    ]) {
      ctx.responseStatus = 200
      Object.assign(ctx, match(method, path))
      await guard(ctx)
      const result = await call(method, path, { token: 'fixture', username: 'local', password: 'Example!92' })
      assert.equal(ctx.responseStatus, 403)
      assert.deepEqual(result, { code: 'FEATURE_DISABLED', feature: 'web-registration', message: '请通过微信小程序完成注册' })
    }
  }
  assert.equal(ctx.db.transaction.mock.callCount(), 0)
  assert.equal(requests.length, 0)
})

test('shared password and email reject proxy loops and never write locally', async t => {
  const { ctx, call, response, requests } = fixture(t)
  response.data = { code: 'ACCOUNT_LIFECYCLE_DISABLED' }
  response.status = 404
  ctx.env.IDENTITY_SHARED_WRITE_TIMEOUT_MS = '25000'
  const timeout = t.mock.method(AbortSignal, 'timeout')
  for (const path of ['/v1/password/change', '/v1/password/reset', '/v1/email/verify', '/v1/email/unbind']) {
    ctx.req.headers['x-identity-lifecycle-proxy'] = '1'
    await assert.rejects(call('POST', path), { status: 503 })
    delete ctx.req.headers['x-identity-lifecycle-proxy']
    assert.deepEqual(await call('POST', path), response.data)
    assert.equal(ctx.responseStatus, 404)
    assert.equal(requests.length, 1)
    const request = requests.pop()
    assert.equal(timeout.mock.calls.at(-1).arguments[0], 25000)
    assert.equal(request.url, 'https://identity.example.test' + path)
    assert.equal(request.headers.has('x-identity-internal-token'), false)
  }
  assert.equal(ctx.db.transaction.mock.callCount(), 0)
})

test('shared-mode JWT overrides apply only to newly signed tokens and only when configured', async t => {
  const { ctx } = fixture(t)
  ctx.env.JWT_AUDIENCE = 'legacy-audience'
  const origin = 'http://' + ctx.req.headers.host
  const claims = token => {
    const { iss, aud } = decodeJwt(token)
    return [iss, aud]
  }
  const first = await tokens(t, ctx)
  assert.deepEqual(claims(first), [origin, 'legacy-audience'])
  ctx.env.IDENTITY_SHARED_JWT_ISSUER = ' https://identity.example.test '
  ctx.env.IDENTITY_SHARED_JWT_AUDIENCE = 'shared-audience'
  for (const phase of ['accounts', 'access']) {
    ctx.env.IDENTITY_SHARED_WRITE_PHASE = phase
    assert.deepEqual(claims(await accessToken(ctx, ctx.user)), ['https://identity.example.test', 'shared-audience'])
  }
  ctx.env.IDENTITY_SHARED_WRITE_PHASE = 'off'
  assert.deepEqual(claims(await accessToken(ctx, ctx.user)), [origin, 'legacy-audience'])
  assert.deepEqual(claims(first), [origin, 'legacy-audience'])
})

test('deactivation rejects login, token verification and provider rotation without affecting off mode', async t => {
  const { ctx, call, response } = fixture(t)
  const token = await tokens(t, ctx)
  ctx.db.one = async () => ({ id: 7, status: 0 })
  assert.equal(await authenticate(ctx), null)
  const login = () => call('POST', '/v1/auth/login', { username: 'fixture', password: 'fixture' })
  await assert.rejects(login(), { status: 401 })
  ctx.env.AUTH_PROVIDER = 'identity'
  response.data = { token: { accessToken: token, refreshToken: 'new' } }
  await assert.rejects(login(), { status: 401 })
  await assert.rejects(call('POST', '/v1/auth/refresh', { refreshToken: 'fixture' }), { status: 401 })
  ctx.env.IDENTITY_SHARED_WRITE_PHASE = 'off'
  assert.equal((await authenticate(ctx)).id, 7)
})

test('idempotent Identity logout also revokes old Redis sessions in shared mode', async t => {
  const { ctx, call, response, fetch } = fixture(t)
  ctx.env.AUTH_PROVIDER = 'identity'
  response.data = { success: true, revoked: true }
  let revocations = 0
  ctx.redis = { eval: async (_, count, key, hash) => {
    if (key.startsWith('rate_limit:')) return [1, 1, now() + 60, 60]
    if (key === 'refresh_token') return hash === digest('old') ? ['id','3','key',hash] : []
    assert.equal(key, 'refresh_token:a:3')
    assert.equal(hash, digest('old'))
    return ++revocations
  } }
  const logout = refreshToken => call('POST', '/v1/auth/logout', { refreshToken })
  assert.equal((await logout('old')).revoked, true)
  assert.equal(revocations, 1)
  ctx.env.IDENTITY_SHARED_WRITE_PHASE = 'off'
  await logout('old')
  assert.equal(revocations, 1)
  ctx.env.IDENTITY_SHARED_WRITE_PHASE = 'accounts'
  fetch.mock.mockImplementation(async () => { throw new Error('offline') })
  await logout('old')
  assert.equal(revocations, 2)
  await assert.rejects(logout('identity'), { status: 503 })
})

test('legacy refresh touches only the verified account, then rechecks status before rotating Redis', async t => {
  const { ctx, call, requests, response } = fixture(t)
  await tokens(t, ctx)
  let rotates = 0
  ctx.redis.eval = async (_, count, key, id, hash, priorHash, version) => {
    if (key.startsWith('rate_limit:')) return [1, 1, now() + 60, 60]
    if (id === digest('fixture')) return ['id','3','key',id,'user_id','7']
    assert.deepEqual([count, id, hash, priorHash, version], [2, 'auth:session-version:v1:7', '3', digest('fixture'), 0])
    return ++rotates
  }
  const refresh = () => call('POST', '/v1/auth/refresh', { refreshToken: 'fixture', id: 99 })
  response.status = 503
  await assert.rejects(refresh(), { status: 503 })
  assert.equal(rotates, 0)
  response.status = 200
  assert.ok((await refresh()).token.refreshToken)
  assert.equal(rotates, 1)
  for (const request of requests) {
    assert.deepEqual(request.body, { action: 'v1/auth/touch', body: { id: 7 }, params: {} })
    assert.equal(request.headers.has('authorization'), false)
    assert.equal(request.headers.has('idempotency-key'), false)
    assert.equal(request.headers.get('x-identity-internal-token'), 'iam-fixture')
  }
  let calls = 0
  ctx.db.one = async () => ({ id: 7, status: calls++ ? 0 : 10 })
  await assert.rejects(refresh(), { status: 401 })
  assert.equal(rotates, 1)
  assert.equal(ctx.db.transaction.mock.callCount(), 0)
})
