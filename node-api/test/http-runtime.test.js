import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { request } from 'node:http'
import { application } from '../src/app.js'

const loopback = { skip: process.env.XRUGC_PROVIDERS_LOOPBACK !== '1', timeout: 15000 }
const origin = 'https://client.example'
const api = 'api.example'
async function fixture(t, overrides = {}) {
  const env = { CORS_ALLOWED_ORIGINS: origin, ENABLE_WECHAT_LOGIN: 'false', ...overrides }
  const server = application({ env })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise(resolve => server.close(resolve)))
  return (path, { method = 'GET', headers = {}, body, chunked } = {}) =>
    new Promise((resolve, reject) => {
      const req = request({
        hostname: '127.0.0.1', port: server.address().port, path, method, agent: false,
        headers: { host: api, ...headers }, signal: AbortSignal.timeout(3000),
      }, async res => {
        try {
          const data = []
          for await (const chunk of res) data.push(chunk)
          resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(data) })
        } catch (error) { reject(error) }
      })
      req.on('error', reject)
      if (chunked) {
        req.write(body.subarray(0, 16384))
        req.end(body.subarray(16384))
      } else req.end(body)
    })
}

test('serve just the six original public files by exact GET and HEAD paths', loopback, async t => {
  const probe = await fixture(t)
  const files = [
    ['/robots.txt', 'text/plain', '44f3f8eafdf064cf69acb05f23ee4dfc9ab5b3d67d81c64246bc29f7e438789a'],
    ['/.well-known/apple-app-site-association', 'application/json', 'a8d90300e7b7f088c510736dc0a8aa5a4ce2bbf409493feeed52fbc79d458fac'],
    ['/apple-app-site-association', 'application/json', 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'],
    ['/favicon.ico', 'image/x-icon', '66332859bd8e3441a019e073a318b62a47014ba244121301034b510dc7532271'],
    ['/css/site.css', 'text/css', 'de1be49782e0145465359e51099b7fe42cf5ccca1d42778923156ce6faf5b79c'],
    ['/Toolbar.js', 'application/javascript', '679872874b06580fbc7aee21e3fee157c5f40b82104000d43eafbc928ab44f7d'],
  ]
  for (const [path, mime, hash] of files) {
    const get = await probe(path + '?v=1')
    assert.equal(get.status, 200, path)
    assert.equal(get.headers['content-type'].split(';')[0], mime, path)
    assert.equal(createHash('sha256').update(get.body).digest('hex'), hash, path)
    const head = await probe(path, { method: 'HEAD' })
    assert.equal(head.status, 200, path)
    assert.equal(head.headers['content-length'], String(get.body.length), path)
    assert.equal(head.body.length, 0, path)
    assert.equal((await probe(path, { method: 'POST' })).status, 404, path)
  }
  for (const path of ['/phpinfo.php', '/db/baseline.sql', '/GIT_COMMIT', '/css/', '/%72obots.txt',
    '/toolbar.js', '/css/../robots.txt', '/css/%2e%2e/routes.json', '/index.php/robots.txt']) {
    assert.equal((await probe(path)).status, 404, path)
  }
})

test('retired admin hosts cannot reach API, CORS, static or session handlers', loopback, async t => {
  const probe = await fixture(t)
  for (const host of ['app.xrugc.com', 'APP.example:80', 'app.localhost.', 'app.other.example']) {
    for (const [method, path] of [['GET', '/health'], ['HEAD', '/robots.txt'], ['GET', '/v1/system/deployment'],
      ['OPTIONS', '/v1/auth/login'], ['POST', '/index.php/v1/auth/login'], ['GET', '/wechat/index']]) {
      const res = await probe(path, { method, headers: { host, origin, 'access-control-request-method': 'POST', 'x-forwarded-host': api } })
      assert.equal(res.status, 410, host + path)
      assert.equal(res.headers['cache-control'], 'no-store')
      assert.equal(res.headers['access-control-allow-origin'], undefined)
    }
  }
  for (const host of ['%61pp.example', 'api.example@app.example']) {
    assert.equal((await probe('/v1/system/deployment', { headers: { host } })).status, 400)
  }
})

test('main listener keeps preflights, login switches, compatible paths and authentication', loopback, async t => {
  const probe = await fixture(t)
  const preflight = await probe('/v1/auth/login', { method: 'OPTIONS', headers: {
    origin, 'access-control-request-method': 'POST', 'access-control-request-headers': 'Authorization, Idempotency-Key, X-API-Remote-Addr',
  } })
  assert.equal(preflight.status, 200)
  assert.equal(preflight.headers['access-control-allow-origin'], origin)
  assert.equal(preflight.headers['access-control-allow-headers'], 'Authorization, Idempotency-Key')
  const route = '/v1/system/deployment'
  const deployment = await probe(route, { headers: { origin: 'https://untrusted.example' } })
  assert.equal(deployment.status, 200)
  assert.equal(deployment.headers['access-control-allow-origin'], undefined)
  assert.deepEqual((await probe('/index.php' + route)).body, deployment.body)
  assert.equal((await probe('/v1/plugin/verify-token')).status, 401)
  assert.equal((await probe('/v1/wechat/qrcode')).status, 403)
  assert.equal((await probe('/v1/wechat/login', { method: 'POST' })).status, 403)
})

test('access logs contain only method, known route, status and elapsed time', loopback, async t => {
  const log = t.mock.method(console, 'log', () => {})
  const probe = await fixture(t, { API_ACCESS_LOG: '1' })
  const headers = { authorization: 'Bearer private-token', 'x-forwarded-for': '192.0.2.99' }
  await probe('/v1/system/deployment?token=hidden', { headers })
  await probe('/private-path?secret=hidden', { method: 'POST', body: 'private-body', headers })
  const records = log.mock.calls.map(call => {
    assert.equal(call.arguments.length, 1)
    const { durationMs, ...rest } = JSON.parse(call.arguments[0])
    assert.ok(Number.isInteger(durationMs) && durationMs >= 0)
    return rest
  })
  assert.deepEqual(records, [
    { method: 'GET', route: 'v1/system/deployment', status: 200 },
    { method: 'POST', route: null, status: 404 },
  ])
})

test('Task 5.1 limits fixed-length and chunked requests before dispatch', loopback, async t => {
  const probe = await fixture(t)
  for (const action of ['issue', 'claim', 'consume']) {
    const path = '/v1/task51/stage-b/' + action
    for (const chunked of [false, true]) {
      const result = await probe(path, { method: 'POST', body: Buffer.alloc(16385), chunked })
      assert.equal(result.status, 413)
      assert.equal(result.headers['cache-control'], 'no-store, private, max-age=0')
    }
    const disabled = await probe(path, { method: 'POST', body: Buffer.alloc(16384) })
    assert.equal(disabled.status, 404)
    assert.equal(disabled.headers['cache-control'], 'no-store, private, max-age=0')
    for (const blocked of ['/index.php' + path, path.replace('v1', '%761')]) {
      const result = await probe(blocked, { method: 'POST' })
      assert.equal(result.status, 404)
      assert.equal(result.headers['cache-control'], 'no-store, private, max-age=0')
    }
  }
})

test('Task 5.1 configuration with debug or non-production mode closes the listener to API traffic', loopback, async t => {
  for (const unsafe of [{ YII_DEBUG: 'true' }, { YII_ENV: 'dev' }]) {
    const probe = await fixture(t, { ...unsafe, TASK51_STAGE_B_COORDINATOR_ENABLED: '1' })
    for (const [method, path] of [['POST', '/v1/task51/stage-b/issue'], ['GET', '/v1/system/deployment']]) {
      const res = await probe(path, { method })
      assert.equal(res.status, 404)
      assert.equal(res.headers['cache-control'], 'no-store, private, max-age=0')
    }
  }
})
