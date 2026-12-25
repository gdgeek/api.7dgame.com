import assert from 'node:assert/strict'
import { generateKeyPairSync } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { once } from 'node:events'
import test from 'node:test'
import { decodeJwt } from 'jose'
import { application } from '../src/app.js'
import { error } from '../src/http.js'
import { miniLoginEnabled, miniLoginRoutes } from '../src/identity/mini-login.js'
import { deployment } from '../src/platform.js'

const origin = 'https://www.bujiaban.com'
const unionid = 'union_fake_abcdefghijklmnopq'
const code = 'fixture-123'
const configuration = {
  ENABLE_WECHAT_MINI_LOGIN: 'true', WECHAT_MINI_UNION_VERIFIED: 'true',
  WECHAT_MINI_APP_ID: 'wx0000000000000001', WECHAT_MINI_SECRET: 'example-credential',
}
const image = 'data:image/png;base64,ZmFrZQ=='
const expired = { status: 'expired' }

function fixture() {
  const values = new Map()
  const env = { ...configuration }
  let issued = 0
  const redis = {
    async get(key) { return values.get(key) ?? null },
    async pttl(key) { return values.has(key) ? 141000 : -2 },
    async set(key, raw, unit, seconds, policy) {
      assert.deepEqual([unit, seconds, policy], ['EX', 180, 'NX'])
      if (values.has(key)) return null
      values.set(key, raw)
      return 'OK'
    },
    async eval(lua, n, key, before, after) {
      if (key.startsWith('rate_limit:')) return [1,1,60,60]
      if (key === 'refresh_token') return ++issued
      assert.equal(n, 1)
      assert.match(lua, /PTTL/)
      if (values.get(key) !== before) return 0
      if (after) values.set(key, after)
      else values.delete(key)
      return 1
    },
  }
  const row = { id: 81, user_id: 73, openid: 'official-account', unionid }
  const db = {
    async query(sql) { assert.match(sql, /^SELECT /); return [row] },
    async one(sql) { assert.match(sql, /u.status=10/); return { id: 73 } },
  }
  const miniWechatClient = {
    async image(scene) { assert.match(scene, /^w_[a-f0-9]{30}$/); return image },
    async identity() { return { openid: 'different-openid', unionid } },
  }
  const services = { redis, db, miniWechatClient, env }
  const call = (action, body = {}, site = origin) => miniLoginRoutes['v1/wechat/mini/' + action]({
    ...services, body, req: { url: '/', headers: { origin: site, host: 'api.example' } },
    ip: '127.0.0.1', error, header() {}, status() {},
  })
  return { ...services, values, row, call, issued: () => issued }
}

test('both explicit gates, separate mini credentials and a known version are required', async () => {
  const { env, call } = fixture()
  assert.equal(deployment({ env, header() {} }).features.wechatMiniLogin, true)
  for (const override of [{ ENABLE_WECHAT_MINI_LOGIN: '' }, { WECHAT_MINI_UNION_VERIFIED: 'false' },
    { WECHAT_MINI_SECRET: '' }, { WECHAT_MINI_VERSION: 'test' }, { WECHAT_APP_ID: env.WECHAT_MINI_APP_ID },
    { WECHAT_MINI_APP_ID: 'invalid' }]) {
    assert.equal(miniLoginEnabled({ ...env, ...override }), false)
  }
  for (const site of ['', 'https://bujiaban.com.evil.invalid', 'http://bujiaban.com', 'http://localhost:3001']) {
    await assert.rejects(call('start', {}, site), { status: 403 })
  }
  env.ENABLE_WECHAT_MINI_LOGIN = 'off'
  for (const action of ['start', 'poll', 'cancel', 'inspect', 'confirm']) {
    await assert.rejects(call(action), { status: 403 })
  }
})

test('only a preview build may pair with the development site, never a production browser or ticket', async () => {
  const development = 'https://d.dev.xrugc.com'
  const { call, env, miniWechatClient } = fixture()
  const release = await call('start')
  await assert.rejects(call('start', {}, development), { status: 403 })
  for (const version of ['develop', 'trial']) {
    env.WECHAT_MINI_VERSION = version
    for (const site of [origin, 'https://bujiaban.com', 'http://d.dev.xrugc.com', development + '.example']) {
      await assert.rejects(call('start', {}, site), { status: 403 })
    }
    await assert.rejects(call('inspect', { scene: release.scene }), { status: 400 })
    miniWechatClient.image = async scene => { assert.match(scene, /^t_[a-f0-9]{30}$/); return image }
    const session = await call('start', {}, development)
    const { scene } = session
    const review = await call('inspect', { scene })
    assert.equal(review.site, 'd.dev.xrugc.com')
    await assert.rejects(call('poll', session, origin), { status: 403 })
    assert.deepEqual(await call('poll', session, development), { status: 'scanned' })
    assert.deepEqual(await call('cancel', session, development), expired)
    env.WECHAT_MINI_VERSION = 'release'
    await assert.rejects(call('inspect', { scene }), { status: 400 })
  }
})

