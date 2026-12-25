import assert from 'node:assert/strict'
import { generateKeyPairSync } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { decodeJwt, SignJWT } from 'jose'
import { application } from '../src/app.js'
import { miniLoginEnabled } from '../src/identity/mini-login.js'

const loopback = { skip: process.env.XRUGC_PROVIDERS_LOOPBACK !== '1' }
const env = {
  AUTH_PROVIDER: 'identity', ENABLE_WECHAT_MINI_LOGIN: 'true', WECHAT_MINI_UNION_VERIFIED: 'true',
  WECHAT_MINI_APP_ID: 'wx0000000000000001', WECHAT_MINI_SECRET: 'fixture-credential',
  IDENTITY_TOKEN_ISSUANCE_INTERNAL_API_TOKEN: 'fixture-issue-only',
  IDENTITY_AUTH_LEGACY_REFRESH_FALLBACK: 'true',
}
const issuePath = '/internal/auth/issue-user-token'
const prefix = '/v1/wechat/mini/'
const unionid = 'fixture_union_123456789'

test('Identity mini login stays hidden without the issuance endpoint and internal credential', () => {
  const ready = { ...env, IDENTITY_AUTH_BASE_URL: 'http://127.0.0.1' }
  assert.equal(miniLoginEnabled(ready), true)
  assert.equal(miniLoginEnabled(env), false)
  assert.equal(miniLoginEnabled({ ...ready, IDENTITY_TOKEN_ISSUANCE_INTERNAL_API_TOKEN: '' }), false)
})

async function listen(t, server) {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise(resolve => server.close(resolve)))
  return 'http://127.0.0.1:' + server.address().port
}

async function fixture(t, phase, mode = 'ok') {
  const dir = await mkdtemp(join(tmpdir(), 'mini-identity-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const pair = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  const config = { ...env, IDENTITY_SHARED_WRITE_PHASE: phase,
    JWT_KEY: join(dir, 'private.pem'), JWT_PUB_KEY: join(dir, 'public.pem') }
  // A working local key makes an accidental fallback observable even when Identity refuses.
  await writeFile(config.JWT_KEY, pair.privateKey.export({ type: 'sec1', format: 'pem' }), { mode: 0o600 })
  await writeFile(config.JWT_PUB_KEY, pair.publicKey.export({ type: 'spki', format: 'pem' }))

  const sql = new DatabaseSync(':memory:')
  t.after(() => sql.close())
  sql.exec('CREATE TABLE user(id INTEGER PRIMARY KEY, status INTEGER, wx_openid TEXT);' +
    'CREATE TABLE wx(user_id INTEGER, wx_openid TEXT);' +
    'CREATE TABLE wechat(id INTEGER PRIMARY KEY, user_id INTEGER, openid TEXT, unionid TEXT UNIQUE);' +
    'CREATE TABLE auth_item(name TEXT, type INTEGER);' +
    'CREATE TABLE auth_assignment(user_id TEXT, item_name TEXT);' +
    'INSERT INTO user VALUES(73, 10, NULL), (74, 10, NULL);')
  sql.prepare("INSERT INTO wechat VALUES(4, 73, 'official', ?)").run(unionid)
  const db = {
    async one(query, args) { return sql.prepare(query).get(...args) },
    async query(query, args) { return sql.prepare(query).all(...args) },
  }
  const cache = new Map([['auth:session-version:v1:73', '3']])
  let localIssues = 0
  const redis = {
    async get(key) { return cache.get(key) ?? null },
    async pttl(key) { return cache.has(key) ? 160000 : -2 },
    async set(key, raw) { cache.set(key, raw); return 'OK' },
    async eval(lua, count, key, before, after) {
      if (key.startsWith('rate_limit:')) return [1, 1, 60, 60]
      if (key === 'refresh_token') {
        // Shared logout can also look up a legacy session, without creating one.
        if (lua.includes('INCR')) return ++localIssues
        return []
      }
      if (cache.get(key) !== before) return 0
      if (after) cache.set(key, after)
      else cache.delete(key)
      return 1
    },
  }
  const calls = []
  let current
  const provider = await listen(t, createServer(async (req, res) => {
    let text = ''
    for await (const chunk of req) text += chunk
    const body = JSON.parse(text)
    calls.push({ path: req.url, body, internal: req.headers['x-identity-internal-token'] })
    const send = (status, data) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(data))
    if (req.url === issuePath) {
      if (mode === 'denied') return send(401, { code: 'REJECTED' })
      if (mode === 'failure') return send(503, { code: 'UNAVAILABLE' })
      if (mode === 'disconnect') return res.destroy()
      if (mode === 'disabled') sql.exec('UPDATE user SET status=0 WHERE id=73')
    } else {
      if (!current || body.refreshToken !== current) return send(401, { code: 'INVALID_REFRESH_TOKEN' })
      if (req.url === '/v1/auth/logout') {
        current = undefined
        return send(200, { success: true, revoked: true })
      }
      if (req.url !== '/v1/auth/refresh') return send(404, {})
    }
    const uid = mode === 'wrong-user' ? 74 : 73
    const version = phase === 'off' ? undefined : mode === 'stale' ? 2 : 3
    const accessToken = await new SignJWT({ uid, session_version: version })
      .setProtectedHeader({ alg: 'ES256' }).setSubject(String(uid)).setJti(String(calls.length))
      .setIssuedAt().setExpirationTime('5m').sign(pair.privateKey)
    current = 'identity-session-' + calls.length
    send(200, { success: true, token: {
      token: accessToken, accessToken, refreshToken: current, expires: new Date(Date.now() + 300000).toISOString(),
    } })
  }))
  config.IDENTITY_AUTH_BASE_URL = provider
  const api = await listen(t, application({
    db, redis, env: config, miniWechatClient: {
      async image() { return 'data:image/png;base64,ZmFrZQ==' },
      async identity() { return { openid: 'mini', unionid } },
    },
  }))
  const localFetch = globalThis.fetch
  t.mock.method(globalThis, 'fetch', (url, options) => {
    if (![api, provider].includes(new URL(url).origin) || !['manual', 'error'].includes(options.redirect)) {
      throw new Error('Only the two local test listeners may be contacted.')
    }
    return localFetch(url, options)
  })
  async function post(path, body, expected = 200) {
    const response = await fetch(api + path, {
      method: 'POST', redirect: 'error', body: JSON.stringify(body),
      headers: { 'content-type': 'application/json', origin: 'https://bujiaban.com' },
    })
    assert.equal(response.status, expected, path)
    return response.json()
  }
  const { scene, browserKey } = await post(prefix + 'start', {})
  const { checkNumber, phoneKey } = await post(prefix + 'inspect', { scene })
  assert.deepEqual(await post(prefix + 'confirm', {
    scene, checkNumber, phoneKey, approved: true, code: 'test-code',
  }), { status: 'confirmed' })
  assert.equal(calls.length, 0)
  const poll = status => post(prefix + 'poll', { scene, browserKey }, status)
  return { calls, poll, post, localIssues: () => localIssues }
}

