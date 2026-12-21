import { test } from 'node:test'
import assert from 'node:assert/strict'
import { generateKeyPairSync } from 'node:crypto'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { decodeJwt } from 'jose'
import { Redis } from 'ioredis'
import { authenticate, can, routes } from '../src/identity/index.js'
import { accessToken, requireCredentials, revokeUserSessions } from '../src/identity/auth.js'
import { claimCode, codeSettings, normalizeCode, resolveCode } from '../src/identity/codes.js'
import { digest, hashPassword, localDate, now, passwordErrors } from '../src/identity/common.js'
import { error } from '../src/http.js'

async function keys(t) {
  const dir = await mkdtemp(join(tmpdir(), 'xrugc-identity-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const pair = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  const env = { JWT_KEY: join(dir, 'key.pem'), JWT_PUB_KEY: join(dir, 'pub.pem') }
  await writeFile(env.JWT_KEY, pair.privateKey.export({ type: 'sec1', format: 'pem' }), { mode: 0o600 })
  await writeFile(env.JWT_PUB_KEY, pair.publicKey.export({ type: 'spki', format: 'pem' }))
  return env
}

const context = () => ({
  error, header() {}, status(code) { this.code = code }, req: { headers: { host: 'localhost' } },
  ip: '127.0.0.1', query: {}, params: {}, body: {}, env: {},
})

test('Yii access token roundtrip, expiry, key mismatch and device restrictions', async t => {
  const ctx = context()
  ctx.env = await keys(t)
  const user = { id: 34, status: 10 }
  const roles = []
  ctx.db = {
    one: async sql => sql.includes('device_sn') ? { enabled: 0, device_uuid: 'simulator' } : { ...user },
    query: async () => roles,
  }
  const bearer = token => { ctx.req.headers.authorization = 'Bearer ' + token; return authenticate(ctx) }
  const token = await accessToken(ctx, user)
  const payload = decodeJwt(token)
  assert.equal(payload.exp - payload.iat, 10800)
  assert.equal(payload.uid, 34)
  assert.equal(payload.sub, '34')
  assert.equal((await bearer(token)).id, 34)
  assert.equal(await bearer(await accessToken(ctx, user, 't', now() - 10900)), null)
  assert.equal(await bearer(await accessToken(ctx, { ...user, authContext: { auth_method: 'device_sn' } })), null)
  const sn = await accessToken(ctx, { ...user, authContext: { auth_method: 'device_sn', device_sn_id: 3 } })
  ctx.user = await bearer(sn)
  assert.throws(() => requireCredentials(ctx), { status: 403 })
  roles.push({ item_name: 'manager' })
  assert.equal(await bearer(sn), null)
  ctx.env = await keys(t)
  assert.equal(await bearer(token), null)
})

test('device access and legacy refresh deny elevated assignments from either role view', async t => {
  const ctx = context()
  ctx.env = await keys(t)
  const user = { id: 34, status: 10, authContext: { auth_method: 'device_sn', device_sn_id: 3 } }
  ctx.req.headers.authorization = 'Bearer ' + await accessToken(ctx, user)
  ctx.body = { refreshToken: 'fixture' }
  let roleView = []
  let assigned = []
  ctx.db = {
    one: async sql => sql.includes('device_sn') ? { enabled: 1, device_uuid: 'simulator' } : { id: 34, status: 10 },
    query: async sql => sql.includes('LEFT JOIN') ? assigned : roleView,
    transaction: t.mock.fn(() => assert.fail('No refresh write is allowed')),
  }
  ctx.redis = { eval: async (_, count, key, hash) => {
    if (key.startsWith('rate_limit:')) return [1, 1, now() + 60, 60]
    assert.equal(key, 'refresh_token')
    assert.equal(hash, digest(ctx.body.refreshToken))
    return ['id', '1', 'key', hash, 'user_id', '34', 'auth_method', 'device_sn', 'device_sn_id', '3']
  } }
  for (const name of ['RoOt', ' ADMIN ', 'Manager', ' rÖöt ', 'ＲＯＯＴ', 'aDmıN', 'Mánagér']) {
    for (const view of ['role', 'assignment', 'canonical']) {
      roleView = [{ item_name: view === 'role' ? name : 'user' }]
      assigned = [{ item_name: view === 'assignment' ? name : 'user', role_name: view === 'canonical' ? name : null }]
      assert.equal(await authenticate(ctx), null)
      await assert.rejects(routes['v1/auth/refresh'](ctx), {
        status: 401, message: 'Device SN authorization is unavailable or invalid.',
      })
    }
  }
  assert.equal(ctx.db.transaction.mock.callCount(), 0)
  roleView = [{ item_name: 'user' }]
  assigned = [...roleView, { item_name: '@manager/*' }]
  assert.equal((await authenticate(ctx)).id, 34)
  // The original checks passed. Simulate an elevation while the profile
  // was being saved, before the replacement refresh token is issued.
  ctx.db.transaction = async work => {
    await work({ one: async () => ({ username: 'fixture', id: 34 }), query: async () => {} })
    assigned.push({ item_name: ' ADMIN ' })
  }
  await assert.rejects(routes['v1/auth/refresh'](ctx), {
    status: 401, message: 'Device SN authorization is unavailable or invalid.',
  })
})

test('Identity transport failure never downgrades login or an explicit SN refusal to local authentication', async t => {
  const ctx = context()
  ctx.env = { AUTH_PROVIDER: ' Identity ', IDENTITY_AUTH_BASE_URL: 'https://identity.example.test' }
  ctx.body = { username: 'fixture', password: 'synthetic' }
  ctx.redis = { eval: async (_, count, key) => {
    assert.ok(key.startsWith('rate_limit:'))
    return [1, 1, now() + 60, 60]
  } }
  const fetch = t.mock.method(globalThis, 'fetch', async () => { throw new Error('unreachable') })
  await assert.rejects(routes['v1/auth/login'](ctx), { status: 503, message: 'Identity provider is unavailable.' })
  ctx.body = { refreshToken: 'fixture' }
  fetch.mock.mockImplementation(async () => Response.json({ code: 'DEVICE_SN_ACCOUNT_INELIGIBLE' }, { status: 401 }))
  await assert.rejects(routes['v1/auth/refresh'](ctx), {
    status: 401, message: 'Identity provider rejected device authorization.',
  })
  fetch.mock.mockImplementation(async () => Response.json({}, { status: 503 }))
  ctx.env.IDENTITY_AUTH_LEGACY_REFRESH_FALLBACK = 'false'
  await assert.rejects(routes['v1/auth/refresh'](ctx), { status: 500, message: 'Identity provider server error.' })
  assert.equal(fetch.mock.callCount(), 3)
})

test('mdm advanced RBAC route names, parent rules, cycles and unrelated wildcard', async () => {
  const ctx = context()
  ctx.user = { id: 34, roles: ['user'] }
  let ruleName
  ctx.db = {
    query: async (_, [names, id]) => {
      assert.equal(id, '34')
      if (!names.includes('@restful/v1/verse/*')) return [{ name: '/*', item_name: '/*' }]
      assert.deepEqual(names, ['@restful/v1/verse/view', '@restful/v1/verse/*', '@restful/v1/*', '@restful/*', '/*'])
      return [{ name: '@restful/v1/verse/*', parent: 'author' }, { name: 'author', rule_name: ruleName, parent: 'user' },
        { name: 'user', item_name: 'user', parent: 'author' }]
    },
  }
  assert.equal(await can(ctx, '/v1/verse/view'), true)
  ruleName = 'unimplemented_rule'
  assert.equal(await can(ctx, '/v1/verse/view'), false)
  assert.equal(await can(ctx, 'root'), false)
})

test('QR code namespaces and storage modes fail closed', async () => {
  assert.deepEqual(normalizeCode('https://site/?web_abc&x=3'), { wrapped: true, key: 'abc' })
  assert.throws(() => codeSettings({ LOGIN_CODE_WRITE_MODE: 'redis' }))
  const ctx = context()
  ctx.env = { LOGIN_CODE_READ_MODE: 'redis-first', LOGIN_CODE_WRITE_MODE: 'dual' }
  const settings = codeSettings(ctx.env)
  assert.equal(settings.fingerprint, digest('login-code-v1\nauth:login-code:v1\n60\n300'))
  assert.throws(() => codeSettings({ ...ctx.env, LOGIN_CODE_PROTOCOL_FINGERPRINT: '' }))
  const time = () => [now(), 0]
  const chain = { get: () => chain, pttl: () => chain, time: () => chain,
    exec: async () => [[null, '{}'], [null, 290000], [null, time()]] }
  ctx.redis = { time, multi: () => chain }
  let fallback = false
  ctx.db = { one: async sql => { if (sql.includes('user_linked')) fallback = true; return { ms: Date.now() } } }
  await assert.rejects(resolveCode(ctx, 'test'), { status: 503 })
  assert.equal(fallback, false)
})

test('user, password, internal identity and retired SN boundaries', async () => {
  assert.equal(localDate(0), '1970-01-01 08:00:00')
  assert.ok(passwordErrors('Abcde!21', { email: 'abcde@example.invalid' }).length)
  assert.ok(passwordErrors('Password123!').length)
  const ctx = context()
  await assert.rejects(routes['v1/internal-identity/revoke-sessions'](ctx), { status: 404 })
  ctx.env.IDENTITY_ACCOUNT_INTERNAL_TOKEN = 'local'
  await assert.rejects(routes['v1/internal-identity/revoke-sessions'](ctx), { status: 403 })
  assert.throws(() => routes['v1/auth/sn-login'](ctx), { status: 410 })
  assert.equal((await routes['v1/wechat/login'](ctx)).code, 'FEATURE_DISABLED')
  assert.equal(ctx.code, 403)
})

// Opt in only against the temporary parity container. DB 12 must be empty.
test('real Redis Yii hash/list records, concurrent rotation, logout and QR expiry', {
  skip: process.env.TEST_IDENTITY_REDIS !== '1',
}, async t => {
  const redis = new Redis({ host: '127.0.0.1', port: Number(process.env.TEST_IDENTITY_REDIS_PORT || 18327), db: 12, maxRetriesPerRequest: 1 })
  t.after(() => redis.disconnect())
  assert.equal(await redis.dbsize(), 0)
  const ctx = context()
  ctx.redis = redis
  ctx.env = await keys(t)
  const user = { id: 14, status: 10, username: 'fixture' }
  const hash = await hashPassword('Fake1234!')
  ctx.db = { one: async () => ({ ...user, password_hash: hash }), query: async () => [], transaction(work) { return work(this) } }
  ctx.body = { username: user.username, password: 'Fake1234!' }
  const { token } = await routes['v1/auth/login'](ctx)
  assert.equal(token.refreshToken.length, 64)
  assert.equal(await redis.hget('refresh_token:a:1', 'key'), digest(token.refreshToken))
  assert.equal(await redis.hget('refresh_token:a:1', 'session_id'), decodeJwt(token.accessToken).session_id)
  assert.deepEqual(await redis.lrange('refresh_token', 0, -1), ['1'])
  ctx.body = { refreshToken: token.refreshToken }
  const results = await Promise.allSettled([routes['v1/auth/refresh'](ctx), routes['v1/auth/refresh'](ctx)])
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1)
  assert.equal(results.find(r => r.status === 'rejected').reason.status, 401)
  const next = results.find(r => r.status === 'fulfilled').value.token
  ctx.body = { refreshToken: next.refreshToken }
  assert.equal((await routes['v1/auth/logout'](ctx)).revoked, true)
  await assert.rejects(routes['v1/auth/refresh'](ctx), { status: 401 })
  ctx.env.LOGIN_CODE_READ_MODE = 'redis'
  ctx.env.LOGIN_CODE_WRITE_MODE = 'redis'
  ctx.user = user
  const issued = await routes['v1/tools/user-linked'](ctx)
  assert.equal((await resolveCode(ctx, issued.key)).user_id, user.id)
  const key = 'auth:login-code:v1:code:' + digest(issued.key)
  await redis.pexpire(key, 239999)
  assert.equal((await resolveCode(ctx, issued.key)).expires_in, 0)
  ctx.env.IDENTITY_SHARED_WRITE_PHASE = 'accounts'
  const issue = () => routes['v1/tools/user-linked'](ctx)
  ctx.req.headers.authorization = 'Bearer ' + token.accessToken
  ctx.user = await authenticate(ctx)
  assert.equal(ctx.user.sessionVersion, 0)
  const stale = await issue()
  const version = 'auth:session-version:v1:14'
  assert.equal(await redis.get('auth:login-code:version:v1:' + digest(stale.key)), '0')
  await revokeUserSessions(ctx, 14)
  assert.equal(await redis.get(version), '1')
  assert.equal(await redis.ttl(version), -1)
  assert.equal(await claimCode(ctx, stale.key, await resolveCode(ctx, stale.key)), false)
  assert.equal(await authenticate(ctx), null)
  await assert.rejects(issue(), { status: 503 })
  ctx.req.headers.authorization = 'Bearer ' + await accessToken(ctx, user)
  ctx.user = await authenticate(ctx)
  assert.equal(ctx.user.sessionVersion, 1)
  const current = await issue()
  assert.equal(await redis.get('auth:login-code:version:v1:' + digest(current.key)), '1')
  assert.equal(await claimCode(ctx, current.key, await resolveCode(ctx, current.key)), true)
  assert.equal(await claimCode(ctx, current.key, await resolveCode(ctx, current.key)), false)
  await redis.del(version, ...[stale,current].flatMap(({key}) =>
    ['v1:code', 'version:v1', 'claimed:v1'].map(s => 'auth:login-code:' + s + ':' + digest(key))))
  await redis.del(key, 'auth:login-code:v1:issue-rate:user-linked-issue:user_14',
    'rate_limit:login:127.0.0.1', 'rate_limit:ip:127.0.0.1', 'refresh_token', 'refresh_token:s:id')
})