test('browser possession, exact origin, cancellation and expiry are independent of scene knowledge', async () => {
  const { call, values } = fixture()
  const start = await call('start')
  const { scene, browserKey, checkNumber } = start
  assert.equal(start.expiresIn, 180)
  assert.match(checkNumber, /^\d{6}$/)
  assert.ok(![...values.values()][0].includes(browserKey))
  assert.deepEqual(await call('poll', { scene, browserKey }), { status: 'pending' })
  const review = await call('inspect', { scene })
  const { phoneKey } = review
  assert.match(phoneKey, /^[A-Za-z0-9_-]{43}$/)
  assert.ok(![...values.values()][0].includes(phoneKey))
  assert.deepEqual(review, { status: 'scanned', site: 'www.bujiaban.com', checkNumber, expiresIn: 141, phoneKey })
  assert.deepEqual(await call('inspect', { scene, phoneKey }), review)
  assert.deepEqual(await call('inspect', { scene }), expired)
  assert.deepEqual(await call('inspect', { scene, phoneKey: browserKey }), expired)
  assert.deepEqual(await call('poll', { scene, browserKey: phoneKey }), expired)
  assert.deepEqual(await call('poll', { scene }), expired)
  assert.deepEqual(await call('cancel', { scene, browserKey }, 'https://bujiaban.com'), expired)
  assert.deepEqual(await call('poll', { scene, browserKey: 'wrong' }), expired)
  assert.deepEqual(await call('poll', { scene, browserKey }), { status: 'scanned' })
  assert.deepEqual(await call('cancel', { scene, browserKey }), expired)
  assert.deepEqual(await call('confirm', { scene, code, phoneKey, approved: true, checkNumber }), expired)
  assert.deepEqual(await call('inspect', { scene }), expired)
  await assert.rejects(call('inspect', { scene: [scene] }), { status: 400 })
})

async function decision(call, { scene, checkNumber }) {
  const review = await call('inspect', { scene })
  assert.equal(review.checkNumber, checkNumber)
  return { scene, checkNumber, phoneKey: review.phoneKey, approved: true, code }
}

test('only the original scanner can approve or cancel with the six digits, never leaking phone credentials', async () => {
  const { call, miniWechatClient, issued } = fixture()
  let exchanges = 0
  miniWechatClient.identity = async () => { exchanges++; return { unionid } }
  const start = await call('start')
  const { scene, checkNumber } = start
  await assert.rejects(call('inspect', { scene: 'a'.repeat(32) }), { status: 400 })
  assert.deepEqual(await call('confirm', { scene, approved: true, checkNumber, code }), expired)
  const scans = await Promise.all([call('inspect', { scene }), call('inspect', { scene })])
  assert.deepEqual(scans.map(x => x.status).sort(), ['expired', 'scanned'])
  const { phoneKey } = scans.find(x => x.phoneKey)
  const cancel = { scene, checkNumber, phoneKey, approved: false }
  for (const wrong of [{ phoneKey: start.browserKey }, { checkNumber: '0000' }, { checkNumber: +checkNumber },
    { checkNumber: checkNumber === '000000' ? '111111' : '000000' }]) {
    assert.deepEqual(await call('confirm', { ...cancel, ...wrong }), expired)
    assert.deepEqual(await call('confirm', { ...cancel, approved: true, code, ...wrong }), expired)
  }
  for (const bad of [{ approved: undefined }, { approved: 'false' }, { approved: true }, { code }]) {
    await assert.rejects(call('confirm', { ...cancel, ...bad }), { status: 400 })
  }
  assert.deepEqual(await call('confirm', cancel), { status: 'cancelled' })
  assert.deepEqual(await call('confirm', { ...cancel, approved: true, code }), expired)
  assert.deepEqual(await call('poll', start), { status: 'cancelled' })
  assert.deepEqual(await call('poll', start), expired)
  assert.equal(exchanges, 0)
  assert.equal(issued(), 0)
})

test('browser cancellation survives both a concurrent scan and confirmation', async () => {
  const { call, redis, issued } = fixture()
  const start = await call('start')
  const compare = redis.eval
  let data
  redis.eval = async (...args) => {
    if (args[4] === '') {
      if (!data) data = await decision(call, start)
      else if (data.code) {
        await call('confirm', data)
        delete data.code
      }
    }
    return compare(...args)
  }
  assert.deepEqual(await call('cancel', start), expired)
  assert.deepEqual(await call('poll', start), expired)
  assert.equal(issued(), 0)
})