for (const phase of ['off', 'access']) {
  test('mini session issuance, rotation and logout share Identity in phase ' + phase, loopback, async t => {
    const { poll, calls, post, localIssues } = await fixture(t, phase)
    const login = await poll()
    assert.equal(login.status, 'confirmed')
    assert.deepEqual(Object.keys(login.token).sort(), ['accessToken', 'expires', 'refreshToken'])
    assert.equal(decodeJwt(login.token.accessToken).uid, 73)
    assert.deepEqual(await poll(), { status: 'expired' })
    const rotated = await post('/v1/auth/refresh', { refreshToken: login.token.refreshToken })
    assert.equal(decodeJwt(rotated.token.accessToken).uid, 73)
    assert.notEqual(rotated.token.accessToken, login.token.accessToken)
    assert.notEqual(rotated.token.refreshToken, login.token.refreshToken)
    const logout = await post('/v1/auth/logout', { refreshToken: rotated.token.refreshToken })
    assert.equal(logout.revoked, true)
    assert.deepEqual(calls, [
      { path: issuePath, internal: env.IDENTITY_TOKEN_ISSUANCE_INTERNAL_API_TOKEN,
        body: phase === 'off' ? { legacyUserId: 73 } : { legacyUserId: 73, sessionVersion: 3 } },
      { path: '/v1/auth/refresh', internal: undefined, body: { refreshToken: login.token.refreshToken } },
      { path: '/v1/auth/logout', internal: undefined, body: { refreshToken: rotated.token.refreshToken } },
    ])
    assert.equal(localIssues(), 0)
  })
}

for (const [mode, phase, status] of [
  ['wrong-user', 'off', 401], ['disabled', 'off', 401], ['disabled', 'access', 401],
  ['stale', 'access', 401], ['denied', 'off', 401], ['failure', 'off', 500], ['disconnect', 'off', 503],
]) {
  test('Identity ' + mode + ' in phase ' + phase + ' consumes the scene without local fallback', loopback, async t => {
    const { poll, calls, localIssues } = await fixture(t, phase, mode)
    const response = await poll(status)
    assert.equal(response.token, undefined)
    assert.deepEqual(await poll(), { status: 'expired' })
    assert.deepEqual(calls.map(call => call.path), [issuePath])
    assert.equal(localIssues(), 0)
  })
}