test('a late exchange cannot resurrect a cancelled or expired scene', async () => {
  const { call, miniWechatClient } = fixture()
  const start = await call('start')
  miniWechatClient.identity = async () => {
    await call('cancel', start)
    return { unionid }
  }
  assert.deepEqual(await call('confirm', await decision(call, start)), expired)
  assert.deepEqual(await call('poll', start), expired)
})

test('missing, colliding, disabled and unbound users must use fallback without registration', async () => {
  for (const mode of ['absent','differentCase','noRecord','duplicate','inactive','unbound']) {
    const { call, db, row, miniWechatClient, issued } = fixture()
    if (mode === 'absent') miniWechatClient.identity = async () => ({ openid: row.openid })
    if (mode === 'differentCase') row.unionid = unionid.toUpperCase()
    if (mode === 'noRecord') db.query = async () => []
    if (mode === 'duplicate') db.query = async () => [row, row]
    if (mode === 'inactive') db.one = async () => null
    if (mode === 'unbound') row.user_id = null
    const start = await call('start')
    const body = { ...await decision(call, start), unionid, user_id: 73 }
    assert.deepEqual(await call('confirm', body), { status: 'fallback' }, mode)
    assert.deepEqual(await call('poll', start), { status: 'fallback' }, mode)
    assert.deepEqual(await call('poll', start), expired)
    assert.equal(issued(), 0)
  }
})

test('reassignment or revocation after phone confirmation prevents issuance', async () => {
  for (const change of ['openid', 'unionid', 'user_id', 'revoked', 'disabled']) {
    const { call, db, row, values, env } = fixture()
    if (change === 'revoked') env.IDENTITY_SHARED_WRITE_PHASE = 'access'
    const start = await call('start')
    assert.deepEqual(await call('confirm', await decision(call, start)), { status: 'confirmed' })
    assert.ok(![...values.values()][0].includes(unionid))
    if (change === 'revoked') values.set('auth:session-version:v1:73', '1')
    else if (change === 'disabled') db.one = async () => null
    else row[change] = 'changed'
    assert.deepEqual(await call('poll', start), { status: 'fallback' })
  }
})

test('concurrent phone confirmations and browser polls deliver one existing account session', async t => {
  const { call, env, issued } = fixture()
  const dir = await mkdtemp(join(tmpdir(), 'mini-keys-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  env.JWT_KEY = join(dir,'key.pem')
  await writeFile(env.JWT_KEY, generateKeyPairSync('ec', { namedCurve:'prime256v1' }).privateKey.export({ type:'sec1', format:'pem' }), { mode: 0o600 })
  const start = await call('start')
  const body = await decision(call, start)
  const confirm = () => call('confirm', body)
  const results = await Promise.all([confirm(), confirm()])
  assert.deepEqual(results.map(x => x.status).sort(), ['confirmed', 'expired'])
  assert.ok(results.every(x => !x.token))
  assert.deepEqual(await call('poll', { scene: start.scene, browserKey: 'wrong' }), expired)
  const polls = await Promise.all([call('poll', start),call('poll', start)])
  assert.deepEqual(polls.map(x => x.status).sort(), ['confirmed','expired'])
  assert.equal(issued(), 1)
  assert.equal(decodeJwt(polls.find(p => p.token).token.accessToken).uid, 73)
})

test('provider and store errors never disclose credentials or fall back to local authentication', async () => {
  const { call, miniWechatClient, redis } = fixture()
  const start = await call('start')
  miniWechatClient.identity = async () => { throw new Error('sensitive') }
  await assert.rejects(call('confirm', await decision(call, start)), { status: 503, message: '微信登录暂时不可用' })
  assert.deepEqual(await call('poll', start), { status: 'scanned' })
  redis.get = async () => { throw new Error('private') }
  await assert.rejects(call('poll', start), { status: 503, message: 'Login storage temporarily unavailable.' })
})

test('HTTP contract accepts small JSON POST requests and never receives query credentials', {
  skip: process.env.XRUGC_PROVIDERS_LOOPBACK !== '1',
}, async t => {
  const server = application(fixture())
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise(resolve => server.close(resolve)))
  const url = 'http://127.0.0.1:' + server.address().port + '/v1/wechat/mini/start'
  const headers = { origin, 'content-type':'application/json' }
  const response = await fetch(url, { method:'POST', headers, body:'{}' })
  assert.equal(response.status, 200)
  assert.match(response.headers.get('cache-control'), /no-store/)
  assert.equal((await response.json()).image, image)
  assert.equal((await fetch(url)).status, 404)
  assert.equal((await fetch(url, { method:'POST', headers:{origin}, body:'{}' })).status, 415)
  assert.equal((await fetch(url, { method:'POST', headers, body:'x'.repeat(2049) })).status, 413)
  assert.equal((await fetch(url + '?code=invalid', { method:'POST', headers, body:'{}' })).status, 400)
})
